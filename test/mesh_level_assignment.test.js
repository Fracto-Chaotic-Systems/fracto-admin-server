import test from "node:test";
import assert from "node:assert/strict";
import { launch_service_fixture } from "@fracto/sdk/testing/ServiceFixture.js";
import { once } from "node:events";
import express from "express";
import {
  create_mesh_levels_router,
  create_mesh_peer_router,
} from "../handlers/mesh_sync.js";

async function pair(t) {
  const fixture = await launch_service_fixture(
    new URL(
      "../../fracto-tiles-server/test/mesh_levels_fixture.mjs",
      import.meta.url,
    ),
    {},
    t,
  );
  const read = async (id) => fixture.request("read", { id });
  const server_url = "https://lab-b";
  const app = express(),
    peers = () => new Map([[server_url, { token: "x".repeat(32) }]]);
  const control = { busy: false, fail: null };
  app.use(express.json());
  app.use(
    "/peer",
    create_mesh_peer_router({ peers, local: async () => assert.fail() }),
  );
  app.use(
    create_mesh_levels_router({
      peers,
      local: async (_, body) => fixture.request("apply", { id: "A", body }),
      remote: async (_, path, body) => {
        assert.equal(path, "/levels");
        if (body.action === control.fail) throw Error("offline");
        return fixture.request("apply", { id: "B", body, busy: control.busy });
      },
    }),
  );
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const post = async (path, body = {}) =>
    fetch("http://127.0.0.1:" + server.address().port + path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ server_url, ...body }),
    });
  const save = async (local, remote, extra) =>
    post("/save", {
      local,
      remote,
      local_revision: (await read("A")).revision,
      remote_revision: (await read("B")).revision,
      ...extra,
    });
  return { read, post, save, control };
}
test("trusted pair assigns independent levels, persists and rejects stale or unsafe edits", async (t) => {
  const { read, post, save, control } = await pair(t);
  assert.equal((await read("A")).levels, null);
  assert.equal((await post("/peer/levels")).status, 403);
  assert.equal(
    (await post("/status", { server_url: "https://untrusted" })).status,
    400,
  );
  for (const bad of [[13], [12, 12], [1], [35], [12.5], ["12"]])
    assert.equal((await save(bad, [13])).status, 400);
  control.busy = true;
  assert.equal((await save([12], [13])).status, 409);
  control.busy = false;
  assert.equal((await read("A")).levels, null);
  assert.equal((await save([12], [13])).status, 200);
  assert.deepEqual((await read("A")).levels, [12]);
  assert.deepEqual((await read("B")).levels, [13]);
  assert.equal((await save([13], [12], { local_revision: "A" })).status, 409);
  assert.equal((await save([14, 12], [])).status, 200);
  assert.deepEqual((await read("A")).levels, [12, 14]);
  assert.deepEqual((await read("B")).levels, []);
});
test("interrupted handoff keeps old and new ownership disjoint until retry", async (t) => {
  const { read, save, control } = await pair(t);
  await save([12], [13]);
  control.fail = "prepare";
  assert.equal((await save([13], [12])).status, 503);
  assert.deepEqual((await read("A")).levels, []);
  assert.deepEqual((await read("B")).levels, [13]);
  control.fail = "commit";
  assert.equal((await save([13], [12])).status, 503);
  assert.deepEqual((await read("A")).levels, [13]);
  assert.deepEqual((await read("B")).levels, []);
  control.fail = null;
  assert.equal((await save([13], [12])).status, 200);
  assert.deepEqual((await read("B")).levels, [12]);
  assert.equal((await read("A")).levels.includes(12), false);
});
