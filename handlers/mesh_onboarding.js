import { randomBytes, createHash } from "node:crypto";
import {
  mesh_address,
  mesh_endpoint,
  member_descriptor,
  membership_proposal,
} from "@fracto/sdk/terrain/Membership.js";
import {
  policy_error as fail,
  policy_id,
} from "@fracto/sdk/terrain/LevelAssignment.js";
import { mesh_request } from "./mesh_sync_transport.js";
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const descriptor = (id, url) => member_descriptor({ id, url });
const hash = (value) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
const token = () => randomBytes(32).toString("hex");
export const enrollment_request = (endpoint, action, body, credential) =>
  mesh_request(
    `${endpoint}/mesh-sync/peer/enrollment/${action}`,
    body,
    credential ? { "x-fracto-enrollment-token": credential } : {},
  );

/** Only the inviter decides a membership transaction. Every participant journals
 * its barrier before acknowledging; decisions and finish receipts are replayable.
 */
export class MeshOnboarding {
  constructor(coordinator, { exchange = enrollment_request } = {}) {
    this.c = coordinator;
    this.exchange = exchange;
  }
  call(action, body = {}) {
    return this.c.call("membership-" + action, body);
  }
  async config() {
    const config = await this.call("config");
    this.c.registry = config;
    return config;
  }
  async invite(body) {
    await this.c.discover();
    return this.call("invite", { url: mesh_address(body.url) });
  }
  async join(body) {
    policy_id(body.request_id);
    await this.call("join", {
      id: body.request_id,
      url: body.url,
      group_url: body.group_url,
      code: body.code,
    });
    await this.sendJoin();
    return this.c.view();
  }
  async sendJoin() {
    const { join } = await this.call("join-private");
    if (!join || join.phase !== "requesting") return;
    try {
      const result = await this.exchange(
        mesh_endpoint(join.group_url),
        "request",
        {
          id: join.id,
          code: join.code,
          candidate: join.candidate,
          token: join.token,
        },
      );
      if (result.id !== join.id || mesh_address(result.url) !== join.group_url)
        throw fail("mesh_invalid_response", 502);
      await this.call("join-accepted", {
        id: join.id,
        coordinator: result.coordinator,
      });
    } catch (error) {
      await this.call("join-error", {
        id: join.id,
        error: error.code || "mesh_peer_unavailable",
      });
    }
  }
  async enrollment(action, body, credential) {
    if (action === "request") {
      const candidate = member_descriptor(body.candidate);
      const invitation = await this.call("check-invite", {
        id: body.id,
        code: body.code,
      });
      const proof = await this.exchange(
        candidate.endpoint,
        "verify",
        { id: body.id },
        body.token,
      );
      if (
        !same(proof.candidate, candidate) ||
        proof.join_id !== body.id ||
        proof.membership_protocol !== 1 ||
        !["requesting", "accepted"].includes(proof.phase) ||
        proof.snapshot?.levels?.length !== 0
      )
        throw fail("mesh_join_requires_pause");
      const result = await this.call("request", { ...body, candidate });
      return { ...result, coordinator: invitation.coordinator };
    }
    if (action === "verify")
      return this.call("verify", { id: body.id, token: credential });
    if (action === "decision") {
      await this.call("request-token", { id: body.id, token: credential });
      return this.call("record", { id: body.id });
    }
    if (action === "cancel") {
      await this.call("request-token", { id: body.id, token: credential });
      await this.call("reject", { id: body.id });
      return { cancelled: true };
    }
    if (action === "decline")
      return this.call("decline", { id: body.id, token: credential });
    if (!["prepare", "apply", "finish"].includes(action))
      throw fail("invalid_mesh_request", 400);
    const proposal = membership_proposal(body.proposal);
    await this.call("verify", { id: proposal.id, token: credential });
    const { join } = await this.call("join-private", { id: proposal.id });
    if (
      proposal.candidate !== join.candidate.id ||
      proposal.members.find((m) => m.id === proposal.coordinator).url !==
        join.group_url
    )
      throw fail("mesh_membership_changed");
    if (action !== "prepare") {
      const { record } = await this.exchange(
        mesh_endpoint(join.group_url),
        "decision",
        { id: proposal.id },
        credential,
      );
      this.verifyDecision(record, proposal, action, body);
    }
    const result = await this.call(action, {
      ...body,
      proposal,
      token: credential,
    });
    await this.config();
    return result;
  }
  verifyDecision(record, proposal, action, body) {
    if (
      !record ||
      !same(record.proposal, proposal) ||
      record.phase === "preparing" ||
      (action === "apply" && record.phase !== body.phase) ||
      (action === "finish" &&
        record.phase === "committed" &&
        proposal.members.some((m) => !record.acks.includes(m.id)))
    )
      throw fail("mesh_membership_changed");
    if (
      (action === "apply" &&
        record.phase === "committed" &&
        !Array.isArray(body.grants)) ||
      (action === "finish" &&
        record.phase === "committed" &&
        !Array.isArray(body.acks))
    )
      throw fail("invalid_mesh_request", 400);
    if (
      action === "apply" &&
      record.phase === "committed" &&
      !same([...body.grants].sort(), [...record.grants].sort())
    )
      throw fail("mesh_membership_changed");
    if (
      action === "finish" &&
      record.phase === "committed" &&
      !same([...body.acks].sort(), [...record.acks].sort())
    )
      throw fail("mesh_membership_changed");
  }
  async approve(body) {
    return this.c.exclusive(async () => {
      const rows = await this.c.discover(),
        local = await this.c.snapshot();
      const { request } = await this.call("request-private", { id: body.id });
      if (!request || request.phase !== "requested")
        throw fail("mesh_membership_changed");
      const proof = await this.exchange(
        request.candidate.endpoint,
        "verify",
        { id: request.id },
        request.token,
      );
      if (
        proof.membership_protocol !== 1 ||
        !same(proof.candidate, request.candidate) ||
        !["requesting", "accepted"].includes(proof.phase) ||
        proof.snapshot.levels.length
      )
        throw fail("mesh_join_requires_pause");
      if (rows.some((row) => row.status.membership_protocol !== 1))
        throw fail("mesh_policy_upgrade_required", 503);
      if (
        rows.some(
          (row) =>
            row.status.membership_pending ||
            row.status.pending ||
            row.status.busy,
        )
      )
        throw fail("mesh_membership_busy");
      const members = rows.map((row) =>
        descriptor(row.status.id, row.url || request.url),
      );
      members.push(request.candidate);
      const snapshots = rows.map((row) => ({
        id: row.status.id,
        revision: row.status.revision,
        membership_revision: row.status.membership_revision,
        levels: row.status.levels,
      }));
      snapshots.push(proof.snapshot);
      const proposal = membership_proposal({
        id: request.id,
        coordinator: local.id,
        candidate: request.candidate.id,
        group_id: local.group_id,
        old_revision: local.membership_revision,
        old_members: local.members,
        members,
        snapshots,
        revision: hash([local.group_id, members.map((m) => m.id).sort()]),
      });
      const credentials = Object.fromEntries(
        rows.map((row) => [row.status.id, token()]),
      );
      const { record } = await this.call("create", { proposal, credentials });
      const phase = await this.drive(record);
      return { ...(await this.c.view()), membership_result: phase };
    });
  }
  async connections(proposal, edgeSecret) {
    const local = await this.c.snapshot(),
      self = proposal.members.find((m) => m.id === local.id);
    if (!self) throw fail("mesh_membership_changed");
    const result = [];
    for (const member of proposal.members) {
      if (member.id === local.id) continue;
      if (member.id === proposal.candidate) {
        result.push({ ...member, token: edgeSecret });
        continue;
      }
      let connection = this.c.authPeers().get(member.url);
      if (!connection) {
        const row = this.c.members.find((row) => row.status?.id === member.id);
        connection = row?.destination;
      }
      if (!connection) throw fail("mesh_membership_changed");
      // Verify canonical endpoint/identity before persisting credentials there.
      const identity = await this.c.remote(
        { ...connection, endpoint: member.endpoint },
        "/level-policy/status",
        {},
      );
      if (identity.id !== member.id) throw fail("mesh_duplicate_server_id");
      result.push({ ...member, token: connection.token });
    }
    return result;
  }
  async participant(action, body, source) {
    if (action === "status") return this.call("record", { id: body.id });
    const proposal = membership_proposal(body.proposal),
      current = await this.c.snapshot();
    const connection = this.c.authPeers().get(source);
    if (!connection) throw fail("sync_peer_unauthorized", 403);
    const identity = await this.c.remote(
      connection,
      "/level-policy/status",
      {},
    );
    if (identity.id !== proposal.coordinator)
      throw fail("sync_peer_unauthorized", 403);
    if (action === "prepare") {
      if (!proposal.old_members.includes(current.id))
        throw fail("mesh_membership_changed");
      const candidate = proposal.members.find(
        (m) => m.id === proposal.candidate,
      );
      const proof = await this.c.remote(
        { ...candidate, token: body.edge_secret },
        "/level-policy/status",
        {},
      );
      if (
        proof.id !== candidate.id ||
        proof.levels.length ||
        proof.membership?.transaction?.id !== proposal.id
      )
        throw fail("mesh_join_requires_pause");
      const connections = await this.connections(proposal, body.edge_secret);
      return this.call("prepare", { proposal, connections });
    }
    if (!["apply", "finish"].includes(action))
      throw fail("invalid_mesh_request", 400);
    const { record } = await this.c.remote(
      connection,
      "/level-policy/membership/status",
      { id: proposal.id },
    );
    this.verifyDecision(record, proposal, action, body);
    const result = await this.call(action, { ...body, proposal });
    await this.config();
    return result;
  }
  async send(record, member, action) {
    const proposal = record.proposal,
      body = {
        proposal,
        phase: record.phase,
        grants: record.grants,
        acks: record.acks,
      };
    if (member.id === proposal.candidate) {
      if (action === "prepare")
        body.connections = proposal.members
          .filter((m) => m.id !== member.id)
          .map((m) => ({ ...m, token: record.credentials[m.id] }));
      return this.exchange(member.endpoint, action, body, record.token);
    }
    if (action === "prepare") body.edge_secret = record.credentials[member.id];
    const self = await this.c.snapshot();
    if (member.id === self.id) {
      if (action === "prepare") {
        const connections = await this.connections(
          proposal,
          record.credentials[self.id],
        );
        return this.call("prepare", { proposal, connections });
      }
      return this.call(action, body);
    }
    const connection = this.c.authPeers().get(member.url);
    if (!connection) throw fail("mesh_membership_changed");
    return this.c.remote(
      { ...connection, endpoint: member.endpoint },
      "/level-policy/membership/" + action,
      body,
    );
  }
  async drive(record) {
    const proposal = record.proposal;
    const ordered = [
      proposal.members.find((m) => m.id === proposal.candidate),
      ...proposal.members.filter((m) => m.id !== proposal.candidate),
    ];
    if (record.phase === "preparing") {
      try {
        for (const member of ordered) {
          const reply = await this.send(record, member, "prepare");
          if (!reply.prepared || reply.member !== member.id)
            throw fail("mesh_invalid_response", 502);
          await this.call("receipt", {
            id: proposal.id,
            member: member.id,
            kind: "grants",
          });
        }
        record = (
          await this.call("decide", { id: proposal.id, phase: "committed" })
        ).record;
      } catch (error) {
        const persisted = (
          await this.call("record", { id: proposal.id, private: true })
        ).record;
        if (persisted?.phase === "committed") record = persisted;
        else if (
          error.status >= 400 &&
          error.status < 500 &&
          ![408, 429].includes(error.status)
        )
          record = (
            await this.call("decide", { id: proposal.id, phase: "aborted" })
          ).record;
        else throw error; // Unknown outcomes retain barriers and retry after restart.
      }
    }
    for (const member of ordered) {
      const reply = await this.send(record, member, "apply");
      if (!reply.acknowledged) throw fail("mesh_invalid_response", 502);
      await this.call("receipt", {
        id: proposal.id,
        member: member.id,
        kind: "acks",
      });
    }
    record = (await this.call("record", { id: proposal.id, private: true }))
      .record;
    for (const member of ordered) {
      const reply = await this.send(record, member, "finish");
      if (!reply.finished) throw fail("mesh_invalid_response", 502);
      await this.call("receipt", {
        id: proposal.id,
        member: member.id,
        kind: "finished",
      });
    }
    await this.call("delivered", { id: proposal.id });
    await this.config();
    return record.phase;
  }
  async reject(body) {
    const { request } = await this.call("request-private", { id: body.id });
    if (!request) throw fail("mesh_membership_changed");
    await this.call("reject", { id: body.id });
    await this.exchange(
      request.candidate.endpoint,
      "decline",
      { id: body.id },
      request.token,
    );
    return this.c.view();
  }
  async cancel() {
    const { join } = await this.call("join-private");
    await this.call("cancel");
    try {
      await this.exchange(
        mesh_endpoint(join.group_url),
        "cancel",
        { id: join.id },
        join.token,
      );
    } catch {
      /* A local unprepared cancellation safely rejects future prepare, even offline. */
    }
    return this.c.view();
  }
  async tick() {
    await this.config();
    await this.sendJoin();
    const { records } = await this.call("outstanding");
    for (const record of records) await this.drive(record);
    await this.config();
  }
}
