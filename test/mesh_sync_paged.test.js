import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PagedMeshSyncJobs } from "../handlers/mesh_sync_paged.js";
import { PagedMeshClient } from "../handlers/mesh_sync_paged_client.js";
import { MeshPlanFile } from "../handlers/mesh_sync_plan_file.js";
import { plan_mesh_sync } from "../handlers/mesh_sync.js";
import {
  TERRAIN_MESH_PROFILE,
  TERRAIN_MESH_PROFILE_V2 as v2,
  TERRAIN_MESH_PROFILE_V3 as v3,
} from "@fracto/sdk/terrain/Profile.js";
import { mesh_validation_receipt } from "@fracto/sdk/terrain/PeerValidation.js";
import {
  ordered_pipeline,
  transfer_groups,
  transfer_mesh_plan,
} from "../handlers/mesh_sync_transfer.js";
import {
  check_mesh_page,
  mesh_count,
} from "@fracto/sdk/terrain/SyncProtocol.js";
const identity = {
  version: 3,
  source_generation: "paged-test",
  namespace: "a".repeat(32),
  profile: TERRAIN_MESH_PROFILE,
};
const row = (code, sha = "b") => ({
  short_code: code,
  sha256: sha.repeat(64),
  bytes: 100,
  status: "ready",
});

test("validation assertions are forwarded only to capable matching peers, including single-file fallback", async () => {
  const sent = [],
    client = new PagedMeshClient(
      async (url, body) => {
        sent.push(body);
        return { stored: true };
      },
      "remote",
      () => {},
      () => {},
    );
  client.id = "test";
  client.identity = identity;
  const record = row("00"),
    validation = mesh_validation_receipt("00", record, identity);
  const transfer = {
    record,
    data: "data",
    expected: null,
    validation,
    trusted: true,
  };
  await client.write_many([transfer]);
  assert.deepEqual(
    Object.keys(sent.at(-1)).sort(),
    ["data", "expected", "record"],
    "old peers must receive the original DTO",
  );
  client.peer_validation = true;
  await client.write_many([transfer]);
  assert.deepEqual(sent.at(-1).validation, validation);
  assert.equal(
    sent.at(-1).trusted,
    undefined,
    "arbitrary trust flags cannot be forwarded",
  );
  await client.write_many([
    { ...transfer, validation: { ...validation, version: 999 } },
  ]);
  assert.equal(sent.at(-1).validation, undefined);
  client.identity = { ...identity, source_generation: "changed" };
  await client.write_many([transfer]);
  assert.equal(sent.at(-1).validation, undefined);
});

test("both peer leases heartbeat while one page is still pending", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const left = endpoint(),
    right = endpoint();
  let release;
  const gate = new Promise((r) => (release = r)),
    calls = [];
  const send = (server, name) => async (p, b) => {
    calls.push([name, p]);
    if (name === "left" && p.endsWith("/page")) await gate;
    return server.send(p, b);
  };
  const clients = [
    new PagedMeshClient(
      send(left, "left"),
      "local",
      () => {},
      () => {},
    ),
    new PagedMeshClient(
      send(right, "right"),
      "remote",
      () => {},
      () => {},
    ),
  ];
  try {
    await Promise.all(clients.map((c) => c.open()));
    const waiting = clients[0].records().next();
    t.mock.timers.tick(15000);
    await Promise.resolve();
    assert.ok(calls.some(([n, p]) => n === "left" && p.endsWith("/heartbeat")));
    assert.ok(
      calls.some(([n, p]) => n === "right" && p.endsWith("/heartbeat")),
    );
    release();
    await waiting;
  } finally {
    release();
    await Promise.all(clients.map((c) => c.close()));
  }
});

test("unwritable preflight storage aborts before copying files", async () => {
  const s = setup();
  s.left.records.set("00", row("00"));
  const id = s.jobs.create("http://lab").id;
  await s.done(id);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mesh-plan-fail-")),
    file = path.join(root, "occupied");
  await fs.writeFile(file, "file");
  const previous = process.env.FRACTO_MESH_SYNC_PLAN_DIR;
  process.env.FRACTO_MESH_SYNC_PLAN_DIR = file;
  try {
    s.jobs.apply(id);
    const result = await s.done(id);
    assert.equal(result.error, "mesh_plan_storage_failed");
    assert.equal(s.right.calls.writes, 0);
    assert.equal(s.left.leases.size + s.right.leases.size, 0);
  } finally {
    if (previous === undefined) delete process.env.FRACTO_MESH_SYNC_PLAN_DIR;
    else process.env.FRACTO_MESH_SYNC_PLAN_DIR = previous;
    await fs.rm(root, { recursive: true, force: true });
  }
});

function endpoint(count = 0) {
  const records = new Map(),
    leases = new Map(),
    calls = { pages: 0, writes: 0, reads: 0, prepares: 0, max_page: 0 };
  let metadata = false;
  const rejected = new Set();
  let make = (i) => row(i.toString(4).padStart(10, "0"));
  const send = async (route, body = {}) => {
    if (route === "/identity")
      return {
        ...identity,
        ...(metadata ? { catalog_modes: ["metadata-v1"] } : {}),
      };
    if (route === "/paged-sessions") {
      const id = randomUUID(),
        snapshot = randomUUID();
      leases.set(id, { snapshot, total: count + records.size });
      return {
        id,
        identity,
        snapshot,
        total: count + records.size,
        ...(metadata ? { mode: body.mode } : {}),
      };
    }
    const [, prefix, id, action, code] = route.split("/"),
      s = leases.get(id);
    assert.equal(prefix, "paged-sessions");
    assert.ok(s, "lease must exist");
    if (action === "close") {
      leases.delete(id);
      return {};
    }
    if (action === "heartbeat") return { alive: true };
    if (action === "reset") {
      Object.assign(s, { snapshot: randomUUID(), total: count + records.size });
      return { snapshot: s.snapshot, total: s.total };
    }
    if (action === "page") {
      assert.equal(body.snapshot, s.snapshot);
      calls.pages++;
      let page,
        next_cursor = null;
      if (count) {
        const start = body.after ? parseInt(body.after, 4) + 1 : 0,
          n = Math.min(count, start + body.limit);
        page = Array.from({ length: n - start }, (_, i) => make(start + i));
        if (n < count) next_cursor = page.at(-1).short_code;
      } else {
        const rows = [...records.values()]
          .sort((a, b) => a.short_code.localeCompare(b.short_code))
          .filter((r) => r.short_code > body.after);
        page = rows.slice(0, body.limit);
        if (rows.length > body.limit) next_cursor = page.at(-1).short_code;
      }
      calls.max_page = Math.max(calls.max_page, page.length);
      s.page = {
        snapshot: s.snapshot,
        after: body.after,
        records: page,
        next_cursor,
      };
      return { status: "checking" };
    }
    if (action === "status")
      return {
        status: "ready",
        files_checked: s.page.records.length,
        trusted: metadata ? 0 : s.page.records.length,
        unverified: metadata ? s.page.records.length : 0,
        verified: 0,
        recovered: 0,
        rejected: 0,
        page: s.page,
      };
    if (action === "prepare") {
      calls.prepares++;
      assert.deepEqual(body.record, records.get(code));
      const record = rejected.has(code)
        ? { ...body.record, status: "invalid" }
        : body.record.status === "stale"
          ? {
              ...body.record,
              status: "ready",
              sha256: "e".repeat(64),
              bytes: 110,
            }
          : body.record;
      records.set(code, record);
      return {
        record,
        verified: !rejected.has(code),
        rejected: rejected.has(code),
        recovered: body.record.status === "stale" && !rejected.has(code),
      };
    }
    if (action === "read") {
      calls.reads++;
      assert.deepEqual(body.record, records.get(code));
      return { data: "payload" };
    }
    if (action === "write") {
      calls.writes++;
      records.set(code, body.record);
      return { written: true };
    }
    throw Error(`Unexpected ${route}`);
  };
  return {
    send,
    records,
    leases,
    calls,
    rejected,
    setMetadata: () => {
      metadata = true;
    },
    setMake: (fn) => (make = fn),
  };
}
function setup(left = endpoint(), right = endpoint()) {
  const peer = { endpoint: "http://lab/api/admin", token: "test" },
    jobs = new PagedMeshSyncJobs({
      local: left.send,
      remote: (_, p, b) => right.send(p, b),
      peers: () => new Map([["http://lab", peer]]),
    });
  const done = async (id) => {
    await jobs.jobs.get(id).completion;
    return jobs.get(id);
  };
  return { left, right, jobs, done };
}
test(
  "paged preview streams more than 500,000 rows, bounds conflicts, and closes both leases",
  { timeout: 120000 },
  async () => {
    const s = setup(endpoint(500001), endpoint(500001));
    s.right.setMake((i) => row(i.toString(4).padStart(10, "0"), "c"));
    const job = await s.done(s.jobs.create("http://lab").id);
    assert.equal(job.status, "ready");
    assert.equal(job.conflict_count, 500001);
    assert.equal(job.conflicts.length, 200);
    assert.equal(job.tables[0].merged_rows, 500001);
    assert.equal(s.left.calls.pages, 489);
    assert.equal(s.left.calls.max_page, 1024);
    assert.equal(s.left.leases.size + s.right.leases.size, 0);
    assert.equal(JSON.stringify(job).includes("local_catalog"), false);
    assert.ok(mesh_count(70000000));
  },
);
test("paged apply shares disjoint records and conflicts, verifies the union, and retry skips matching files", async () => {
  const s = setup();
  s.left.records.set("00", row("00"));
  s.left.records.set("01", row("01"));
  s.right.records.set("01", row("01", "c"));
  s.right.records.set("02", row("02"));
  const id = s.jobs.create("http://lab").id;
  assert.equal((await s.done(id)).status, "ready");
  assert.throws(() => s.jobs.apply(id), /choose_conflict_server/);
  s.jobs.apply(id, "local");
  const result = await s.done(id);
  assert.equal(result.status, "completed", result.error);
  assert.equal(result.progress.files_processed, 3);
  assert.deepEqual([...s.left.records].sort(), [...s.right.records].sort());
  assert.equal(s.left.leases.size + s.right.leases.size, 0);
  const retry = await s.done(s.jobs.create("http://lab").id);
  assert.equal(retry.progress.files_total, 0);
});
test("changed preview aborts before any transfer and closes both stores", async () => {
  const s = setup();
  s.left.records.set("00", row("00"));
  const id = s.jobs.create("http://lab").id;
  await s.done(id);
  s.left.records.set("01", row("01"));
  s.jobs.apply(id);
  const result = await s.done(id);
  assert.equal(result.error, "mesh_snapshot_changed");
  assert.equal(s.right.calls.writes, 0);
  assert.equal(s.left.leases.size + s.right.leases.size, 0);
});
test("cancellation releases leases and preserves already published files", async () => {
  const s = setup();
  s.left.records.set("00", row("00"));
  s.left.records.set("01", row("01"));
  const id = s.jobs.create("http://lab").id;
  await s.done(id);
  const original = s.right.send;
  s.jobs.remote = async (_, p, b) => {
    const result = await original(p, b);
    if (p.includes("/write/")) s.jobs.cancel(id);
    return result;
  };
  s.jobs.apply(id);
  const result = await s.done(id);
  assert.equal(result.status, "cancelled");
  assert.equal(s.right.records.size, 1);
  assert.equal(s.left.leases.size + s.right.leases.size, 0);
});
test("metadata previews do no source checks; apply skips unchanged files and recovers stale files lazily", async () => {
  const s = setup();
  s.left.setMetadata();
  s.right.setMetadata();
  s.left.records.set("00", row("00"));
  s.right.records.set("00", row("00"));
  s.left.records.set("01", { ...row("01"), status: "stale" });
  const id = s.jobs.create("http://lab").id;
  const preview = await s.done(id);
  assert.equal(preview.status, "ready");
  assert.equal(preview.verified, 0);
  assert.equal(s.left.calls.prepares + s.right.calls.prepares, 0);
  assert.equal(preview.progress.files_total, 1);
  s.jobs.apply(id);
  const result = await s.done(id);
  assert.equal(result.status, "completed", result.error);
  assert.equal(s.left.calls.prepares, 1);
  assert.equal(result.recovered, 1);
  assert.equal(s.left.records.get("01").sha256, "e".repeat(64));
  assert.deepEqual(s.left.records.get("01"), s.right.records.get("01"));
  assert.equal(
    s.left.calls.reads,
    1,
    "identical ready meshes must not be reread",
  );
});

test("rejected preferred sources fall back to a valid peer while preserving checksum preconditions", async () => {
  const s = setup();
  s.left.setMetadata();
  s.right.setMetadata();
  s.left.records.set("00", row("00"));
  s.right.records.set("00", row("00", "c"));
  s.left.rejected.add("00");
  const id = s.jobs.create("http://lab").id;
  await s.done(id);
  s.jobs.apply(id, "local");
  const result = await s.done(id);
  assert.equal(result.status, "completed", result.error);
  assert.equal(s.left.records.get("00").sha256, "c".repeat(64));
  assert.equal(s.left.calls.prepares, 1);
  assert.equal(s.right.calls.prepares, 1);
});

test("bounded pipeline overlaps two groups and consumes results in source order", async () => {
  let release, startedSecond;
  const first = new Promise((r) => (release = r)),
    second = new Promise((r) => (startedSecond = r));
  let active = 0,
    max = 0;
  const seen = [];
  const completion = ordered_pipeline(
    [1, 2, 3],
    async (n) => {
      active++;
      max = Math.max(max, active);
      try {
        if (n === 1) await first;
        if (n === 2) startedSecond();
        return n;
      } finally {
        active--;
      }
    },
    (n) => seen.push(n),
    () => {},
  );
  await second;
  assert.equal(max, 2);
  assert.deepEqual(seen, []);
  release();
  await completion;
  assert.deepEqual(seen, [1, 2, 3]);
});
test("pipeline failure waits for in-flight work and prevents queued publications", async () => {
  let release, failed;
  const gate = new Promise((r) => (release = r)),
    failureStarted = new Promise((r) => (failed = r)),
    error = Error("failed");
  let published = 0,
    active = 0;
  const completion = ordered_pipeline(
    [1, 2, 3],
    async (n, check) => {
      active++;
      try {
        if (n === 2) {
          failed();
          throw error;
        }
        await gate;
        check();
        published++;
        return n;
      } finally {
        active--;
      }
    },
    () => {},
    () => {},
  );
  await failureStarted;
  await new Promise((r) => setImmediate(r));
  release();
  await assert.rejects(completion, error);
  assert.equal(active, 0);
  assert.equal(published, 0);
});
test("transfer groups cap file count and bytes, with oversized single-file compatibility", async () => {
  const rows = Array.from({ length: 11 }, (_, i) => ({
    code: i.toString(4).padStart(3, "0"),
    action: "copy",
    target: "remote",
    record: { ...row(i.toString(4).padStart(3, "0")), bytes: 4 * 1024 * 1024 },
  }));
  const groups = [];
  for await (const group of transfer_groups(rows)) groups.push(group);
  assert.deepEqual(
    groups.map((g) => g.length),
    [3, 3, 3, 2],
  );
  const big = {
    ...rows[0],
    record: { ...rows[0].record, bytes: 16 * 1024 * 1024 },
  };
  const sizes = [];
  for await (const group of transfer_groups([big, ...rows.slice(1, 3)]))
    sizes.push(group.length);
  assert.deepEqual(sizes, [1, 2]);
});
test("pipeline overlaps source preparation with destination writes while each owner stays serial", async () => {
  const events = [];
  let sourceBusy = 0,
    targetBusy = 0;
  const left = {
    read_many: async (records) => {
      assert.equal(sourceBusy++, 0);
      events.push("read");
      await new Promise((r) => setTimeout(r, 15));
      sourceBusy--;
      return records.map((record) => ({
        record,
        trusted: true,
        data: "payload",
      }));
    },
  };
  const right = {
    write_many: async (records) => {
      assert.equal(targetBusy++, 0);
      events.push("write-start");
      await new Promise((r) => setTimeout(r, 40));
      events.push("write-end");
      targetBusy--;
      return records.map(() => ({ stored: true }));
    },
  };
  const rows = Array.from({ length: 12 }, (_, i) => ({
    code: i.toString(4).padStart(3, "0"),
    target: "remote",
    record: row(i.toString(4).padStart(3, "0")),
    expected: null,
    alternate: null,
    action: "copy",
  }));
  const job = {
    progress: {
      files_total: 12,
      files_processed: 0,
      bytes_total: 1200,
      bytes_transferred: 0,
    },
    trusted: 0,
    verified: 0,
    recovered: 0,
  };
  await transfer_mesh_plan(job, left, right, rows, () => {});
  assert.ok(
    events.indexOf("read", 1) < events.indexOf("write-end"),
    "next source group must start before the first write finishes",
  );
  assert.equal(job.progress.files_processed, 12);
  assert.equal(job.performance.files_transferred, 12);
  assert.ok(job.performance.files_per_second > 0);
});

test("page contracts reject stale snapshots, duplicate records, invalid cursors and extra fields", () => {
  const valid = {
    snapshot: "token",
    after: "",
    records: [row("00")],
    next_cursor: null,
  };
  check_mesh_page(valid, "", "token");
  for (const bad of [
    { ...valid, snapshot: "old" },
    { ...valid, records: [row("00"), row("00")] },
    { ...valid, next_cursor: "01" },
    { ...valid, records: [{ ...row("00"), private: "excluded" }] },
  ])
    assert.throws(() => check_mesh_page(bad, "", "token"));
});

test("full catalogs and disk-spooled plans enforce v3 masks and separate v2", async (t) => {
  const record = {
    ...row("0030"),
    window_sha256: "c".repeat(64),
    neighbor_mask: 0xffffff,
  };
  const source = { ...identity, version: 5, profile: v3, records: [record] };
  const dest = { ...source, records: [] };
  const legacy = { ...dest, version: 4, profile: v2 };
  assert.deepEqual(plan_mesh_sync(source, dest).records, [record]);
  assert.throws(() => plan_mesh_sync(legacy, source));
  assert.throws(() => plan_mesh_sync(source, legacy));
  assert.throws(() => plan_mesh_sync({ ...source, version: 4 }, dest));
  const file = await MeshPlanFile.create();
  t.after(() => file.dispose());
  await file.add({
    record,
    code: record.short_code,
    target: "remote",
    action: "copy",
    alternate: null,
    expected: null,
  });
  await file.finish();
  assert.deepEqual((await Array.fromAsync(file.rows(5)))[0].record, record);
  await assert.rejects(file.rows(4).next(), /incompatible/);
});
