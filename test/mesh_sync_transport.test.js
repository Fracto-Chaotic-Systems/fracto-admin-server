import test from "node:test";
import assert from "node:assert/strict";
import { mesh_request } from "../handlers/mesh_sync_transport.js";
const url = "http://mesh.invalid/paged-sessions/test";
const disconnected = () =>
  Object.assign(new TypeError("fetch failed"), {
    cause: { code: "ECONNRESET" },
  });
test("status requests and idempotent writes retry lost replies without exposing transport details", async () => {
  for (const action of [
    "status",
    "write/00",
    "prepare/00",
    "batch-read",
    "batch-write",
  ]) {
    let calls = 0;
    const delays = [];
    const result = await mesh_request(
      `${url}/${action}`,
      {},
      {},
      {
        fetcher: async () => {
          if (++calls < 3) throw disconnected();
          return Response.json({ reused: true });
        },
        sleep: async (ms) => delays.push(ms),
      },
    );
    assert.equal(result.reused, true);
    assert.equal(calls, 3);
    assert.deepEqual(delays, [250, 500]);
  }
});
test("session acquisition is never retried after an ambiguous failure", async () => {
  let calls = 0;
  await assert.rejects(
    mesh_request(
      "http://mesh.invalid/paged-sessions",
      {},
      {},
      {
        fetcher: async () => {
          calls++;
          throw disconnected();
        },
      },
    ),
    { code: "mesh_connection_failed", status: 502 },
  );
  assert.equal(calls, 1);
});
test("request timeouts remain actionable and HTTP validation failures are not retried", async () => {
  let calls = 0;
  await assert.rejects(
    mesh_request(
      `${url}/status`,
      {},
      {},
      {
        fetcher: async () => {
          calls++;
          throw Object.assign(Error(), { name: "TimeoutError" });
        },
        sleep: async () => {},
      },
    ),
    { code: "mesh_request_timeout", status: 504 },
  );
  assert.equal(calls, 3);
  calls = 0;
  await assert.rejects(
    mesh_request(
      `${url}/write/00`,
      {},
      {},
      {
        fetcher: async () => {
          calls++;
          return Response.json(
            { error: "mesh_checksum_mismatch" },
            { status: 409 },
          );
        },
      },
    ),
    { code: "mesh_checksum_mismatch" },
  );
  assert.equal(calls, 1);
});
test("unknown peer error details are replaced by a fixed error code", async () => {
  await assert.rejects(
    mesh_request(
      `${url}/status`,
      {},
      {},
      {
        fetcher: async () =>
          Response.json({ error: "private peer information" }, { status: 500 }),
      },
    ),
    { code: "mesh_sync_failed", status: 500 },
  );
});

test("browser-origin failures are not mislabeled as rejected peer credentials", async () => {
  await assert.rejects(
    mesh_request(
      "http://mesh.invalid/level-policy/status",
      {},
      {},
      {
        fetcher: async () =>
          Response.json({ error: "Untrusted request origin" }, { status: 403 }),
      },
    ),
    { code: "mesh_peer_origin_rejected", status: 403 },
  );
  await assert.rejects(
    mesh_request(
      "http://mesh.invalid/level-policy/status",
      {},
      {},
      {
        fetcher: async () =>
          Response.json({ error: "sync_peer_unauthorized" }, { status: 403 }),
      },
    ),
    { code: "sync_peer_unauthorized", status: 403 },
  );
});
