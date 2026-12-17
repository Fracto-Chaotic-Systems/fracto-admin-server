// Service-owned real protocol-3 sharing workload, launched only as a fixture.
import express from "express";
import assert from "node:assert/strict";
import path from "node:path";
import {
  serve_fixture,
  launch_service_fixture,
} from "@fracto/sdk/testing/ServiceFixture.js";
import { start_service_telemetry } from "@fracto/sdk/utils/TelemetryRuntime.js";
import { telemetry_middleware } from "@fracto/sdk/utils/TelemetryHttp.js";
import { internal_service_headers } from "@fracto/sdk/utils/ServiceAuthorization.js";
import { PagedMeshSyncJobs } from "../handlers/mesh_sync_paged.js";
import { mesh_request } from "../handlers/mesh_sync_transport.js";
import { telemetry_load_profile } from "@fracto/sdk/testing/TelemetryLoadProfile.js";
import {
  prepare_aged_spool,
  compact_aged_spool,
} from "@fracto/sdk/testing/TelemetryAgedSpool.js";

const options = JSON.parse(process.env.FRACTO_TEST_FIXTURE_OPTIONS);
Object.assign(process.env, options.telemetry);
const agedSpoolBytes = options.agedSpool
  ? await prepare_aged_spool(
      options.telemetry.FRACTO_TELEMETRY_DIRECTORY,
      "fracto-admin-server",
    )
  : 0;
let runtime = start_service_telemetry("fracto-admin-server");
const profile = telemetry_load_profile(
  path.join(options.root, "profile"),
  runtime.disk,
);
const fixtures = [];
for (const side of ["source", "peer"]) {
  // SDK paths are evaluated at startup in the owning tile process.
  process.env.FRACTO_TILE_DATA_DIR = path.join(options.root, side, "tiles");
  process.env.FRACTO_TILE_CACHE_READ_ONLY = "false";
  fixtures.push(
    await launch_service_fixture(options.tilesExecutable, {
      root: path.join(options.root, side, "meshes"),
      agedSpool: options.agedSpool && side === "source",
      telemetry: {
        ...options.telemetry,
        FRACTO_TELEMETRY_ENABLED:
          side === "peer"
            ? "false"
            : options.telemetry.FRACTO_TELEMETRY_ENABLED,
        FRACTO_TELEMETRY_TOKEN: options.tilesToken,
        FRACTO_TELEMETRY_DIRECTORY: path.join(options.root, side, "telemetry"),
      },
    }),
  );
}
const [source, peer] = fixtures;
process.env.FRACTO_TILES_PORT = new URL(source.base).port;
const local =
  (base) =>
  (route, body = {}) =>
    mesh_request(
      base + "/internal/mesh-sync" + route,
      body,
      internal_service_headers(),
    );
const jobs = new PagedMeshSyncJobs({
  local: local(source.base),
  remote: (_peer, route, body) => local(peer.base)(route, body),
  peers: () =>
    new Map([["http://benchmark-peer", { endpoint: "http://benchmark-peer" }]]),
});
const app = express();
app.use(telemetry_middleware);
let cpu;
await serve_fixture(
  app,
  express,
  {
    async recover(body) {
      await source.request("recover", body);
      await runtime.close();
      process.env.FRACTO_TELEMETRY_COLLECTOR_URL = body.url;
      runtime = start_service_telemetry("fracto-admin-server");
      return {};
    },
    async start() {
      await profile.start();
      cpu = process.cpuUsage();
      await Promise.all(fixtures.map((f) => f.request("start")));
      return {};
    },
    async tiles(body) {
      return source.request("tiles", body, { timeout_ms: 120000 });
    },
    async build(body) {
      return source.request("build", body, { timeout_ms: 120000 });
    },
    async error() {
      return source.request("error");
    },
    async share() {
      const j = jobs.create("http://benchmark-peer");
      await jobs.jobs.get(j.id).completion;
      assert.equal(jobs.get(j.id).status, "ready");
      jobs.apply(j.id);
      await jobs.jobs.get(j.id).completion;
      assert.equal(jobs.get(j.id).status, "completed", jobs.get(j.id).error);
      return jobs.get(j.id).progress;
    },
    async verify({ codes }) {
      const [a, b] = await Promise.all(
        fixtures.map((f) => f.request("hashes", { codes })),
      );
      assert.deepEqual(a, b);
      return { equal: true, files: a.length };
    },
    async metrics() {
      await profile.stop();
      await runtime.flush();
      return {
        cpu: process.cpuUsage(cpu),
        rss: process.memoryUsage.rss(),
        maxRssKiB: process.resourceUsage().maxRSS,
        telemetry: runtime.state || {},
        agedSpoolBytes,
        children: await Promise.all(fixtures.map((f) => f.request("metrics"))),
      };
    },
  },
  {
    async close() {
      await Promise.all(fixtures.map((f) => f.close()));
      await runtime.close();
      if (options.agedSpool)
        compact_aged_spool(
          options.telemetry.FRACTO_TELEMETRY_DIRECTORY,
          "fracto-admin-server",
        );
    },
  },
);
