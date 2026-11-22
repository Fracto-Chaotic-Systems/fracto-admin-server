import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { once } from "node:events";
import { launch_service_fixture } from "@fracto/sdk/testing/ServiceFixture.js";
import { create_database_sync_proxy } from "../handlers/database_sync_proxy.js";

test("database sync proxy preserves request bodies and private endpoint authentication", async (t) => {
  const token = "isolated-database-sync-service-token";
  const fixture = await launch_service_fixture(
    new URL(
      "../../fracto-data-server/tests/database_sync_fixture.mjs",
      import.meta.url,
    ),
    { service_token: token },
    t,
  );
  const previous = {
    origin: process.env.FRACTO_DATA_ORIGIN,
    token: process.env.FRACTO_INTERNAL_SERVICE_TOKEN,
  };
  process.env.FRACTO_DATA_ORIGIN = fixture.base;
  process.env.FRACTO_INTERNAL_SERVICE_TOKEN = token;
  t.after(() => {
    for (const [key, value] of [
      ["FRACTO_DATA_ORIGIN", previous.origin],
      ["FRACTO_INTERNAL_SERVICE_TOKEN", previous.token],
    ])
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
  });
  const app = express();
  app.use("/database-sync/peer", create_database_sync_proxy(true));
  app.use("/database-sync", create_database_sync_proxy());
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  assert.equal(
    (await fetch(fixture.base + "/internal/database-sync/peers")).status,
    403,
  );
  const peers = await fetch(base + "/database-sync/peers");
  assert.equal(peers.status, 200);
  const invalid = await fetch(base + "/database-sync/jobs", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ unexpected: true }),
  });
  assert.equal(invalid.status, 400);
  assert.equal((await invalid.json()).error, "invalid_sync_request");
  const peer = await fetch(base + "/database-sync/peer/snapshot", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-fracto-sync-token": "invalid",
    },
    body: "{}",
  });
  assert.equal(peer.status, 403);
  assert.equal((await peer.json()).error, "sync_peer_unauthorized");
});
