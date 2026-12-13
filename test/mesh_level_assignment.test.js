import test from "node:test";
import assert from "node:assert/strict";
import { launch_service_fixture } from "@fracto/sdk/testing/ServiceFixture.js";
import { once } from "node:events";
import express from "express";
import { create_sync_authorizer } from "../handlers/sync_authorization.js";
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
  const origin = "http://localhost:3106";
  const env = {
    FRACTO_ADMIN_SYNC_LAB_BYPASS: "true",
    FRACTO_AUTH_MODE: "none",
    FRACTO_AUTH_REQUIRED: "false",
    FRACTO_UI_ORIGIN: origin,
  };
  app.use(express.json());
  const authorize = create_sync_authorizer({
    env,
    administrator: (_req, res) => res.sendStatus(401),
  });
  app.use("/mesh-sharing", authorize, (_req, res) => res.sendStatus(200));
  app.get("/mesh-sync/peers", authorize, (_req, res) => res.sendStatus(200));
  app.use(
    "/mesh-sync/peer",
    create_mesh_peer_router({ peers, local: async () => assert.fail() }),
  );
  app.use(
    "/mesh-levels",
    create_sync_authorizer({
      env,
      administrator: (_req, res) => res.sendStatus(401),
    }),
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
  const request = async (path, body, source) =>
    fetch("http://127.0.0.1:" + server.address().port + path, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(source && { origin: source }),
      },
      body: JSON.stringify({ server_url, ...body }),
    });
  const post = (path, body) => request("/mesh-levels" + path, body, origin);
  const save = async (local, remote, extra) =>
    post("/save", {
      local,
      remote,
      local_revision: (await read("A")).revision,
      remote_revision: (await read("B")).revision,
      ...extra,
    });
  const getPeers = (referer) =>
    fetch("http://127.0.0.1:" + server.address().port + "/mesh-sync/peers", {
      headers: { referer },
    });
  return { read, post, save, control, request, env, origin, getPeers };
}
test("lab level access requires the configured UI origin and explicit sync access", async (t) => {
  const { post, request, env, origin } = await pair(t);
  assert.equal((await post("/status")).status, 200);
  assert.equal((await post("/other")).status, 401);
  assert.equal(
    (await request("/mesh-sync/peer/levels", {}, origin)).status,
    403,
  );
  for (const path of ["/status", "/save", "/release"]) {
    for (const source of [undefined, "https://untrusted.example"]) {
      assert.equal(
        (await request("/mesh-levels" + path, {}, source)).status,
        403,
      );
    }
    for (const [key, value] of [
      ["FRACTO_ADMIN_SYNC_LAB_BYPASS", "false"],
      ["FRACTO_AUTH_MODE", "oidc"],
      ["FRACTO_AUTH_REQUIRED", "true"],
    ]) {
      const original = env[key];
      env[key] = value;
      assert.equal((await post(path)).status, 401);
      env[key] = original;
    }
  }
});
test("only explicitly configured lab origins can manage sharing and assignments without login", async (t) => {
  const { env, request, getPeers } = await pair(t);
  env.FRACTO_UI_ORIGIN = "https://tiles.lab.example:443/";
  const lan = "http://10.0.0.182:3000";
  const status = (source) => request("/mesh-levels/status", {}, source);
  assert.equal((await status(lan)).status, 403);
  env.FRACTO_LAB_SYNC_ORIGIN = lan;
  assert.equal((await request("/mesh-sharing/status", {}, lan)).status, 200);
  assert.equal((await getPeers(lan + "/servers")).status, 200);
  assert.equal(
    (await getPeers("https://untrusted.example/servers")).status,
    403,
  );
  for (const origin of ["https://tiles.lab.example", lan])
    assert.equal((await status(origin)).status, 200);
  for (const origin of [
    undefined,
    "null",
    "https://10.0.0.182:3000",
    "http://10.0.0.98:3000",
    "http://10.0.0.182:3001",
    lan + "/path",
  ]) {
    const response = await status(origin);
    assert.equal(response.status, 403);
    assert.equal((await response.json()).error, "Untrusted request origin");
  }
  env.FRACTO_AUTH_REQUIRED = "true";
  assert.equal((await status(lan)).status, 401);
});
test("trusted pair assigns independent levels, persists and rejects stale or unsafe edits", async (t) => {
  const { read, post, save, control } = await pair(t);
  assert.equal((await read("A")).levels, null);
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
test("local release requires a paused idle pair and current revisions and stays paused", async (t) => {
  const { post, save, control, read } = await pair(t);
  const release = async () =>
    post("/release", {
      local_revision: (await read("A")).revision,
      remote_revision: (await read("B")).revision,
    });
  await save([12], [11]);
  assert.equal((await release()).status, 409);
  await save([], [11]);
  assert.equal((await post("/release", {})).status, 409);
  control.busy = true;
  assert.equal((await release()).status, 409);
  control.busy = false;
  const result = await release();
  assert.equal(result.status, 200);
  assert.equal((await result.json()).partner, null);
  assert.deepEqual((await read("A")).levels, []);
  assert.deepEqual((await read("B")).levels, [11]);
  assert.equal((await release()).status, 409);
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
