import { MESH_BATCH_FILES, OPERATOR_RECEIVE_FILES, OPERATOR_REPLICATION_LANES } from "@fracto/sdk/terrain/SyncProtocol.js";
import {
  replication_candidates,
  replication_peers,
} from "@fracto/sdk/utils/SyncPeers.js";
import { local_mesh_request, peer_mesh_request } from "./mesh_sync.js";

function outcomes(records, response, allowed) {
  const rows = response?.results;
  if (!Array.isArray(rows) || rows.length !== records.length)
    throw Error("invalid_mesh_response");
  return records.map((r, i) => {
    const row = rows[i];
    if (
      row?.code !== r.short_code ||
      row.sha256 !== r.sha256 ||
      !allowed.includes(row.status)
    )
      throw Error("invalid_mesh_response");
    const result = { code: r.short_code, sha256: r.sha256, status: row.status };
    if (row.status === "retry" && typeof row.issue === "string" &&
        /^(mesh_[a-z_]{1,48}|invalid_mesh_file)$/.test(row.issue))
      result.issue = row.issue;
    return result;
  });
}

// A peer on an older release may reject a whole mixed request. Bisect
// only bounded operator batches with content errors, never network failures.
async function isolate(items, send) {
  try {
    return await send(items);
  } catch (error) {
    if (![400, 409, 413, 422].includes(error.status) ||
        ["mesh_jobs_active", "mesh_catalog_incompatible"].includes(error.code))
      throw error;
    if (items.length === 1) {
      const r = items[0].record ?? items[0];
      return [{ code: r.short_code, sha256: r.sha256, status: "retry",
        issue: error.code ?? "mesh_sync_failed" }];
    }
    const mid = Math.ceil(items.length / 2);
    return (await isolate(items.slice(0, mid), send))
      .concat(await isolate(items.slice(mid), send));
  }
}

// Older peers accept eight-file offers and 16 KiB audit requests. Split only
// read-only probes on 413. A failed half invalidates the entire page.
async function probe(remote, destination, path, identity, records, allowed, negotiate) {
  try {
    const response = await remote(destination, path, { identity, records });
    negotiate?.(response.binary === true, response.receiveLimit);
    return outcomes(records, response, allowed);
  } catch (error) {
    if (error.status !== 413 || records.length <= MESH_BATCH_FILES) throw error;
    const mid = Math.ceil(records.length / 2);
    const left = await probe(
      remote,
      destination,
      path,
      identity,
      records.slice(0, mid),
      allowed,
    );
    const right = await probe(
      remote,
      destination,
      path,
      identity,
      records.slice(mid),
      allowed,
    );
    return left.concat(right);
  }
}

// A lease belongs only to the local admin. The peer sees checksums and
// validated bytes, never private queue credentials or destination addresses.
export async function replicate_batch(
  peer,
  destination,
  local = local_mesh_request,
  remote = peer_mesh_request,
  onBacklog,
) {
  const {
    records,
    lease,
    identity,
    audit,
    more,
    pace_ms,
    binaryAvailable,
    lanes,
    parallel = 1,
    retry = 60,
  } = await local("/replication/claim", {
    peer,
    reconcile: true,
  });
  if (audit) {
    let checked = null;
    try {
      checked = await probe(
        remote,
        destination,
        "/replication/check",
        identity,
        audit.records,
        ["missing", "duplicate", "conflict", "retry"],
      );
    } catch {
      // An older or unavailable peer must not stop normal delivery.
      // Failed checks retry the same page on the owner's schedule.
    }
    await local("/replication/checked", {
      peer,
      lease: audit.lease,
      results: checked,
    });
    return 0;
  }
  if (!records.length) return 0;
  const tuned = binaryAvailable && Number.isInteger(lanes) && lanes >= 1 && lanes <= OPERATOR_REPLICATION_LANES;
  if (more) onBacklog?.(pace_ms, tuned ? lanes : undefined);
  const timings = {}, started = performance.now();
  let receipt;
  let results = records.map((r) => ({
    code: r.short_code,
    sha256: r.sha256,
    status: "retry",
  }));
  try {
    let binary = false, writeSize = MESH_BATCH_FILES;
    const offer = (part) => probe(
      remote,
      destination,
      "/replication/offer",
      identity,
      part,
      ["missing", "duplicate", "conflict", "retry"],
      (supported, size) => {
        binary = part === records && supported && binaryAvailable === true;
        if (binary && Number.isInteger(size) && size > 0)
          writeSize = Math.min(size, OPERATOR_RECEIVE_FILES);
      },
    );
    const statuses = binaryAvailable ? await isolate(records, offer) : await offer(records);
    timings.replica_offer_ms = performance.now() - started;
    const missing = records.filter((r, i) => statuses[i].status === "missing");
    results = statuses.map((r) =>
      r.status === "missing" ? { ...r, status: "retry", ...(binaryAvailable && { issue: "mesh_replica_read" }) } : r,
    );
    if (missing.length) {
      const { files } = await local("/replication/read", {
        peer,
        lease,
        records: missing,
        ...(binary && { binary }),
      });
      if (files.length) {
        const groups =
          !tuned && parallel === 2 && files.length > 1
            ? [
                files.slice(0, Math.ceil(files.length / 2)),
                files.slice(Math.ceil(files.length / 2)),
              ]
            : [files];
        const transferring = performance.now();
        const responses = await Promise.allSettled(
          groups.map(async (group) => {
            const transfer = async (part) => outcomes(
              part.map((f) => f.record),
              await remote(destination, "/replication/receive", { identity, files: part }),
              ["stored", "duplicate", "conflict", "retry"],
            );
            // A tuned lane owns one request at a time. Preserve earlier
            // receipts if a later chunk fails during a rolling upgrade.
            const width = tuned ? writeSize : group.length;
            for (let i = 0; i < group.length; i += width) {
              const part = group.slice(i, i + width);
              const writes = binaryAvailable ? await isolate(part, transfer) : await transfer(part);
              const byCode = new Map(writes.map(w => [w.code, w]));
              results = results.map(r => byCode.get(r.code) ?? r);
            }
          }),
        );
        timings.replica_transfer_ms = performance.now() - transferring;
        const failed = responses.find((r) => r.status === "rejected");
        if (failed) throw failed.reason;
      }
    }
  } catch (error) {
    if (binaryAvailable)
      for (const r of results)
        if (r.status === "retry") r.issue = error.code ?? "mesh_connection_failed";
    throw Object.assign(error, { retry });
  } finally {
    timings.replica_batch_ms = performance.now() - started;
    receipt = await local("/replication/finish", {
      peer, lease, results, ...(binaryAvailable && { timings }),
    });
  }
  // Per-file retries already have durable deadlines. Keep other operator
  // batches moving, including an old backlog behind one unavailable level.
  if (binaryAvailable && receipt?.count === records.length && more)
    return results.filter(r => r.status === "stored" || r.status === "duplicate").length;
  // Legacy peers retain their conservative polling behavior.
  if (
    receipt?.count !== records.length ||
    results.some((r) => r.status !== "stored" && r.status !== "duplicate")
  )
    return null;
  return records.length;
}

// Keep the full inbound address book for shared-token identity challenges.
// Only poll the selected partner in the paired flight.
export function deliveryPeers(env = process.env) {
  return env.FRACTO_MESH_FLIGHT_MEMBER
    ? replication_peers(env)
    : replication_candidates(env);
}
export function start_replication(
  peers = deliveryPeers(),
  run = replicate_batch,
  limit = Number(process.env.FRACTO_MESH_ACTIVE_PEERS ?? 2),
) {
  if (!peers.size) return;
  if (![1, 2].includes(limit))
    throw Error("FRACTO_MESH_ACTIVE_PEERS must be 1 or 2");
  const destinations = [...peers],
    cooldown = new Map(),
    active = new Map(),
    backlog = new Map(),
    blocked = new Map(),
    pacedUntil = new Map(),
    failures = new Map(),
    delayed_peers = new Set(),
    next = new Map();
  let cursor = 0,
    running = 0;
  const tick = () => {
    // First give each ready peer a turn. Use spare capacity only when a
    // claim found another eligible row beyond its lease.
    for (const extra of [false, true]) {
      for (let i = 0; i < destinations.length; i++) {
        if (destinations.length > 1 && running >= limit) break;
        const [peer, destination] = destinations[cursor];
        cursor = (cursor + 1) % destinations.length;
        const lanes = active.get(peer) ?? 0;
        // Only a paired operator claim advertises a live lane budget.
        // Multi-peer and legacy schedulers retain their global cap.
        const capacity = destinations.length === 1 ? backlog.get(peer) ?? limit : limit;
        if (running >= capacity || (extra ? !lanes || !backlog.has(peer) : lanes !== 0)) continue;
        if (next.get(peer) > Date.now() || blocked.get(peer) > Date.now() ||
            pacedUntil.get(peer) > Date.now())
          continue;
        backlog.delete(peer);
        active.set(peer, lanes + 1);
        running++;
        const started = Date.now();
        run(peer, destination, undefined, undefined, (interval, parallel) => {
          backlog.set(peer, Number.isInteger(parallel) && parallel >= 1 &&
            parallel <= OPERATOR_REPLICATION_LANES ? parallel : limit);
          // Space claim starts, not completions. Slow transfers can overlap.
          if (Number.isSafeInteger(interval) && interval > 0 && interval <= 10000)
            pacedUntil.set(peer, Math.max(pacedUntil.get(peer) ?? 0, started + interval));
        })
          .then((count) => {
            // Idle/partial polls do not prove that a failed peer recovered.
            const now = Date.now();
            // A late success on the other lane cannot cancel retry backoff.
            if (blocked.get(peer) > now) return;
            if (count > 0) {
              delayed_peers.delete(peer);
              failures.delete(peer);
            }
            if (count === null) blocked.set(peer, now + 2000);
            // Empty polls after a burst taper off. Cold peers stay at 2s.
            const previous = cooldown.get(peer);
            const delay =
              count === null
                ? 2000
                : count > 0
                  ? 0
                  : Math.min(2000, Math.max(250, (previous ?? 2000) * 2));
            cooldown.set(peer, delay);
            next.set(peer, now + delay);
          })
          .catch((error) => {
            cooldown.delete(peer);
            const now = Date.now();
            // Simultaneous failures count as one offline interval.
            if (!(blocked.get(peer) > now)) {
              const streak = failures.get(peer) ?? 0;
              const base = 1000 * (error.retry ?? 60);
              failures.set(peer, Math.min(5, streak + 1));
              blocked.set(peer, now + Math.max(base, Math.min(300000, base * 2 ** streak)));
            }
            const first_delay = delayed_peers.size === 0;
            delayed_peers.add(peer);
            if (first_delay)
              console.warn("Mesh replication delayed. A retry is scheduled.");
          })
          .finally(() => {
            running--;
            active.set(peer, active.get(peer) - 1);
          });
      }
    }
  };
  const timer = setInterval(tick, 50);
  timer.unref();
  return timer;
}
