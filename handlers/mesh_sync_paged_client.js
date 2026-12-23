import { createHash } from "node:crypto";
import {
  check_mesh_identity,
  check_mesh_page,
  mesh_count,
  mesh_sync_error as fail,
  MESH_PAGE_SIZE,
  MESH_BATCH_FILES,
  MESH_BATCH_BYTES,
} from "@fracto/sdk/terrain/SyncProtocol.js";
import { stable_json } from "@fracto/sdk/terrain/Identity.js";
import {
  MESH_PEER_VALIDATION,
  WINDOW_PEER_VALIDATION,
  WINDOW_PEER_VALIDATION_V3,
  matches_peer_validation,
} from "@fracto/sdk/terrain/PeerValidation.js";

export class PagedMeshClient {
  constructor(send, side, progress, check) {
    Object.assign(this, { send, side, progress, check });
  }
  active() {
    this.check();
    if (this.lease_error) throw this.lease_error;
  }
  async open() {
    this.mode ||= "validated-v1";
    const value = await this.send(
      "/paged-sessions",
      this.mode === "metadata-v1" ? { mode: this.mode } : {},
    );
    if (
      !/^[a-f0-9-]{36}$/.test(value.id || "") ||
      !mesh_count(value.total) ||
      typeof value.snapshot !== "string"
    )
      throw fail("mesh_catalog_incompatible");
    this.id = value.id;
    if (this.mode === "metadata-v1" && value.mode !== this.mode)
      throw fail("mesh_catalog_incompatible");
    this.install(value);
    check_mesh_identity(value.identity);
    this.identity = value.identity;
    this.batch = value.identity.transfer_modes?.includes("batch-v1") === true;
    this.peer_validation =
      value.identity.transfer_modes?.includes(
        value.identity.profile.version === 3
          ? WINDOW_PEER_VALIDATION_V3
          : value.identity.profile.version === 2
            ? WINDOW_PEER_VALIDATION
            : MESH_PEER_VALIDATION,
      ) === true;
    this.timer = setInterval(async () => {
      if (this.heartbeating) return;
      this.heartbeating = true;
      try {
        await this.send(`/paged-sessions/${this.id}/heartbeat`);
      } catch (error) {
        this.lease_error = error;
      } finally {
        this.heartbeating = false;
      }
    }, 15000);
    this.timer.unref?.();
    return this;
  }
  install(value) {
    if (
      !mesh_count(value.total) ||
      !/^[a-f0-9-]{36}$/.test(value.snapshot || "")
    )
      throw fail("mesh_catalog_incompatible");
    this.snapshot = value.snapshot;
    this.total = value.total;
    this.processed = 0;
    this.digest = null;
  }
  async reset() {
    this.active();
    this.install(await this.send(`/paged-sessions/${this.id}/reset`));
  }
  async close() {
    clearInterval(this.timer);
    if (this.id)
      await this.send(`/paged-sessions/${this.id}/close`).catch(() => {});
  }
  async *records() {
    const hash = createHash("sha256");
    let after = "";
    for (;;) {
      this.active();
      await this.send(`/paged-sessions/${this.id}/page`, {
        after,
        limit: MESH_PAGE_SIZE,
        snapshot: this.snapshot,
      });
      const started = Date.now();
      let state;
      for (;;) {
        this.active();
        state = await this.send(`/paged-sessions/${this.id}/status`);
        if (
          ![
            state.files_checked,
            state.trusted,
            state.verified,
            state.recovered,
            state.rejected,
          ].every(mesh_count) ||
          state.files_checked > MESH_PAGE_SIZE ||
          this.processed + state.files_checked > this.total
        )
          throw fail("mesh_catalog_incompatible");
        this.progress({
          side: this.side,
          stage: this.mode === "metadata-v1" ? "catalog" : "validating",
          files_checked: this.processed + (state.files_checked || 0),
          files_total: this.total,
          trusted: state.trusted || 0,
          verified: state.verified || 0,
          unverified: mesh_count(state.unverified) ? state.unverified : 0,
        });
        if (state.status === "failed")
          throw fail(state.error || "mesh_sync_storage_failed");
        if (state.status === "ready") break;
        if (state.status !== "checking" || Date.now() - started > 3600000)
          throw fail("mesh_inventory_timeout", 504);
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      const page = state.page;
      check_mesh_page(page, after, this.snapshot, this.identity.version);
      for (const row of page.records) {
        this.active();
        hash.update(stable_json(row) + "\n");
        this.processed++;
        if (this.processed > this.total)
          throw fail("mesh_catalog_incompatible");
        yield row;
      }
      this.counts = {
        trusted: state.trusted || 0,
        verified: state.verified || 0,
        recovered: state.recovered || 0,
        rejected: state.rejected || 0,
        unverified: mesh_count(state.unverified) ? state.unverified : 0,
      };
      if (page.next_cursor === null) break;
      after = page.next_cursor;
    }
    if (this.processed !== this.total) throw fail("mesh_snapshot_changed");
    this.digest = hash.digest("hex");
  }
  async read(code, record) {
    this.active();
    return this.send(`/paged-sessions/${this.id}/read/${code}`, { record });
  }
  async prepare(code, record) {
    this.active();
    if (this.mode !== "metadata-v1") return { record, trusted: true };
    const result = await this.send(
      `/paged-sessions/${this.id}/prepare/${code}`,
      { record },
    );
    check_mesh_page(
      {
        snapshot: this.snapshot,
        after: "",
        records: [result.record],
        next_cursor: null,
      },
      "",
      this.snapshot,
      this.identity.version,
    );
    if (
      result.record.short_code !== code ||
      (result.record.status === "ready" && !result.trusted && !result.verified)
    )
      throw fail("mesh_invalid_response");
    return result;
  }
  async write(code, body) {
    this.active();
    return this.send(
      `/paged-sessions/${this.id}/write/${code}`,
      this.transfer_body(body),
    );
  }
  transfer_body({ record, data, expected, validation }) {
    return {
      record,
      data,
      expected,
      ...(this.peer_validation &&
      matches_peer_validation(
        validation,
        record.short_code,
        record,
        this.identity,
      )
        ? { validation }
        : {}),
    };
  }
  async read_many(records) {
    this.active();
    if (
      records.length < 1 ||
      records.length > MESH_BATCH_FILES ||
      records.reduce((n, r) => n + r.bytes, 0) > MESH_BATCH_BYTES
    )
      throw fail("mesh_transfer_limit", 413);
    let results;
    if (this.batch && records.length > 1) {
      const value = await this.send(`/paged-sessions/${this.id}/batch-read`, {
        records,
      });
      results = value.records;
      if (!Array.isArray(results) || results.length !== records.length)
        throw fail("mesh_invalid_response");
    } else {
      results = [];
      for (const row of records) {
        this.active();
        const prepared = await this.prepare(row.short_code, row);
        results.push(
          prepared.record.status === "ready"
            ? {
                ...prepared,
                ...(await this.read(row.short_code, prepared.record)),
              }
            : prepared,
        );
      }
    }
    let total = 0;
    for (const [i, result] of results.entries()) {
      check_mesh_page(
        {
          snapshot: this.snapshot,
          after: "",
          records: [result.record],
          next_cursor: null,
        },
        "",
        this.snapshot,
        this.identity.version,
      );
      if (result.record.short_code !== records[i].short_code)
        throw fail("mesh_invalid_response");
      if (
        !this.peer_validation ||
        !matches_peer_validation(
          result.validation,
          result.record.short_code,
          result.record,
          this.identity,
        )
      )
        delete result.validation;
      if (result.record.status === "ready") {
        if (
          typeof result.data !== "string" ||
          result.data.length > Math.ceil(result.record.bytes / 3) * 4 ||
          (!result.trusted && !result.verified)
        )
          throw fail("mesh_invalid_response");
        total += result.record.bytes;
      }
    }
    if (total > MESH_BATCH_BYTES) throw fail("mesh_transfer_limit", 413);
    return results;
  }
  async write_many(transfers) {
    this.active();
    transfers = transfers.map((item) => this.transfer_body(item));
    if (
      transfers.length < 1 ||
      transfers.length > MESH_BATCH_FILES ||
      transfers.reduce((n, t) => n + t.record.bytes, 0) > MESH_BATCH_BYTES
    )
      throw fail("mesh_transfer_limit", 413);
    if (this.batch && transfers.length > 1) {
      const value = await this.send(`/paged-sessions/${this.id}/batch-write`, {
        transfers,
      });
      if (
        !Array.isArray(value.results) ||
        value.results.length !== transfers.length ||
        value.results.some((r) => !r?.stored && !r?.reused)
      )
        throw fail("mesh_invalid_response");
      return value.results;
    }
    const results = [];
    for (const transfer of transfers) {
      this.active();
      results.push(await this.write(transfer.record.short_code, transfer));
    }
    return results;
  }
}

export async function* merged_meshes(left, right) {
  const a = left.records()[Symbol.asyncIterator](),
    b = right.records()[Symbol.asyncIterator]();
  let [x, y] = await Promise.all([a.next(), b.next()]);
  try {
    while (!x.done || !y.done) {
      if (y.done || (!x.done && x.value.short_code < y.value.short_code)) {
        yield [x.value, null];
        x = await a.next();
      } else if (x.done || y.value.short_code < x.value.short_code) {
        yield [null, y.value];
        y = await b.next();
      } else {
        yield [x.value, y.value];
        [x, y] = await Promise.all([a.next(), b.next()]);
      }
    }
  } finally {
    await Promise.allSettled([a.return?.(), b.return?.()]);
  }
}
