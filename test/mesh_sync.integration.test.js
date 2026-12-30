import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import express from "express";
import { once } from "node:events";
import { TERRAIN_MESH_PROFILE_V3 as profile } from "@fracto/sdk/terrain/Profile.js";
import { mesh_relative_path } from "@fracto/sdk/terrain/Paths.js";
import { create_window_reader_v3 } from "@fracto/sdk/terrain/Window.js";
import {
  terrain_namespace,
  encode_window_mesh,
} from "@fracto/sdk/terrain/Cache.js";
import { launch_service_fixture } from "@fracto/sdk/testing/ServiceFixture.js";
import { fileURLToPath } from "node:url";
import {
  MeshSyncJobs,
  create_mesh_peer_router,
  peer_mesh_request,
  plan_mesh_sync,
} from "../handlers/mesh_sync.js";
import {
  require_internal_service,
  internal_service_headers,
} from "@fracto/sdk/utils/ServiceAuthorization.js";
import { acquire_mesh_session } from "../handlers/mesh_sync_session.js";

test("inventory acquisition polls past the old four-minute request deadline and reports scan progress", async () => {
  let time = 0,
    polls = 0;
  const progress = [];
  const result = await acquire_mesh_session(
    async (route) => {
      if (route === "/sessions/start")
        return { id: "scan", status: "checking" };
      assert.equal(route, "/sessions/scan/status");
      return ++polls < 3
        ? { status: "checking", files_checked: polls * 64 }
        : { status: "ready", catalog: { version: 1 } };
    },
    (state) => progress.push(state.files_checked),
    {
      now: () => time,
      sleep: async () => {
        time += 240001;
      },
    },
  );
  assert.equal(time, 480002);
  assert.deepEqual(progress, [64, 128, 0]);
  assert.equal(result.catalog.version, 1);
});

test("inventory polling forwards bounded phase/receipt counts and excludes arbitrary peer fields", async () => {
  const states = [
    { status: "checking", stage: "scanning", files_checked: 5 },
    {
      status: "checking",
      stage: "validating",
      files_checked: 1,
      files_total: 5,
      trusted: 1,
      verified: 0,
      private: "excluded",
    },
    {
      status: "ready",
      stage: "validating",
      files_checked: 5,
      files_total: 5,
      trusted: 4,
      verified: 1,
      catalog: { version: 2 },
    },
  ];
  const progress = [];
  await acquire_mesh_session(
    async (route) =>
      route === "/sessions/start" ? { id: "scan" } : states.shift(),
    (state) => progress.push(state),
    { sleep: async () => {} },
  );
  assert.deepEqual(progress[1], {
    files_checked: 1,
    stage: "validating",
    files_total: 5,
    trusted: 1,
    verified: 0,
  });
  assert.equal(progress[2].trusted, 4);
  assert.ok(!JSON.stringify(progress).includes("excluded"));
});

test("failed acquisitions close their reservation and old peers fall back only when start is absent", async () => {
  const calls = [];
  await assert.rejects(
    acquire_mesh_session(async (route) => {
      calls.push(route);
      if (route === "/sessions/start") return { id: "scan" };
      if (route.endsWith("/status"))
        return { status: "failed", error: "mesh_sync_storage_failed" };
      return { closed: true };
    }),
    /mesh_sync_storage_failed/,
  );
  assert.equal(calls.at(-1), "/sessions/scan/close");
  const legacy = await acquire_mesh_session(async (route) => {
    if (route === "/sessions/start")
      throw Object.assign(Error("missing"), { status: 404 });
    assert.equal(route, "/sessions");
    return { id: "legacy", catalog: { version: 1 } };
  });
  assert.equal(legacy.id, "legacy");
  const origin_fallback = await acquire_mesh_session(async (route) => {
    if (route === "/sessions/start")
      throw Object.assign(Error("unknown route reached browser origin guard"), {
        status: 403,
        code: "Untrusted request origin",
      });
    assert.equal(route, "/sessions");
    return { id: "legacy-origin", catalog: { version: 1 } };
  });
  assert.equal(origin_fallback.id, "legacy-origin");
  let denied_calls = 0;
  await assert.rejects(
    acquire_mesh_session(async () => {
      denied_calls++;
      throw Object.assign(Error("sync_peer_unauthorized"), {
        status: 403,
        code: "sync_peer_unauthorized",
      });
    }),
    /sync_peer_unauthorized/,
  );
  assert.equal(
    denied_calls,
    1,
    "authentication failures never trigger a legacy retry",
  );
});

test("incompatible mesh identities fail before scanning or modifying either store", async () => {
  const local_calls = [],
    remote_calls = [];
  const jobs = new MeshSyncJobs({
    peers: () => new Map([["http://lab.example", {}]]),
    local: async (route) => {
      local_calls.push(route);
      assert.equal(route, "/identity");
      return {
        version: 5,
        source_generation: "fixture",
        namespace: "a".repeat(32),
        profile,
      };
    },
    remote: async (_peer, route) => {
      remote_calls.push(route);
      assert.equal(route, "/identity");
      return {
        version: 5,
        source_generation: "fixture",
        namespace: "b".repeat(32),
        profile,
      };
    },
  });
  const job = jobs.create("http://lab.example");
  await jobs.jobs.get(job.id).completion;
  assert.equal(jobs.get(job.id).error, "mesh_source_mismatch");
  assert.deepEqual(local_calls, ["/identity"]);
  assert.deepEqual(remote_calls, ["/identity"]);
});

const identity = { source_generation: "mesh-sync-fixture" };

test("mesh plans reject old protocols and differing generations/profiles, and accept reordered profile keys", () => {
  const base = {
    version: 5,
    source_generation: identity.source_generation,
    namespace: terrain_namespace(identity),
    profile,
    records: [],
  };
  assert.throws(
    () => plan_mesh_sync(base, { ...base, version: 1 }),
    /mesh_catalog_incompatible/,
  );
  assert.throws(
    () => plan_mesh_sync(base, { ...base, source_generation: "different" }),
    /mesh_source_mismatch/,
  );
  assert.throws(
    () =>
      plan_mesh_sync(base, {
        ...base,
        profile: { ...base.profile, sample_edge: 512 },
      }),
    /mesh_catalog_incompatible/,
  );
  assert.equal(
    plan_mesh_sync(base, {
      ...base,
      profile: Object.fromEntries(Object.entries(profile).reverse()),
    }).transfers.length,
    0,
  );
});
const codes = ["00", "01", "02", "03", "10", "11", "12", "13"];
const source = Array.from({ length: 256 }, () =>
  Array.from({ length: 256 }, () => [2, 42]),
);
const read = create_window_reader_v3({
  ...identity,
  has: (code) => codes.includes(code),
  read_tile: () => source,
});
async function encoded(code, variant = "same") {
  const { compressed } = encode_window_mesh(await read(code));
  compressed.writeUInt32LE(["same", "local", "remote"].indexOf(variant), 4);
  return compressed;
}
const start = async (app) => {
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  return { server, url: `http://127.0.0.1:${server.address().port}` };
};

test("mesh planning supports catalogs at the live store's 131088-file scale", () => {
  const records = Array.from({ length: 131088 }, (_, i) => ({
    short_code: i.toString(4).padStart(10, "0"),
    sha256: "a".repeat(64),
    bytes: 4096,
    neighbor_mask: 0,
    window_sha256: "b".repeat(64),
    status: "ready",
  }));
  const base = {
    version: 5,
    source_generation: identity.source_generation,
    namespace: terrain_namespace(identity),
    profile,
  };
  const a = { ...base, records },
    b = { ...base, records: records.slice(65544) };
  assert.ok(Buffer.byteLength(JSON.stringify(a)) < 64 * 1024 * 1024);
  const plan = plan_mesh_sync(a, b);
  assert.equal(plan.records.length, 131088);
  assert.equal(plan.conflicts.length, 0);
  assert.equal(plan.transfers.length, 65544);
  assert.equal(plan.tables[0].merged_rows, 131088);
  const conflicting = plan_mesh_sync(a, {
    ...base,
    records: records.map((r) => ({ ...r, sha256: "b".repeat(64) })),
  });
  assert.equal(conflicting.conflict_count, 131088);
  assert.equal(
    conflicting.conflicts.length,
    200,
    "conflict samples stay bounded for the browser",
  );
});

test("mesh sync shares real files through authenticated HTTP, repairs invalid meshes, handles conflicts and interrupted transfers, and leaves tiles local", async () => {
  const directory = await fs.mkdtemp(
    path.join(os.tmpdir(), "fracto-mesh-sync-"),
  );
  const old_token = process.env.FRACTO_INTERNAL_SERVICE_TOKEN;
  process.env.FRACTO_INTERNAL_SERVICE_TOKEN = "private-local-mesh-test-token";
  const servers = [];
  const make = async (name, layout) => {
    const root = path.join(directory, name, "meshes");
    const remote = await launch_service_fixture(
      fileURLToPath(
        new URL(
          "../../fracto-tiles-server/test/mesh_fixture.mjs",
          import.meta.url,
        ),
      ),
      {
        root,
        codes,
        layout,
        identity: {
          ...identity,
          source_mode: layout === "level" ? "local" : "remote-cache",
          index_fingerprint: name,
        },
      },
    );
    servers.push({ close: (callback) => remote.close().then(callback) });
    const store = {
      get sync_owner() {
        return remote.sync("state").sync_owner;
      },
      layout,
      get inventory() {
        const state = remote.sync("state");
        return {
          epoch: state.epoch,
          has_ready: (code) =>
            state.records.some(
              (r) => r.short_code === code && r.status === "ready",
            ),
        };
      },
    };
    await fs.writeFile(
      path.join(directory, name, "tile-sentinel.gz"),
      `tile-${name}`,
    );
    const write = async (code, variant) => {
      const filename = path.join(root, mesh_relative_path(code, layout));
      await fs.mkdir(path.dirname(filename), { recursive: true });
      await fs.writeFile(filename, await encoded(code, variant));
      return filename;
    };
    const endpoint = { url: remote.base };
    const local = async (route, body = {}) => {
      const res = await fetch(endpoint.url + "/internal/mesh-sync" + route, {
        method: "POST",
        headers: internal_service_headers({
          "content-type": "application/json",
        }),
        body: JSON.stringify(body),
      });
      const result = await res.json();
      if (!res.ok)
        throw Object.assign(new Error(result.error), {
          status: res.status,
          code: result.error,
        });
      return result;
    };
    return { store, root, write, local, endpoint, control: remote.request };
  };
  try {
    const a = await make("a", "level"),
      b = await make("b", "shortcode");
    for (const code of ["00", "01"]) await a.write(code);
    for (const code of ["10", "01", "02", "03"])
      await b.write(code, code === "02" ? "remote" : "same");
    const invalid = path.join(a.root, mesh_relative_path("03", "level"));
    await fs.writeFile(invalid, "corrupt mesh");
    const token = "pair-specific-mesh-sync-token-32-characters";
    const peer_app = express();
    peer_app.use(
      "/mesh-sync/peer",
      create_mesh_peer_router({
        local: b.local,
        peers: () => new Map([["local", { token }]]),
      }),
    );
    const peer_endpoint = await start(peer_app);
    servers.push(peer_endpoint.server);
    const peer = { endpoint: peer_endpoint.url, token };
    const peers = () => new Map([["http://lab.example", peer]]);
    const denied = await fetch(peer.endpoint + "/mesh-sync/peer/sessions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "invalid json",
    });
    assert.equal(denied.status, 403);
    assert.equal(
      (
        await fetch(a.endpoint.url + "/internal/mesh-sync/sessions", {
          method: "POST",
        })
      ).status,
      403,
    );
    const jobs = new MeshSyncJobs({ local: a.local, peers });
    let job = jobs.create("http://lab.example/");
    await jobs.jobs.get(job.id).completion;
    assert.equal(
      jobs.get(job.id).status,
      "ready",
      JSON.stringify(jobs.get(job.id)),
    );
    assert.equal(jobs.get(job.id).conflicts.length, 0);
    assert.equal(jobs.get(job.id).skipped, 1);
    assert.ok(!JSON.stringify(jobs.get(job.id)).includes(token));
    assert.ok(!a.store.sync_owner && !b.store.sync_owner);
    jobs.apply(job.id, "remote");
    await jobs.jobs.get(job.id).completion;
    assert.equal(
      jobs.get(job.id).status,
      "completed",
      JSON.stringify(jobs.get(job.id)),
    );
    assert.equal(jobs.get(job.id).progress.files_processed, 4);
    for (const item of [a, b]) {
      for (const code of ["00", "01", "02", "03", "10"])
        assert.equal(item.store.inventory.has_ready(code), true);
      const conflict = await fs.readFile(
        path.join(item.root, mesh_relative_path("02", item.store.layout)),
      );
      assert.deepEqual(conflict, await encoded("02", "remote"));
    }
    assert.equal(
      await fs.readFile(path.join(directory, "a", "tile-sentinel.gz"), "utf8"),
      "tile-a",
    );
    assert.equal(
      await fs.readFile(path.join(directory, "b", "tile-sentinel.gz"), "utf8"),
      "tile-b",
    );
    assert.notEqual(a.store.inventory.epoch, b.store.inventory.epoch);

    job = jobs.create("http://lab.example");
    await jobs.jobs.get(job.id).completion;
    await a.write("11");
    jobs.apply(job.id);
    await jobs.jobs.get(job.id).completion;
    assert.equal(jobs.get(job.id).error, "mesh_snapshot_changed");
    await b.write("12");
    const interrupted = new MeshSyncJobs({
      local: a.local,
      peers,
      remote: async (...args) => {
        const result = await peer_mesh_request(...args);
        if (args[1].includes("/write/"))
          throw Error("lost transfer acknowledgement");
        return result;
      },
    });
    job = interrupted.create("http://lab.example");
    await interrupted.jobs.get(job.id).completion;
    interrupted.apply(job.id);
    await interrupted.jobs.get(job.id).completion;
    assert.equal(interrupted.get(job.id).status, "partial");
    assert.equal(b.store.inventory.has_ready("11"), true);
    job = jobs.create("http://lab.example");
    await jobs.jobs.get(job.id).completion;
    assert.equal(
      jobs.get(job.id).progress.files_total,
      1,
      "previously published meshes are skipped on retry",
    );
    jobs.apply(job.id);
    await jobs.jobs.get(job.id).completion;
    assert.equal(jobs.get(job.id).status, "completed");
    assert.equal(a.store.inventory.has_ready("12"), true);

    // Even an explicit conflict selection cannot replace a different ready v3 file.
    const original = await a.write("13", "local");
    await b.write("13", "remote");
    job = jobs.create("http://lab.example");
    await jobs.jobs.get(job.id).completion;
    assert.equal(jobs.get(job.id).conflicts.length, 1);
    assert.throws(() => jobs.apply(job.id), /choose_conflict_server/);
    jobs.apply(job.id, "remote");
    await jobs.jobs.get(job.id).completion;
    assert.equal(jobs.get(job.id).error, "mesh_snapshot_changed");
    assert.deepEqual(await fs.readFile(original), await encoded("13", "local"));

    const opened = await a.control("lock_conflicts");
    const other = structuredClone(opened.catalog);
    other.namespace = "0".repeat(32);
    assert.throws(
      () => plan_mesh_sync(opened.catalog, other),
      /mesh_source_mismatch/,
    );
  } finally {
    for (const server of servers)
      await new Promise((resolve) => server.close(resolve));
    if (old_token === undefined)
      delete process.env.FRACTO_INTERNAL_SERVICE_TOKEN;
    else process.env.FRACTO_INTERNAL_SERVICE_TOKEN = old_token;
    assert.ok(
      path
        .resolve(directory)
        .startsWith(path.join(os.tmpdir(), "fracto-mesh-sync-")),
    );
    await fs.rm(directory, { recursive: true, force: true });
  }
});
