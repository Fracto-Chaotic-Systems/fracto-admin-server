import { createHash } from "node:crypto";
import { trace_activity } from "@fracto/sdk/utils/TelemetryContext.js";
import { local_target } from "@fracto/sdk/utils/TelemetryHttp.js";
import { MESH_BATCH_FILES } from "@fracto/sdk/terrain/SyncProtocol.js";
import { stable_json } from "@fracto/sdk/terrain/Identity.js";

// Leave room for portable headers produced during legacy recovery.
const TARGET_BYTES = 12 * 1024 * 1024;

export async function* transfer_groups(rows) {
  let group = [],
    bytes = 0;
  for await (const row of rows) {
    const first = group[0],
      max = row.action === "keep" ? 256 : MESH_BATCH_FILES;
    if (
      first &&
      (row.action !== first.action ||
        row.target !== first.target ||
        group.length >= max ||
        (row.action === "copy" && bytes + row.record.bytes > TARGET_BYTES))
    ) {
      yield group;
      group = [];
      bytes = 0;
    }
    group.push(row);
    bytes += row.record.bytes;
  }
  if (group.length) yield group;
}

/** At most two groups in flight; one request at a time per reserved owner. */
export async function ordered_pipeline(groups, run, consume, active) {
  const pending = [];
  let failure;
  const check = () => {
    if (failure) throw failure;
    active();
  };
  const flush = async () => {
    const result = await pending.shift();
    if (result.error) throw result.error;
    await consume(result.value);
  };
  try {
    for await (const group of groups) {
      check();
      pending.push(
        Promise.resolve()
          .then(() => {
            check();
            return run(group, check);
          })
          .then(
            (value) => ({ value }),
            (error) => {
              failure ||= error;
              return { error };
            },
          ),
      );
      if (pending.length >= 2) await flush();
    }
    while (pending.length) await flush();
  } finally {
    await Promise.allSettled(pending);
  }
}

class OwnerGates {
  tails = new Map();
  run(owner, fn, check) {
    const task = (this.tails.get(owner) || Promise.resolve()).then(() => {
      check();
      return fn();
    });
    this.tails.set(
      owner,
      task.then(
        () => undefined,
        () => undefined,
      ),
    );
    return task;
  }
}

export async function transfer_mesh_plan(job, left, right, rows, active) {
  const gates = new OwnerGates(),
    union = createHash("sha256");
  job.performance = {
    started_at: Date.now(),
    files_transferred: 0,
    files_per_second: 0,
    source_ms: 0,
    destination_ms: 0,
  };
  const count = (result) => {
    for (const key of ["trusted", "verified", "recovered"])
      job[key] += Number(Boolean(result[key]));
  };
  const timed = async (kind, fn) => {
    const t = Date.now();
    try {
      return await fn();
    } finally {
      job.performance[kind] += Date.now() - t;
    }
  };
  const progress = (records) => {
    job.performance.files_transferred += records.length;
    job.performance.files_per_second =
      job.performance.files_transferred /
      (Math.max(1, Date.now() - job.performance.started_at) / 1000);
  };
  const publish = async (target, transfers, check) => {
    if (!transfers.length) return;
    await gates.run(
      target,
      () => {
        check();
        job.phase = `Sharing ${transfers.length} mesh file${transfers.length === 1 ? "" : "s"}`;
        job.transfer_started = true;
        return trace_activity("mesh.share", async span => {
          const value = await timed("destination_ms", () => target.write_many(transfers));
          span.event("peer_acknowledged", {itemCount: transfers.length, bytes: transfers.reduce((n,item)=>n+item.record.bytes,0)});
          span.end("completed", {itemCount: transfers.length, bytes: transfers.reduce((n,item)=>n+item.record.bytes,0)});
          return value;
        }, {target: local_target(job.peer?.endpoint || job.server_url), direction: target === right ? "outbound" : "inbound", itemCount:transfers.length});
      },
      check,
    );
    for (const item of transfers) {
      job.progress.files_processed++;
      job.progress.bytes_transferred += item.record.bytes;
    }
    progress(transfers);
  };
  const run = async (group, check) => {
    if (group[0].action === "keep") return group.map((row) => row.record);
    const source = group[0].target === "local" ? right : left,
      target = source === left ? right : left;
    const prepared = await gates.run(
      source,
      () => {
        job.phase = `Preparing ${group.length} mesh file${group.length === 1 ? "" : "s"}`;
        return timed("source_ms", () =>
          source.read_many(group.map((row) => row.record)),
        );
      },
      check,
    );
    const outcomes = Array(group.length).fill(null),
      transfers = [],
      fallback = [];
    for (const [i, result] of prepared.entries()) {
      count(result);
      const row = group[i];
      job.progress.bytes_total -= row.record.bytes;
      if (result.record.status === "ready") {
        job.progress.bytes_total += result.record.bytes;
        outcomes[i] = result.record;
        transfers.push({
          record: result.record,
          data: result.data,
          expected: row.expected,
          validation: result.validation,
        });
      } else fallback.push({ i, row, result });
    }
    await publish(target, transfers, check);
    for (const { i, row, result } of fallback) {
      check();
      if (row.alternate && ["ready", "stale"].includes(row.alternate.status)) {
        const [other] = await gates.run(
          target,
          () => timed("source_ms", () => target.read_many([row.alternate])),
          check,
        );
        count(other);
        if (other.record.status === "ready") {
          job.progress.bytes_total += other.record.bytes;
          outcomes[i] = other.record;
          await publish(
            source,
            [
              {
                record: other.record,
                data: other.data,
                expected: result.record.sha256,
                validation: other.validation,
              },
            ],
            check,
          );
          continue;
        }
      }
      job.skipped = (job.skipped || 0) + 1;
      job.progress.files_processed++;
    }
    return outcomes;
  };
  await ordered_pipeline(
    transfer_groups(rows),
    run,
    async (records) => {
      for (const record of records)
        if (record) union.update(stable_json(record) + "\n");
    },
    active,
  );
  return union.digest("hex");
}
