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
            namespace: terrain_namespace(identity),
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
        { root, layout: "shortcode", identity, paged: true },
      );
      fixtures.push(fixture);
      return async (p, b = {}) => {
        const response = await fetch(fixture.base + "/internal/mesh-sync" + p, {
          method: "POST",
          headers: internal_service_headers({
            "content-type": "application/json",
          }),
          body: JSON.stringify(b),
        });
        const value = await response.json();
        if (!response.ok)
          throw Object.assign(Error(value.error), {
            code: value.error,
            status: response.status,
          });
        return value;
      };
    };
    const left = await make("left", ["00", "01"]),
      right = await make("right", ["02"]);
    const tokens = ["paged-peer-token-one", "paged-peer-token-two"],
      app = express();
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
    assert.equal(jobs.get(id).verified, 3);
    jobs.apply(id);
    await jobs.jobs.get(id).completion;
    assert.equal(jobs.get(id).status, "completed", jobs.get(id).error);
    assert.equal(jobs.get(id).progress.files_processed, 3);
    const retry = jobs.create("http://lab");
    await jobs.jobs.get(retry.id).completion;
    assert.equal(jobs.get(retry.id).trusted, 6);
    assert.equal(jobs.get(retry.id).verified, 0);
    assert.equal(jobs.get(retry.id).progress.files_total, 0);
  },
);
