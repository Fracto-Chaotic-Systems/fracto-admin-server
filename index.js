import express from 'express'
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
import {create_mesh_peer_router, create_mesh_sync_router} from "./handlers/mesh_sync.js";
import {create_sync_authorizer} from "./handlers/sync_authorization.js";
import {create_instrument_peer_router, create_instrument_transfer_router} from "./handlers/instrument_transfer.js";
import {create_asset_file_peer_router,create_asset_file_transfer_router} from "./handlers/asset_file_transfer.js";
import {
   is_lab_readonly_admin_bypass,
   require_administrator,
} from "@fracto/sdk/utils/AdminAuthorization.js";

const app = express();

const configured_ui_origin = process.env.FRACTO_UI_ORIGIN || `http://localhost:${process.env.FRACTO_UI_PORT || 3006}`;
app.use((req, res, next) => {
   const request_origin = req.headers.origin;
   const allow_all_origins = process.env.FRACTO_ALLOW_CORS_ALL === 'true';
   const allow_credentials = Boolean(request_origin && (allow_all_origins || request_origin === configured_ui_origin));
   res.setHeader('Access-Control-Allow-Origin', allow_credentials ? request_origin : '*');
   res.vary('Origin');
   res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
   res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Requested-With, X-Fracto-Service-Token');
   if (allow_credentials) res.setHeader('Access-Control-Allow-Credentials', 'true');
   if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
   }
   next();
});

// Chat authorizes before parsing its bounded request body.
app.use('/chat', create_chat_router());
// Peer exchange uses a dedicated configured secret and authorizes before parsing.
app.use('/database-sync/peer', create_database_sync_proxy(true));
app.use('/database-sync', create_sync_authorizer(), create_database_sync_proxy());
app.use('/table-transfer', create_sync_authorizer(), create_database_sync_proxy(false, '/internal/table-transfer'));
app.use('/mesh-sync/peer', create_mesh_peer_router());
app.use('/instrument-transfer/peer', create_instrument_peer_router());
app.use('/instrument-transfer', create_instrument_transfer_router());
app.use('/asset-file-transfer/peer', create_asset_file_peer_router());
app.use('/asset-file-transfer', create_asset_file_transfer_router());
app.use(express.json());
app.use('/mesh-sync', create_sync_authorizer(), create_mesh_sync_router());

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
