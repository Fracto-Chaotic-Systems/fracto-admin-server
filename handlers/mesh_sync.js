import { REPLICA_TYPE, decodeReplica } from "@fracto/sdk/terrain/ReplicaFrames.js";
import {
  check_mesh_record,
  WINDOW_SYNC_VERSION,
  check_mesh_identity,
} from "@fracto/sdk/terrain/SyncProtocol.js";
import { local_configuration_request } from "./server_configuration.js";
import {
  MeshLevelCoordinator,
  create_mesh_levels_router as levels_router,
} from "./mesh_levels.js";
import express from "express";
import { randomUUID, createHash } from "node:crypto";
import {
  configured_peers,
  replication_candidates,
  normalize_peer,
  require_sync_peer,
} from "@fracto/sdk/utils/SyncPeers.js";
import { internal_service_headers } from "@fracto/sdk/utils/ServiceAuthorization.js";
import { acquire_mesh_session } from "./mesh_sync_session.js";
import { PagedMeshSyncJobs } from "./mesh_sync_paged.js";
import { mesh_request as request } from "./mesh_sync_transport.js";
import {
  stable_json,
  valid_source_generation,
} from "@fracto/sdk/terrain/Identity.js";

const LIMIT = 24 * 1024 * 1024;
const fail = (code, status = 409) =>
  Object.assign(new Error(code), { code, status });
const hash = (value) =>
  createHash("sha256").update(stable_json(value)).digest("hex");
const error_code = (e) => (e.status ? e.code : "mesh_sync_failed");
const safe = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (e) {
    res
      .status(e.status || 503)
      .json({ error: error_code(e), ...(e.details && { details: e.details }) });
  }
};

export const local_mesh_request = (path, body = {}, on_progress) => {
  if (!process.env.FRACTO_INTERNAL_SERVICE_TOKEN)
    throw fail("mesh_internal_token_missing", 503);
  const send = (action, payload = {}) =>
    request(
      `http://127.0.0.1:${Number(process.env.FRACTO_TILES_PORT || 3004)}/internal/mesh-sync${action}`,
      payload,
      internal_service_headers(),
    );
  return path === "/sessions"
    ? acquire_mesh_session(send, on_progress)
    : send(path, body);
};
// Some labs use one sync credential for multiple endpoints. Confirm an
// opaque per-destination process ID back at a configured endpoint before
// using its settings. Never accept a caller-supplied address or peer key.
const replicaIds = new Map();
function replicaId(peer) {
  if (!replicaIds.has(peer.endpoint))
    replicaIds.set(peer.endpoint, randomUUID());
  return replicaIds.get(peer.endpoint);
}
const proof = (id, nonce) =>
  createHash("sha256")
    .update(id + "." + nonce)
    .digest("hex");
export const peer_mesh_request = (peer, path, body = {}, on_progress) => {
  const send = (action, payload = {}) =>
    request(`${peer.endpoint}/mesh-sync/peer${action}`, payload, {
      "x-fracto-sync-token": peer.token,
      ...((action.startsWith("/replication/") ||
        action.startsWith("/level-policy/")) &&
      action !== "/replication/identify"
        ? { "x-fracto-replica-id": replicaId(peer) }
        : {}),
    });
  return path === "/sessions"
    ? acquire_mesh_session(send, on_progress)
    : send(path, body);
};

export function create_mesh_peer_router({
  local = local_mesh_request,
  peers = () => configured_peers(),
  replicationPeers = replication_candidates(),
  levels = mesh_level_coordinator,
} = {}) {
  const router = express.Router(),
    sessions = new Map();
  const confirmed = new Map();
  const authorizeReplica = require_sync_peer(() => replicationPeers);
  router.post(
    "/replication/identify",
    authorizeReplica,
    express.json({ limit: "1kb" }),
    safe(async (req, res) => {
      const nonce = req.body?.nonce;
      if (typeof nonce !== "string" || !/^[a-f0-9-]{36}$/.test(nonce))
        throw fail("invalid_mesh_request", 400);
      res.json({
        proofs: req.sync_peer_keys.map((key) =>
          proof(replicaId(replicationPeers.get(key)), nonce),
        ),
      });
    }),
  );
  async function sourceKey(
    req,
    candidates = replicationPeers,
    identify = "/replication/identify",
  ) {
    const keys = req.sync_peer_keys.filter((key) => candidates.has(key));
    if (!keys.length) throw fail("sync_peer_unauthorized", 403);
    if (keys.length === 1) return keys[0];
    const id = req.get("x-fracto-replica-id");
    if (!id || !/^[a-f0-9-]{36}$/.test(id))
      throw fail("sync_peer_unauthorized", 403);
    for (const key of keys) if (confirmed.get(key) === id) return key;
    const nonce = randomUUID();
    // A fresh challenge prevents a different peer with the same lab
    // credential from simply claiming the first configured address.
    try {
      const key = await Promise.any(
        keys.map(async (key) => {
          let answer;
          try {
            answer = await peer_mesh_request(candidates.get(key), identify, {
              nonce,
            });
          } catch (error) {
            // Older level-policy peers expose the same process identity proof
            // only through replication. Keep the nonce and destination binding;
            // never fall back after an actual credential or proof rejection.
            if (
              identify !== "/level-policy/identify" ||
              (![
                "mesh_peer_origin_rejected",
                "mesh_catalog_incompatible",
              ].includes(error.code) &&
                error.status !== 404)
            )
              throw error;
            answer = await peer_mesh_request(
              candidates.get(key),
              "/replication/identify",
              { nonce },
            );
          }
          if (
            !Array.isArray(answer.proofs) ||
            !answer.proofs.includes(proof(id, nonce))
          )
            throw fail("sync_peer_unauthorized", 403);
          return key;
        }),
      );
      confirmed.set(key, id);
      return key;
    } catch {
      throw fail("sync_peer_unauthorized", 403);
    }
  }
  for (const action of ["offer", "receive", "status", "check"]) {
    const path = "/replication/" + action;
    router.post(
      path,
      authorizeReplica,
      ...(action === "receive" ? [express.raw({
        type: REPLICA_TYPE, limit: "17mb", inflate: false,
      })] : []),
      // 64 window identities plus the v3 flight envelope exceed 16 KiB.
      express.json({
        limit:
          action === "receive" ? LIMIT : action === "check" || action === "offer" ? "64kb" : "16kb",
      }),
      safe(async (req, res) =>
        res.json(
          await local(path, {
            ...(Buffer.isBuffer(req.body) ? decodeReplica(req.body) : req.body),
            peer: await sourceKey(req),
          }),
        ),
      ),
    );
  }
  const authorizeLevels = async (req, res, next) => {
    try {
      await levels.onboarding.config();
      const map = levels.registry?.current
        ? levels.authPeers()
        : new Map([...peers(), ...levels.authPeers()]);
      req.mesh_auth_peers = map;
      require_sync_peer(() => map)(req, res, next);
    } catch (error) {
      res
        .status(error.status || 503)
        .json({ error: error.code || "mesh_peer_unavailable" });
    }
  };
  router.post(
    "/level-policy/identify",
    authorizeLevels,
    express.json({ limit: "1kb" }),
    safe(async (req, res) => {
      const nonce = req.body?.nonce;
      if (typeof nonce !== "string" || !/^[a-f0-9-]{36}$/.test(nonce))
        throw fail("invalid_mesh_request", 400);
      res.json({
        proofs: req.sync_peer_keys.map((key) =>
          proof(replicaId(req.mesh_auth_peers.get(key)), nonce),
        ),
      });
    }),
  );
  router.post(
    "/level-policy/configuration/status",
    authorizeLevels,
    express.json({ limit: "1kb" }),
    safe(async (req, res) => {
      const source = await sourceKey(
        req,
        req.mesh_auth_peers,
        "/level-policy/identify",
      );
      if (!levels.peers().has(source))
        throw fail("configuration_peer_not_in_membership", 403);
      res
        .set("Cache-Control", "no-store")
        .json(await local_configuration_request("remote-status"));
    }),
  );
  for (const action of [
    "request",
    "verify",
    "decision",
    "decline",
    "cancel",
    "prepare",
    "apply",
    "finish",
  ]) {
    router.post(
      "/enrollment/" + action,
      express.json({ limit: "64kb" }),
      safe(async (req, res) => {
        res
          .set("Cache-Control", "no-store")
          .json(
            await levels.onboarding.enrollment(
              action,
              req.body || {},
              req.get("x-fracto-enrollment-token"),
            ),
          );
      }),
    );
  }
  for (const action of ["status", "prepare", "apply", "finish"]) {
    router.post(
      "/level-policy/membership/" + action,
      authorizeLevels,
      express.json({ limit: "64kb" }),
      safe(async (req, res) => {
        const source =
          action === "status"
            ? null
            : await sourceKey(
                req,
                levels.authPeers(),
                "/level-policy/identify",
              );
        res
          .set("Cache-Control", "no-store")
          .json(
            await levels.onboarding.participant(action, req.body || {}, source),
          );
      }),
    );
  }
  for (const action of ["status", "reserve", "decision", "witness","operator-page"]) {
    router.post(
      "/level-policy/" + action,
      authorizeLevels,
      express.json({ limit: "64kb" }),
      safe(async (req, res) =>
        res
          .set("Cache-Control", "no-store")
          .json(
            await levels.peer(
              action,
              req.body || {},
              action === "status"
                ? null
                : await sourceKey(
                    req,
                    levels.peers(),
                    "/level-policy/identify",
                  ),
            ),
          ),
      ),
    );
  }
  router.use(require_sync_peer(peers), express.json({ limit: LIMIT }));
  router.post("/levels", (_req, res) =>
    res.status(409).json({ error: "mesh_policy_upgrade_required" }),
  );
  router.post(
    "/identity",
    safe(async (_req, res) => res.json(await local("/identity"))),
  );
  const paged_sessions = new Map();
  router.post(
    "/paged-sessions",
    safe(async (req, res) => {
      if (!req.body || Object.keys(req.body).some((k) => k !== "mode"))
        throw fail("invalid_mesh_request", 400);
      const opened = await local("/paged-sessions", req.body);
      if (res.destroyed) {
        await local(`/paged-sessions/${opened.id}/close`).catch(() => {});
        return;
      }
      paged_sessions.clear();
      const id = randomUUID();
      paged_sessions.set(id, { local_id: opened.id, owner: req.sync_owner });
      res.json({ ...opened, id });
    }),
  );
  router.post(
    "/paged-sessions/:id/:action{/:code}",
    safe(async (req, res) => {
      const { id, action, code } = req.params,
        entry = paged_sessions.get(id);
      if (!entry || entry.owner !== req.sync_owner)
        throw fail("mesh_session_expired", 404);
      if (
        ![
          "close",
          "status",
          "heartbeat",
          "reset",
          "page",
          "read",
          "write",
          "prepare",
          "batch-read",
          "batch-write",
        ].includes(action) ||
        (["read", "write", "prepare"].includes(action)
          ? !/^[0-3]{2,34}$/.test(code || "")
          : code !== undefined)
      )
        throw fail("invalid_mesh_request", 400);
      try {
        const value = await local(
          `/paged-sessions/${entry.local_id}/${action}${code ? `/${code}` : ""}`,
          req.body,
        );
        res.json(value.id ? { ...value, id } : value);
      } finally {
        if (action === "close") paged_sessions.delete(id);
      }
    }),
  );
  router.post(
    ["/sessions", "/sessions/start"],
    safe(async (req, res) => {
      const opened = await local(
        req.path === "/sessions/start" ? "/sessions/start" : "/sessions",
      );
      if (res.destroyed) {
        await local(`/sessions/${opened.id}/close`).catch(() => {});
        return;
      }
      // The tiles service owns lease expiry. Only a successful new reservation
      // proves any previous mapping is obsolete; a busy attempt must preserve it.
      sessions.clear();
      const id = randomUUID();
      sessions.set(id, {
        local_id: opened.id,
        owner: req.sync_owner,
      });
      res.json({
        id,
        ...(opened.catalog
          ? { catalog: opened.catalog }
          : { status: opened.status, files_checked: opened.files_checked }),
      });
    }),
  );
  router.post(
    "/sessions/:id/:action{/:code}",
    safe(async (req, res) => {
      const { id, action, code } = req.params;
      const entry = sessions.get(id);
      if (!entry || entry.owner !== req.sync_owner)
        throw fail("mesh_session_expired", 404);
      if (
        !["close", "status", "catalog", "read", "write"].includes(action) ||
        (["read", "write"].includes(action)
          ? !/^[0-3]{2,34}$/.test(code || "")
          : code !== undefined)
      )
        throw fail("invalid_mesh_request", 400);
      try {
        res.json(
          await local(
            `/sessions/${entry.local_id}/${action}${code ? `/${code}` : ""}`,
            req.body,
          ),
        );
      } finally {
        if (action === "close") sessions.delete(id);
      }
    }),
  );
  return router;
}

function validate_catalog(catalog) {
  const windowed = catalog?.version >= WINDOW_SYNC_VERSION;
  if (windowed) check_mesh_identity(catalog);
  if (
    (!windowed &&
      (catalog?.version !== 2 || catalog?.profile?.version !== 1)) ||
    !valid_source_generation(catalog.source_generation) ||
    !/^[a-f0-9]{32}$/.test(catalog.namespace || "") ||
    !Array.isArray(catalog.records) ||
    catalog.records.length > 500000
  )
    throw fail("mesh_catalog_incompatible");
  const seen = new Set();
  for (const record of catalog.records) {
    if (catalog.version >= WINDOW_SYNC_VERSION)
      check_mesh_record(record, catalog.version);
    if (
      !/^[0-3]{2,34}$/.test(record.short_code || "") ||
      seen.has(record.short_code) ||
      !["ready", "invalid", "stale"].includes(record.status) ||
      !Number.isSafeInteger(record.bytes) ||
      record.bytes < 0 ||
      (record.sha256 !== null && !/^[a-f0-9]{64}$/.test(record.sha256)) ||
      (record.status === "ready" && (!record.sha256 || !record.bytes))
    )
      throw fail("mesh_catalog_incompatible");
    seen.add(record.short_code);
  }
}
const ready = (catalog) =>
  catalog.records
    .filter((r) => r.status === "ready")
    .sort((a, b) => a.short_code.localeCompare(b.short_code));
const catalog_hash = (catalog) =>
  hash({
    version: catalog.version,
    namespace: catalog.namespace,
    source_generation: catalog.source_generation,
    profile: catalog.profile,
    records: [...catalog.records].sort((a, b) =>
      a.short_code.localeCompare(b.short_code),
    ),
  });

export function plan_mesh_sync(local, remote, preferred = "local") {
  validate_catalog(local);
  validate_catalog(remote);
  if (
    local.namespace !== remote.namespace ||
    local.source_generation !== remote.source_generation ||
    hash(local.profile) !== hash(remote.profile)
  )
    throw fail("mesh_source_mismatch");
  const maps = [local, remote].map(
    (c) => new Map(c.records.map((r) => [r.short_code, r])),
  );
  const codes = [
    ...new Set([...ready(local), ...ready(remote)].map((r) => r.short_code)),
  ].sort();
  // The resulting store must also fit the bound, including unusable local
  // files retained outside the shared ready-file union.
  if (
    codes.length > 500000 ||
    maps.some(
      (map) =>
        map.size + codes.filter((code) => !map.has(code)).length > 500000,
    )
  )
    throw fail("mesh_catalog_limit", 413);
  const transfers = [],
    conflicts = [],
    records = [],
    levels = new Map();
  let conflict_count = 0;
  for (const code of codes) {
    const [a, b] = maps.map((m) => m.get(code));
    const av = a?.status === "ready",
      bv = b?.status === "ready";
    const conflict = av && bv && a.sha256 !== b.sha256;
    if (conflict) {
      conflict_count++;
      if (conflicts.length < 200)
        conflicts.push({
          table: code,
          local_key: a.sha256,
          remote_key: b.sha256,
          columns: ["gzip checksum"],
        });
    }
    const winner = av && (!bv || !conflict || preferred === "local") ? a : b;
    records.push(winner);
    const target = winner === a ? "remote" : "local",
      current = target === "local" ? a : b;
    if (current?.status !== "ready" || current.sha256 !== winner.sha256)
      transfers.push({
        code,
        target,
        record: winner,
        expected: current?.sha256 || null,
      });
    const level = code.length,
      summary = levels.get(level) || {
        name: `L${level}`,
        local_rows: 0,
        remote_rows: 0,
        merged_rows: 0,
      };
    summary.local_rows += Number(av);
    summary.remote_rows += Number(bv);
    summary.merged_rows++;
    levels.set(level, summary);
  }
  return {
    transfers,
    conflicts,
    conflict_count,
    records,
    tables: [...levels.values()].sort(
      (a, b) => Number(a.name.slice(1)) - Number(b.name.slice(1)),
    ),
    skipped:
      local.records.length +
      remote.records.length -
      ready(local).length -
      ready(remote).length,
  };
}

export class MeshSyncJobs {
  constructor({
    local = local_mesh_request,
    remote = peer_mesh_request,
    peers = () => configured_peers(),
  } = {}) {
    Object.assign(this, { local, remote, peers });
    this.jobs = new Map();
  }
  get(id) {
    const job = this.jobs.get(id);
    if (!job) throw fail("sync_job_not_found", 404);
    const { peer, local_catalog, remote_catalog, completion, ...view } = job;
    return view;
  }
  create(url) {
    const server_url = normalize_peer(url),
      peer = this.peers().get(server_url);
    if (!peer) throw fail("sync_peer_not_configured", 400);
    if (
      [...this.jobs.values()].some((j) =>
        ["checking", "applying"].includes(j.status),
      )
    )
      throw fail("mesh_sync_busy");
    while (this.jobs.size >= 3) this.jobs.delete(this.jobs.keys().next().value);
    const job = {
      id: randomUUID(),
      server_url,
      peer,
      status: "checking",
      phase: "Reading mesh inventories",
      created_at: Date.now(),
    };
    this.jobs.set(job.id, job);
    job.completion = this.preview(job).catch((e) => {
      job.status = "failed";
      job.error = error_code(e);
    });
    return this.get(job.id);
  }
  async close(job, local, remote) {
    await Promise.allSettled([
      local && this.local(`/sessions/${local.id}/close`),
      remote && this.remote(job.peer, `/sessions/${remote.id}/close`),
    ]);
  }
  async preview(job) {
    let a, b;
    try {
      const identity = await this.local("/identity");
      let remote_identity;
      try {
        remote_identity = await this.remote(job.peer, "/identity");
      } catch (error) {
        if (
          error.status === 404 ||
          (error.status === 403 && error.code === "Untrusted request origin")
        )
          throw fail("mesh_catalog_incompatible");
        throw error;
      }
      // Generation/profile compatibility is cheap and never scans or repairs files.
      plan_mesh_sync(
        { ...identity, records: [] },
        { ...remote_identity, records: [] },
      );
      job.phase = "Checking the selected server's mesh files";
      b = await this.remote(job.peer, "/sessions", {}, (progress) => {
        job.inventory_progress = { ...progress, side: "remote" };
        job.phase = `Checking selected server's mesh files: ${progress.files_checked} checked`;
      });
      // Reject incompatible sources before scanning a potentially huge local volume.
      if (identity) plan_mesh_sync({ ...identity, records: [] }, b.catalog);
      a = await this.local("/sessions", {}, (progress) => {
        job.inventory_progress = { ...progress, side: "local" };
        job.phase = `Checking this server's mesh files: ${progress.files_checked} checked`;
      });
      const plan = plan_mesh_sync(a.catalog, b.catalog);
      Object.assign(job, {
        local_catalog: a.catalog,
        remote_catalog: b.catalog,
        conflicts: plan.conflicts,
        conflict_count: plan.conflict_count,
        tables: plan.tables,
        skipped: plan.skipped,
        recovered:
          (a.catalog.validation?.recovered || 0) +
          (b.catalog.validation?.recovered || 0),
        trusted:
          (a.catalog.validation?.trusted || 0) +
          (b.catalog.validation?.trusted || 0),
        verified:
          (a.catalog.validation?.verified || 0) +
          (b.catalog.validation?.verified || 0),
        progress: {
          files_total: plan.transfers.length,
          files_processed: 0,
          bytes_total: plan.transfers.reduce((n, t) => n + t.record.bytes, 0),
          bytes_transferred: 0,
        },
      });
    } finally {
      await this.close(job, a, b);
    }
    job.status = "ready";
    delete job.inventory_progress;
    job.phase = "Ready to share mesh files";
  }
  apply(id, preferred) {
    const job = this.jobs.get(id);
    if (!job || job.status !== "ready") throw fail("sync_plan_not_ready");
    if (Date.now() - job.created_at > 1800000) throw fail("sync_plan_expired");
    if (job.conflicts.length && !["local", "remote"].includes(preferred))
      throw fail("choose_conflict_server", 400);
    if (preferred != null && !["local", "remote"].includes(preferred))
      throw fail("invalid_conflict_server", 400);
    if (
      [...this.jobs.values()].some((j) =>
        ["checking", "applying"].includes(j.status),
      )
    )
      throw fail("mesh_sync_busy");
    job.status = "applying";
    job.phase = "Rechecking mesh inventories";
    job.completion = this.synchronize(job, preferred || "local").catch((e) => {
      job.status = job.transfer_started ? "partial" : "failed";
      job.error = error_code(e);
    });
    return this.get(id);
  }
  async synchronize(job, preferred) {
    let a, b;
    try {
      a = await this.local("/sessions");
      b = await this.remote(job.peer, "/sessions");
      if (
        catalog_hash(a.catalog) !== catalog_hash(job.local_catalog) ||
        catalog_hash(b.catalog) !== catalog_hash(job.remote_catalog)
      )
        throw fail("mesh_snapshot_changed");
      const plan = plan_mesh_sync(a.catalog, b.catalog, preferred);
      const call = (target, action, code, body) =>
        target === "local"
          ? this.local(`/sessions/${a.id}/${action}/${code}`, body)
          : this.remote(job.peer, `/sessions/${b.id}/${action}/${code}`, body);
      for (const transfer of plan.transfers) {
        job.phase = `Sharing mesh ${transfer.code}`;
        const source = transfer.target === "local" ? "remote" : "local";
        const data = await call(source, "read", transfer.code, {
          record: transfer.record,
        });
        job.transfer_started = true;
        await call(transfer.target, "write", transfer.code, {
          ...data,
          record: transfer.record,
          expected: transfer.expected,
        });
        job.progress.files_processed++;
        job.progress.bytes_transferred += transfer.record.bytes;
      }
      job.phase = "Verifying matching mesh checksums";
      const [left, right] = await Promise.all([
        this.local(`/sessions/${a.id}/catalog`),
        this.remote(job.peer, `/sessions/${b.id}/catalog`),
      ]);
      const expected = hash(plan.records);
      if (hash(ready(left)) !== expected || hash(ready(right)) !== expected)
        throw fail("mesh_verification_failed");
      job.status = "completed";
      job.phase = "Both servers have matching mesh files";
      job.finished_at = Date.now();
      delete job.local_catalog;
      delete job.remote_catalog;
    } finally {
      await this.close(job, a, b);
    }
  }
}

export function create_mesh_sync_router({
  jobs = new PagedMeshSyncJobs({
    local: local_mesh_request,
    remote: peer_mesh_request,
    peers: () => configured_peers(),
  }),
} = {}) {
  const router = express.Router();
  router.get(
    "/peers",
    safe(async (_req, res) => res.json({ peers: [...jobs.peers().keys()] })),
  );
  router.post(
    "/jobs",
    safe(async (req, res) => {
      if (
        !req.body ||
        Object.keys(req.body).join() !== "server_url" ||
        typeof req.body.server_url !== "string"
      )
        throw fail("invalid_mesh_request", 400);
      res.status(202).json(jobs.create(req.body.server_url));
    }),
  );
  router.get(
    "/jobs/:id",
    safe(async (req, res) => res.json(jobs.get(req.params.id))),
  );
  router.post(
    "/jobs/:id/apply",
    safe(async (req, res) => {
      if (!req.body || Object.keys(req.body).some((k) => k !== "preferred"))
        throw fail("invalid_mesh_request", 400);
      res.status(202).json(jobs.apply(req.params.id, req.body.preferred));
    }),
  );
  router.post(
    "/jobs/:id/cancel",
    safe(async (req, res) => res.status(202).json(jobs.cancel(req.params.id))),
  );
  return router;
}

// Browser saves change this installation only. A peer may read its own
// statistics over the pair-authenticated route, never write configuration.
export function create_mesh_sharing_router({
  peers = replication_candidates,
  local = local_mesh_request,
  remote = peer_mesh_request,
} = {}) {
  const router = express.Router();
  for (const action of ["status", "save", "peer"]) {
    router.post(
      "/" + action,
      safe(async (req, res) => {
        const body = req.body ?? {};
        let peer;
        try {
          if (typeof body.server_url !== "string") throw Error();
          peer = normalize_peer(body.server_url);
        } catch {
          throw fail("invalid_mesh_request", 400);
        }
        const destination = peers().get(peer);
        if (!destination) throw fail("sync_peer_not_configured", 400);
        const result =
          action === "peer"
            ? await remote(destination, "/replication/status", {})
            : await local("/replication/" + action, {
                peer,
                ...(action === "save" ? { settings: body.settings } : {}),
              });
        if (
          typeof result?.settings?.enabled !== "boolean" ||
          !result?.stats ||
          typeof result.stats !== "object"
        )
          throw fail("mesh_invalid_response", 502);
        res
          .set("Cache-Control", "no-store")
          .json({ settings: result.settings, stats: result.stats,
            ...(result.limits && { operatorTuning: true }) });
      }),
    );
  }
  return router;
}

export const mesh_level_coordinator = new MeshLevelCoordinator({
  local: local_mesh_request,
  remote: peer_mesh_request,
});
export function create_mesh_levels_router(options) {
  return levels_router(options || { coordinator: mesh_level_coordinator });
}
