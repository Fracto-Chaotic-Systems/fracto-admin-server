import { start_service_telemetry } from "@fracto/sdk/utils/TelemetryRuntime.js";
import { telemetry_middleware } from "@fracto/sdk/utils/TelemetryHttp.js";
import { create_remote_configuration_router } from "./handlers/server_configuration.js";
import { register_configuration_handler } from "@fracto/sdk/utils/ConfigurationRuntime.js";
// These policy functions read process.env on every authorized request.
for (const name of ["FRACTO_ADMIN_SYNC_LAB_BYPASS"]) {
  register_configuration_handler(name, {
    apply(value) { if (value === null) delete process.env[name]; else process.env[name] = value; },
    read() { return process.env[name] ?? null; },
  });
}
import {create_log_retention_router} from "./handlers/log_retention.js";
import express from 'express'
import {create_service_cors} from "@fracto/sdk/utils/Cors.js";
import chalk from "chalk";
const FRACTO_ADMIN_PORT = Number(process.env.FRACTO_ADMIN_PORT || 3005);

import {handle_main_status} from "./handlers/status.js";
import {handle_logs} from "./handlers/logs.js";
import {handle_version} from "./handlers/versions.js";
import {handle_commits} from "./handlers/commits.js";
import {handle_social} from "./handlers/social.js";
import {create_chat_router} from "./handlers/chat.js";
import {handle_reference_document, handle_reference_tree} from "./handlers/reference.js";
import {handle_ports} from "./handlers/ports.js";
import {handle_login_events, handle_user_update, handle_users} from "./handlers/users.js";
import { create_database_sync_proxy } from "./handlers/database_sync_proxy.js";
import {mesh_level_coordinator, peer_mesh_request, create_mesh_sharing_router, create_mesh_levels_router, create_mesh_peer_router, create_mesh_sync_router} from "./handlers/mesh_sync.js";
import {start_replication} from "./handlers/mesh_replication.js";
import {create_sync_authorizer} from "./handlers/sync_authorization.js";
import {create_instrument_peer_router, create_instrument_transfer_router} from "./handlers/instrument_transfer.js";
import {
   is_lab_readonly_admin_bypass,
   require_administrator,
} from "@fracto/sdk/utils/AdminAuthorization.js";

const app = express();
start_service_telemetry("fracto-admin-server");
app.use(telemetry_middleware);

app.use(create_service_cors());

// Chat authorizes before parsing its bounded request body.
app.use('/chat', create_chat_router());
// Peer exchange uses a dedicated configured secret and authorizes before parsing.
app.use('/database-sync/peer', create_database_sync_proxy(true));
app.use('/database-sync', create_sync_authorizer(), create_database_sync_proxy());
app.use('/table-transfer', create_sync_authorizer(), create_database_sync_proxy(false, '/internal/table-transfer'));
app.use('/mesh-sync/peer', create_mesh_peer_router());
app.use("/server-config", create_remote_configuration_router({ levels: mesh_level_coordinator, remote: peer_mesh_request }));
start_replication();
mesh_level_coordinator.start();
app.use('/instrument-transfer/peer', create_instrument_peer_router());
app.use('/instrument-transfer', create_instrument_transfer_router());
app.use('/log-retention', create_log_retention_router());
app.use(express.json());
app.use('/mesh-sync', create_sync_authorizer(), create_mesh_sync_router());
app.use('/mesh-sharing', create_sync_authorizer(), create_mesh_sharing_router());
app.use('/mesh-levels', create_sync_authorizer(), create_mesh_levels_router());

// Start the server and listen for incoming requests
app.listen(FRACTO_ADMIN_PORT, () => {
   console.log(chalk.green(`fracto-admin-server is running on http://localhost:${FRACTO_ADMIN_PORT}`));
});

app.get('/', handle_main_status)
app.use((req, res, next) => req.path === '/' || req.path === '/ports'
   || is_lab_readonly_admin_bypass(req)
   ? next() : require_administrator(req, res, next))
app.get('/logs', handle_logs)
app.get('/version', handle_version)
app.get('/commits', handle_commits)
app.get('/social', handle_social)
app.get('/reference/tree', handle_reference_tree)
app.get('/reference/document', handle_reference_document)
app.get('/ports', handle_ports)
app.get('/users', handle_users)
app.get('/login_events', handle_login_events)
app.put('/users/:id', express.json(), handle_user_update)
