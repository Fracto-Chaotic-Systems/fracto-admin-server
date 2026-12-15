import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { once } from "node:events";
import { create_remote_configuration_router } from "../handlers/server_configuration.js";

test("remote inspection requires source configuration access and selects only a current member", async t => {
  let access = false, called = 0;
  const peer = { endpoint: "http://peer-admin:3005", token: "test-token" };
  const levels = { onboarding: { async config() {} }, peers: () => new Map([["http://peer:3000", peer]]) };
  const app = express();
  app.use("/server-config", create_remote_configuration_router({
    levels,
    local: async (action, body) => {
      assert.equal(action, "check-access");
      assert.equal(body.origin, "http://local:3000");
      if (!access) throw Object.assign(Error(), { status: 401, code: "configuration_access_required" });
    },
    remote: async (selected, action, body) => {
      called++; assert.equal(selected, peer);
      assert.equal(action, "/level-policy/configuration/status"); assert.deepEqual(body, {});
      return { protocol: 1, local: false, variables: [{ name: "FRACTO_SERVER_NAME", read_only: true }] };
    },
  }));
  const server = app.listen(0, "127.0.0.1"); await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  const post = body => fetch(`http://127.0.0.1:${server.address().port}/server-config/remote`, {
    method: "POST", headers: { Origin: "http://local:3000", "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  assert.equal((await post({ server_url: "http://peer:3000" })).status, 401);
  assert.equal(called, 0); access = true;
  assert.equal((await post({ server_url: "http://arbitrary.example" })).status, 403);
  assert.equal(called, 0);
  const response = await post({ server_url: "http://peer:3000", path: "/save" });
  assert.equal(response.status, 200); assert.equal(called, 1);
  assert.equal((await response.json()).local, false);
});
