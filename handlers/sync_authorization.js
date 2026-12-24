import { cors_origin } from "@fracto/sdk/utils/Cors.js";
import { require_administrator } from "@fracto/sdk/utils/AdminAuthorization.js";

/** Separate, explicit write access for isolated labs. The read-only bypass is
 * deliberately unchanged, and peer exchange still requires its own secret. */
export const lab_sync_enabled = (env = process.env) =>
  env.FRACTO_ADMIN_SYNC_LAB_BYPASS === "true" &&
  env.FRACTO_AUTH_MODE === "none" &&
  env.FRACTO_AUTH_REQUIRED !== "true";

export function is_lab_sync_request(req, env = process.env) {
  if (!lab_sync_enabled(env)) return false;
  const path = `${req.baseUrl || ""}${req.path}`;
  if (
    req.method === "POST" &&
    ["/log-retention/scan", "/log-retention/remove"].includes(path)
  )
    return true;
  if (
    req.method === "GET" &&
    /^\/mesh-levels\/operations\/[a-zA-Z0-9_-]{1,80}$/.test(path)
  )
    return true;
  if (
    req.method === "POST" &&
    [
      "/mesh-levels/membership/invite",
      "/mesh-levels/membership/join",
      "/mesh-levels/membership/approve",
      "/mesh-levels/membership/reject",
      "/mesh-levels/membership/cancel",
      "/mesh-levels/status",
      "/mesh-levels/prepare",
      "/mesh-levels/save",
      "/mesh-levels/release",
    ].includes(path)
  )
    return true;
  if (
    req.method === "POST" &&
    [
      "/mesh-sharing/status",
      "/mesh-sharing/peer",
      "/mesh-sharing/save",
    ].includes(path)
  )
    return true;
  if (req.method === "GET" && path === "/table-transfer/groups") return true;
  if (
    req.method === "POST" &&
    ["/table-transfer/export", "/table-transfer/import"].includes(path)
  )
    return true;
  const uuid = "[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}";
  if (req.method === "GET")
    return new RegExp(
      `^/(database-sync|mesh-sync|instrument-transfer)/(peers|jobs/${uuid})$`,
      "i",
    ).test(path);
  if (req.method === "POST")
    return (
      new RegExp(
        `^/instrument-transfer/jobs(?:/${uuid}/(?:apply|cancel))?$`,
        "i",
      ).test(path) ||
      new RegExp(
        `^/(database-sync|mesh-sync)/jobs(?:/${uuid}/apply)?$`,
        "i",
      ).test(path) ||
      new RegExp(`^/mesh-sync/jobs/${uuid}/cancel$`, "i").test(path)
    );
  return false;
}

export function create_sync_authorizer({
  env = process.env,
  administrator = require_administrator,
} = {}) {
  return (req, res, next) => {
    if (!is_lab_sync_request(req, env)) return administrator(req, res, next);
    const expected =
      env.FRACTO_UI_ORIGIN || `http://localhost:${env.FRACTO_UI_PORT || 3006}`;
    let origin = req.headers.origin;
    // Same-origin GET fetches may omit Origin, but retain a browser Referer.
    if (!origin && req.method === "GET" && req.headers.referer) {
      try {
        origin = new URL(req.headers.referer).origin;
      } catch {
        /* Deny malformed referrers. */
      }
    }
    const received = cors_origin(origin, { serialized: true });
    const lan = cors_origin(env.FRACTO_LAB_SYNC_ORIGIN);
    if (!received || (received !== cors_origin(expected) && received !== lan))
      return res.status(403).json({ error: "Untrusted request origin" });
    next();
  };
}
