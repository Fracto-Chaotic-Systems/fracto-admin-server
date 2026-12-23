import fs from "node:fs/promises";
import { createReadStream } from "node:fs";
import path from "node:path";
import os from "node:os";
import {
  check_mesh_record,
  mesh_sync_error as fail,
} from "@fracto/sdk/terrain/SyncProtocol.js";

/** Apply spools a bounded stream to disk before any remote file is changed. */
export class MeshPlanFile {
  static async create() {
    try {
      const base = path.resolve(
        process.env.FRACTO_MESH_SYNC_PLAN_DIR || os.tmpdir(),
      );
      await fs.mkdir(base, { recursive: true });
      const folder = await fs.mkdtemp(path.join(base, "fracto-mesh-plan-"));
      const plan = new MeshPlanFile();
      Object.assign(plan, {
        base,
        folder,
        file: path.join(folder, "plan.jsonl"),
        buffer: [],
      });
      try {
        plan.handle = await fs.open(plan.file, "wx", 0o600);
        return plan;
      } catch (error) {
        await plan.dispose();
        throw error;
      }
    } catch {
      throw fail("mesh_plan_storage_failed", 507);
    }
  }
  async add(row) {
    this.buffer.push(JSON.stringify(row) + "\n");
    if (this.buffer.length >= 1024) await this.flush();
  }
  async flush() {
    if (!this.buffer.length) return;
    try {
      const disk = await fs.statfs(this.folder);
      if (disk.bavail * disk.bsize < 32 * 1024 * 1024)
        throw Error("Insufficient plan storage");
      await this.handle.writeFile(this.buffer.join(""));
      this.buffer = [];
    } catch {
      throw fail("mesh_plan_storage_failed", 507);
    }
  }
  async finish() {
    try {
      await this.flush();
      await this.handle.sync();
      await this.handle.close();
      this.handle = null;
    } catch {
      throw fail("mesh_plan_storage_failed", 507);
    }
  }
  async *rows(version) {
    let pending = "";
    for await (const chunk of createReadStream(this.file, {
      encoding: "utf8",
      highWaterMark: 65536,
    })) {
      const lines = (pending + chunk).split("\n");
      pending = lines.pop();
      if (pending.length > 16384) throw fail("mesh_plan_storage_failed", 507);
      for (const line of lines) {
        if (!line || line.length > 16384)
          throw fail("mesh_plan_storage_failed", 507);
        const row = JSON.parse(line);
        check_mesh_record(row.record, version);
        if (
          !["ready", "stale"].includes(row.record.status) ||
          !["keep", "copy"].includes(row.action) ||
          !["local", "remote"].includes(row.target) ||
          row.code !== row.record.short_code ||
          (row.expected !== null && !/^[a-f0-9]{64}$/.test(row.expected))
        )
          throw fail("mesh_plan_storage_failed", 507);
        if (row.alternate !== null) {
          check_mesh_record(row.alternate, version);
          if (row.alternate.short_code !== row.code)
            throw fail("mesh_plan_storage_failed", 507);
        }
        yield row;
      }
    }
    if (pending) throw fail("mesh_plan_storage_failed", 507);
  }
  async dispose() {
    await this.handle?.close();
    const resolved = path.resolve(this.folder);
    if (
      path.dirname(resolved) !== this.base ||
      !path.basename(resolved).startsWith("fracto-mesh-plan-")
    )
      throw Error("Unsafe temporary plan directory");
    await fs.rm(resolved, { recursive: true, force: true });
  }
}
