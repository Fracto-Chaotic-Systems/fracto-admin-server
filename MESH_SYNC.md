# Mesh file synchronization

Select a remote server in Server Awareness and use **Preview mesh sync**, then
**Sync mesh files**. This is a separate two-way file merge; it never starts
database synchronization and does not require matching SQL migrations.

Both servers need this code, including the tiles-service sync endpoints. The
existing `FRACTO_DATABASE_SYNC_PEERS` trusted-peer configuration and pair-specific
secret are reused; see [DATABASE_SYNC.md](DATABASE_SYNC.md). The admin service
contacts only its own tiles service with `FRACTO_INTERNAL_SERVICE_TOKEN`. Configure
that private token on the supervisor when authentication is disabled; authenticated
launches already generate one when none is supplied. It is never sent to another
server or browser. No additional volume is required: files remain in `meshes/`
beneath the configured tile volume/source directory.

## What is shared

- Validated `FTMESH01` gzip geometry assets, addressed by short code.
- Missing files are copied in both directions. Matching SHA-256 checksums are
  skipped. Conflicting bytes at the same short code require an explicit server
  preference before apply.
  The preview reports the full conflict count with up to 200 examples to keep
  the browser responsive; the chosen preference applies to every conflict.
- Proven legacy files are recovered as they are copied, with exact original-byte
  backups retained on their own server. Unverifiable invalid/stale files are
  reported and excluded as sources. A compatible valid
  copy on the other server can replace an invalid target at the same short code.
- Numerical tiles, SQL data, store markers, local inventory snapshots/journals,
  temporary files, and job/region manifests are not copied. The receiver registers
  each published asset in its own inventory, making it available to heat maps and
  runtime retrieval without a restart or copying another server's inventory.

Both numerical-source generations and build profiles must match. Portable
namespaces use canonical JSON and ignore index fingerprints, coverage, packet
timestamps and storage mode. Paged synchronization protocol 3 is required on both
servers; older peers fail explicitly before a scan or repair starts.
Storage layouts may differ: short codes map to each receiver's own `level` or
`shortcode` directory layout. On first verification each server reads the
corresponding numerical tile, checks source SHA-256, and compares all attributes
with the current build algorithm. A durable local receipt then trusts the exact
compressed checksum for that source/profile namespace and validator version.
Unchanged previews use indexed metadata and receipts; sender reads checksum bytes,
and new imports are fully checked before publication. Different numerical data
fails explicitly even if generation labels
match. A declared different generation/profile requires configuration correction
or a rebuild, rather than automatic relabeling.

Legacy files carry only the old index-dependent namespace. During an explicit
transfer, the tiles service validates each against the current numerical source
and profile before rewriting its portable header. An original-byte hard-link
backup named `<shortcode>.gz.pre-portable-<original-sha256>` is retained locally;
it is never served or shared. Backup failure prevents replacement. Backups also
preserve rejected stale/invalid originals replaced by a verified peer during
apply. The job reports recovery and excluded-file counts. Missing sources,
corrupt geometry or incompatible profiles preserve their files and stay excluded; restore source
access or rebuild, then retry. Normal startup/retrieval never performs downloads
or bulk migration. Metadata-only preview never modifies a mesh. See the tiles
terrain README for crash and backup semantics. Conflicting legacy headers can
produce provisional checksum conflicts; the selected valid source is recovered
before copying. If that source is invalid, a valid counterpart can repair it.

## Consistency and recovery

Preview reserves each store and streams sorted keyset pages, displaying per-level
counts, conflicts and transfer totals. Each page has at most 1,024 records and
2 MiB of JSON. The `metadata-v1` mode reads indexed records and receipt metadata
only: no filesystem walk/stat, gzip read, numerical download or geometry build.
Ready and stale candidates participate in the preview; counts are estimates until
transfer validation. Identical ready-file checksums need no further source check.
There is no initial tree scan or whole-catalog array.
Reservations are released before the operator reviews the preview. Async page
checks are polled with progress and a one-hour deadline per page, with no overall
job deadline. Both leases receive heartbeats while either side is checking.
Both source identities are compared before either file scan; incompatible
generations, profiles or protocol versions stop without scanning or repair.
Update both admin and tiles services on both servers together.
Status labels metadata comparison separately from source validation during copy.
Protocol 3 identities advertise `catalog_modes:["metadata-v1"]`; admin requests
that mode on capable owners. Older protocol-3 owners keep their original checked
pages, with an explicit source-validation label. Deploy the matching updates to
all peers for fast previews on both sides.
Warm receipts survive restart and partial checks; detected file changes, errors,
pending writes or source/profile/validator changes remove trust. Pre-receipt
installations validate files as they are copied rather than running a full warm-up
pass before preview. Missing source access stops apply with an actionable error,
preserving the existing file and its readiness classification.
Numerical generations are assumed immutable; advance the generation label when
the underlying data changes. Receipt metadata is never imported from a peer.
Apply reacquires both stores, streams a preflight comparison, and rejects changed
preview digests before transferring anything. A bounded-memory JSONL transfer
plan is spooled to admin-service disk, fsynced, then read sequentially. Set
`FRACTO_MESH_SYNC_PLAN_DIR` to a writable directory with sufficient capacity
(default: the OS temporary directory). A very large plan can require many GiB;
storage failures abort preflight before copying. Plans are removed after success,
failure or cancellation. After a process crash, an operator may remove abandoned
`fracto-mesh-plan-*` directories while the admin service is stopped. Mesh job
queues cannot start generation while a store is reserved; sync cannot acquire
a store with queued/running mesh jobs or pending mesh writes. Other terrain reads
remain available. External file writers must stay idle during synchronization.

Files transfer individually with bounded memory. Both source and receiver check
SHA-256, compressed length, short code, namespace, generation, numerical-source
SHA-256 and complete geometry against the current build profile.
For metadata-mode sessions, POST `/paged-sessions/:id/prepare/:code` pins the old
record, checks the file signature, validates/reuses proof, and may safely recover
its legacy header. It returns the actual ready record used for the transfer.
The last prepare result is cached per session so an immediate retry after a lost
reply does not lose its expected-record pin. Prepared checksums and byte counts
feed the final union verification, including header changes during recovery.
The receiver checks the current target checksum, writes a durable temporary file,
atomically replaces the asset, and updates the inventory through its single
service owner. Paths are derived only from validated short codes, and symbolic
links/nonregular files in the destination path are rejected.

Completed status requires fresh paged checks of both stores' ready-file records to have
the same checksums as the planned union. Changes or transfer failures never
report success. Published files are retained on partial failure; preview again
and retry, and already matching files are skipped. This is incremental retry,
not a distributed rollback or a byte-offset resume of an incomplete file.
Idempotent page/status/read/write/prepare operations retry transient connection
failures up to twice. Opening a lease is never retried after an ambiguous reply.
Control requests have a 30-second deadline; file operations have four minutes.
Exhausted network/timeout errors expose fixed actionable codes and the failed
phase, with safe structured diagnostics in admin logs. Arbitrary peer error text
is never forwarded. Numerical HTTPS downloads abort after two minutes.
**Stop mesh sync** cancels between outstanding operations, releases reservations
after any in-flight source check finishes, and retains completed file transfers
and receipts. A fresh preview resumes by skipping matching files.
Abandoned reservations expire after five idle minutes; restarting the tiles
service also releases its in-memory reservation. Incomplete temporary files are
not exported. Successful publication is durable independently of the admin job.

Protocol 3 removes the 500,000-record catalog limit. The tiles owner uses a
disk-backed SQLite inventory with keyset indexes and aggregate counts. Legacy
metadata migrates transactionally once; old files remain untouched. See the SDK
terrain README for migration/recovery. Files remain limited to 16 MiB
compressed/decompressed. Paging enumerates stored meshes, never potential tiles.
Preview and verification remain O(stored meshes); first-time source checks and
transfer bytes still require proportional I/O. Tests cover 500,001 actual indexed
records and paged comparisons. Performance at 70 million needs deployment-scale
measurement. Legacy protocol-2 catalog helpers retain old bounds for compatibility
tests and are not used by the current admin workflow. Destination disk capacity
uses the existing tile/mesh free-space check.

The browser uses the same preview/conflict/progress UI as database sync, with
independent session-storage job IDs and file/byte counters. Newest previews are
retained in admin-service memory (three, expiring for apply 30 minutes after preview finishes).
Administrator and trusted-Origin checks protect browser mutations. Peer requests
use the dedicated pair secret, and internal mesh-store requests require the
private service token before parsing transfer bodies.

Anonymous isolated labs may explicitly enable `FRACTO_ADMIN_SYNC_LAB_BYPASS=true`
with `FRACTO_AUTH_MODE=none`, authentication not required, and an exact
`FRACTO_UI_ORIGIN`. This permits only the sync workflow from that origin; other
administrator actions and peer-secret requirements remain unchanged.

## Transfer throughput

`validated-peer-v1` is an optional transfer capability. The sender attaches a
`validation` assertion bound to shortcode, exact compressed SHA-256/length,
validator version, source generation, namespace and complete build profile after
checking the actual bytes against its durable receipt. Unverified or stale files
receive full source/geometry validation (and safe legacy repair) first. The
coordinator forwards only matching assertions, and only to peers advertising this
capability. Pair-secret authentication and lease ownership remain required.
Browser job inputs cannot supply assertions. A receiving peer checks the byte
checksum, bounded gzip/attribute format, dimensions and portable header identity,
then publishes durably and creates its own receipt without repeating numerical
downloads/geometry reconstruction. Missing or incompatible assertions and older
peers retain full validation. This is trust in configured peers, not a signature;
accepted proof can be reused when those peers subsequently share the same bytes.

Peers advertising `transfer_modes:["batch-v1"]` support authenticated
`/paged-sessions/:id/batch-read` (`{records}`) and `/batch-write` (`{transfers}`).
A batch contains at most eight distinct short codes and 16 MiB of compressed
mesh data; the existing 24 MiB JSON transport limit remains enforced. Normal
grouping targets 12 MiB to leave room for recovered portable headers; larger
single meshes retain the existing single-file route and 16 MiB file bound.

The coordinator keeps at most two groups in flight. It prepares the next source
group while publishing the current group on the other server. Each owner still
receives only one operation at a time. Within a batch, independent numerical-tile
reads overlap, while inventory updates and durable publication stay serialized.
The expected union is hashed in original shortcode order even when groups finish
out of order. Matching files continue to be skipped without reading their bytes.

Batch publication is atomic per file, not per group. A failure can leave a subset
published; retries deduplicate each file by checksum. Sender caches retain only
the last bounded batch so lost replies after legacy repair can be retried safely.
Failures/cancellation stop queued operations, wait for active operations, then
release reservations. Already published files and receipts remain durable.
The UI shows acknowledged mesh files per second, averaged over transfer time;
preview/preflight time is excluded. Older peers use single-file calls through the
same bounded pipeline. Update both admin and tiles services plus the root SDK on
both peers for batch acceleration. Activating new code requires restarting the
services; stop the active sync first, then preview again to skip completed files.

The controlled HTTP regression benchmark uses nine approximately 0.7 MiB meshes,
80 ms simulated numerical-read latency, real gzip files, full sender validation
and receipt-aware receiver validation. It reports serial versus pipelined/batched duration, and separately verifies
lost sender/receiver replies. Its speedup is not a promise for a particular lab;
disk speed, source latency, CPU and network throughput still determine the rate.

## Verification

From the root: `npm run test:mesh-sync`.

The integration tests use two temporary mesh stores and authenticated HTTP
services, exercise both file layouts, choose conflict preference, repair corrupt
meshes, check live inventory availability, preserve tile sentinels, recover from
lost transfer acknowledgement, block active mesh generation, reject changed
previews, mismatched source identities, checksum failures and symlink escapes,
and release abandoned reservations. No application meshes or tiles are copied
by these tests.
