# Admin handlers

The service entry point uses `@fracto/sdk/utils/Cors.js` for validated single-
origin CORS and preflight responses. Administrator/peer authorization and mutation
origin checks remain route-owned; CORS itself grants no operation permission.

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
  Progress carries allowlisted scan/validation stages, current/total counts and
  trusted receipt/full-check counters; unknown peer fields are never forwarded.
- `mesh_sync.js`: protocol-3 numerical-generation/profile negotiation through the
  cheap authenticated peer `/identity` route before either store is reserved.
  Catalogs retain per-file verification and recovery counts; storage validation
  and legacy-file repair belong to the tiles service. See `../MESH_SYNC.md`.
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

The adaptive sender in `mesh_replication.js` rotates eligible peers, limits
concurrency and uses local acknowledgement counts to pace delivery.
See [mesh sharing](../MESH_SYNC.md#incremental-replication-opt-in) for tuning.

`mesh_levels.js` coordinates local server-owned mesh levels, all-member durable reservations and restart recovery. Its peer endpoints grant claims only; the old pair assignment mutations are rejected. See [mesh levels](../MESH_LEVELS.md).

Legacy policy probes use the existing authenticated status route to distinguish an unsupported new endpoint from rejected credentials. Browser-Origin failures have a distinct fixed transport code; legacy state never grants ownership.

Generation coordination uses explicit canonical `FRACTO_MESH_LEVEL_PEERS` when supplied; identity challenges for mutations are restricted to that selected map, so aliases in the general address book cannot impersonate or displace a selected member.

`mesh_onboarding.js` coordinates additive UI enrollment: one-use invitations, candidate callbacks, all-member prepare/commit/completion, mesh-only credential provisioning and journal replay. `mesh_levels.js` loads persisted connections before startup discovery; peer routes authorize staged/current mesh credentials separately from replication. See `../MESH_LEVELS.md`.

Level identity challenges support the pre-onboarding replication identity path
only for unsupported newer routes. Fresh destination-bound proofs remain required;
authentication failures and invalid proofs never select the compatibility path.

Ownership discovery checks reachable identities and overlaps before handling unavailable peers. Transport outages may recover only unchanged durable committed levels; invalid protocol/authentication responses cannot trigger that recovery. Peer and membership changes still require the complete grant set.

## T1–T4 operator mesh production

Mesh replication negotiates binary frames on each offer. Both the owner and the peer must support them. Older peers use JSON and base64. The authenticated receive route accepts bounded raw frames. The sender reports offer, transfer and batch timings with the local finish request.
