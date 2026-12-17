# Admin service tests

The telemetry load fixture accepts `agedSpool` for isolated acknowledged-spool reuse validation and reports initial size, selected journal mode and reclaimed bytes. Shutdown compacts only its fixture-owned spool.

`telemetry_load_fixture.mjs` is an explicit authenticated fixture executable for
the root representative-load command. It orchestrates separately launched tile
fixtures over HTTP and runs the real paged mesh synchronization/transfer code.
It verifies matching stored hashes and never contacts configured mesh peers.

Run focused suites with `node --test test/<file>.test.js`.
Database sync SQL and compatibility tests now live in the data service's
`tests/database_sync*.test.js`. Admin's `database_sync_proxy.test.js` covers the
authenticated HTTP transport. The data tests cover migration and schema compatibility,
snapshot limits, numeric precision, and exclusion of local tile-seed tables and
checkpoint state. Set `FRACTO_TEST_MYSQL_SYNC=1` for the
integration suite, which creates and removes uniquely named disposable schemas
and exercises real peer HTTP synchronization. Application rows are not changed.

`instrument_transfer.test.js` uses temporary instrument stores and loopback HTTP
admin/asset services on both ends. It checks preview in both directions, missing
assets, authorization before parsing, conflicts, old peers, bounded responses,
cancellation, staged transfer in both directions, concurrent multi-megabyte bodies,
lost acknowledgements, network disconnects and incremental retry. No production
assets are changed. Full publication tests additionally check live catalog/audio
availability, completion receipts and a lost finalize acknowledgement.

## Instrument release verification

`instrument_transfer.test.js` also verifies full publication with sender and
receiver roles reversed, durable receipt lookup after restart and a zero-byte
identical-library apply. The root full-data probe and deployment evidence are
documented in `../../../deploy/INSTRUMENT_TRANSFER_VERIFICATION.md`.

## Dependency boundaries

The chat fixture supports an explicit controlled-timeout option for cross-service
stream tests. Its authenticated `expire_timeout` control advances only that
fixture process's timeout timers, after the client has received its first chunk.
This exercises the real proxy abort path without a wall-clock race during setup.

Tests import only their owner’s implementation and the `@fracto/sdk` npm exports.
Cross-service integration launches isolated owner fixture executables and uses
HTTP contracts; it never imports another service. See the SDK testing README
for fixture authentication, lifecycle and bounded control requests.

Run `node servers/fracto-admin-server/test/mesh_replication_canary.mjs`
from the workspace root for the isolated two-server replication benchmark.
See [the rollout gate](../MESH_SYNC.md#two-server-rollout-gate) for scope and interpretation.

The replication tests use simulated scheduler ticks to verify peer rotation,
idle backoff, slow transfers, failed acknowledgements and retry deadlines.
The canary runs the actual scheduler and reports drain time after production.

`mesh_level_assignment.test.js` exercises three-server ownership races, local-only browser authorization, offline releases, migration and recovery. `mesh_level_peer_fixture.mjs` launches independent admin/tiles processes for shared-token endpoint identity and impersonation checks.

`mesh_onboarding.test.js` uses isolated disk-backed owner fixtures and four/five-node HTTP groups to cover environment-free enrollment, standalone group creation, scoped invitations, concurrent coordinators, partial delivery, cold cache/disk reopen, missing or changed identities and paused candidates.

The independent-process onboarding approval uses an explicit two-minute fixture request deadline and a three-minute whole-test deadline. Its composite peer exchanges must not be cut off by the default 15-second control request timeout on busy image builders.

The shared-token independent-process assignment regression includes an older
identity router that rejects the newer fixed path. It verifies a committed save,
refusal of another server claiming that level, and rejection of impersonation.

The late-abort/new-join regression also has a three-minute whole-test deadline:
its five-node setup and two membership transactions exceed a short wall-clock
budget on busy builders. Test-owned browser requests use the test abort signal;
the injected prepare gate is always released and its request settled during
failure/timeout cleanup. The assertions still require the newer join to survive
late abort delivery and then commit successfully. Production deadlines are unchanged.

Mesh assignment/onboarding suites cover one/all-peer outages across real disk restart, UI-managed registry recovery, gateway outages, blocked additions and altered peer maps, and durable overlap holds even when a later witness callback times out. New/legacy candidate servers remain paused.
