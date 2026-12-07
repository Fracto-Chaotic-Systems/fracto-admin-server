import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import express from "express";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { launch_service_fixture } from "@fracto/sdk/testing/ServiceFixture.js";
import { internal_service_headers } from "@fracto/sdk/utils/ServiceAuthorization.js";
import { build_terrain_tile } from "@fracto/sdk/terrain/Mesh.js";
import {
  encode_terrain_mesh,
  terrain_namespace,
} from "@fracto/sdk/terrain/Cache.js";
import { mesh_relative_path } from "@fracto/sdk/terrain/Paths.js";
import { PagedMeshSyncJobs } from "../handlers/mesh_sync_paged.js";
import { mesh_request } from "../handlers/mesh_sync_transport.js";
import { PagedMeshClient } from "../handlers/mesh_sync_paged_client.js";
import { transfer_mesh_plan } from "../handlers/mesh_sync_transfer.js";
import {
  create_mesh_peer_router,
  peer_mesh_request,
} from "../handlers/mesh_sync.js";

test(
  "protocol 3 shares real validated gzip meshes through authenticated peer paging and rejects foreign leases",
  { timeout: 60000 },
  async (t) => {
    const directory = await fs.mkdtemp(
      path.join(os.tmpdir(), "paged-mesh-http-"),
    );
    const previous = process.env.FRACTO_INTERNAL_SERVICE_TOKEN;
    process.env.FRACTO_INTERNAL_SERVICE_TOKEN = "paged-private-test-token";
    const fixtures = [];
    let server;
    t.after(async () => {
      if (server) {
        server.closeAllConnections();
        await new Promise((r) => server.close(r));
      }
      await Promise.all(fixtures.map((f) => f.close()));
      await fs.rm(directory, { recursive: true, force: true });
      if (previous === undefined)
        delete process.env.FRACTO_INTERNAL_SERVICE_TOKEN;
      else process.env.FRACTO_INTERNAL_SERVICE_TOKEN = previous;
    });
    const identity = { source_generation: "mesh-sync-fixture" },
      geometry = build_terrain_tile(
        Array.from({ length: 256 }, () =>
          Array.from({ length: 256 }, () => [2, 42]),
        ),
      );
    let lost_prepare_reply = false;
    const controls = [];
    const make = async (name, codes) => {
      const root = path.join(directory, name);
      await fs.mkdir(root);
      for (const short_code of codes) {
        const filename = path.join(
          root,
          mesh_relative_path(short_code, "shortcode"),
        );
        await fs.mkdir(path.dirname(filename), { recursive: true });
        await fs.writeFile(
          filename,
          encode_terrain_mesh(geometry, {
            short_code,
            namespace:
              name.endsWith("left") && short_code === "01"
                ? "f".repeat(32)
                : terrain_namespace(identity),
            source_generation: identity.source_generation,
          }).compressed,
        );
      }
      const fixture = await launch_service_fixture(
        fileURLToPath(
          new URL(
            "../../fracto-tiles-server/test/mesh_fixture.mjs",
            import.meta.url,
          ),
        ),
        { root, layout: "shortcode", identity, paged: true, read_delay_ms: 80 },
      );
      controls.push(fixture);
      fixtures.push(fixture);
      return async (p, b = {}) => {
        return mesh_request(
          fixture.base + "/internal/mesh-sync" + p,
          b,
          internal_service_headers(),
          {
            sleep: async () => {},
            fetcher: async (url, options) => {
              const response = await fetch(url, options);
              if (
                name === "left" &&
                (p.endsWith("/prepare/01") ||
                  (p.endsWith("/batch-read") &&
                    b.records.some((r) => r.short_code === "01"))) &&
                !lost_prepare_reply &&
                response.ok
              ) {
                lost_prepare_reply = true;
                await response.arrayBuffer();
                throw Object.assign(new TypeError("fetch failed"), {
                  cause: { code: "ECONNRESET" },
                });
              }
              return response;
            },
          },
        );
      };
    };
    const source_codes = ["00", "01", "02", "03", "10", "11", "12", "13"];
    const left = await make("left", source_codes),
      right = await make("right", ["20"]);
    const tokens = ["paged-peer-token-one", "paged-peer-token-two"],
      app = express();
    let lost_write_reply = false;
    app.use((req, res, next) => {
      const json = res.json.bind(res);
      res.json = (value) => {
        if (
          req.path.endsWith("/batch-write") &&
          !lost_write_reply &&
          value.results
        ) {
          lost_write_reply = true;
          req.socket.destroy();
          return res;
        }
        return json(value);
      };
      next();
    });
    app.use(
      "/mesh-sync/peer",
      create_mesh_peer_router({
        local: right,
        peers: () => new Map(tokens.map((token, i) => [String(i), { token }])),
      }),
    );
    server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const peer = {
      endpoint: `http://127.0.0.1:${server.address().port}`,
      token: tokens[0],
    };
    const opened = await peer_mesh_request(peer, "/paged-sessions");
    await assert.rejects(
      peer_mesh_request(
        { ...peer, token: tokens[1] },
        `/paged-sessions/${opened.id}/status`,
      ),
      /mesh_session_expired/,
    );
    await assert.rejects(
      peer_mesh_request(peer, `/paged-sessions/${opened.id}/page`, {
        after: "",
        snapshot: "wrong",
        limit: 1024,
      }),
      /invalid_mesh_request/,
    );
    await peer_mesh_request(peer, `/paged-sessions/${opened.id}/close`);
    const jobs = new PagedMeshSyncJobs({
      local: left,
      remote: peer_mesh_request,
      peers: () => new Map([["http://lab", peer]]),
    });
    const id = jobs.create("http://lab").id;
    await jobs.jobs.get(id).completion;
    assert.equal(jobs.get(id).status, "ready", jobs.get(id).error);
    assert.equal(
      jobs.get(id).verified,
      0,
      "preview must not rebuild source geometry",
    );
    assert.equal(jobs.get(id).unverified, 9);
    jobs.apply(id);
    await jobs.jobs.get(id).completion;
    assert.equal(jobs.get(id).status, "completed", jobs.get(id).error);
    assert.equal(jobs.get(id).progress.files_processed, 9);
    assert.equal(
      lost_write_reply,
      true,
      "batch publication must survive a lost acknowledgement",
    );
    assert.ok(
      (await controls[0].request("metrics")).max_active_reads >= 8,
      "the sender must overlap eight independent source reads",
    );
    assert.equal(
      (await controls[0].request("metrics")).tile_reads,
      8,
      "unverified and stale source meshes receive full validation exactly once",
    );
    assert.equal(
      (await controls[1].request("metrics")).tile_reads,
      1,
      "trusted transfers must not rebuild geometry at the receiver; only its own outgoing mesh needs validation",
    );
    assert.equal(
      lost_prepare_reply,
      true,
      "an acknowledged legacy repair must survive a lost prepare reply",
    );
    assert.equal(
      jobs.get(id).recovered,
      1,
      "legacy recovery is deferred until the mesh is copied",
    );
    assert.ok(
      (await fs.readdir(path.join(directory, "left"))).some((name) =>
        name.startsWith("01.gz.pre-portable-"),
      ),
      "stale originals must survive deferred recovery",
    );
    const retry = jobs.create("http://lab");
    await jobs.jobs.get(retry.id).completion;
    assert.equal(jobs.get(retry.id).trusted, 18);
    assert.equal(jobs.get(retry.id).verified, 0);
    assert.equal(jobs.get(retry.id).progress.files_total, 0);
    const batch_ms =
      jobs.get(id).finished_at - jobs.get(id).performance.started_at;
    const baseline_left = await make("baseline-left", source_codes),
      baseline_right = await make("baseline-right", ["20"]);
    const a = new PagedMeshClient(
        baseline_left,
        "local",
        () => {},
        () => {},
      ),
      b = new PagedMeshClient(
        baseline_right,
        "remote",
        () => {},
        () => {},
      );
    a.mode = b.mode = "metadata-v1";
    let serial_ms;
    try {
      await a.open();
      await b.open();
      const original = [[], []];
      for await (const row of a.records()) original[0].push(row);
      for await (const row of b.records()) original[1].push(row);
      const start = Date.now();
      for (const [source, target, records] of [
        [a, b, original[0]],
        [b, a, original[1]],
      ])
        for (const old of records) {
          const prepared = await source.prepare(old.short_code, old),
            record = prepared.record,
            data = await source.read(record.short_code, record);
          await target.write(record.short_code, {
            ...data,
            record,
            expected: null,
          });
        }
      await a.reset();
      await b.reset();
      const final = [[], []];
      for await (const row of a.records()) final[0].push(row);
      for await (const row of b.records()) final[1].push(row);
      serial_ms = Date.now() - start;
      assert.deepEqual(final[0], final[1]);
    } finally {
      await Promise.allSettled([a.close(), b.close()]);
    }
    const clean_left = await make("clean-left", source_codes),
      clean_right = await make("clean-right", ["20"]);
    const c = new PagedMeshClient(
        clean_left,
        "local",
        () => {},
        () => {},
      ),
      d = new PagedMeshClient(
        clean_right,
        "remote",
        () => {},
        () => {},
      );
    c.mode = d.mode = "metadata-v1";
    let clean_ms;
    try {
      await c.open();
      await d.open();
      const rows = [];
      for (const [source, target] of [
        [c, "remote"],
        [d, "local"],
      ])
        for await (const record of source.records())
          rows.push({
            code: record.short_code,
            target,
            record,
            expected: null,
            alternate: null,
            action: "copy",
          });
      rows.sort((x, y) => x.code.localeCompare(y.code));
      const j = {
        progress: {
          files_total: 9,
          files_processed: 0,
          bytes_total: rows.reduce((n, r) => n + r.record.bytes, 0),
          bytes_transferred: 0,
        },
        trusted: 0,
        verified: 0,
        recovered: 0,
      };
      const start = Date.now();
      await transfer_mesh_plan(j, c, d, rows, () => {});
      await c.reset();
      await d.reset();
      const final = [[], []];
      for await (const row of c.records()) final[0].push(row);
      for await (const row of d.records()) final[1].push(row);
      clean_ms = Date.now() - start;
      assert.deepEqual(final[0], final[1]);
      assert.equal(final[0].length, 9);
      assert.equal(j.progress.files_processed, 9);
    } finally {
      await Promise.allSettled([c.close(), d.close()]);
    }
    t.diagnostic(
      `Controlled HTTP benchmark, nine ~0.7 MiB meshes and 80 ms source-read latency: serial=${serial_ms} ms, batch=${clean_ms} ms, speedup=${(serial_ms / clean_ms).toFixed(2)}x; batch with two lost replies=${batch_ms} ms`,
    );
  },
);
