import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import express from "express";
import { launch_service_fixture } from "@fracto/sdk/testing/ServiceFixture.js";
import { transfer_hash } from "@fracto/sdk/utils/InstrumentTransfer.js";
import {
  create_asset_file_jobs,
  create_asset_file_peer_router,
  create_asset_file_transfer_router,
} from "../handlers/asset_file_transfer.js";
import { peer_asset_request } from "../handlers/asset_file_transfer_client.js";
import { instrument_request } from "../handlers/instrument_transfer_client.js";
import {
  download_instrument_file,
  upload_instrument_file,
} from "../handlers/instrument_transfer_binary.js";

const internal = "asset-test-internal",
  secret = "asset-test-dedicated-pair-token-123456",
  owner = transfer_hash("asset-browser-test");
async function listen(t, app) {
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(
    () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      }),
  );
  return `http://127.0.0.1:${server.address().port}`;
}
async function asset(t, source) {
  const remote = await launch_service_fixture(
    fileURLToPath(
      new URL(
        "../../fracto-asset-server/test/asset_transfer_fixture.mjs",
        import.meta.url,
      ),
    ),
    { source, internal },
    t,
  );
  const headers = {
    "x-fracto-service-token": internal,
    "x-fracto-transfer-owner": owner,
  };
  const url = remote.base + "/internal/asset-file-transfer";
  return {
    ...remote,
    local: (suffix, options = {}, identity = owner) =>
      instrument_request(url + suffix, {
        ...options,
        headers: { ...headers, "x-fracto-transfer-owner": identity },
      }),
    download: (suffix, options) =>
      download_instrument_file(url + suffix, {
        ...options,
        headers,
        allow_empty: true,
      }),
    upload: (suffix, options, identity = owner) =>
      upload_instrument_file(url + suffix, {
        ...options,
        headers: { ...headers, "x-fracto-transfer-owner": identity },
      }),
  };
}
test("asset browser preview/apply streams through authenticated peer and asset endpoints, including empty sidecars", async (t) => {
  const source = await asset(t, true),
    target = await asset(t, false);
  const peer_app = express();
  peer_app.use(
    "/asset-file-transfer/peer",
    create_asset_file_peer_router({
      local: target.local,
      upload: target.upload,
      peers: () =>
        new Map([
          [
            "http://source.example",
            { endpoint: "http://source.example/api/admin", token: secret },
          ],
        ]),
    }),
  );
  const peer_base = await listen(t, peer_app),
    peer = { endpoint: peer_base, token: secret },
    peers = () => new Map([["https://ec2.example", peer]]);
  const jobs = create_asset_file_jobs({
    peers,
    local: source.local,
    download: source.download,
    poll_ms: 1,
  });
  const browser = express();
  browser.use(
    "/asset-file-transfer",
    create_asset_file_transfer_router({
      peers,
      jobs,
      authorize: (req, res, next) =>
        req.get("x-test-admin") === "yes" ? next() : res.sendStatus(401),
    }),
  );
  const base = await listen(t, browser);
  assert.equal((await fetch(base + "/asset-file-transfer/peers")).status, 401);
  assert.equal(
    (await fetch(peer_base + "/asset-file-transfer/peer/capabilities")).status,
    403,
  );
  const headers = { "x-test-admin": "yes", "content-type": "application/json" };
  const response = await fetch(base + "/asset-file-transfer/jobs", {
    method: "POST",
    headers,
    body: JSON.stringify({ protocol_version: 1, peer: "https://ec2.example" }),
  });
  assert.equal(response.status, 202);
  const initial = await response.json(),
    job = jobs.get(initial.id);
  await job.work;
  let status = jobs.status(job);
  assert.equal(status.state, "ready", JSON.stringify(status.error));
  assert.equal(status.summary.missing_files, 4);
  const apply = await fetch(
    `${base}/asset-file-transfer/jobs/${job.id}/apply`,
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        protocol_version: 1,
        plan_sha256: status.plan_sha256,
      }),
    },
  );
  assert.equal(apply.status, 202);
  await job.work;
  status = jobs.status(job);
  assert.equal(status.state, "completed", JSON.stringify(status.error));
  assert.equal(status.receipt.files_verified, 4);
  const from = await source.request("inventory"),
    to = await target.request("inventory");
  assert.deepEqual(to, from);
  assert.equal(
    (await peer_asset_request(peer, "/capabilities")).package_kind,
    "asset-library",
  );
  await assert.rejects(
    peer_asset_request({ ...peer, token: "wrong" }, "/capabilities"),
    { status: 403 },
  );
});
