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
import {mesh_request} from "../handlers/mesh_sync_transport.js";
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
    let lost_prepare_reply=false;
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
              name === "left" && short_code === "01"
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
        { root, layout: "shortcode", identity, paged: true },
      );
      fixtures.push(fixture);
      return async (p, b = {}) => {
        return mesh_request(fixture.base+"/internal/mesh-sync"+p,b,internal_service_headers(),{sleep:async()=>{},
          fetcher:async(url,options)=>{const response=await fetch(url,options);
            if(name==="left"&&p.endsWith("/prepare/01")&&!lost_prepare_reply&&response.ok){
              lost_prepare_reply=true;await response.arrayBuffer();throw Object.assign(new TypeError("fetch failed"),{cause:{code:"ECONNRESET"}});
            }return response;
          }});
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
    assert.equal(
      jobs.get(id).verified,
      0,
      "preview must not rebuild source geometry",
    );
    assert.equal(jobs.get(id).unverified, 3);
    jobs.apply(id);
    await jobs.jobs.get(id).completion;
    assert.equal(jobs.get(id).status, "completed", jobs.get(id).error);
    assert.equal(jobs.get(id).progress.files_processed, 3);
    assert.equal(lost_prepare_reply,true,"an acknowledged legacy repair must survive a lost prepare reply");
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
    assert.equal(jobs.get(retry.id).trusted, 6);
    assert.equal(jobs.get(retry.id).verified, 0);
    assert.equal(jobs.get(retry.id).progress.files_total, 0);
  },
);
