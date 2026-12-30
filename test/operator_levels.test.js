import test from "node:test";
import assert from "node:assert/strict";
import { MeshLevelCoordinator } from "../handlers/mesh_levels.js";
test("operator preparation diagnoses a reachable pre-operator peer before trying to enable it", async () => {
  const control = new MeshLevelCoordinator({
    peers: () => new Map([["peer", "server"]]),
    local: async () => ({ revision: "r", operator_v3: { run: "a", enabled: true } }),
    remote: async (_, route) => {
      assert.equal(route, "/level-policy/status");
      return { levels: [] };
    },
  });
  await assert.rejects(
    control.prepareOperator({ level: 0, expected_revision: "r" }),
    /mesh_policy_upgrade_required/,
  );
});
test("operator exchanges bounded source pages only with the enrolled peer", async () => {
  const local = {
    revision: "r",
    operator_v3: { run: "a", enabled: true, counts: {}, digests: {} },
  };
  const peer = { ...local, levels: [7] };
  const pages = [];
  const control = new MeshLevelCoordinator({
    peers: () => new Map([["peer", "server"]]),
    local: async (path, b) =>
      b.action === "status"
        ? local
        : { rows: [["00000000", "a".repeat(64)]], count: 1, scanned: 1 },
    remote: async (host, path, b) => {
      assert.equal(host, "server");
      if (path.endsWith("/status")) return peer;
      pages.push(b);
      return { count: 1, scanned: 1 };
    },
  });
  const prepare = (level) =>
    control.prepareOperator({ level, expected_revision: "r" });
  await assert.rejects(prepare(7), /overlapping_mesh_levels/);
  await assert.rejects(prepare(2));
  await assert.rejects(control.peer("operator-page", {}, "other"));
  assert.deepEqual(await prepare(8), { scanned: 1, count: 1 });
  assert.equal(pages.length, 1);
  assert.equal(pages[0].run, "a");
});

test("local operator publishes one index descriptor without paging numerical sources", async () => {
  const sent = [];
  const local = {operator_v3:{run:"r",counts:{16:20000000},digests:{}}};
  const control = new MeshLevelCoordinator({
    peers: () => new Map([["peer","server"]]),
    local: async (_,b) => {
      assert.equal(b.offset,0);
      return {indexed:true,count:20000000,scanned:20000000};
    },
    remote: async (_,path,b) => {
      if (path.endsWith("/reserve")) return {granted:true,member:"peer"};
      sent.push(b);
      return {count:b.count,scanned:b.count};
    },
  });
  await control.publishOperator(local,{destination:"server",status:{id:"peer",
    operator_v3:{enabled:true,run:"r",counts:{}}}}, {additions:[16]});
  assert.deepEqual(sent,[{level:16,run:"r",offset:0,indexed:true,count:20000000}]);
});

test("independent indexed peers can record ownership without matching tile totals", async () => {
  const {createHash} = await import("node:crypto");
  const digest = createHash("sha256").update(JSON.stringify(["indexed","r",12,978229])).digest("hex");
  const local = {operator_v3:{run:"r",counts:{12:978229},digests:{12:digest}}};
  const control = new MeshLevelCoordinator({
    local: async () => assert.fail("no source scan"),
    remote: async (_,path) => {
      assert.equal(path,"/level-policy/reserve");
      return {granted:true,member:"peer"};
    },
  });
  const remote = {run:"r",enabled:true,replica_index:true,counts:{12:984602},digests:{12:"different"}};
  const peer = {destination:"receiver",status:{id:"peer",operator_v3:remote}};
  await control.publishOperator(local,peer,{additions:[12]});
  remote.replica_index = false;
  await assert.rejects(control.publishOperator(local,peer,{additions:[12]}),/mesh_operator_mismatch/);
});
