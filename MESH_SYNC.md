# Mesh file synchronization

Select a remote server in Server Awareness and use **Preview mesh sync**, then
**Sync mesh files**. This is a separate two-way file merge; it never starts
database synchronization and does not require matching SQL migrations.

Both servers need this code, including the tiles-service sync endpoints. The
existing `FRACTO_DATABASE_SYNC_PEERS` trusted-peer configuration and pair-specific
secret are reused; see [DATABASE_SYNC.md](DATABASE_SYNC.md). The admin service
contacts only its own tiles service with `FRACTO_INTERNAL_SERVICE_TOKEN`. Supervisor launches generate that private token when none is supplied, including anonymous labs. An explicitly configured token is retained. It is never sent to another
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

## Incremental replication (opt-in)

The manual two-way merge above remains available for existing collections,
initial population and conflict review. Automatic checks cover new local
publications eligible for that peer and its retained delivery records. Older
files with neither record still need manual sync.

Open Server Awareness, select a remote server and find **Automatic Mesh Sharing**
in the mesh sharing panel. Mesh generation levels are managed independently on each server; see [server-owned mesh levels](MESH_LEVELS.md). Enable sharing, choose a direction and save local
settings. Repeat on the other server. For a two-way merge of new files choose
Send and receive on each side. For one-way delivery choose Send only on the
source and Receive only on the destination. Each server owns its permissions.
Disabling sending preserves pending work. Transfers in progress may finish.
Imports are not relayed, so configure each desired pair directly.

Both services use the trusted keys and credentials in `FRACTO_DATABASE_SYNC_PEERS`
and the existing internal service token. `FRACTO_MESH_REPLICATION_PEERS`
remains an optional JSON array of trusted keys for initial bidirectional
enablement. It defaults to empty. Each saved peer setting takes precedence
across restarts. Removing a peer from the trust map stops all transfers with
that peer. Environment changes require recreating the affected services.
Changes saved in Server Awareness apply without restarting services.

Use unique pair tokens where possible. When several endpoints share a lab
token, the receiving admin verifies an opaque per-destination process ID by
sending a fresh nonce to configured endpoints with the matching credential
at POST `/mesh-sync/peer/replication/identify`. The matching endpoint proves
it knows the ID. The verified mapping is cached in memory. The caller cannot
select a local settings key or supply a callback address. Both servers must
be reachable in this shared-credential setup.

POST `/mesh-sharing/status`, `/mesh-sharing/peer` and `/mesh-sharing/save`
use the administrator or origin-checked lab sync authorizer. Supply server_url
with the trusted key. Save also takes the local settings object and its current
revision. Stale revisions return 409. The peer endpoint only reads the remote
server's reciprocal settings and statistics. It cannot change them.
The monitor refreshes every ten seconds. Each column is reported by its
sender. Retry counts include busy deferrals, and conflicts require manual
review. The rate uses acknowledged compressed bytes over the last minute.

For paired v3 operator stores, POST `/mesh-levels/replication` on the sender
uses the same sync authorization and browser origin checks as level edits.
Supply JSON with integer batch (1–64), integer parallel (1–8) and revision
from GET /mesh-production replication.settings. A 200 response contains
settings with a new revision. Reload on 409 before editing again. Invalid
input returns 400 and managed modes reject changes with 403. This endpoint
contacts only the local tiles service. It never changes duty or queue state.

Each new operator claim advertises the current parallel batch limit. Defaults
are 32 meshes and four batches in flight per sender. Changes take effect
as new batches are claimed. Existing transfers drain normally. Each lane
sends sequential writes of at most 32 meshes to a supporting binary receiver
or eight to older receivers. The total compressed payload per lease stays
within 16 MiB. Earlier successful chunks retain their acknowledgements if
a later chunk fails. Measure outgoing pending and confirmed copies over
several minutes while changing one value at a time.

The adaptive sender in `handlers/mesh_replication.js` checks scheduling
deadlines every 50 ms. It polls idle queues every two seconds. A fully
acknowledged batch of stored or duplicate files qualifies for another claim
on the next tick, subject to a per-peer start interval when a busy producer
reports a backlog. The optional `pace_ms` spaces claim starts by at most ten
seconds and allows slower transfers to overlap. Empty polls after activity
back off from 250 ms to two seconds. Partial acknowledgements restore the
two-second interval. Consecutive transport failures double the peer retry
delay up to five minutes, respecting longer configured delays. A fully
acknowledged nonempty batch clears the failure count.

Set `FRACTO_MESH_ACTIVE_PEERS` to 1 or 2 (default 2) on the admin server
to limit simultaneous destinations. The scheduler rotates through eligible peers
and gives a backlogged legacy peer a second lane when capacity remains.
Legacy batches use one or two concurrent file requests. The default retry delay is 60
seconds. Repeated attempts for a tile back off up to 16 times that delay or
one hour, whichever is sooner. The offer, receive, check, status and identify routes under
`/mesh-sync/peer/replication` require the existing peer credential before
parsing JSON. Only the local admin can claim, read and acknowledge its queue.

### Periodic checks and recovery

The first check is due one minute after an enabled sender begins polling.
Each pass checks up to 64 records per request, at least ten seconds apart.
Another pass is due 15 minutes after completion. POST check uses the same
peer authorization and receiver permissions as offer. Its 16 KiB JSON body
contains identity and records. Ordered results use the same code, sha256 and
status fields as offer. No geometry is sent during the check.

A missing copy goes back into the delivery queue. A matching copy clears a
resolved conflict without adding to transfer totals. A mismatch remains a
conflict for manual review. Offline or older peers cause a failed check.
The sender retries the page without stopping normal deliveries, persists
its position across restarts and never reserves the full inventory.

### Incremental transfer contract

The incremental contract uses protocol 3 mesh identities and validated-peer-v1
receipts. An offer carries identity and up to eight ready records. The response
contains ordered results with code, sha256 and status (missing, duplicate,
conflict or retry). Only missing files are sent, with identity and a files
array containing record, base64 data and validation. Successful writes return
stored instead of missing. Duplicate includes a retry after a lost response.
The sender checks every returned code and checksum. Conflicts stay on disk
for manual review. A mismatched generation or profile stops the batch.

Offer bodies are limited to 16 KiB and file requests to 24 MiB of JSON
containing at most 16 MiB of compressed data. Requests time out after 30
seconds. Responses use HTTP 403 for denied peers, 400 for malformed input,
409 for incompatible identity or stale data, 413 for size limits, 422 for
invalid payloads and 5xx for service errors. A busy tile can also return
retry within a successful batch. No manual synchronization session is acquired.

## Two-server rollout gate

Run `node servers/fracto-admin-server/test/mesh_replication_canary.mjs` from
the workspace root with Node 22.19 or compatible and local dependencies.
Allow 1 GiB free temporary space. The test creates two loopback peer routers
and two disposable SQLite tiles services using different storage layouts.
It uses a random internal token and pair token. It does not accept live URLs.

The one-way pilot uses batch 1 and parallelism 1. It drops an acknowledgement
after storage, pauses sharing, resumes the queued delivery and checks for a
duplicate. It then removes a replica and advances the audit deadline to test
repair. After warmup the timed comparison generates 64 meshes per side
at levels 12 and 13 with sharing off, then both ways at batch 8 and parallelism 2.
Four Node workers per side use the browser SDK over the work API with synthetic
256 by 256 sources. Latencies cover claim through validated upload. Drain time
starts after both production jobs finish. The test compares file hashes with
inventory hashes and peer copies, checks byte totals and outboxes for echoes,
then disables sharing and checks a further publication after a scheduler tick.

### Live pilot procedure

1. Select one approved pair in Server Awareness. Verify both versions, peer
   authorization, compatible source generation and profile, separate level
   assignments, free space and idle queues. Record existing settings and
   baseline production speed with sharing off. Keep every other peer disabled.
2. Enable receive on B before send on A. Start with one new mesh, batch 1,
   parallelism 1. Confirm one receipt and no return delivery. Pause production
   if any identity issue, conflict, unexpected retry or storage error appears.
3. Only after that check, enable both directions for one bounded batch per
   level. Check both queues drain and bytes and receipts agree. Measure with
   real browsers and LAN traffic before increasing load. Keep production
   below measured delivery capacity or pause between batches until drained.
4. Stop expansion if backlog grows across batches. Pause producers and drain
   healthy queues before disabling both sides. For integrity errors disable
   immediately, retain queued work and investigate before resuming. Disabling
   does not remove received files or backfill work created while disabled.

### Isolated measurements on 2026-12-13

| Run | Aggregate meshes/s off → on | p95 ms off → on | Delivered by job end A/B | Drain seconds |
| --- | --- | --- | --- | --- |
| With concurrent dependency audit | 33.41 → 28.20 | 323 → 346 | 8/8 | 12.25 |
| Repeat without audit | 31.21 → 17.32 | 328 → 657 | 24/16 | 11.01 |

Both runs verified all 128 transfers (128,564,199 compressed bytes per run).
The original Phase 5 scheduler could offer at most eight files per peer per tick,
or four per second per direction before audits and retries. Both bursts
exceeded this rate. These single-host measurements include CPU contention
and exclude LAN and browser rendering costs. Timing varied considerably.
Recovery and rollback passed. Hold sustained live rollout until the target
pair demonstrates stable queues at the intended production rate.

### Adaptive sender measurements on 2026-12-13

| Run | Aggregate meshes/s off → on | p95 ms off → on | Delivered by job end A/B | Drain seconds |
| --- | --- | --- | --- | --- |
| First | 33.54 → 27.94 | 320 → 396 | 28/25 | 2.92 |
| Repeat | 33.61 → 20.92 | 325 → 596 | 30/25 | 2.90 |

Both isolated runs verified all 128 files and passed recovery and rollback.
Drain time fell by about 74–76% versus Phase 5. Generation still outpaced
delivery. Retain the bounded pilot procedure and measure sustained load
on the actual pair before increasing production.

### Server-owned generation levels

The former paired assignment and partner-release workflow is retired. Open the
owning server's UI, choose This server → Meshes and edit only its local levels.
To move a level, remove it on its old owner before acquiring it on the new one.
All configured peers coordinate exclusive reservations; an unreachable member
blocks new acquisition. See [configuration, migration and recovery](MESH_LEVELS.md).
File synchronization and automatic sharing retain their own destination controls.

### Login-free lab origins

The scoped lab sync authorizer accepts the primary FRACTO_UI_ORIGIN and
one optional FRACTO_LAB_SYNC_ORIGIN, each matched by scheme, host and port.
Only GET requests may fall back to a same-origin Referer when Origin is absent.
This requires FRACTO_ADMIN_SYNC_LAB_BYPASS=true, FRACTO_AUTH_MODE=none and
authentication disabled. The additional address grants no browser worker,
peer transport or administrator session privileges. Use the installation's
private proxy address. An untrusted origin returns HTTP 403 independently
of the administrator session and peer token checks.
