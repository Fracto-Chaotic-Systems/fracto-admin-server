import { telemetry_fetch as fetch } from "@fracto/sdk/utils/TelemetryFetch.js";
import express from "express";
import { internal_service_headers } from "@fracto/sdk/utils/ServiceAuthorization.js";
import { normalize_peer } from "@fracto/sdk/utils/SyncPeers.js";

export async function local_configuration_request(action, body = {}) {
  const response = await fetch(`http://127.0.0.1:${Number(process.env.FRACTO_SERVER_PORT || 3001)}/internal/server-config/${action}`, {
    method: "POST", headers: internal_service_headers({ "Content-Type": "application/json" }),
    body: JSON.stringify(body), signal: AbortSignal.timeout(8000),
  });
  const data = await response.json();
  if (!response.ok) throw Object.assign(new Error("configuration_request_failed"), { code: data.error, status: response.status });
  return data;
}

export function create_remote_configuration_router({ levels, remote, local = local_configuration_request }) {
  const router = express.Router();
  router.post("/remote", express.json({ limit: "4kb" }), async (req, res) => {
    res.set("Cache-Control", "no-store");
    try {
      // A sync lab bypass never grants access to configuration inventory.
      await local("check-access", { origin: req.headers.origin, cookie: req.headers.cookie || "" });
      await levels.onboarding.config();
      const peer = levels.peers().get(normalize_peer(req.body.server_url));
      if (!peer) throw Object.assign(Error(), { code: "configuration_peer_not_in_membership", status: 403 });
      const status = await remote(peer, "/level-policy/configuration/status", {});
      if (status.protocol !== 1 || status.local !== false || status.csrf || !Array.isArray(status.variables))
        throw Error("invalid_remote_configuration_contract");
      res.json(status);
    } catch (error) {
      res.status(error.status || 503).json({ error: error.code || "remote_configuration_unavailable" });
    }
  });
  return router;
}
