import { REPLICA_TYPE, encodeReplica, decodeReplica } from "@fracto/sdk/terrain/ReplicaFrames.js";
import { telemetry_fetch as fetch } from "@fracto/sdk/utils/TelemetryFetch.js";
import { uuid } from "@fracto/sdk/utils/TelemetryContract.js";
const fail = (code, status) => Object.assign(Error(code), { code, status });
const peer_errors = new Set([
  "mesh_membership_pending",
  "mesh_membership_busy",
  "mesh_join_requires_pause",
  "mesh_invitation_invalid",
  "mesh_assignment_changed",
  "mesh_level_not_assigned",
  "overlapping_mesh_levels",
  "mesh_membership_changed",
  "mesh_policy_starting",
  "mesh_policy_upgrade_required",
  "mesh_duplicate_server_id",
  "mesh_peer_unavailable",
  "mesh_peer_origin_rejected",
  "invalid_mesh_peer_configuration",
  "invalid_mesh_levels",
  "mesh_assignment_failed",
  "mesh_settings_changed",
  "mesh_settings_managed",
  "mesh_receiving_disabled",
  "invalid_mesh_code",
  "invalid_mesh_file",
  "invalid_mesh_request",
  "mesh_jobs_active",
  "mesh_session_busy",
  "mesh_session_expired",
  "mesh_catalog_incompatible",
  "mesh_catalog_limit",
  "mesh_checksum_mismatch",
  "mesh_file_limit",
  "mesh_transfer_limit",
  "mesh_source_mismatch",
  "mesh_source_unavailable",
  "mesh_tile_source_mismatch",
  "mesh_content_mismatch",
  "mesh_profile_mismatch",
  "mesh_snapshot_changed",
  "mesh_sync_storage_failed",
  "mesh_connection_failed",
  "mesh_request_timeout",
  "mesh_internal_token_missing",
  "mesh_operator_mismatch",
  "mesh_operator_source",
  "mesh_flight_mismatch",
  "mesh_window_mismatch",
  "mesh_sync_failed",
  "mesh_invalid_response",
  "unsafe_mesh_path",
  "sync_peer_unauthorized",
  "invalid_sync_peer_configuration",
]);
export function mesh_transport_error(error) {
  if (error.status) return error;
  const timeout =
    error.name === "TimeoutError" ||
    error.name === "AbortError" ||
    String(error.cause?.code || error.code || "").includes("TIMEOUT");
  return fail(
    timeout ? "mesh_request_timeout" : "mesh_connection_failed",
    timeout ? 504 : 502,
  );
}

/** Retry only operations whose effects can be repeated after a lost reply. */
export async function mesh_request(
  url,
  body,
  headers,
  {
    fetcher = fetch,
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  } = {},
) {
  const pathname = new URL(url).pathname,
    paged = pathname.includes("/paged-sessions"),
    replication = pathname.includes("/replication/"),
    policy =
      pathname.includes("/level-policy/") ||
      pathname.includes("/enrollment/") ||
      pathname.endsWith("/mesh-sync/levels");
  const repeatable =
    policy ||
    /\/(identity|status|page|heartbeat|reset|close|batch-read|batch-write)$/.test(
      pathname,
    ) ||
    (paged && /\/(read|write|prepare)\/[0-3]{2,34}$/.test(pathname));
  const binary = pathname.endsWith("/replication/receive") &&
    Array.isArray(body.files) && body.files.length && body.files.every(f => Buffer.isBuffer(f.data));
  const payload = binary ? encodeReplica(body) : JSON.stringify(body),
    limit = 24 * 1024 * 1024;
  if (Buffer.byteLength(payload) > limit)
    throw fail("mesh_transfer_limit", 413);
  const operationId = uuid();
  for (let attempt = 0; ; attempt++) {
    try {
      const file =
        /\/(read|write|prepare)\/[0-3]{2,34}$/.test(pathname) ||
        /\/(batch-read|batch-write|close)$/.test(pathname);
      const response = await fetcher(url, {
        telemetry: {operationId, attempt: attempt + 1},
        method: "POST",
        headers: { "content-type": binary ? REPLICA_TYPE : "application/json", ...headers },
        body: payload,
        redirect: "error",
        signal: AbortSignal.timeout(
          // Concurrent replica writes share the receiver's inventory queue.
          pathname.endsWith("/replication/receive")
            ? 90000
            : pathname.endsWith("/replication/identify")
              ? 4000
              : pathname.endsWith("/level-policy/status")
                ? 5000
                : replication || policy || (paged && !file)
                  ? 30000
                  : 240000,
        ),
      });
      let size = 0;
      const chunks = [];
      for await (const chunk of response.body) {
        size += chunk.length;
        if (
          size >
          (policy
            ? 64 * 1024
            : paged || replication
              ? pathname.includes("/read/") ||
                pathname.endsWith("/batch-read") ||
                (replication && pathname.endsWith("/read"))
                ? limit
                : 2 * 1024 * 1024
              : 64 * 1024 * 1024)
        )
          throw fail("mesh_transfer_limit", 413);
        chunks.push(Buffer.from(chunk));
      }
      let value;
      try {
        const data = Buffer.concat(chunks);
        value = response.ok && pathname.endsWith("/replication/read") &&
          response.headers?.get?.("content-type")?.split(";")[0] === REPLICA_TYPE
          ? decodeReplica(data) : JSON.parse(data.toString("utf8"));
      } catch {
        throw fail(
          response.status === 404
            ? "mesh_catalog_incompatible"
            : "mesh_invalid_response",
          response.status >= 400 ? response.status : 502,
        );
      }
      if (!value || typeof value !== "object" || Array.isArray(value))
        throw fail("mesh_invalid_response", 502);
      if (!response.ok) {
        const error = fail(
          value.error === "Untrusted request origin"
            ? "mesh_peer_origin_rejected"
            : peer_errors.has(value.error)
              ? value.error
              : [401, 403].includes(response.status)
                ? "sync_peer_unauthorized"
                : "mesh_sync_failed",
          response.status,
        );
        if (
          value.error === "overlapping_mesh_levels" &&
          typeof value.details?.member === "string" &&
          /^[a-zA-Z0-9_-]{1,80}$/.test(value.details.member) &&
          Array.isArray(value.details.levels) &&
          value.details.levels.length <= 33 &&
          value.details.levels.every(
            (n) => Number.isInteger(n) && n >= 2 && n <= 34,
          )
        )
          error.details = value.details;
        throw error;
      }
      return value;
    } catch (error) {
      if (error.status) throw error;
      if (!repeatable || attempt >= 2) throw mesh_transport_error(error);
      await sleep(250 * (attempt + 1));
    }
  }
}
