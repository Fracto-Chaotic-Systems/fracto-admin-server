import { randomUUID, createHash } from "node:crypto";
import { trace_methods } from "@fracto/sdk/utils/TelemetryContext.js";
import { normalize_peer } from "@fracto/sdk/utils/SyncPeers.js";
import {
  compatible_meshes,
  mesh_sync_error as fail,
} from "@fracto/sdk/terrain/SyncProtocol.js";
import { stable_json } from "@fracto/sdk/terrain/Identity.js";
import { PagedMeshClient, merged_meshes } from "./mesh_sync_paged_client.js";
import { MeshPlanFile } from "./mesh_sync_plan_file.js";
import { transfer_mesh_plan } from "./mesh_sync_transfer.js";

const fingerprint = () => createHash("sha256");
export class PagedMeshSyncJobs {
  constructor({ local, remote, peers }) {
    Object.assign(this, { local, remote, peers });
    this.jobs = new Map();
    trace_methods(this, {
      preview: "mesh.share.preview",
      synchronize: "mesh.share",
    });
  }
  get(id) {
    const job = this.jobs.get(id);
    if (!job) throw fail("sync_job_not_found", 404);
    const { peer, completion, hashes, cancel_requested, ...view } = job;
    return view;
  }
  active(job) {
    if (job.cancel_requested) throw fail("mesh_sync_cancelled");
  }
  busy() {
    return [...this.jobs.values()].some((j) =>
      ["checking", "applying", "cancelling"].includes(j.status),
    );
  }
  create(url) {
    const server_url = normalize_peer(url),
      peer = this.peers().get(server_url);
    if (!peer) throw fail("sync_peer_not_configured", 400);
    if (this.busy()) throw fail("mesh_sync_busy");
    while (this.jobs.size >= 3) this.jobs.delete(this.jobs.keys().next().value);
    const job = {
      id: randomUUID(),
      server_url,
      peer,
      status: "checking",
      phase: "Opening paged mesh inventories",
      created_at: Date.now(),
    };
    this.jobs.set(job.id, job);
    job.completion = this.preview(job).catch((e) => this.failed(job, e));
    return this.get(job.id);
  }
  failed(job, e) {
    job.failure_phase = job.phase;
    job.status =
      e.code === "mesh_sync_cancelled"
        ? "cancelled"
        : job.transfer_started
          ? "partial"
          : "failed";
    job.error = e.status ? e.code : "mesh_sync_failed";
    if (job.error !== "mesh_sync_cancelled")
      console.warn(
        JSON.stringify({
          event: "mesh_sync_failed",
          code: job.error,
          phase: job.phase,
          side: job.inventory_progress?.side,
          kind: [
            "Error",
            "TypeError",
            "RangeError",
            "AbortError",
            "TimeoutError",
          ].includes(e.name)
            ? e.name
            : "Error",
        }),
      );
    delete job.inventory_progress;
  }
  cancel(id) {
    const job = this.jobs.get(id);
    if (!job) throw fail("sync_job_not_found", 404);
    if (["checking", "applying", "cancelling"].includes(job.status)) {
      job.cancel_requested = true;
      job.status = "cancelling";
    }
    return this.get(id);
  }
  async clients(job) {
    const [a, b] = await Promise.all([
      this.local("/identity"),
      this.remote(job.peer, "/identity"),
    ]);
    compatible_meshes(a, b);
    const update = (state) => {
      job.inventory_progress = state;
      job.phase = "Comparing mesh inventory pages";
    };
    const left = new PagedMeshClient(
      (p, b) => this.local(p, b),
      "local",
      update,
      () => this.active(job),
    );
    const right = new PagedMeshClient(
      (p, b) => this.remote(job.peer, p, b),
      "remote",
      update,
      () => this.active(job),
    );
    left.mode = a.catalog_modes?.includes("metadata-v1")
      ? "metadata-v1"
      : "validated-v1";
    right.mode = b.catalog_modes?.includes("metadata-v1")
      ? "metadata-v1"
      : "validated-v1";
    try {
      await left.open();
      await right.open();
      compatible_meshes(left.identity, right.identity);
      return [left, right];
    } catch (error) {
      await Promise.allSettled([left.close(), right.close()]);
      throw error;
    }
  }
  async compare(job, left, right, preferred = "local", plan) {
    const summary = {
      conflicts: [],
      conflict_count: 0,
      skipped: 0,
      tables: [],
      progress: {
        files_total: 0,
        files_processed: 0,
        bytes_total: 0,
        bytes_transferred: 0,
      },
    };
    const levels = new Map(),
      union = fingerprint();
    for await (const [a, b] of merged_meshes(left, right)) {
      this.active(job);
      const eligible =
        left.identity?.profile?.version >= 2 ? ["ready"] : ["ready", "stale"];
      const av = a && eligible.includes(a.status),
        bv = b && eligible.includes(b.status);
      summary.skipped += Number(Boolean(a && !av)) + Number(Boolean(b && !bv));
      if (!av && !bv) continue;
      const conflict = av && bv && a.sha256 !== b.sha256;
      if (conflict) {
        summary.conflict_count++;
        if (summary.conflicts.length < 200)
          summary.conflicts.push({
            table: a.short_code,
            local_key: a.sha256,
            remote_key: b.sha256,
            columns: ["gzip checksum"],
          });
      }
      const winner = av && (!bv || !conflict || preferred === "local") ? a : b;
      union.update(stable_json(winner) + "\n");
      const target = winner === a ? "remote" : "local",
        current = target === "local" ? a : b;
      const needs_copy =
        winner.status !== "ready" ||
        current?.status !== "ready" ||
        current.sha256 !== winner.sha256;
      if (needs_copy) {
        summary.progress.files_total++;
        summary.progress.bytes_total += winner.bytes;
        if (!Number.isSafeInteger(summary.progress.bytes_total))
          throw fail("mesh_transfer_limit", 413);
      }
      if (plan)
        await plan.add({
          code: winner.short_code,
          target,
          record: winner,
          expected: current?.sha256 || null,
          alternate: current || null,
          action: needs_copy ? "copy" : "keep",
        });
      const level = winner.short_code.length,
        row = levels.get(level) || {
          name: `L${level}`,
          local_rows: 0,
          remote_rows: 0,
          merged_rows: 0,
        };
      row.local_rows += Number(Boolean(av));
      row.remote_rows += Number(Boolean(bv));
      row.merged_rows++;
      levels.set(level, row);
    }
    summary.tables = [...levels.values()].sort(
      (a, b) => Number(a.name.slice(1)) - Number(b.name.slice(1)),
    );
    for (const key of ["trusted", "verified", "recovered", "unverified"])
      summary[key] = (left.counts?.[key] || 0) + (right.counts?.[key] || 0);
    return {
      summary,
      hashes: [left.digest, right.digest],
      union: union.digest("hex"),
    };
  }
  async preview(job) {
    let clients, result;
    try {
      clients = await this.clients(job);
      result = await this.compare(job, ...clients);
    } finally {
      if (clients) await Promise.allSettled(clients.map((c) => c.close()));
    }
    this.active(job);
    Object.assign(job, result.summary, {
      hashes: result.hashes,
      status: "ready",
      ready_at: Date.now(),
      phase: "Ready to share mesh files",
    });
    delete job.inventory_progress;
  }
  apply(id, preferred) {
    const job = this.jobs.get(id);
    if (!job || job.status !== "ready") throw fail("sync_plan_not_ready");
    if (Date.now() - job.ready_at > 1800000) throw fail("sync_plan_expired");
    if (job.conflict_count && !["local", "remote"].includes(preferred))
      throw fail("choose_conflict_server", 400);
    if (preferred != null && !["local", "remote"].includes(preferred))
      throw fail("invalid_conflict_server", 400);
    if (this.busy()) throw fail("mesh_sync_busy");
    job.status = "applying";
    job.phase = "Rechecking paged inventories";
    job.completion = this.synchronize(job, preferred || "local").catch((e) =>
      this.failed(job, e),
    );
    return this.get(id);
  }
  async synchronize(job, preferred) {
    let clients, plan;
    try {
      clients = await this.clients(job);
      plan = await MeshPlanFile.create();
      const [left, right] = clients;
      const result = await this.compare(job, left, right, preferred, plan);
      await plan.finish();
      if (result.hashes.some((hash, i) => hash !== job.hashes[i]))
        throw fail("mesh_snapshot_changed");
      job.progress = result.summary.progress;
      job.recovered = 0;
      job.verified = 0;
      job.trusted = 0;
      delete job.inventory_progress;
      const expected_hash = await transfer_mesh_plan(
        job,
        left,
        right,
        plan.rows(left.identity.version),
        () => this.active(job),
      );
      job.phase = "Verifying paged mesh checksums";
      await Promise.all(clients.map((c) => c.reset()));
      for (const client of clients) {
        const hash = fingerprint();
        for await (const row of client.records())
          if (row.status === "ready") hash.update(stable_json(row) + "\n");
        if (hash.digest("hex") !== expected_hash)
          throw fail("mesh_verification_failed");
      }
      this.active(job);
      job.status = "completed";
      job.phase = "Both servers have matching mesh files";
      job.finished_at = Date.now();
      delete job.inventory_progress;
    } finally {
      if (clients) await Promise.allSettled(clients.map((c) => c.close()));
      if (plan) await plan.dispose();
    }
  }
}
