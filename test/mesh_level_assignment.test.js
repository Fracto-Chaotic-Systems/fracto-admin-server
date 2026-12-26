import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import express from "express";
import { launch_service_fixture } from "@fracto/sdk/testing/ServiceFixture.js";
import { create_sync_authorizer } from "../handlers/sync_authorization.js";
import {
  MeshLevelCoordinator,
  create_mesh_levels_router,
} from "../handlers/mesh_levels.js";
import {
  create_mesh_peer_router,
  peer_mesh_request,
} from "../handlers/mesh_sync.js";

async function group(t, divisions = {}, ids = ["A", "B", "C"]) {
  const fixture = await launch_service_fixture(
    new URL(
      "../../fracto-tiles-server/test/mesh_levels_fixture.mjs",
      import.meta.url,
    ),
    {},
    t,
  );
  for (const [id, division] of Object.entries(divisions))
    await fixture.request("seed", { id, division });
  const nodes = {},
    token = "shared-lab-token-".repeat(3);
  for (const id of ids) {
    const app = express(),
      map = new Map(),
      origin = `https://ui-${id.toLowerCase()}.example`;
    const env = {
      FRACTO_ADMIN_SYNC_LAB_BYPASS: "true",
      FRACTO_AUTH_MODE: "none",
      FRACTO_AUTH_REQUIRED: "false",
      FRACTO_UI_ORIGIN: origin,
    };
    const control = {
      offline: false,
      unreachable: new Set(),
      dropCommit: false,
      dropDecision: false,
      busy: false,
    };
    const local = async (_, body) => {
      const result = await fixture.request("apply", {
        id,
        body,
        busy: control.busy,
      });
      if (body.action === "commit" && control.dropCommit) {
        control.dropCommit = false;
        throw Error("lost commit reply");
      }
      return result;
    };
    const remote = async (destination, path, body) => {
      if (control.outage) throw control.outage;
      if (control.offline || control.unreachable.has(destination.endpoint))
        throw Error("unreachable");
      if (path === "/level-policy/decision" && control.dropDecision)
        throw Error("lost decision");
      return peer_mesh_request(destination, path, body);
    };
    const coordinator = new MeshLevelCoordinator({
      local,
      remote,
      peers: () => map,
      env,
    });
    app.use(
      "/mesh-sync/peer",
      create_mesh_peer_router({
        local,
        peers: () => map,
        replicationPeers: map,
        levels: coordinator,
      }),
    );
    app.use(express.json({ limit: "64kb" }));
    app.use(
      "/mesh-levels",
      create_sync_authorizer({
        env,
        administrator: (_, res) => res.sendStatus(401),
      }),
      create_mesh_levels_router({ coordinator }),
    );
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => {
      server.closeAllConnections();
      server.close();
    });
    const endpoint = `http://127.0.0.1:${server.address().port}`;
    const request = async (path, body = {}, source = origin) =>
      fetch(endpoint + path, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(source && { origin: source }),
        },
        body: JSON.stringify(body),
      });
    const read = () => fixture.request("read", { id });
    const save = async (levels, extra = {}) => {
      const state = await read();
      return request("/mesh-levels/save", {
        levels,
        expected_revision: state.revision,
        membership_revision: state.membership_revision,
        request_id: randomUUID(),
        ...extra,
      });
    };
    nodes[id] = {
      id,
      map,
      endpoint,
      origin,
      env,
      control,
      coordinator,
      request,
      read,
      save,
      local,
    };
  }
  for (const node of Object.values(nodes))
    for (const other of Object.values(nodes))
      if (node !== other)
        node.map.set(`https://ui-${other.id.toLowerCase()}.example`, {
          endpoint: other.endpoint,
          token: token + [node.id, other.id].sort().join(""),
        });
  for (const node of Object.values(nodes)) await node.coordinator.discover();
  return { ...nodes, fixture, token };
}

const committed = async (response) => {
  const data = await response.json();
  assert.equal(response.status, 200, JSON.stringify(data));
  assert.equal(data.operation.phase, "committed");
  return data;
};

async function operatorPair(t) {
  const pair = await group(t, {}, ["A", "B"]);
  const { A, B, fixture } = pair;
  await committed(await A.save([3, 4, 5, 6, 7]));
  await committed(await B.save([]));
  const run = randomUUID();
  for (const node of [A, B]) {
    await fixture.request("flight", { id: node.id, run, enabled: node === A });
    node.prepare = async (level, offset = 0) =>
      node.request("/mesh-levels/prepare", {
        level,
        offset,
        expected_revision: (await node.read()).revision,
      });
  }
  return pair;
}

async function localPage(node, level) {
  return node.request("/mesh-levels/prepare", {
    level,
    offset: 0,
    local: true,
    expected_revision: (await node.read()).revision,
  });
}

test("operator adds new levels while busy with an older peer and publishes after restart", async (t) => {
  const { A, B, fixture } = await operatorPair(t);
  A.control.outage = Object.assign(Error("old peer"), {
    code: "mesh_policy_upgrade_required",
    status: 404,
  });
  await A.coordinator.tick();
  assert.deepEqual((await A.read()).effective_levels, [3, 4, 5, 6, 7]);
  A.control.busy = true;
  for (const n of [0, 8, 9]) assert.equal((await localPage(A, n)).status, 200);
  const levels = [3, 4, 5, 6, 7, 8, 9];
  const saved = await committed(await A.save(levels, { local: true }));
  assert.deepEqual(saved.local.effective_levels, levels);
  assert.equal(saved.operation.delivered, false);
  assert.equal((await A.save([...levels, 10], { local: true })).status, 409);
  assert.equal((await A.save([8], { local: true })).status, 409);
  assert.equal((await B.read()).operator_v3.counts[8], undefined);
  A.control.busy = false;
  await fixture.request("reopen", { id: "A" });
  await A.coordinator.tick();
  assert.deepEqual((await A.read()).effective_levels, levels);
  A.control.outage = null;
  A.control.dropDecision = true;
  await A.coordinator.tick();
  assert.equal((await B.read()).operator_v3.counts[8], 1);
  A.control.dropDecision = false;
  await A.coordinator.tick();
  for (const n of [8, 9])
    assert(
      await fixture.request("claim", {
        id: "B",
        level: n,
        owner: saved.local.id,
      }),
    );
  assert.equal(
    (
      await A.local("", {
        action: "operation",
        id: saved.operation.operation.id,
      })
    ).operation.delivered,
    true,
  );
});

test("the receiver can enable itself and assign a new level without contacting the owner", async (t) => {
  const { A, B, fixture } = await operatorPair(t);
  let attempts = 0;
  const network = B.coordinator.remote;
  B.coordinator.remote = async () => {
    attempts++;
    throw Error("offline");
  };
  for (const n of [0, 10]) assert.equal((await localPage(B, n)).status, 200);
  const saved = await committed(await B.save([10], { local: true }));
  assert.deepEqual(saved.local.effective_levels, [10]);
  assert.equal(attempts, 0);
  B.coordinator.remote = network;
  await B.coordinator.tick();
  assert(
    await fixture.request("claim", {
      id: "A",
      level: 10,
      owner: saved.local.id,
    }),
  );
  assert.deepEqual((await A.read()).levels, [3, 4, 5, 6, 7]);
});

test("local operator combines a known takeover and fresh coverage while the peer is offline", async (t) => {
  const { A, B, fixture } = await operatorPair(t);
  await A.prepare(0);
  await B.prepare(8);
  await committed(await B.save([8]));
  A.control.offline = true;
  await localPage(A, 9);
  const levels = [3, 4, 5, 6, 7, 8, 9];
  const saved = await committed(await A.save(levels, { local: true }));
  assert.deepEqual(saved.local.effective_levels, levels);
  A.control.offline = false;
  await B.coordinator.tick();
  await A.coordinator.tick();
  assert.deepEqual((await B.read()).effective_levels, []);
  for (const level of [8, 9])
    assert(
      await fixture.request("claim", { id: "B", level, owner: saved.local.id }),
    );
});

test("admin save enables a paused receiver and prepares level 8 before assigning it", async (t) => {
  const { A, B } = await operatorPair(t);
  assert.equal((await B.read()).operator_v3.enabled, false);
  assert.equal((await A.prepare(0)).status, 200);
  assert.equal((await B.read()).operator_v3.enabled, true);
  assert.deepEqual(await (await A.prepare(8)).json(), { scanned: 1, count: 1 });
  const desired = [3, 4, 5, 6, 7, 8];
  await committed(await A.save(desired));
  assert.deepEqual((await A.read()).effective_levels, desired);
  assert.deepEqual((await B.read()).levels, []);
  const a = (await A.read()).operator_v3,
    b = (await B.read()).operator_v3;
  assert.equal(a.digests[8], b.digests[8]);
  assert.equal((await B.prepare(8)).status, 409);
  assert.equal(
    (await A.request("/mesh-levels/prepare", { level: 0 }, B.origin)).status,
    403,
  );
});

test("operator takeover persists, releases just the displaced level and restores replication authority", async (t) => {
  const { A, B, fixture } = await operatorPair(t);
  assert.equal((await A.prepare(0)).status, 200);
  assert.equal((await B.prepare(8)).status, 200);
  assert.equal((await B.prepare(9)).status, 200);
  await committed(await B.save([8, 9]));
  const levels = [3, 4, 5, 6, 7, 8];
  assert.equal((await A.save(levels)).status, 409);
  A.control.outage = Object.assign(Error("offline"), {
    code: "mesh_connection_failed",
    status: 502,
  });
  assert.equal((await A.prepare(0)).status, 200);
  assert.equal((await A.prepare(8)).status, 200);
  assert.notEqual((await A.prepare(10)).status, 200);
  const saved = await committed(await A.save(levels));
  assert.deepEqual(saved.local.effective_levels, levels);
  assert.deepEqual((await B.read()).levels, [8, 9]);
  assert.equal(
    (await (await A.save([3, 4, 5, 6, 7])).json()).error,
    "mesh_takeover_pending",
  );
  await fixture.request("reopen", { id: "A" });
  await A.coordinator.tick();
  assert.deepEqual((await A.read()).effective_levels, levels);
  A.control.outage = null;
  await fixture.request("reopen", { id: "B" });
  await A.coordinator.tick();
  await B.coordinator.tick();
  await A.coordinator.tick();
  assert.deepEqual((await B.read()).effective_levels, [9]);
  assert.deepEqual((await A.read()).effective_levels, levels);
  for (const id of ["A", "B"])
    assert(await fixture.request("claim", { id, level: 8, owner: saved.local.id }));
  assert.equal((await B.prepare(8)).status, 409);
  await committed(await A.save([3, 4, 5, 6, 7]));
  await committed(await B.save([8, 9]));
  await B.coordinator.tick();
  assert.deepEqual((await B.read()).effective_levels, [8, 9]);
});

test("takeover rejects reachable errors and unclaimed coverage", async (t) => {
  const { A, B } = await operatorPair(t);
  await A.prepare(0);
  await B.prepare(8);
  await B.prepare(9);
  await committed(await B.save([8]));
  const base = [3, 4, 5, 6, 7];
  A.control.outage = Object.assign(Error("denied"), {
    code: "sync_peer_unauthorized",
    status: 403,
  });
  assert.notEqual((await A.prepare(0)).status, 200);
  assert.notEqual((await A.save([...base, 8])).status, 200);
  A.control.outage = Object.assign(Error("malformed"), {
    code: "mesh_invalid_response",
    status: 502,
  });
  assert.notEqual((await A.save([...base, 8])).status, 200);
  A.control.outage = Object.assign(Error("offline"), {
    code: "mesh_request_timeout",
    status: 504,
  });
  assert.notEqual((await A.save([...base, 8, 9])).status, 200);
  assert.deepEqual((await A.read()).levels, base);
  assert.deepEqual((await B.read()).levels, [8]);
});

test("three servers persist independent levels, reject overlaps and require a local release", async (t) => {
  const { A, B, C, fixture } = await group(t);
  await committed(await A.save([12]));
  await committed(await B.save([13]));
  await committed(await C.save([14]));
  assert.equal((await B.save([12])).status, 409);
  assert.deepEqual((await A.read()).levels, [12]);
  await committed(await A.save([]));
  await committed(await B.save([12, 13]));
  const before = await B.read();
  const after = await fixture.request("epoch", { id: "B" });
  assert.equal(after.id, before.id);
  assert.deepEqual(after.levels, [12, 13]);
  assert.deepEqual(after.effective_levels, []);
  await B.coordinator.tick();
  assert.deepEqual((await B.read()).effective_levels, [12, 13]);
});

test("simultaneous claims and local tab revisions cannot create overlapping ownership", async (t) => {
  const { A, B, C } = await group(t);
  const attempts = await Promise.all([
    A.save([12]),
    B.save([12]),
    C.save([12]),
  ]);
  assert.ok(attempts.filter((response) => response.status === 200).length <= 1);
  const states = await Promise.all([A.read(), B.read(), C.read()]);
  assert.ok(states.filter((state) => state.levels.includes(12)).length <= 1);
  const state = await A.read();
  const results = await Promise.all([
    A.save([20], { expected_revision: state.revision }),
    A.save([21], { expected_revision: state.revision }),
  ]);
  assert.equal(results.filter((response) => response.status === 200).length, 1);
  assert.equal(results.filter((response) => response.status === 409).length, 1);
});

test("local-only browser access rejects foreign origins, paired payloads and peer setting writes", async (t) => {
  const { A, B, C, token } = await group(t);
  for (const origin of [null, B.origin, "null", "https://untrusted.example"])
    assert.equal(
      (await A.request("/mesh-levels/save", {}, origin)).status,
      403,
    );
  assert.equal(
    (
      await A.request("/mesh-levels/save", {
        server_url: B.origin,
        local: [12],
        remote: [13],
      })
    ).status,
    400,
  );
  assert.equal(
    (await A.request("/mesh-levels/status", { server_url: B.origin })).status,
    400,
  );
  const old = await fetch(A.endpoint + "/mesh-sync/peer/levels", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-fracto-sync-token": token + "AB",
    },
    body: JSON.stringify({ action: "prepare", levels: [12] }),
  });
  assert.equal(old.status, 409);
  // A caller sharing the lab token cannot impersonate another configured endpoint.
  const forged = await fetch(
    A.endpoint + "/mesh-sync/peer/level-policy/reserve",
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-fracto-sync-token": token + "AB",
      },
      body: JSON.stringify({
        operation: {
          id: randomUUID(),
          requester: (await C.read()).id,
          sequence: 1,
          membership_revision: (await A.read()).membership_revision,
          levels: [12],
          additions: [12],
        },
      }),
    },
  );
  assert.equal(forged.status, 403);
  A.env.FRACTO_AUTH_REQUIRED = "true";
  assert.equal((await A.request("/mesh-levels/status")).status, 401);
});

test("offline peers block additions but allow local pause, and queued release recovers", async (t) => {
  const { A, B } = await group(t);
  await committed(await A.save([12]));
  A.control.offline = true;
  assert.equal((await A.save([12, 13])).status, 503);
  await committed(await A.save([]));
  assert.deepEqual((await A.read()).levels, []);
  assert.ok([409, 503].includes((await B.save([12])).status));
  A.control.offline = false;
  await A.coordinator.tick();
  await committed(await B.save([12]));
});

test("lost local commit reply and lost decision notifications recover without releasing ownership", async (t) => {
  const { A, B, fixture } = await group(t);
  A.control.dropCommit = true;
  A.control.dropDecision = true;
  const result = await committed(await A.save([12]));
  assert.equal(result.operation.phase, "committed");
  assert.equal((await B.save([12])).status, 409);
  await fixture.request("reopen", { id: "A" });
  A.control.dropDecision = false;
  await A.coordinator.tick();
  assert.deepEqual((await A.read()).effective_levels, [12]);
  const lookup = await A.local("/levels", {
    action: "operation",
    id: result.operation.operation.id,
  });
  assert.equal(lookup.operation.delivered, true);
});

test("migration imports committed local levels, pauses unrestricted/pending records and keeps backups", async (t) => {
  const legacy = {
    revision: "old",
    partner: "old-peer",
    pending: false,
    levels: [12],
  };
  const { A, B, C } = await group(t, {
    A: legacy,
    B: { ...legacy, levels: null },
    C: { ...legacy, levels: [13], pending: true },
  });
  assert.deepEqual((await A.read()).effective_levels, []);
  await A.coordinator.tick();
  await B.coordinator.tick();
  await C.coordinator.tick();
  assert.deepEqual((await A.read()).effective_levels, [12]);
  assert.deepEqual((await B.read()).levels, []);
  assert.deepEqual((await C.read()).levels, []);
  await committed(await A.save([14]));
  assert.equal((await A.read()).migration, "complete");
});

test("conflicting legacy candidates stay held and can be resolved only by local edits", async (t) => {
  const legacy = {
    revision: "old",
    partner: "old-peer",
    pending: false,
    levels: [12],
  };
  const { A, B } = await group(t, { A: legacy, B: legacy });
  await assert.rejects(A.coordinator.tick(), /overlapping_mesh_levels/);
  assert.deepEqual((await A.read()).effective_levels, []);
  assert.deepEqual((await B.read()).effective_levels, []);
  await committed(await B.save([]));
  await A.coordinator.tick();
  assert.deepEqual((await A.read()).effective_levels, [12]);
});

test("membership changes cannot silently omit an offline member", async (t) => {
  const { A } = await group(t);
  await committed(await A.save([12]));
  A.map.delete([...A.map.keys()][0]);
  await A.coordinator.tick();
  assert.equal((await A.read()).hold, "mesh_membership_changed");
  assert.equal((await A.save([13])).status, 503);
  await committed(await A.save([]));
});

test("shared lab credentials authenticate mixed identity endpoint versions and reject impersonation", async (t) => {
  const fixtures = [];
  for (let index = 0; index < 3; index++)
    fixtures.push(
      await launch_service_fixture(
        new URL("./mesh_level_peer_fixture.mjs", import.meta.url),
        { legacy_identity: index === 0 },
        t,
      ),
    );
  for (const fixture of fixtures)
    await fixture.request("configure", {
      peers: fixtures
        .filter((other) => other !== fixture)
        .map((other) => [
          other.base,
          { endpoint: other.base, token: "shared-fixture-token-".repeat(3) },
        ]),
    });
  for (const fixture of fixtures) await fixture.request("discover");
  const [A, B, C] = fixtures;
  const state = await A.request("read");
  const saved = await A.request("save", {
    levels: [12],
    expected_revision: state.revision,
    membership_revision: state.membership_revision,
    request_id: randomUUID(),
  });
  assert.equal(saved.operation.phase, "committed");
  const b = await B.request("read");
  await assert.rejects(
    C.request("send", {
      url: A.base,
      operation: {
        requester: b.id,
        sequence: 1,
        id: randomUUID(),
        levels: [13],
        additions: [13],
        membership_revision: b.membership_revision,
      },
    }),
    /sync_peer_unauthorized/,
  );
  await assert.rejects(
    B.request("save", {
      levels: [12],
      expected_revision: b.revision,
      membership_revision: b.membership_revision,
      request_id: randomUUID(),
    }),
    /overlapping_mesh_levels/,
  );
});

test("invalid levels, stale revisions and active local work reject settings changes", async (t) => {
  const { A } = await group(t);
  for (const levels of [[12, 12], [1], [35], [12.5], ["12"], null]) {
    const state = await A.read();
    const response = await A.request("/mesh-levels/save", {
      levels,
      expected_revision: state.revision,
      membership_revision: state.membership_revision,
      request_id: randomUUID(),
    });
    assert.equal(response.status, 400);
  }
  A.control.busy = true;
  assert.equal((await A.save([12])).status, 409);
  A.control.busy = false;
  await committed(await A.save([12]));
  assert.equal(
    (await A.save([13], { expected_revision: "stale" })).status,
    409,
  );
});

test("restart recovers a preparing operation and an unacknowledged participant grant", async (t) => {
  const { A, B, fixture } = await group(t);
  const state = await A.read();
  const { operation: record } = await A.local("/levels", {
    action: "begin",
    levels: [12],
    expected_revision: state.revision,
    membership_revision: state.membership_revision,
    request_id: randomUUID(),
  });
  const destination = A.map.get(B.origin);
  await peer_mesh_request(destination, "/level-policy/reserve", {
    operation: record.operation,
  });
  await fixture.request("reopen", { id: "A" });
  await fixture.request("reopen", { id: "B" });
  await A.coordinator.tick();
  assert.deepEqual((await A.read()).effective_levels, [12]);
  assert.equal((await B.save([12])).status, 409);
});

test("local status remains available when every outgoing peer connection fails", async (t) => {
  const { A } = await group(t);
  A.control.offline = true;
  await A.coordinator.tick();
  A.coordinator.remote = async () => {
    throw Error("status must use cached peer observations");
  };
  const response = await A.request("/mesh-levels/status");
  assert.equal(response.status, 200);
  const status = await response.json();
  assert.equal(status.local.protocol, 1);
  assert.equal(status.members.length, 2);
  assert.equal(
    status.members.every((member) => member.reachable === false),
    true,
  );
  assert.equal(status.issue.code, "mesh_peer_unavailable");
});

test("legacy peers accepting active credentials report an upgrade requirement, including unrestricted levels", async (t) => {
  const { A, B } = await group(t);
  await committed(await A.save([11]));
  const remote = A.coordinator.remote,
    oldId = (await B.read()).id;
  const legacyCalls = [];
  A.coordinator.remote = async (destination, path, body) => {
    if (destination.endpoint !== B.endpoint)
      return remote(destination, path, body);
    if (path === "/level-policy/status")
      throw Object.assign(Error("origin"), {
        code: "mesh_peer_origin_rejected",
        status: 403,
      });
    legacyCalls.push({ path, body });
    assert.equal(path, "/levels");
    assert.deepEqual(body, { action: "status" });
    return { id: oldId, levels: null, pending: false, busy: false };
  };
  await A.coordinator.tick();
  const view = await A.coordinator.view();
  assert.equal(view.issue.code, "mesh_policy_upgrade_required");
  assert.equal(
    view.members.find((member) => member.url === B.origin).levels,
    null,
  );
  assert.deepEqual((await A.read()).effective_levels, []);
  assert.deepEqual((await A.read()).levels, [11]);
  assert.equal(legacyCalls.length, 1);
});

test("selected canonical mesh peers authenticate when the broader address book has aliases", async (t) => {
  const { A, B, C } = await group(t);
  const entries = [...A.map],
    alias = "https://old-b-alias.example";
  A.map.clear();
  A.map.set(alias, entries.find(([url]) => url === B.origin)[1]);
  for (const [url, destination] of entries) A.map.set(url, destination);
  A.coordinator.peers = () =>
    new Map([B.origin, C.origin].map((url) => [url, A.map.get(url)]));
  await committed(await B.save([12]));
  assert.equal(A.map.has(alias), true);
  assert.deepEqual((await B.read()).levels, [12]);
  assert.equal((await A.coordinator.snapshot()).peer_count, 2);
});

test("committed levels continue and recover from disk with one or all peers offline; additions remain blocked", async (t) => {
  const { A, B, C, fixture } = await group(t);
  await committed(await A.save([11]));
  await committed(await B.save([12]));
  await committed(await C.save([13]));
  A.control.unreachable.add(C.endpoint);
  await A.coordinator.tick();
  assert.deepEqual((await A.read()).effective_levels, [11]);
  await fixture.request("reopen", { id: "A" });
  assert.deepEqual((await A.read()).effective_levels, []);
  await A.coordinator.tick();
  assert.deepEqual((await A.read()).effective_levels, [11]);
  assert.equal((await A.save([11, 13])).status, 503);
  assert.equal((await A.save([11, 14])).status, 503);
  A.control.offline = true;
  await fixture.request("reopen", { id: "A" });
  await A.coordinator.tick();
  assert.deepEqual((await A.read()).effective_levels, [11]);
  assert.deepEqual((await B.read()).effective_levels, [12]);
  assert.deepEqual((await C.read()).effective_levels, [13]);
  A.control.offline = false;
  A.control.unreachable.clear();
  const remote = A.coordinator.remote;
  A.coordinator.remote = async () => {
    throw Object.assign(Error("gateway unavailable"), {
      code: "mesh_invalid_response",
      status: 502,
    });
  };
  await fixture.request("reopen", { id: "A" });
  await A.coordinator.tick();
  assert.deepEqual((await A.read()).effective_levels, [11]);
  for (const [code, status] of [
    ["mesh_invalid_response", 500],
    ["sync_peer_unauthorized", 403],
  ]) {
    A.coordinator.remote = async () => {
      throw Object.assign(Error("not an outage"), { code, status });
    };
    await fixture.request("reopen", { id: "A" });
    await A.coordinator.tick();
    assert.deepEqual((await A.read()).effective_levels, []);
  }
  A.coordinator.remote = remote;
  await A.coordinator.tick();
  assert.equal((await A.request("/mesh-levels/status")).status, 200);
  assert.equal(A.coordinator.issue, null);
});

test("offline recovery cannot initialize a new server or accept a changed local peer map", async (t) => {
  const { A, B, fixture } = await group(t);
  A.control.offline = true;
  await fixture.request("reopen", { id: "A" });
  await A.coordinator.tick();
  assert.deepEqual((await A.read()).effective_levels, []);
  assert.equal((await A.read()).migration, "new");
  A.control.offline = false;
  await committed(await A.save([11]));
  A.control.offline = true;
  const entry = [...A.map][0];
  A.map.delete(entry[0]);
  await fixture.request("reopen", { id: "A" });
  await A.coordinator.tick();
  assert.deepEqual((await A.read()).effective_levels, []);
  A.map.set(...entry);
  await A.coordinator.tick();
  assert.deepEqual((await A.read()).effective_levels, [11]);
  assert.deepEqual((await B.read()).levels, []);
});

test("a reachable overlap is held even with another peer offline, and the hold survives restart", async (t) => {
  const { A, B, C, fixture } = await group(t);
  await committed(await A.save([11]));
  await committed(await B.save([12]));
  A.control.unreachable.add(C.endpoint);
  const remote = A.coordinator.remote;
  A.coordinator.remote = async (destination, path, body) => {
    if (path.endsWith("/witness"))
      throw Object.assign(Error("callback unavailable"), {
        code: "mesh_request_timeout",
        status: 504,
      });
    return remote(destination, path, body);
  };
  B.coordinator.local = async (path, body) => {
    const state = await B.local(path, body);
    return body.action === "status" ? { ...state, levels: [11] } : state;
  };
  await A.coordinator.tick();
  assert.equal((await A.read()).hold, "overlapping_mesh_levels");
  assert.deepEqual((await A.read()).effective_levels, []);
  A.control.offline = true;
  await fixture.request("reopen", { id: "A" });
  await A.coordinator.tick();
  assert.equal((await A.read()).hold, "overlapping_mesh_levels");
  assert.deepEqual((await A.read()).effective_levels, []);
  B.coordinator.local = B.local;
  A.coordinator.remote = remote;
  A.control.offline = false;
  A.control.unreachable.clear();
  await A.coordinator.tick();
  assert.deepEqual((await A.read()).effective_levels, [11]);
});
