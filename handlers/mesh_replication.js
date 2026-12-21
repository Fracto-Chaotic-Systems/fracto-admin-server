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
    return { code: r.short_code, sha256: r.sha256, status: row.status };
  });
}

// A lease belongs only to the local admin. The peer sees checksums and
// validated bytes, never private queue credentials or destination addresses.
export async function replicate_batch(
  peer,
  destination,
  local = local_mesh_request,
  remote = peer_mesh_request,
) {
  const {
    records,
    lease,
    identity,
    audit,
    parallel = 1,
    retry = 60,
  } = await local("/replication/claim", {
    peer,
    reconcile: true,
  });
  if (audit) {
    let checked = null;
    try {
      const response = await remote(destination, "/replication/check", {
        identity,
        records: audit.records,
      });
      checked = outcomes(audit.records, response, [
        "missing",
        "duplicate",
        "conflict",
        "retry",
      ]);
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
  let receipt;
  let results = records.map((r) => ({
    code: r.short_code,
    sha256: r.sha256,
    status: "retry",
  }));
  try {
    const offer = await remote(destination, "/replication/offer", {
      identity,
      records,
    });
    const statuses = outcomes(records, offer, [
      "missing",
      "duplicate",
      "conflict",
      "retry",
    ]);
    const missing = records.filter((r, i) => statuses[i].status === "missing");
    results = statuses.map((r) =>
      r.status === "missing" ? { ...r, status: "retry" } : r,
    );
    if (missing.length) {
      const { files } = await local("/replication/read", {
        peer,
        lease,
        records: missing,
      });
      if (files.length) {
        const groups =
          parallel === 2 && files.length > 1
            ? [
                files.slice(0, Math.ceil(files.length / 2)),
                files.slice(Math.ceil(files.length / 2)),
              ]
            : [files];
        const responses = await Promise.allSettled(
          groups.map(async (group) => {
            const received = await remote(destination, "/replication/receive", {
              identity,
              files: group,
            });
            const writes = outcomes(
              group.map((f) => f.record),
              received,
              ["stored", "duplicate", "conflict", "retry"],
            );
            results = results.map(
              (r) =>
                writes.find(
                  (w) => w.code === r.code && w.sha256 === r.sha256,
                ) ?? r,
            );
          }),
        );
        const failed = responses.find((r) => r.status === "rejected");
        if (failed) throw failed.reason;
      }
    }
  } catch (error) {
    throw Object.assign(error, { retry });
  } finally {
    receipt = await local("/replication/finish", { peer, lease, results });
  }
  // Only fully acknowledged batches qualify for immediate continuation.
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
    active = new Set(),
    delayed_peers = new Set(),
    next = new Map();
  let cursor = 0;
  const tick = () => {
    for (let i = 0; i < destinations.length && active.size < limit; i++) {
      const [peer, destination] = destinations[cursor];
      cursor = (cursor + 1) % destinations.length;
      if (active.has(peer) || next.get(peer) > Date.now()) continue;
      active.add(peer);
      const started = Date.now();
      run(peer, destination)
        .then((count) => {
          // Idle/partial polls do not prove that a failed peer recovered.
          if (count > 0) delayed_peers.delete(peer);
          const now = Date.now();
          // Empty polls after a burst taper off. Cold peers stay at 2s.
          const previous = cooldown.get(peer);
          const delay =
            count === null
              ? 2000
              : count > 0
                ? Math.min(2000, Math.max(0, now - started - 500))
                : Math.min(2000, Math.max(250, (previous ?? 2000) * 2));
          cooldown.set(peer, delay);
          next.set(peer, now + delay);
        })
        .catch((error) => {
          cooldown.delete(peer);
          next.set(peer, Date.now() + 1000 * (error.retry ?? 60));
          const first_delay = delayed_peers.size === 0;
          delayed_peers.add(peer);
          if (first_delay)
            console.warn("Mesh replication delayed. A retry is scheduled.");
        })
        .finally(() => active.delete(peer));
    }
  };
  const timer = setInterval(tick, 50);
  timer.unref();
  return timer;
}
