import { create_http_proxy } from "@fracto/sdk/utils/HttpProxy.js";
import { internal_service_headers } from "@fracto/sdk/utils/ServiceAuthorization.js";

/** Admin authorizes browser access; the data service owns sessions and SQL. */
export function create_database_sync_proxy(peer = false, prefix) {
  return create_http_proxy({
    origin: () =>
      process.env.FRACTO_DATA_ORIGIN ||
      `http://127.0.0.1:${process.env.FRACTO_DATA_PORT || 3002}`,
    prefix: prefix || (peer ? "/internal/database-sync-peer" : "/internal/database-sync"),
    forward_headers: peer ? ["x-fracto-sync-token"] : [],
    request_headers: () => internal_service_headers(),
    error: "database_sync_unavailable",
  });
}
