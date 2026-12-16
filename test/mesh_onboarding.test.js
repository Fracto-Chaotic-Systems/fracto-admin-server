import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import express from "express";
import { launch_service_fixture } from "@fracto/sdk/testing/ServiceFixture.js";
import {
  MeshLevelCoordinator,
  create_mesh_levels_router,
} from "../handlers/mesh_levels.js";
import {
  create_mesh_peer_router,
  peer_mesh_request,
} from "../handlers/mesh_sync.js";
import { create_sync_authorizer } from "../handlers/sync_authorization.js";

async function lab(t) {
  const fixture = await launch_service_fixture(
    new URL(
      "../../fracto-tiles-server/test/mesh_levels_fixture.mjs",
      import.meta.url,
    ),
    {},
    t,
  );
  const nodes = {};
  for (const name of ["A", "B", "C", "D", "E"]) {
    const map = new Map(),
      app = express(),
      origin = `https://ui-${name.toLowerCase()}.example`;
    const env = {
      FRACTO_UI_ORIGIN: origin,
      FRACTO_AUTH_MODE: "none",
      FRACTO_AUTH_REQUIRED: "false",
      FRACTO_ADMIN_SYNC_LAB_BYPASS: "true",
    };
    const control = { failPrepare: false, dropCommit: false, dropApply: false };
    const local = async (_, body) => {
      const result = await fixture.request("apply", { id: name, body });
      if (
        body.action === "membership-decide" &&
        body.phase === "committed" &&
        control.dropCommit
      ) {
        control.dropCommit = false;
        throw Error("lost decision reply");
      }
      if (
        body.action === "membership-apply" &&
        body.phase === "committed" &&
        control.dropApply
      ) {
        control.dropApply = false;
        throw Error("lost apply reply");
      }
      return result;
    };
    const remote = (destination, path, body) => {
      if (control.failPrepare && path.endsWith("/membership/prepare"))
        throw Error("offline");
      return peer_mesh_request(destination, path, body);
    };
    const coordinator = new MeshLevelCoordinator({
      local,
      remote,
      peers: () => {
        if (control.invalidBootstrap) throw Error("obsolete bootstrap");
        return map;
      },
      env,
    });
    const router = create_mesh_peer_router({
      local,
      peers: () => map,
      replicationPeers: map,
      levels: coordinator,
    });
    app.use("/mesh-sync/peer", router);
    app.use("/api/admin/mesh-sync/peer", router);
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
    const url = `http://127.0.0.1:${server.address().port}`,
      endpoint = url + "/api/admin";
    const read = () => fixture.request("read", { id: name });
    const post = async (path, body = {}, from = origin) => {
      const r = await fetch(url + "/mesh-levels/" + path, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(from && { origin: from }),
        },
        body: JSON.stringify(body),
        signal: t.signal,
      });
      return { status: r.status, value: await r.json() };
    };
    const save = async (levels) => {
      const s = await read();
      return post("save", {
        levels,
        expected_revision: s.revision,
        membership_revision: s.membership_revision,
        request_id: randomUUID(),
      });
    };
    nodes[name] = {
      name,
      map,
      env,
      control,
      coordinator,
      url,
      endpoint,
      read,
      post,
      save,
    };
  }
  for (const node of [nodes.A, nodes.B, nodes.C])
    for (const other of [nodes.A, nodes.B, nodes.C])
      if (node !== other)
        node.map.set(other.url, {
          endpoint: other.endpoint,
          token: (
            "shared-pair-" + [node.name, other.name].sort().join("")
          ).repeat(4),
        });
  for (const node of Object.values(nodes)) await node.coordinator.tick();
  const assignedA = await nodes.A.save([11]);
  assert.equal(assignedA.status, 200, JSON.stringify(assignedA.value));
  const assignedB = await nodes.B.save([12]);
  assert.equal(assignedB.status, 200, JSON.stringify(assignedB.value));
  return { ...nodes, fixture };
}
async function requestJoin(A, D) {
  const invitation = await A.post("membership/invite", { url: A.url });
  assert.equal(invitation.status, 200, JSON.stringify(invitation.value));
  const code = invitation.value.code,
    id = randomUUID();
  const joined = await D.post("membership/join", {
    url: D.url,
    group_url: A.url,
    code,
    request_id: id,
  });
  assert.equal(joined.status, 200, JSON.stringify(joined.value));
  assert.equal((await D.read()).membership.join.phase, "accepted");
  return { id, code };
}

test("UI enrollment adds a paused new server to every member without environment edits", async (t) => {
  const { A, B, C, D, fixture } = await lab(t);
  const { id } = await requestJoin(A, D);
  assert.deepEqual((await D.read()).effective_levels, []);
  assert.equal((await D.save([11])).status, 409);
  const approved = await A.post("membership/approve", { id });
  assert.equal(approved.status, 200, JSON.stringify(approved.value));
  for (const node of [A, B, C, D]) await node.coordinator.tick();
  const states = await Promise.all([A.read(), B.read(), C.read(), D.read()]);
  assert.deepEqual(
    states.map((s) => s.levels),
    [[11], [12], [], []],
  );
  assert.deepEqual(
    states.map((s) => s.effective_levels),
    [[11], [12], [], []],
  );
  assert.equal(new Set(states.map((s) => s.membership_revision)).size, 1);
  assert.equal(
    states.every((s) => s.members.length === 4 && !s.membership_pending),
    true,
  );
  assert.equal(D.map.size, 0);
  assert.equal(A.map.size, 2);
  assert.equal((await D.save([11])).status, 409);
  assert.equal((await D.save([13])).status, 200);
  for (const node of [A, B, C, D]) {
    await fixture.request("reopen", { id: node.name });
    node.coordinator.registry = null;
    node.coordinator.members = [];
  }
  for (const node of [A, B, C, D])
    assert.deepEqual((await node.read()).effective_levels, []);
  D.control.invalidBootstrap = true;
  for (const node of [A, B, C, D]) await node.coordinator.tick();
  assert.deepEqual((await D.read()).effective_levels, [13]);
  assert.deepEqual((await A.read()).effective_levels, [11]);
  const publicView = await A.post("status");
  const serialized = JSON.stringify(publicView.value);
  assert.equal(serialized.includes('"token"'), false);
  assert.equal(serialized.includes('"credentials"'), false);
  assert.equal(serialized.includes('"code_hash"'), false);
});

test("interrupted preparation keeps the new server paused and recovers after restarts", async (t) => {
  const { A, B, C, D, fixture } = await lab(t);
  const { id } = await requestJoin(A, D);
  A.control.failPrepare = true;
  const approved = await A.post("membership/approve", { id });
  assert.equal(approved.status, 503);
  assert.deepEqual((await D.read()).effective_levels, []);
  assert.equal((await D.read()).membership_pending, true);
  assert.equal((await D.save([11])).status, 409);
  for (const node of [A, B, C, D]) {
    await fixture.request("reopen", { id: node.name });
    node.coordinator.registry = null;
    node.coordinator.members = [];
  }
  A.control.failPrepare = false;
  await A.coordinator.tick();
  for (const node of [B, C, D]) await node.coordinator.tick();
  assert.deepEqual((await A.read()).effective_levels, [11]);
  assert.deepEqual((await D.read()).effective_levels, []);
  assert.equal((await D.read()).membership_pending, false);
  assert.equal((await D.read()).members.length, 4);
});

test("an ambiguous durable commit is recovered rather than aborted", async (t) => {
  const { A, B, C, D } = await lab(t);
  const { id } = await requestJoin(A, D);
  A.control.dropCommit = true;
  const approved = await A.post("membership/approve", { id });
  assert.equal(approved.status, 200, JSON.stringify(approved.value));
  for (const node of [A, B, C, D]) await node.coordinator.tick();
  assert.equal((await D.read()).members.length, 4);
  assert.deepEqual((await A.read()).effective_levels, [11]);
});

test("enrollment requires a local UI origin and valid single-use invitation; rejection and cancellation stay paused", async (t) => {
  const { A, D } = await lab(t);
  assert.equal(
    (await A.post("membership/invite", { url: A.url }, D.env.FRACTO_UI_ORIGIN))
      .status,
    403,
  );
  const bad = await D.post("membership/join", {
    url: D.url,
    group_url: A.url,
    code: "0".repeat(64),
    request_id: randomUUID(),
  });
  assert.equal(bad.status, 200);
  assert.equal(
    (await D.read()).membership.join.error,
    "mesh_invitation_invalid",
  );
  assert.equal((await D.post("membership/cancel")).status, 200);
  const { id, code } = await requestJoin(A, D);
  assert.equal((await A.post("membership/reject", { id })).status, 200);
  assert.equal((await D.read()).membership.join.phase, "rejected");
  assert.deepEqual((await D.read()).levels, []);
  const replay = await D.post("membership/join", {
    url: D.url,
    group_url: A.url,
    code,
    request_id: randomUUID(),
  });
  assert.equal(replay.status, 200);
  assert.equal((await D.read()).membership.join.phase, "requesting");
  assert.equal(
    (await D.read()).membership.join.error,
    "mesh_invitation_invalid",
  );
});

test("expired invitations and assigned candidates cannot enroll", async (t) => {
  const { A, D, fixture } = await lab(t);
  const invitation = await A.post("membership/invite", { url: A.url });
  await fixture.request("expire", { id: "A" });
  const expired = await D.post("membership/join", {
    url: D.url,
    group_url: A.url,
    code: invitation.value.code,
    request_id: randomUUID(),
  });
  assert.equal(expired.status, 200);
  assert.equal(
    (await D.read()).membership.join.error,
    "mesh_invitation_invalid",
  );
  await D.post("membership/cancel");
  await D.coordinator.tick();
  assert.equal((await D.save([11])).status, 200);
  const fresh = await A.post("membership/invite", { url: A.url });
  const assigned = await D.post("membership/join", {
    url: D.url,
    group_url: A.url,
    code: fresh.value.code,
    request_id: randomUUID(),
  });
  assert.equal(assigned.status, 409);
  assert.equal(assigned.value.error, "mesh_join_requires_pause");
  assert.equal((await A.read()).levels[0], 11);
});

test("a canonical endpoint reporting the wrong stored identity holds startup", async (t) => {
  const { A, B, C, D, fixture } = await lab(t);
  const { id } = await requestJoin(A, D);
  assert.equal((await A.post("membership/approve", { id })).status, 200);
  for (const node of [A, B, C, D]) await node.coordinator.tick();
  assert.equal((await D.save([13])).status, 200);
  await fixture.request("reopen", { id: "D" });
  D.coordinator.registry = null;
  D.coordinator.members = [];
  const original = D.coordinator.remote;
  D.coordinator.remote = async (destination, route, body) => {
    const value = await original(destination, route, body);
    if (route === "/level-policy/status" && destination.url === A.url)
      return { ...value, id: (await B.read()).id };
    return value;
  };
  await D.coordinator.tick();
  assert.deepEqual((await D.read()).effective_levels, []);
  assert.equal((await D.read()).hold, "mesh_duplicate_server_id");
});

test("a partially delivered commit keeps all production held until restart recovery finishes", async (t) => {
  const { A, B, C, D, fixture } = await lab(t);
  const { id } = await requestJoin(A, D);
  B.control.dropApply = true;
  const result = await A.post("membership/approve", { id });
  assert.equal(result.status, 503);
  for (const node of [A, B, C, D])
    assert.deepEqual((await node.read()).effective_levels, []);
  assert.equal((await D.save([13])).status, 409);
  for (const node of [A, B, C, D]) {
    await fixture.request("reopen", { id: node.name });
    node.coordinator.registry = null;
    node.coordinator.members = [];
  }
  await A.coordinator.tick();
  for (const node of [B, C, D]) await node.coordinator.tick();
  assert.deepEqual((await A.read()).effective_levels, [11]);
  assert.deepEqual((await B.read()).effective_levels, [12]);
  assert.equal((await D.read()).membership_pending, false);
});

test("competing coordinators cannot commit two membership extensions of the same epoch", async (t) => {
  const { A, B, C, D, E } = await lab(t);
  const first = await requestJoin(A, D),
    second = await requestJoin(B, E);
  const results = await Promise.all([
    A.post("membership/approve", { id: first.id }),
    B.post("membership/approve", { id: second.id }),
  ]);
  assert.ok(
    results.filter((r) => r.value.membership_result === "committed").length <=
      1,
  );
  for (const node of [A, B, C, D, E]) {
    try {
      await node.coordinator.tick();
    } catch {}
  }
  const states = await Promise.all([A.read(), B.read(), C.read()]);
  assert.equal(new Set(states.map((s) => s.membership_revision)).size, 1);
  assert.ok(states.every((s) => s.members.length <= 4));
  const newcomers = await Promise.all([D.read(), E.read()]);
  assert.ok(newcomers.filter((s) => s.members.length === 4).length <= 1);
  for (const newcomer of newcomers) assert.deepEqual(newcomer.levels, []);
});

test("a committed UI-managed member resumes offline after restart without obsolete bootstrap configuration", async (t) => {
  const { A, B, C, D, fixture } = await lab(t);
  const { id } = await requestJoin(A, D);
  assert.equal((await A.post("membership/approve", { id })).status, 200);
  for (const node of [A, B, C, D]) await node.coordinator.tick();
  assert.equal((await D.save([13])).status, 200);
  await fixture.request("reopen", { id: "D" });
  D.coordinator.registry = null;
  D.coordinator.members = [];
  D.control.invalidBootstrap = true;
  D.coordinator.remote = async () => {
    throw Object.assign(Error("member offline"), {
      code: "mesh_connection_failed",
      status: 502,
    });
  };
  await D.coordinator.tick();
  const state = await D.read();
  assert.deepEqual(state.levels, [13]);
  assert.deepEqual(state.effective_levels, [13]);
  assert.equal(state.hold, null);
  assert.equal(state.membership_pending, false);
  assert.equal(state.members.length, 4);
  assert.equal((await D.save([13, 14])).status, 503);
});

test("an invalid invitation is rejected before any callback network request", async (t) => {
  const { A, D } = await lab(t);
  let callbacks = 0;
  A.coordinator.onboarding.exchange = async () => {
    callbacks++;
    throw Error("must not call an unapproved URL");
  };
  const r = await fetch(A.endpoint + "/mesh-sync/peer/enrollment/request", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      id: randomUUID(),
      code: "0".repeat(64),
      candidate: { id: (await D.read()).id, url: D.url },
      token: "a".repeat(64),
    }),
  });
  assert.equal(r.status, 403);
  assert.equal(callbacks, 0);
  assert.equal((await A.read()).membership.requests.length, 0);
});

test("two standalone machines can create a mesh using only their local UIs", async (t) => {
  const { D, E } = await lab(t);
  assert.equal(D.map.size, 0);
  assert.equal(E.map.size, 0);
  const { id } = await requestJoin(E, D);
  const approved = await E.post("membership/approve", { id });
  assert.equal(approved.status, 200, JSON.stringify(approved.value));
  await E.coordinator.tick();
  await D.coordinator.tick();
  assert.equal((await E.read()).members.length, 2);
  assert.equal((await D.read()).members.length, 2);
  assert.deepEqual((await D.read()).effective_levels, []);
  assert.equal((await E.save([14])).status, 200);
  assert.equal((await D.save([14])).status, 409);
  assert.equal(D.map.size, 0);
  assert.equal(E.map.size, 0);
});

test(
  "shared legacy lab secrets can onboard a fourth independent admin process with new mesh-only credentials",
  { timeout: 360000 },
  async (t) => {
    const fixtures = [];
    for (let i = 0; i < 4; i++)
      fixtures.push(
        await launch_service_fixture(
          new URL("./mesh_level_peer_fixture.mjs", import.meta.url),
          {},
          t,
        ),
      );
    const [A, B, C, D] = fixtures,
      old = [A, B, C],
      token = "shared-existing-lab-secret-".repeat(3);
    for (const node of old)
      await node.request("configure", {
        peers: old
          .filter((peer) => peer !== node)
          .map((peer) => [
            peer.base,
            { endpoint: peer.base + "/api/admin", token },
          ]),
      });
    for (const node of fixtures) await node.request("tick");
    const current = await A.request("read");
    await A.request("save", {
      levels: [11],
      expected_revision: current.revision,
      membership_revision: current.membership_revision,
      request_id: randomUUID(),
    });
    const invitation = await A.request("invite", { url: A.base }),
      id = randomUUID();
    await D.request("join", {
      url: D.base,
      group_url: A.base,
      code: invitation.code,
      request_id: id,
    });
    assert.equal((await D.request("read")).membership.join.phase, "accepted");
    // Approval orchestrates several bounded peer exchanges; the outer harness must allow their total time on busy build hosts.
    const approved = await A.request("approve", { id }, { timeout_ms: 120000 });
    assert.equal(approved.membership_result, "committed");
    for (const node of fixtures) await node.request("tick");
    const states = await Promise.all(
      fixtures.map((node) => node.request("read")),
    );
    assert.equal(new Set(states.map((s) => s.membership_revision)).size, 1);
    assert.ok(
      states.every((s) => s.members.length === 4 && !s.membership_pending),
    );
    assert.deepEqual(states[0].effective_levels, [11]);
    assert.deepEqual(states[3].levels, []);
  },
);

test("a copied installation cannot activate against a canonical endpoint with a different boot identity", async (t) => {
  const { A, B, C, D, fixture } = await lab(t);
  const { id } = await requestJoin(A, D);
  assert.equal((await A.post("membership/approve", { id })).status, 200);
  for (const node of [A, B, C, D]) await node.coordinator.tick();
  assert.equal((await D.save([13])).status, 200);
  await fixture.request("reopen", { id: "D" });
  D.coordinator.registry = null;
  const original = D.coordinator.remote;
  D.coordinator.remote = async (destination, route, body) => {
    const result = await original(destination, route, body);
    return route === "/level-policy/witness"
      ? { ...result, boot_id: randomUUID() }
      : result;
  };
  await D.coordinator.tick();
  assert.deepEqual((await D.read()).levels, [13]);
  assert.deepEqual((await D.read()).effective_levels, []);
  assert.equal((await D.read()).hold, "mesh_duplicate_server_id");
});

test(
  "late abort cleanup does not erase a newer local join after cancellation",
  { timeout: 180000 },
  async (t) => {
    const { A, B, D } = await lab(t);
    const first = await requestJoin(A, D);
    let release, notify;
    const gate = new Promise((resolve) => {
        release = resolve;
      }),
      started = new Promise((resolve) => {
        notify = resolve;
      });
    const exchange = A.coordinator.onboarding.exchange;
    A.coordinator.onboarding.exchange = async (
      endpoint,
      action,
      body,
      credential,
    ) => {
      if (action === "prepare") {
        notify();
        await gate;
      }
      return exchange(endpoint, action, body, credential);
    };
    t.signal.addEventListener("abort", release, { once: true });
    const approval = A.post("membership/approve", { id: first.id });
    try {
      await Promise.race([
        started,
        approval.then((result) => {
          throw Error(
            "Approval ended before candidate prepare: " + result.status,
          );
        }),
      ]);
      assert.equal((await D.post("membership/cancel")).status, 200);
      const next = await requestJoin(B, D);
      release();
      const aborted = await approval;
      assert.equal(aborted.status, 200, JSON.stringify(aborted.value));
      assert.equal(aborted.value.membership_result, "aborted");
      assert.equal((await D.read()).membership.join.id, next.id);
      assert.equal((await D.read()).membership.join.phase, "accepted");
      await A.coordinator.tick();
      const approved = await B.post("membership/approve", { id: next.id });
      assert.equal(approved.status, 200, JSON.stringify(approved.value));
      assert.equal(approved.value.membership_result, "committed");
      assert.equal((await D.read()).membership.join.phase, "joined");
    } finally {
      release();
      // A failed assertion or deadline must not leave the gated request alive.
      await approval.catch(() => {});
      t.signal.removeEventListener("abort", release);
    }
  },
);
