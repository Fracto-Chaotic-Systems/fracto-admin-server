import { MeshOnboarding } from "./mesh_onboarding.js";
import express from "express";
import { createHash, randomUUID } from "node:crypto";
import { mesh_level_peers } from "@fracto/sdk/utils/SyncPeers.js";
import { cors_origin } from "@fracto/sdk/utils/Cors.js";
import {
  LEVEL_POLICY_PROTOCOL,
  normalize_levels,
  policy_operation,
  policy_error as fail,
} from "@fracto/sdk/terrain/LevelAssignment.js";

const hash = (value) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
const offline_errors = new Set([
  "mesh_peer_unavailable",
  "mesh_connection_failed",
  "mesh_request_timeout",
]);
const is_offline = (error) =>
  error.availability_failure !== false &&
  (offline_errors.has(error.code) ||
    (["mesh_invalid_response", "mesh_sync_failed"].includes(error.code) &&
      [502, 503, 504].includes(error.status)));
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const pairedOperator = (local) =>
  local.operator_v3?.enabled &&
  local.members?.length === 2 &&
  local.peer_count === 1 &&
  local.migration === "complete" &&
  !local.pending &&
  !local.membership_pending;
// Invalid peer data and rejected credentials are not evidence of an outage.
const takeoverOutage = (error) =>
  is_offline(error) && offline_errors.has(error.code);
function replaces(owner, former, n) {
  const handoff = owner.takeovers?.[n];
  return (
    handoff?.from === former.id &&
    owner.levels.includes(n) &&
    (!former.takeovers?.[n] || handoff.previous === former.takeovers[n].id)
  );
}
const safe = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (error) {
    res.status(error.status || 503).json({
      error: error.code || "mesh_peer_unavailable",
      ...(error.details && { details: error.details }),
    });
  }
};
async function bounded(values, fn) {
  const result = [];
  for (let i = 0; i < values.length; i += 4)
    result.push(...(await Promise.all(values.slice(i, i + 4).map(fn))));
  return result;
}
function validate(status, group) {
  if (
    status?.protocol !== LEVEL_POLICY_PROTOCOL ||
    status.group_id !== group ||
    typeof status.id !== "string" ||
    typeof status.boot_id !== "string" ||
    typeof status.revision !== "string" ||
    !Number.isInteger(status.peer_count)
  )
    throw fail("mesh_policy_upgrade_required", 503);
  normalize_levels(status.levels);
  return status;
}

/** The edited server coordinates its own intent; peers can only grant claims. */
export class MeshLevelCoordinator {
  constructor({ local, remote, peers = mesh_level_peers, env = process.env }) {
    Object.assign(this, { local, remote, env });
    this.bootstrapPeers = peers;
    this.peers = () =>
      this.registry?.current
        ? new Map(
            this.registry.current.connections.map((connection) => [
              connection.url,
              connection,
            ]),
          )
        : peers();
    this.authPeers = () =>
      new Map([
        ...(this.registry?.current
          ? this.registry.current.connections.map((connection) => [
              connection.url,
              connection,
            ])
          : peers()),
        ...(this.registry?.current?.connections || []).map((connection) => [
          connection.url,
          connection,
        ]),
        ...(this.registry?.staged || []).map((connection) => [
          connection.url,
          connection,
        ]),
      ]);
    this.onboarding = new MeshOnboarding(this);
    this.members = [];
    this.tail = Promise.resolve();
  }
  call(action, body = {}) {
    return this.local("/levels", { ...body, action });
  }
  exclusive(fn) {
    const result = this.tail.then(fn);
    this.tail = result.catch(() => {});
    return result;
  }
  async snapshot(body = {}) {
    const value = await this.call(body.id ? "operation" : "status", body);
    return body.id ? value : { ...value, peer_count: this.peers().size };
  }
  async discover() {
    try {
      const rows = await this.scan();
      this.issue = null;
      return rows;
    } catch (error) {
      this.issue = {
        code: error.code || "mesh_peer_unavailable",
        details: error.details,
      };
      throw error;
    }
  }
  async scan() {
    const entries = [...this.peers()];
    if (entries.length > 63) throw fail("mesh_membership_changed", 503);
    let local = await this.snapshot();
    const group = local.managed_membership
      ? local.group_id
      : this.env.FRACTO_MESH_GROUP_ID || "default";
    const rows = [
      { status: validate(local, group), url: null, destination: null },
      ...(await bounded(entries, async ([url, destination]) => {
        try {
          const status = validate(
            await this.remote(destination, "/level-policy/status", {}),
            group,
          );
          if (destination.id && destination.id !== status.id)
            throw fail("mesh_duplicate_server_id", 503);
          return { status, url, destination };
        } catch (error) {
          // Older admin routers fall through unknown peer paths to browser
          // origin checks. Verify the old read-only route before diagnosing
          // rejected credentials, and never treat old grants as new reservations.
          let legacy;
          if (
            ["mesh_peer_origin_rejected", "mesh_catalog_incompatible"].includes(
              error.code,
            ) ||
            error.status === 404
          ) {
            try {
              const result = await this.remote(destination, "/levels", {
                action: "status",
              });
              if (
                typeof result.id === "string" &&
                typeof result.pending === "boolean" &&
                (result.levels === null || Array.isArray(result.levels))
              ) {
                if (result.levels !== null) normalize_levels(result.levels);
                legacy = {
                  id: result.id,
                  protocol: 0,
                  levels: result.levels,
                  effective_levels: result.pending ? [] : result.levels,
                  pending: result.pending,
                  busy: !!result.busy,
                };
              }
            } catch (probe) {
              if (probe.code === "sync_peer_unauthorized") error = probe;
            }
          }
          return {
            url,
            destination,
            unavailable:
              legacy ||
              error.code === "mesh_catalog_incompatible" ||
              error.status === 404
                ? "mesh_policy_upgrade_required"
                : error.code || "mesh_peer_unavailable",
            unavailable_status: error.status,
            status:
              legacy || this.members.find((row) => row.url === url)?.status,
          };
        }
      })),
    ];
    this.members = rows;
    const missing = rows.find((row) => row.unavailable);
    const available = rows.filter((row) => !row.unavailable);
    const ids = available.map((row) => row.status.id).sort();
    if (new Set(ids).size !== ids.length)
      throw fail("mesh_duplicate_server_id", 503);
    const revision = missing ? local.membership_revision : hash([group, ids]);
    if (
      (missing &&
        local.members &&
        ids.some((id) => !local.members.includes(id))) ||
      available.some(
        (row) =>
          row.status.peer_count !== entries.length ||
          (row.status.membership_revision &&
            row.status.membership_revision !== revision),
      )
    )
      throw fail("mesh_membership_changed", 503);
    const overlap = () =>
      available.some(
        (row) =>
          row.status.id !== local.id &&
          row.status.levels.some((level) => local.levels.includes(level)),
      );
    if (missing && overlap()) throw fail("overlapping_mesh_levels", 409);
    // Validate reachable evidence even when a different member is offline.
    const invalid = rows.find(
      (row) =>
        row.unavailable &&
        !is_offline({ code: row.unavailable, status: row.unavailable_status }),
    );
    if (invalid)
      throw Object.assign(
        fail(invalid.unavailable, 503, { peer: invalid.url }),
        {
          availability_failure: false,
        },
      );
    if (
      available.length > 1 &&
      available.every((row) => row.status.membership_protocol === 1)
    ) {
      const witness = await this.remote(
        available[1].destination,
        "/level-policy/witness",
        { id: local.id },
      );
      if (witness.id !== local.id || witness.boot_id !== local.boot_id)
        throw fail("mesh_duplicate_server_id", 503);
    }
    if (missing)
      throw fail(missing.unavailable, 503, {
        peer: missing.url,
      });
    if (local.migration === "complete" && overlap()) {
      const other = available[1];
      if (
        !pairedOperator(local) ||
        !pairedOperator(other.status) ||
        local.operator_v3.run !== other.status.operator_v3.run
      )
        throw fail("overlapping_mesh_levels", 409);
      await this.rejoin(local, other);
      local = await this.snapshot();
      if (
        other.status.levels.some(
          (n) => local.levels.includes(n) && !replaces(local, other.status, n),
        )
      )
        throw fail("overlapping_mesh_levels", 409);
    }
    const configured = await this.call("configure", {
      group_id: group,
      members: ids,
      membership_revision: revision,
      peer_revision: hash(
        entries.map(([url, destination]) => [url, destination.endpoint]).sort(),
      ),
    });
    rows[0].status = { ...configured, peer_count: entries.length };
    this.members = rows;
    return rows;
  }
  async rejoin(local, { status: peer, destination }) {
    const ids = new Set(
      local.levels
        .filter((n) => replaces(peer, local, n))
        .map((n) => peer.takeovers[n].id),
    );
    const transfers = [];
    for (const id of ids) {
      const { operation: record } = await this.remote(
        destination,
        "/level-policy/status",
        { id },
      );
      if (
        record?.phase !== "committed" ||
        record.operation.id !== id ||
        record.operation.requester !== peer.id ||
        !record.previous ||
        record.operation.additions.some(
          (n) =>
            !replaces(peer, local, n) ||
            peer.takeovers[n].id !== id ||
            peer.takeovers[n].previous !== record.previous[n],
        )
      )
        throw fail("mesh_assignment_changed");
      transfers.push(record);
    }
    for (const { operation, previous } of transfers.sort(
      (a, b) => a.operation.sequence - b.operation.sequence,
    )) {
      await this.call("accept-takeover", {
        expected_revision: local.revision,
        membership_revision: local.membership_revision,
        operation,
        previous,
        run: peer.operator_v3.run,
        counts: peer.operator_v3.counts,
        digests: peer.operator_v3.digests,
      });
      local = await this.snapshot();
    }
  }
  async view() {
    await this.onboarding.config();
    // Status must remain responsive while the background exchange is waiting on peers.
    const local = await this.snapshot();
    const known = this.members.filter((row) => row.url);
    const members = [...this.peers()].map(([url]) => {
      const row = known.find((member) => member.url === url);
      return { ...row?.status, url, reachable: !!row && !row.unavailable };
    });
    return { local, members, issue: this.issue };
  }
  async notify(record, rows = this.members) {
    if (record.phase === "preparing") return false;
    const operation = record.operation;
    // A pause before initial membership has no participant reservations to release.
    if (operation.membership_revision === "unconfigured") {
      await this.call("delivered", { id: operation.id });
      return true;
    }
    const state = await this.snapshot();
    if (!rows.length || rows.length !== state.members?.length) return false;
    if (record.local && operation.additions.length)
      await this.publishOperator(
        state,
        rows.find((row) => row.destination),
        operation,
      );
    const results = await bounded(rows, async (row) => {
      try {
        const body = { operation, phase: record.phase };
        const result = row.destination
          ? await this.remote(row.destination, "/level-policy/decision", body)
          : await this.call("decision", body);
        return result.acknowledged === true;
      } catch {
        return false;
      }
    });
    if (!results.every(Boolean)) return false;
    await this.call("delivered", { id: operation.id });
    return true;
  }
  // Replay durable local assignments in sequence. The foreground save never
  // waits for network I/O, even while this worker is catching up a peer.
  async publishOperator(local, peer, operation) {
    const remote = peer?.status?.operator_v3;
    const { run, counts, digests } = local.operator_v3;
    if (!remote || remote.run !== run)
      throw fail("mesh_policy_upgrade_required");
    const send = (body) =>
      this.remote(peer.destination, "/level-policy/operator-page", {
        run,
        ...body,
      });
    if (!remote.enabled) await send({ level: 0, offset: 0 });
    for (const level of operation.additions) {
      // Each operator receiver can open its own numerical index on first
      // delivery. Different totals must not block ownership notifications.
      if (remote.replica_index && digests[level] === hash(["indexed", run, level, counts[level]])) {
        // Warm the index proactively on reconnect. Transfers can also open
        // it themselves before this notification is delivered.
        if (!remote.counts[level])
          await send({ level, offset: 0, indexed: true, independent: true, count: counts[level] });
        continue;
      }
      if (remote.counts[level]) {
        if (
          remote.counts[level] !== counts[level] ||
          remote.digests[level] !== digests[level]
        )
          throw fail("mesh_operator_mismatch");
        continue;
      }
      let offset = 0;
      do {
        const page = await this.call("operator-page", {
          run,
          level,
          offset,
          publish: true,
        });
        const result = await send({
          level,
          offset,
          ...(page.indexed ? { indexed: true } : { rows: page.rows }),
          count: page.count,
        });
        if (
          result.scanned !== page.scanned ||
          result.count !== counts[level] ||
          !(result.scanned > offset && result.scanned <= result.count)
        )
          throw fail("mesh_operator_mismatch");
        offset = result.scanned;
      } while (offset < counts[level]);
    }
    const grant = await this.remote(peer.destination, "/level-policy/reserve", {
      operation,
    });
    if (!grant.granted || grant.member !== peer.status.id)
      throw fail("mesh_invalid_response");
  }
  async finish(record, rows) {
    const { operation } = record;
    if (record.phase === "preparing") {
      try {
        if (operation.additions.length) {
          for (const row of [...rows].sort((a, b) =>
            a.status.id.localeCompare(b.status.id),
          )) {
            const result = row.destination
              ? await this.remote(row.destination, "/level-policy/reserve", {
                  operation,
                })
              : await this.call("reserve", { operation });
            if (!result.granted || result.member !== row.status.id)
              throw fail("mesh_invalid_response", 502);
            await this.call("grant", {
              id: operation.id,
              member: result.member,
            });
          }
        }
        record = (await this.call("commit", { id: operation.id })).operation;
      } catch (error) {
        // An ambiguous commit must be read back before an abort is attempted.
        const persisted = (await this.call("operation", { id: operation.id }))
          .operation;
        if (persisted?.phase === "committed") record = persisted;
        else {
          record = (await this.call("abort", { id: operation.id })).operation;
          await this.notify(record, rows);
          throw error;
        }
      }
    }
    await this.notify(record, rows);
    return record;
  }
  async save(body) {
    const allowed = [
      "levels",
      "expected_revision",
      "membership_revision",
      "request_id",
      "local",
    ];
    if (!body || Object.keys(body).some((key) => !allowed.includes(key)))
      throw fail("mesh_policy_upgrade_required", 400);
    normalize_levels(body.levels);
    if (body.local === true) {
      const { operation } = await this.call("operator-save", body);
      return { ...(await this.view()), operation };
    }
    return this.exclusive(async () => {
      await this.onboarding.config();
      if ((await this.snapshot()).membership_pending)
        throw fail("mesh_membership_pending", 409);
      let rows = [],
        problem;
      try {
        rows = await this.discover();
      } catch (error) {
        problem = error;
      }
      const state = await this.snapshot();
      const additions = body.levels.filter(
        (level) =>
          state.migration === "candidate" || !state.levels.includes(level),
      );
      if (additions.length && problem) {
        if (
          !pairedOperator(state) ||
          !takeoverOutage(problem) ||
          !problem.details?.peer ||
          !this.peers().has(problem.details.peer)
        )
          throw problem;
        const { operation } = await this.call("takeover", body);
        return { ...(await this.view()), operation };
      }
      const record = (await this.call("begin", body)).operation;
      const result = await this.finish(record, rows);
      if (rows.length && result.phase === "committed")
        await this.reconcile(rows);
      return { ...(await this.view()), operation: result };
    });
  }
  async reconcile(rows) {
    const local = await this.snapshot();
    const conflicts = rows.filter(
      (row) =>
        row.status.id !== local.id &&
        row.status.levels.some(
          (level) =>
            local.levels.includes(level) && !replaces(local, row.status, level),
        ),
    );
    if (conflicts.length) {
      if (local.operator_v3?.local && local.operator_v3.enabled) {
        this.issue = { code: "overlapping_mesh_levels" };
        return;
      }
      await this.call("hold", { reason: "overlapping_mesh_levels" });
      throw fail("overlapping_mesh_levels", 409, {
        members: conflicts.map((row) => row.status.id),
      });
    }
    if (local.migration !== "candidate" && !local.pending && local.hold)
      await this.call("activate");
  }
  async tick() {
    return this.exclusive(async () => {
      // The onboarding registry may not have reloaded its peer addresses yet.
      const saved = await this.call("status");
      const operator = saved.operator_v3?.local && saved.operator_v3.enabled;
      if (
        operator &&
        !saved.pending &&
        !saved.membership_pending &&
        [
          "mesh_policy_starting",
          "mesh_policy_upgrade_required",
          "overlapping_mesh_levels",
        ].includes(saved.hold)
      )
        await this.call("activate");
      await this.onboarding.tick();
      const membership = await this.snapshot();
      if (membership.membership_pending) return;
      let rows;
      try {
        rows = await this.discover();
      } catch (error) {
        if (operator && error.code !== "mesh_duplicate_server_id") return;
        // Background recovery never claims levels. Takeover requires an operator save.
        if (
          [
            "mesh_membership_changed",
            "mesh_duplicate_server_id",
            "mesh_policy_upgrade_required",
            "overlapping_mesh_levels",
          ].includes(error.code)
        )
          await this.call("hold", { reason: error.code });
        else if (is_offline(error)) {
          const local = await this.snapshot();
          if (local.hold === "mesh_policy_starting" && !local.pending) {
            const group = local.managed_membership
              ? local.group_id
              : this.env.FRACTO_MESH_GROUP_ID || "default";
            await this.call("resume", {
              group_id: group,
              membership_revision: hash([group, local.members || []]),
              peer_revision: hash(
                [...this.peers()]
                  .map(([url, destination]) => [url, destination.endpoint])
                  .sort(),
              ),
            });
          }
        }
        return;
      }
      const { operations } = await this.call("outstanding");
      for (const record of operations) {
        try {
          if (record.local || record.previous) {
            if (!(await this.notify(record, rows)))
              throw fail("mesh_peer_unavailable");
          } else await this.finish(record, rows);
        } catch (error) {
          if (record.local || record.previous) {
            this.issue = { code: error.code || "mesh_peer_unavailable" };
            break;
          }
          /* terminal decision remains retryable */
        }
      }
      const local = await this.snapshot();
      if (local.migration === "candidate" && !local.pending) {
        const record = (
          await this.call("begin", {
            levels: local.levels,
            expected_revision: local.revision,
            membership_revision: local.membership_revision,
            request_id: randomUUID(),
          })
        ).operation;
        try {
          await this.finish(record, rows);
        } catch {
          /* conflicts keep candidates paused */
        }
      }
      await this.reconcile(rows);
    });
  }
  start() {
    let running = false;
    const tick = () => {
      if (running) return;
      running = true;
      this.tick()
        .catch(() => {})
        .finally(() => {
          running = false;
        });
    };
    const timer = setInterval(tick, 10000);
    timer.unref();
    tick();
    return timer;
  }
  async prepareOperator({
    level,
    offset = 0,
    expected_revision,
    local: onlyLocal,
  }) {
    const local = await this.snapshot();
    if (
      (onlyLocal === true
        ? !local.operator_v3?.local
        : this.peers().size !== 1) ||
      !local.operator_v3 ||
      expected_revision !== local.revision ||
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      !Number.isInteger(level) ||
      (level !== 0 && (level < 3 || level > 34))
    )
      throw fail("mesh_assignment_changed");
    const run = local.operator_v3.run;
    if (onlyLocal === true) {
      if (!level) {
        if (
          !local.pending &&
          !local.membership_pending &&
          [
            "mesh_policy_starting",
            "mesh_policy_upgrade_required",
            "overlapping_mesh_levels",
          ].includes(local.hold)
        )
          await this.call("activate");
        return this.call("operator-page", { level, run });
      }
      const pinned = local.operator_v3.counts[level];
      if (pinned) return { count: pinned, scanned: pinned };
      const { count, scanned } = await this.call("operator-page", {
        level,
        offset,
        run,
        local: true,
      });
      return { count, scanned };
    }
    const peer = this.peers().values().next().value;
    const send = (body) =>
      this.remote(peer, "/level-policy/operator-page", {
        level,
        run,
        offset,
        ...body,
      });
    if (!level) {
      if (local.busy && !local.operator_v3.enabled)
        throw fail("mesh_jobs_active");
      try {
        const other = await this.remote(peer, "/level-policy/status", {});
        if (!other.operator_v3) throw fail("mesh_policy_upgrade_required", 409);
        if (other.operator_v3.run !== run) throw fail("mesh_operator_mismatch");
        if (!other.operator_v3.enabled) await send({});
      } catch (error) {
        if (!pairedOperator(local) || !takeoverOutage(error)) throw error;
      }
      return this.call("operator-page", { level, run });
    }
    if (!offset) {
      let other;
      try {
        other = await this.remote(peer, "/level-policy/status", {});
      } catch (error) {
        const count = local.operator_v3.counts[level];
        if (
          !pairedOperator(local) ||
          !takeoverOutage(error) ||
          !count ||
          !local.operator_v3.digests[level]
        )
          throw error;
        // Only pinned coverage can be reused. Save verifies the durable peer grant.
        return { count, scanned: count };
      }
      if (!other.operator_v3?.enabled || other.operator_v3.run !== run)
        throw fail("mesh_operator_mismatch");
      if (other.levels.includes(level))
        throw fail("overlapping_mesh_levels", 409, { levels: [level] });
      if (
        other.operator_v3.counts[level] &&
        other.operator_v3.counts[level] === local.operator_v3.counts[level] &&
        other.operator_v3.digests[level] === local.operator_v3.digests[level]
      )
        return {
          count: local.operator_v3.counts[level],
          scanned: local.operator_v3.counts[level],
        };
    }
    const { rows, count, scanned, indexed } = await this.call("operator-page", {
      run,
      level,
      offset,
    });
    const result = await send(indexed ? { indexed: true, count } : { rows, count });
    if (result.scanned !== scanned || result.count !== count)
      throw fail("mesh_operator_mismatch");
    return { count, scanned };
  }
  async peer(action, body, source) {
    if (action === "operator-page") {
      if (!this.peers().has(source) || this.peers().size !== 1)
        throw fail("sync_peer_unauthorized", 403);
      const { level, run, offset, rows, count, indexed } = body;
      if (body.independent === true && indexed === true && level >= 3 && offset === 0)
        return this.call(action, { level, run, offset, local: true });
      return this.call(action, {
        level,
        run,
        offset,
        rows,
        count,
        ...(indexed === true && { indexed }),
        receive: true,
      });
    }
    if (action === "status") {
      if (Object.keys(body || {}).some((key) => key !== "id"))
        throw fail("invalid_mesh_request", 400);
      return this.snapshot(body);
    }
    if (action === "witness") {
      const destination = this.peers().get(source);
      if (!destination) throw fail("sync_peer_unauthorized", 403);
      const identity = await this.remote(
        destination,
        "/level-policy/status",
        {},
      );
      if (identity.id !== body.id) throw fail("mesh_duplicate_server_id", 503);
      return { id: identity.id, boot_id: identity.boot_id };
    }
    if (!["reserve", "decision"].includes(action))
      throw fail("invalid_mesh_request", 403);
    const operation = policy_operation(body.operation);
    const destination = this.peers().get(source);
    if (!destination) throw fail("sync_peer_unauthorized", 403);
    const remote = await this.remote(destination, "/level-policy/status", {});
    if (remote.id !== operation.requester)
      throw fail("sync_peer_unauthorized", 403);
    if (action === "reserve") await this.discover();
    else {
      const { operation: decision } = await this.remote(
        destination,
        "/level-policy/status",
        { id: operation.id },
      );
      if (
        !decision ||
        !equal(decision.operation, operation) ||
        decision.phase !== body.phase ||
        decision.phase === "preparing"
      )
        throw fail("mesh_assignment_changed");
    }
    return this.call(action, { operation, phase: body.phase });
  }
}

export function create_mesh_levels_router({ coordinator, ...options } = {}) {
  const control = coordinator || new MeshLevelCoordinator(options),
    router = express.Router();
  // Exact installation origin applies in both administrator and isolated lab modes.
  router.use((req, res, next) => {
    const origin = cors_origin(req.get("origin"), { serialized: true });
    const env = control.env;
    const allowed = [
      env.FRACTO_UI_ORIGIN || `http://localhost:${env.FRACTO_UI_PORT || 3006}`,
      env.FRACTO_LAB_SYNC_ORIGIN,
    ]
      .filter(Boolean)
      .map((value) => cors_origin(value));
    if (req.method === "POST" && (!origin || !allowed.includes(origin)))
      return res.status(403).json({ error: "Untrusted request origin" });
    next();
  });
  for (const action of ["invite", "join", "approve", "reject", "cancel"]) {
    router.post(
      "/membership/" + action,
      safe(async (req, res) => {
        const fields = {
          invite: ["url"],
          join: ["url", "group_url", "code", "request_id"],
          approve: ["id"],
          reject: ["id"],
          cancel: [],
        }[action];
        if (
          !req.body ||
          Object.keys(req.body).some((key) => !fields.includes(key))
        )
          throw fail("invalid_mesh_request", 400);
        const result =
          action === "cancel"
            ? await control.onboarding.cancel()
            : await control.onboarding[action](req.body);
        res.set("Cache-Control", "no-store").json(result);
      }),
    );
  }
  router.post(
    "/status",
    safe(async (req, res) => {
      if (Object.keys(req.body || {}).length)
        throw fail("mesh_policy_upgrade_required", 400);
      res.set("Cache-Control", "no-store").json(await control.view());
    }),
  );
  router.post(
    "/replication",
    safe(async (req, res) => {
      const settings = await control.local("/replication/tune", req.body);
      res.set("Cache-Control", "no-store").json({settings});
    }),
  );
  router.post(
    "/prepare",
    safe(async (req, res) =>
      res
        .set("Cache-Control", "no-store")
        .json(await control.prepareOperator(req.body)),
    ),
  );
  router.post(
    "/save",
    safe(async (req, res) => {
      const result = await control.save(req.body);
      res
        .set("Cache-Control", "no-store")
        .status(result.operation.phase === "preparing" ? 202 : 200)
        .json(result);
    }),
  );
  router.get(
    "/operations/:id",
    safe(async (req, res) =>
      res
        .set("Cache-Control", "no-store")
        .json(await control.call("operation", { id: req.params.id })),
    ),
  );
  router.post("/release", (_req, res) =>
    res.status(409).json({ error: "mesh_policy_upgrade_required" }),
  );
  return router;
}
