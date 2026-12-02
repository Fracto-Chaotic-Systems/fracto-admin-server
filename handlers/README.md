# Admin handlers

`asset_file_transfer.js` and `asset_file_transfer_client.js` mount browser job
controls at `/asset-file-transfer` and token-authenticated forwarding at
`/asset-file-transfer/peer`. They reuse the instrument streaming coordinator with
asset manifest validation and require `package_kind: "asset-library"` on both
ends. Browser routes are `GET /peers`, `POST /jobs`, `GET /jobs/:id`, and
`POST /jobs/:id/apply` or `/cancel`, with the same bounded version-1 JSON/plan
schemas and authorization as instrument transfers. Internal calls target the
asset service's `/internal/asset-file-transfer`. Peer file uploads are streamed
with exact lengths, including empty sidecars; no file paths come from a browser
body. Asset folder/catalog merging and publication belong to the asset service.
Destination-only catalog entries block for manual reconciliation. See the asset
service's `environment/FILE_TRANSFER.md` and root `deploy/ASSET_FILE_TRANSFER.md`.

Route implementations mounted by the Admin service's root `index.js`.

- `ports.js`: versioned runtime port discovery, including the AI service;
  environment settings override installation-local runtime files and defaults.
- `commits.js`: repository history and packaged build snapshot reporting.
- `reference.js`: allowlisted tracked Markdown discovery and reading.
- `logs.js`: legacy service log handler.
- `social.js` and `social_sync_service.js`: social catalog endpoints and synchronization.
- `status.js`: basic service welcome/health response.
- `tile.js`: inactive tile placeholder.
- `users.js`: administrative account operations.
- `sync_authorization.js`: administrator authorization with explicit opt-in lab
  access for browser sync tools. Table bundles allow only `GET /table-transfer/groups`
  and `POST /table-transfer/export` or `/import`. Lab access requires
  `FRACTO_ADMIN_SYNC_LAB_BYPASS=true`, `FRACTO_AUTH_MODE=none`, authentication
  not required, and the exact configured UI origin (or a GET Referer from it).
  All other routes and authenticated deployments retain administrator checks.
- `versions.js`: legacy repository version/status reporting.
- `database_sync.js` and `database_sync_store.js`: trusted peer sessions, merge
  planning, transactional preparation, and exact equality verification. Tile
  data, the default seed table, and local tile-seeding checkpoints are excluded.
- `database_sync_values.js`: lossless JSON numeric-path scanning and checked
  binary-double/decimal expressions for JSON numbers that MySQL rounds on parse.
- `mesh_sync_session.js`: asynchronous inventory acquisition and progress polling,
  failed-acquisition cleanup, and compatibility with legacy peer endpoints.
- `instrument_transfer.js`, `instrument_transfer_jobs.js` and
  `instrument_transfer_client.js`: authorized peer/browser inventory/transfer routes,
  asynchronous planning, bounded JSON requests and cancellation cleanup.
- `instrument_transfer_binary.js` streams file bodies between authenticated hops;
  `instrument_transfer_send.js` reserves both ends and runs the bounded worker pool.
  `instrument_transfer_publish.js` validates the durable receiver receipt, including
  after a lost finalize acknowledgement. Apply completes only after live-library
  publication when both backends support it; staging-only older peers retain their
  explicit staged result. See `../INSTRUMENT_TRANSFER.md`.

Instrument jobs negotiate source-authoritative replacement with the receiver,
bind that policy into the preview plan, and include differing files in transfer
totals. Older/unnegotiated peers retain the preserve/block behavior.

Shared repository paths are owned by `../repositories.js`. Keep request and
response validation within each handler and follow the root personal-information
policy for every API, including errors and logs.
