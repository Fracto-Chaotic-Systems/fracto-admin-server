import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { create_sync_authorizer } from "../handlers/sync_authorization.js";
import { once } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { launch_service_fixture } from "@fracto/sdk/testing/ServiceFixture.js";
import { internal_service_headers } from "@fracto/sdk/utils/ServiceAuthorization.js";
import { replication_peers } from "@fracto/sdk/utils/SyncPeers.js";
import {
  create_mesh_peer_router,
  create_mesh_sharing_router,
  create_mesh_levels_router,
  peer_mesh_request,
} from "../handlers/mesh_sync.js";
import { mesh_request } from "../handlers/mesh_sync_transport.js";
import {
  deliveryPeers,
  replicate_batch,
  start_replication,
} from "../handlers/mesh_replication.js";

test("the background sender limits concurrency and rotates to waiting peers", async (t) => {
  let tick;
  t.mock.method(globalThis, "setInterval", (callback, ms) => {
    assert.equal(ms, 50);
    tick = callback;
    return { unref() {} };
  });
  assert.equal(start_replication(new Map()), undefined);
  assert.equal(tick, undefined);
  const calls = [],
    pending = new Map();
  start_replication(
    new Map([
      ["a", {}],
      ["b", {}],
      ["c", {}],
    ]),
    (peer) =>
      new Promise((resolve) => {
        calls.push(peer);
        pending.set(peer, resolve);
      }),
    2,
  );
  tick();
  tick();
  assert.deepEqual(calls, ["a", "b"]);
  pending.get("a")();
  await new Promise((resolve) => setImmediate(resolve));
  tick();
  assert.deepEqual(calls, ["a", "b", "c"]);
  pending.get("b")();
  pending.get("c")();
});
test("successful slow batches drain immediately while idle and failed polls still back off", async (t) => {
  let tick,
    now = 0;
  t.mock.method(globalThis, "setInterval", (fn) => {
    tick = fn;
    return { unref() {} };
  });
  t.mock.method(Date, "now", () => now);
  t.mock.method(console, "warn", () => {});
  const peers = new Map([["a", {}]]);
  assert.throws(
    () => start_replication(peers, async () => 0, 3),
    /ACTIVE_PEERS/,
  );
  const calls = [];
  start_replication(
    peers,
    async () => {
      calls.push(now);
      switch (calls.length) {
        case 1:
          return 8;
        case 2:
          return 0;
        case 3:
          return 0;
        case 4:
          now += 900;
          return 4;
        case 5:
          return null;
        case 6:
          throw Object.assign(Error("offline"), { retry: 5 });
        default:
          return 0;
      }
    },
    1,
  );
  for (const time of [
    0, 50, 299, 300, 799, 800, 1750, 3749, 3750, 8749, 8750, 10749, 10750,
  ]) {
    now = time;
    tick();
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.deepEqual(calls, [0, 50, 300, 800, 1750, 3750, 8750, 10750]);
});

test("replication delay warns once until all failed peers acknowledge delivery, without stopping retries", async (t) => {
  let tick, now = 0;
  t.mock.method(globalThis, "setInterval", (callback) => {
    tick = callback;
    return { unref() {} };
  });
  t.mock.method(Date, "now", () => now);
  const warnings = [], calls = [], responses = { a: "offline", b: "offline" };
  t.mock.method(console, "warn", (message) => warnings.push(message));
  start_replication(new Map([["a", {}], ["b", {}]]), async peer => {
    calls.push([peer, now]);
    if (responses[peer] === "offline")
      throw Object.assign(Error("private peer failure"), { retry: 5 });
    return responses[peer];
  }, 2);
  const step = async (time, changes = {}) => {
    now = time;
    Object.assign(responses, changes);
    tick();
    await new Promise(resolve => setImmediate(resolve));
  };
  await step(0);
  assert.deepEqual(warnings, ["Mesh replication delayed. A retry is scheduled."]);
  await step(4999);
  assert.equal(calls.length, 2, "Retry backoff is preserved");
  await step(5000);
  assert.equal(calls.length, 4, "Both peers continue retrying");
  assert.equal(warnings.length, 1);
  await step(10000, { a: 0, b: 3 });
  await step(12000, { a: null, b: "offline" });
  assert.equal(warnings.length, 1, "Idle/partial work or another peer's success does not reset the warning");
  await step(14000, { a: 2 });
  await step(17000, { b: 1 });
  await step(17050, { a: "offline", b: 0 });
  assert.equal(warnings.length, 2, "A new outage after acknowledged recovery is reported");
  assert.ok(warnings.every(message => message === warnings[0]));
});

test("a single sender slot rotates even with a continuous backlog", async (t) => {
  let tick;
  t.mock.method(globalThis, "setInterval", (fn) => {
    tick = fn;
    return { unref() {} };
  });
  const calls = [];
  start_replication(
    new Map([
      ["a", {}],
      ["b", {}],
    ]),
    async (peer) => {
      calls.push(peer);
      return 8;
    },
    1,
  );
  for (let i = 0; i < 4; i++) {
    tick();
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.deepEqual(calls, ["a", "b", "a", "b"]);
});

test("a stale lease never accelerates the sender", async () => {
  const record = { short_code: "01", sha256: "a".repeat(64) };
  const local = async (route) =>
    route === "/replication/claim"
      ? { records: [record], lease: "expired" }
      : { count: 0 };
  const remote = async () => ({
    results: [{ code: "01", sha256: record.sha256, status: "duplicate" }],
  });
  assert.equal(await replicate_batch("B", {}, local, remote), null);
});
test("automatic sharing is opt-in and only selects configured peers", () => {
  const env = {
    FRACTO_DATABASE_SYNC_PEERS: JSON.stringify({
      "https://lab/": { endpoint: "https://admin", token: "t".repeat(32) },
    }),
  };
  assert.equal(replication_peers(env).size, 0);
  env.FRACTO_MESH_REPLICATION_PEERS = '["https://lab"]';
  assert.deepEqual([...replication_peers(env).keys()], ["https://lab"]);
  env.FRACTO_MESH_REPLICATION_PEERS = '["https://foreign"]';
  assert.equal(replication_peers(env).size, 0);
});
test("active labs exchange new meshes through private tiles HTTP and authenticated peer HTTP without echoes", async (t) => {
  const directory = await fs.mkdtemp(
    path.join(os.tmpdir(), "mesh-replication-"),
  );
  const old = process.env.FRACTO_INTERNAL_SERVICE_TOKEN;
  process.env.FRACTO_INTERNAL_SERVICE_TOKEN = "replication-private-token";
  const servers = [],
    fixtures = [];
  t.after(async () => {
    for (const s of servers) {
      s.closeAllConnections();
      s.close();
    }
    for (const f of fixtures) await f.close();
    await fs.rm(directory, { recursive: true, force: true });
    if (old === undefined) delete process.env.FRACTO_INTERNAL_SERVICE_TOKEN;
    else process.env.FRACTO_INTERNAL_SERVICE_TOKEN = old;
  });
  const make = async (name, peer, layout) => {
    const root = path.join(directory, name);
    await fs.mkdir(root);
    const f = await launch_service_fixture(
      new URL(
        "../../fracto-tiles-server/test/mesh_fixture.mjs",
        import.meta.url,
      ),
      {
        root,
        layout,
        identity: { source_generation: "replication-v1" },
        paged: true,
        replica: peer,
      },
    );
    fixtures.push(f);
    const local = (route, body) =>
      mesh_request(
        f.base + "/internal/mesh-sync" + route,
        body,
        internal_service_headers(),
      );
    const app = express(),
      token = "x".repeat(32);
    app.use(
      "/mesh-sync/peer",
      create_mesh_peer_router({
        local,
        peers: () => new Map(),
        replicationPeers: new Map([[peer, { token }]]),
      }),
    );
    const server = app.listen(0, "127.0.0.1");
    servers.push(server);
    await once(server, "listening");
    return {
      f,
      local,
      destination: {
        token,
        endpoint: "http://127.0.0.1:" + server.address().port,
      },
    };
  };
  const a = await make("A", "B", "shortcode"),
    b = await make("B", "A", "level");
  assert.equal((await a.f.request("generate", { code: "01" })).created, 1);
  assert.equal((await b.f.request("generate", { code: "112" })).created, 1);
  await assert.rejects(
    peer_mesh_request(
      { ...b.destination, token: "wrong" },
      "/replication/offer",
    ),
    (e) => e.status === 403,
  );
  await assert.rejects(
    peer_mesh_request(b.destination, "/replication/claim"),
    (e) => e.status === 403 || e.status === 404,
  );
  assert.equal(await replicate_batch("B", b.destination, a.local), 1);
  assert.equal(await replicate_batch("A", a.destination, b.local), 1);
  for (const [node, code] of [
    [a, "112"],
    [b, "01"],
  ]) {
    const s = await node.f.request("replica", { code });
    assert.equal(s.active, true);
    assert.ok(s.validated);
    assert.equal(s.record.status, "ready");
    assert.equal(s.queue.length, 1);
    assert.equal(s.queue[0].state, "delivered");
  }
  assert.equal(await replicate_batch("B", b.destination, a.local), 0);
  // Lose the destination file while its inventory and the sender's
  // successful receipt still exist. Both production jobs remain active.
  await b.f.request("loseReplica", { code: "01" });
  await a.f.request("expireCheck");
  assert.equal(await replicate_batch("B", b.destination, a.local), 0);
  const audit = await a.local("/replication/status", { peer: "B" });
  assert.equal(audit.stats.repairs, 1);
  assert.equal(audit.stats.pending, 1);
  assert.equal(await replicate_batch("B", b.destination, a.local), 1);
  const restored = await b.f.request("replica", { code: "01" });
  assert.equal(restored.validated, true);
  assert.equal(restored.active, true);
  assert.equal(restored.queue.length, 1);
  const status = await peer_mesh_request(b.destination, "/replication/status", {
    peer: "forged",
  });
  assert.equal(status.stats.stored, 1);
  assert.ok(status.stats.bytes > 0);
  await assert.rejects(
    peer_mesh_request(b.destination, "/replication/save", {
      peer: "A",
      settings: status.settings,
    }),
    (e) => [403, 404].includes(e.status),
  );
  const settings = { ...status.settings, enabled: false };
  const saved = await b.local("/replication/save", { peer: "A", settings });
  assert.equal(saved.settings.enabled, false);
  await assert.rejects(
    peer_mesh_request(b.destination, "/replication/offer", {}),
    (e) => e.status === 403,
  );
  await assert.rejects(
    b.local("/replication/save", { peer: "A", settings }),
    (e) => e.status === 409,
  );
});

test("an offline peer or invalid reply leaves every unacknowledged tile retryable", async () => {
  const records = ["01", "02"].map((short_code) => ({
    short_code,
    sha256: short_code.repeat(32),
  }));
  const finishes = [];
  const local = async (route, body) => {
    if (route === "/replication/claim")
      return { records, lease: "lease", identity: {} };
    if (route === "/replication/read")
      return { files: [{ record: records[1] }] };
    finishes.push(body.results.map((r) => r.status));
    return { count: body.results.length };
  };
  await assert.rejects(
    replicate_batch("B", {}, local, async () => {
      throw Error("offline");
    }),
    /offline/,
  );
  await assert.rejects(
    replicate_batch("B", {}, local, async () => ({ results: [] })),
    /invalid_mesh_response/,
  );
  const remote = async (dest, path, body) => ({
    results: (body.records ?? body.files.map((f) => f.record)).map((r) => ({
      code: r.short_code,
      sha256: r.sha256,
      status: body.files ? "stored" : "missing",
    })),
  });
  assert.equal(await replicate_batch("B", {}, local, remote), null);
  assert.deepEqual(finishes, [
    ["retry", "retry"],
    ["retry", "retry"],
    ["retry", "stored"],
  ]);
});

test("sharing controls require lab origin or admin, select a trusted peer and never send settings to the peer", async (t) => {
  const origin = "http://localhost:3106",
    server_url = "https://lab-b";
  const env = {
    FRACTO_UI_ORIGIN: origin,
    FRACTO_ADMIN_SYNC_LAB_BYPASS: "true",
    FRACTO_AUTH_MODE: "none",
    FRACTO_AUTH_REQUIRED: "false",
  };
  const app = express(),
    calls = [];
  const state = { settings: { enabled: false }, stats: { pending: 0 } };
  app.use(express.json());
  app.use(
    "/mesh-sharing",
    create_sync_authorizer({
      env,
      administrator: (_req, res) => res.sendStatus(401),
    }),
    create_mesh_sharing_router({
      peers: () => new Map([[server_url, { token: "secret" }]]),
      local: async (path, body) => {
        calls.push({ path, body });
        return state;
      },
      remote: async (peer, path, body) => {
        calls.push({ path, body });
        return state;
      },
    }),
  );
  const s = app.listen(0, "127.0.0.1");
  await once(s, "listening");
  t.after(() => s.close());
  const request = (action, from = origin, url = server_url) =>
    fetch("http://127.0.0.1:" + s.address().port + "/mesh-sharing/" + action, {
      method: "POST",
      headers: { origin: from, "content-type": "application/json" },
      body: JSON.stringify({
        server_url: url,
        settings: state.settings,
        peer: "forged",
      }),
    });
  assert.equal((await request("save", "https://other")).status, 403);
  env.FRACTO_ADMIN_SYNC_LAB_BYPASS = "false";
  assert.equal((await request("status")).status, 401);
  env.FRACTO_ADMIN_SYNC_LAB_BYPASS = "true";
  assert.equal(
    (await request("status", origin, "https://unknown")).status,
    400,
  );
  assert.equal((await request("save")).status, 200);
  assert.equal((await request("peer")).status, 200);
  assert.deepEqual(calls, [
    {
      path: "/replication/save",
      body: { peer: server_url, settings: state.settings },
    },
    { path: "/replication/status", body: {} },
  ]);
  state.limits = {batch:64,parallel:8};
  assert.equal((await (await request("status")).json()).operatorTuning,true);
});

test("shared lab token binds requests to the verified endpoint instead of the first peer", async (t) => {
  const token = "lab".repeat(16);
  const listen = async (app) => {
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => server.close());
    return { endpoint: "http://127.0.0.1:" + server.address().port, token };
  };
  const wrong = express(),
    sender = express(),
    receiver = express();
  const destination = await listen(receiver);
  const other = await listen(wrong);
  const source = await listen(sender);
  wrong.use(
    "/mesh-sync/peer",
    create_mesh_peer_router({ replicationPeers: new Map([["other", source]]) }),
  );
  sender.use(
    "/mesh-sync/peer",
    create_mesh_peer_router({
      replicationPeers: new Map([["receiver", destination]]),
    }),
  );
  const calls = [];
  receiver.use(
    "/mesh-sync/peer",
    create_mesh_peer_router({
      replicationPeers: new Map([
        ["wrong", other],
        ["sender", source],
      ]),
      local: async (path, body) => {
        calls.push(body.peer);
        return { ok: true };
      },
    }),
  );
  for (const action of ["status", "offer", "receive"]) {
    await peer_mesh_request(destination, "/replication/" + action, {
      peer: "wrong",
    });
  }
  assert.deepEqual(calls, ["sender", "sender", "sender"]);
  const response = await fetch(
    destination.endpoint + "/mesh-sync/peer/replication/status",
    {
      method: "POST",
      headers: {
        "x-fracto-sync-token": token,
        "x-fracto-replica-id": "a".repeat(36),
      },
    },
  );
  assert.equal(response.status, 403);
});

test("flight polls only its paired destination even with a shared lab token", () => {
  const peer = "http://partner",
    other = "http://outside";
  const env = {
    FRACTO_DATABASE_SYNC_PEERS: JSON.stringify(
      Object.fromEntries(
        [peer, other].map((endpoint) => [
          endpoint,
          { endpoint, token: "t".repeat(32) },
        ]),
      ),
    ),
    FRACTO_MESH_REPLICATION_PEERS: JSON.stringify([peer]),
  };
  assert.deepEqual([...deliveryPeers(env).keys()], [peer, other]);
  env.FRACTO_MESH_FLIGHT_MEMBER = "local";
  assert.deepEqual([...deliveryPeers(env).keys()], [peer]);
});

test("one peer can fill two sender slots and a late success never cancels failure backoff", async (t) => {
  let now = 0,
    tick;
  t.mock.method(globalThis, "setInterval", (fn) => {
    tick = fn;
    return { unref() {} };
  });
  t.mock.method(Date, "now", () => now);
  t.mock.method(console, "warn", () => {});
  const calls = [];
  const step = async (time) => {
    now = time;
    tick();
    await new Promise((r) => setImmediate(r));
  };
  start_replication(
    new Map([["peer", {}]]),
    (peer, destination, local, remote, more) =>
      new Promise((resolve, reject) => calls.push({ more, resolve, reject })),
    2,
  );
  await step(0);
  await step(50);
  assert.equal(calls.length, 1);
  calls[0].more();
  await step(100);
  calls[1].more();
  await step(150);
  assert.equal(calls.length, 2);
  calls[1].reject(Object.assign(Error("offline"), { retry: 5 }));
  await new Promise((r) => setImmediate(r));
  calls[0].resolve(16);
  await new Promise((r) => setImmediate(r));
  await step(5149);
  assert.equal(calls.length, 2);
  await step(5150);
  assert.equal(calls.length, 3);
  calls[2].resolve(0);
});

test("catch-up respects measured start intervals and doubles offline backoff until recovery", async (t) => {
  let now = 0, tick;
  t.mock.method(globalThis, "setInterval", (fn) => {
    tick = fn;
    return { unref() {} };
  });
  t.mock.method(Date, "now", () => now);
  t.mock.method(console, "warn", () => {});
  const calls = [];
  start_replication(new Map([["peer", {}]]), async (peer, destination, local, remote, more) => {
    calls.push(now);
    if (calls.length === 1) more(3000);
    if ([2, 3, 5].includes(calls.length))
      throw Object.assign(Error("offline"), { retry: 5 });
    return 16;
  }, 2);
  const step = async (time) => {
    now = time;
    tick();
    await new Promise((r) => setImmediate(r));
  };
  for (const n of [0, 50, 2999, 3000, 7999, 8000, 17999, 18000, 18050, 23049, 23050])
    await step(n);
  assert.deepEqual(calls, [0, 3000, 8000, 18000, 18050, 23050]);
});

function recordsForReplication(count) {
  return Array.from({ length: count }, (_, i) => ({
    short_code: i.toString(4).padStart(10, "0"),
    neighbor_mask: 16777215,
    window_sha256: "a".repeat(64),
    sha256: "b".repeat(64),
    bytes: 250000,
    status: "ready",
  }));
}
function mockOutcomes(records, status) {
  return {
    results: records.map(({ short_code: code, sha256 }) => ({
      code,
      sha256,
      status,
    })),
  };
}
test("operator sender announces backlog, splits old peer offers and sends two eight-file writes", async () => {
  const records = recordsForReplication(16);
  let signalled = 0,
    finished;
  const offers = [],
    writes = [];
  const local = async (path, body) => {
    if (path.endsWith("/claim"))
      return { identity: {}, records, more: true, lease: "a", parallel: 2, pace_ms: 4200 };
    if (path.endsWith("/read"))
      return { files: body.records.map((record) => ({ record })) };
    finished = body;
    return { count: body.results.length };
  };
  const remote = async (_, path, body) => {
    assert.equal(signalled, 1);
    if (path.endsWith("/offer")) {
      offers.push(body.records.length);
      if (body.records.length > 8)
        throw Object.assign(Error("legacy"), { status: 413 });
      return mockOutcomes(body.records, "missing");
    }
    writes.push(body.files.length);
    return mockOutcomes(
      body.files.map((f) => f.record),
      "stored",
    );
  };
  assert.equal(
    await replicate_batch("peer", {}, local, remote, (pace) => {
      assert.equal(pace, 4200);
      signalled++;
    }),
    16,
  );
  assert.deepEqual(offers, [16, 8, 8]);
  assert.deepEqual(writes, [8, 8]);
  assert.deepEqual(finished.results, mockOutcomes(records, "stored").results);
});

test("a 64-record v3 offer and check pass authenticated HTTP above 16 KiB", async (t) => {
  const token = "x".repeat(32);
  const app = express();
  const records = recordsForReplication(64);
  const identity = {
    profile: { version: 3 },
    flight: { release: "a".repeat(64), binding: "b".repeat(64) },
    source_generation: "s".repeat(32),
    namespace: "n".repeat(32),
    transfer_modes: ["batch-v1", "validated-peer-v3", "group-commit-v1"],
  };
  // Long indexed levels add up to 24 digits per record.
  for (const r of records) r.short_code = r.short_code.padStart(24, "0");
  assert.ok(Buffer.byteLength(JSON.stringify({ identity, records })) > 16384);
  let calls = 0;
  app.use(
    "/mesh-sync/peer",
    create_mesh_peer_router({
      peers: () => new Map(),
      replicationPeers: new Map([["peer", { token }]]),
      local: async (route, body) => {
        calls++;
        assert.equal(route, calls === 1 ? "/replication/check" : "/replication/offer");
        assert.equal(body.peer, "peer");
        assert.deepEqual(body.records, records);
        return mockOutcomes(records, "duplicate");
      },
    }),
  );
  const server = app.listen(0, "127.0.0.1");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  await once(server, "listening");
  const destination = {
    endpoint: "http://127.0.0.1:" + server.address().port,
    token,
  };
  const answer = await peer_mesh_request(destination, "/replication/check", {
    identity,
    records,
  });
  assert.equal(calls, 1);
  assert.equal(answer.results.length, 64);
  const offer = await peer_mesh_request(destination, "/replication/offer", {identity,records});
  assert.equal(offer.results.length,64);
  assert.equal(calls,2);
});

test("operator lanes ramp up on backlog and drain when the active budget falls", async (t) => {
  let tick;
  t.mock.method(globalThis, "setInterval", (fn) => {
    tick = fn;
    return { unref() {} };
  });
  const calls = [];
  start_replication(
    new Map([["peer", {}]]),
    (peer, dest, local, remote, more) =>
      new Promise((resolve) => calls.push({ resolve, more })),
    2,
  );
  tick();
  for (let i = 0; i < 8; i++) {
    assert.equal(calls.length, i + 1);
    calls[i].more(0, 8);
    tick();
  }
  assert.equal(calls.length, 8);
  const finish = async (i) => {
    calls[i].resolve(32);
    await new Promise((resolve) => setImmediate(resolve));
    tick();
  };
  await finish(0);
  assert.equal(calls.length, 9);
  calls[8].more(0, 1);
  for (let i = 1; i < 8; i++) await finish(i);
  assert.equal(calls.length, 9);
  await finish(8);
  assert.equal(calls.length, 10);
  calls[9].resolve(0);
});

test("tuned claims negotiate bounded writes and preserve successful chunks on failure", async () => {
  for (const size of [32, undefined]) {
    const records = recordsForReplication(64);
    const widths = [];
    let finished, lanes;
    const local = async (path, body) => {
      if (path.endsWith("/claim"))
        return {
          records,
          lease: "test",
          identity: {},
          more: true,
          binaryAvailable: true,
          lanes: 4,
          parallel: 4,
        };
      if (path.endsWith("/read"))
        return { files: records.map((record) => ({ record })) };
      finished = body.results;
      return { count: finished.length };
    };
    const remote = async (_, path, body) => {
      if (path.endsWith("/offer")) {
        if (!size && body.records.length > 16)
          throw Object.assign(Error("old peer"), { status: 413 });
        return {
          ...mockOutcomes(body.records, "missing"),
          binary: true,
          receiveLimit: size,
        };
      }
      widths.push(body.files.length);
      if (size && widths.length === 2) throw Error("offline");
      return mockOutcomes(
        body.files.map((file) => file.record),
        "stored",
      );
    };
    const send = replicate_batch("peer", {}, local, remote, (_, n) => {
      lanes = n;
    });
    if (size) await assert.rejects(send, /offline/);
    else assert.equal(await send, 64);
    assert.equal(lanes, 4);
    assert.deepEqual(widths, size ? [32, 32] : Array(8).fill(8));
    assert.equal(
      finished.filter((r) => r.status === "stored").length,
      size ? 32 : 64,
    );
  }
});

test("tuning uses the local mesh service and rejects off-origin administration", async (t) => {
  const app = express(),
    calls = [];
  app.use(
    express.json(),
    create_mesh_levels_router({
      coordinator: {
        env: { FRACTO_UI_ORIGIN: "http://localhost:3006" },
        local: async (path, body) => {
          calls.push([path, body]);
          return body;
        },
      },
    }),
  );
  const server = app.listen(0, "127.0.0.1");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  await once(server, "listening");
  const settings = { batch: 24, parallel: 3, revision: "flight" };
  const post = (origin) =>
    fetch("http://127.0.0.1:" + server.address().port + "/replication", {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify(settings),
    });
  assert.equal((await post("http://other.test")).status, 403);
  const response = await post("http://localhost:3006");
  assert.deepEqual(await response.json(), { settings });
  assert.deepEqual(calls, [["/replication/tune", settings]]);
});

test("old peer check limits split a page in order and a failed half retries the whole page", async () => {
  const records = recordsForReplication(64);
  for (const fail of [false, true]) {
    const sizes = [];
    let finished;
    const local = async (path, body) => {
      if (path.endsWith("/claim"))
        return { identity: {}, audit: { lease: "page", records } };
      assert.equal(path, "/replication/checked");
      finished = body;
    };
    const remote = async (_, path, body) => {
      sizes.push(body.records.length);
      if (body.records.length > 32)
        throw Object.assign(Error("too large"), { status: 413 });
      if (fail && sizes.length === 3) throw Error("offline");
      return mockOutcomes(body.records, "duplicate");
    };
    assert.equal(await replicate_batch("peer", {}, local, remote), 0);
    assert.deepEqual(sizes, [64, 32, 32]);
    assert.equal(finished.lease, "page");
    assert.deepEqual(
      finished.results,
      fail ? null : mockOutcomes(records, "duplicate").results,
    );
  }
});

test("an interrupted half batch acknowledges its successful sibling only", async () => {
  const records = recordsForReplication(16);
  let results;
  const local = async (path, body) => {
    if (path.endsWith("/claim"))
      return { identity: {}, records, lease: "pair", parallel: 2 };
    if (path.endsWith("/read"))
      return { files: records.map((record) => ({ record })) };
    results = body.results;
    return { count: results.length };
  };
  const remote = async (_, path, body) => {
    if (path.endsWith("/offer")) return mockOutcomes(records, "missing");
    if (body.files[0].record === records[0]) throw Error("timeout");
    return mockOutcomes(
      body.files.map((f) => f.record),
      "stored",
    );
  };
  await assert.rejects(replicate_batch("peer", {}, local, remote), /timeout/);
  assert.deepEqual(
    results.map((r) => r.status),
    [...Array(8).fill("retry"), ...Array(8).fill("stored")],
  );
});

test("only replication writes get extra time for concurrent file publication", async (t) => {
  const timeouts = [];
  t.mock.method(AbortSignal, "timeout", (ms) => {
    timeouts.push(ms);
    return new AbortController().signal;
  });
  for (const action of ["offer", "receive", "check", "finish"])
    await mesh_request(
      "http://localhost/replication/" + action,
      {},
      {},
      {
        fetcher: async () => Response.json({}),
      },
    );
  assert.deepEqual(timeouts, [30000, 90000, 30000, 30000]);
});


import { REPLICA_TYPE, encodeReplica, decodeReplica } from "@fracto/sdk/terrain/ReplicaFrames.js";

test("T4 negotiates binary only with two capable endpoints and transports opaque bytes", async () => {
  const data = Buffer.from([0,128,255,33]);
  const records = recordsForReplication(1).map(r=>({...r,bytes:data.length}));
  const files = [{record:records[0],data}];
  const url="http://localhost/internal/mesh-sync/replication/";
  for (const binary of [true,false]) {
    let sent=false;
    const local=async (path,body)=>{
      if(path.endsWith("/claim")) return {identity:{},lease:"l",records,binaryAvailable:true};
      if(path.endsWith("/read")){
        assert.equal(!!body.binary,binary);
        if (!binary) return {files:[{record:records[0],data:data.toString("base64")}]};
        return mesh_request(url+"read",body,{},{
          fetcher:async()=>new Response(encodeReplica({files}),{headers:{"content-type":REPLICA_TYPE}})
        });
      }
      assert.equal(body.results[0].status,"stored");
      assert.ok(body.timings.replica_offer_ms >= 0);
      assert.ok(body.timings.replica_batch_ms >= body.timings.replica_transfer_ms);
      return {count:1};
    };
    const remote=async (_,path,body)=>{
      if(path.endsWith("/offer"))return {...mockOutcomes(records,"missing"),binary};
      return mesh_request(url+"receive",body,{},{
        fetcher:async (_,req)=>{
          assert.equal(req.headers["content-type"],binary?REPLICA_TYPE:"application/json");
          const packet=binary?decodeReplica(req.body):JSON.parse(req.body);
          assert.deepEqual(packet.files[0].data,binary?data:data.toString("base64"));
          sent=true;
          return Response.json(mockOutcomes(records,"stored"));
        }
      });
    };
    assert.equal(await replicate_batch("peer",{},local,remote),1);
    assert.equal(sent,true);
  }
});


test("T4 authenticated peer router forwards binary frames without JSON conversion", async t => {
  const token = "x".repeat(32);
  const data = Buffer.from([0,128,255,33]);
  const record = {...recordsForReplication(1)[0], bytes:data.length};
  const app = express();
  app.use("/mesh-sync/peer",create_mesh_peer_router({
    peers: () => new Map(),
    replicationPeers: new Map([["peer",{token}]]),
    local: async (route,body) => {
      assert.equal(route,"/replication/receive");
      assert.equal(body.peer,"peer");
      assert.deepEqual(body.files,[{record,data}]);
      return mockOutcomes([record],"stored");
    },
  }));
  const server = app.listen(0,"127.0.0.1");
  t.after(()=>{server.closeAllConnections(); server.close();});
  await once(server,"listening");
  const result = await peer_mesh_request({
    endpoint:"http://127.0.0.1:"+server.address().port,token
  },"/replication/receive",{identity:{},files:[{record,data}]});
  assert.equal(result.results[0].status,"stored");
});

test("operator retries isolate a rejected level, bad file and unreadable source without stalling backlog", async () => {
  const records = recordsForReplication(6);
  records[1].short_code += "111";
  let results;
  const local = async (path, body) => {
    if (path.endsWith("/claim"))
      return {records,identity:{},lease:"l",binaryAvailable:true,more:true,parallel:2};
    if (path.endsWith("/read"))
      return {files:body.records.filter(r=>r!==records[2]).map(record=>({record}))};
    results = body.results;
    return {count:results.length};
  };
  const remote = async (_,path,body) => {
    if (path.endsWith("/offer")) {
      if (body.records.includes(records[1]))
        throw Object.assign(Error("rejected level"),{status:409,code:"mesh_flight_mismatch"});
      return mockOutcomes(body.records,"missing");
    }
    if (body.files.some(f=>f.record===records[4]))
      throw Object.assign(Error("checksum"),{status:422,code:"mesh_checksum_mismatch"});
    return mockOutcomes(body.files.map(f=>f.record),"stored");
  };
  await replicate_batch("peer",{},local,remote);
  assert.deepEqual(results.map(r=>r.issue ?? r.status),[
    "stored","mesh_flight_mismatch","mesh_replica_read","stored","mesh_checksum_mismatch","stored",
  ]);
  let attempts=0;
  await assert.rejects(replicate_batch("peer",{},local,async()=>{
    attempts++;
    throw Object.assign(Error("offline"),{code:"mesh_connection_failed",status:503});
  }),/offline/);
  assert.equal(attempts,1);
  assert(results.every(r=>r.status==="retry" && r.issue==="mesh_connection_failed"));
});
