import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";
import { create_log_retention_router } from "../handlers/log_retention.js";

const origin = "http://localhost:3100";
const env = {
  FRACTO_AUTH_MODE: "none",
  FRACTO_ADMIN_SYNC_LAB_BYPASS: "true",
  FRACTO_UI_ORIGIN: origin,
};
const start = async (t, options = {}) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "fracto-retention-"));
  const app = express();
  app.use(
    "/log-retention",
    create_log_retention_router({ root, env, ...options }),
  );
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const endpoint = "http://127.0.0.1:" + server.address().port;
  const post = (action, body = {}, headers = { origin }) =>
    fetch(endpoint + "/log-retention/" + action, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify({ server_url: null, ...body }),
    });
  const put = (name, age = 31) => {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "fixture");
    const time = new Date(Date.now() - age * 86400000);
    fs.utimesSync(file, time, time);
    return file;
  };
  return { root, endpoint, post, put };
};
test("scan and one-use removal recheck age, identity and file type", async (t) => {
  const { root, post, put } = await start(t);
  const old = put("service-log-2020-01-01.txt"),
    changed = put("mesh/.mesh.log"),
    missing = put("tests/old.tap");
  const report = put("mesh/mesh-perf-abc/results.json");
  const keep = [
    put("recent.log", 29),
    put("archive/old.log"),
    put("notes.txt"),
    put("unrelated.json"),
    put("data.zip"),
  ];
  fs.linkSync(keep[2], path.join(root, "linked.log"));
  fs.symlinkSync(
    path.join(root, "archive"),
    path.join(root, "link"),
    "junction",
  );
  assert.equal(
    (await post("scan", {}, { origin: "http://bad.example" })).status,
    403,
  );
  assert.equal((await post("peer/scan")).status, 403);
  const scan = await (await post("scan")).json();
  assert.equal(scan.days, 30);
  assert.equal(scan.count, 4);
  assert.equal(scan.files.length, 4);
  assert.ok(fs.existsSync(old));
  fs.appendFileSync(changed, "new");
  fs.unlinkSync(missing);
  const late = put("newly-found.log");
  const result = await (
    await post("remove", { id: scan.id, files: [late] })
  ).json();
  assert.deepEqual(result, { removed: 2, skipped: 2, failed: 0, bytes: 14 });
  assert.ok(!fs.existsSync(old) && !fs.existsSync(report));
  for (const file of [...keep, changed, late]) assert.ok(fs.existsSync(file));
  assert.equal((await post("remove", { id: scan.id })).status, 409);
});
test("expiry and configured interval protect stale reviews", async (t) => {
  let time = Date.now();
  const { put, post } = await start(t, {
    env: { ...env, FRACTO_LOG_RETENTION_DAYS: "60" },
    now: () => time,
  });
  put("kept.log", 45);
  const file = put("old.log", 65);
  const scan = await (await post("scan")).json();
  assert.equal(scan.count, 1);
  time += 600001;
  assert.equal((await post("remove", { id: scan.id })).status, 409);
  assert.ok(fs.existsSync(file));
});
test("only configured lab peers can act remotely and the review belongs to the destination", async (t) => {
  const token = "x".repeat(32),
    url = "http://lab.example";
  const peers = new Map([[url, { token, endpoint: url }]]);
  const remote = await start(t, { peers: () => peers });
  const local = await start(t, {
    peers: () => new Map([[url, { token, endpoint: remote.endpoint }]]),
  });
  const file = remote.put("tests/test.log"),
    localFile = local.put("tests/test.log");
  assert.equal(
    (await local.post("scan", { server_url: "http://unknown.example" })).status,
    400,
  );
  const scan = await (await local.post("scan", { server_url: url })).json();
  assert.equal(scan.files.length, 1);
  assert.equal((await remote.post("remove", { id: scan.id })).status, 409);
  assert.equal((await local.post("remove", { id: scan.id })).status, 409);
  const result = await (
    await local.post("remove", { server_url: url, id: scan.id })
  ).json();
  assert.equal(result.removed, 1);
  assert.ok(!fs.existsSync(file) && fs.existsSync(localFile));
  const production = await start(t, { peers: () => peers, env: {} });
  assert.equal(
    (await production.post("peer/scan", {}, { "x-fracto-sync-token": token }))
      .status,
    403,
  );
});
