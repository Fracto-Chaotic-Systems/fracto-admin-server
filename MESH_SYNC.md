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
- Proven legacy files are recovered during preview with exact original-byte
  backups retained on their own server. Unverifiable invalid/stale files are
  reported and excluded as sources. A compatible valid
  copy on the other server can replace an invalid target at the same short code.
- Numerical tiles, SQL data, store markers, local inventory snapshots/journals,
  temporary files, and job/region manifests are not copied. The receiver registers
  each published asset in its own inventory, making it available to heat maps and
  runtime retrieval without a restart or copying another server's inventory.

Both numerical-source generations and build profiles must match. Portable
namespaces use canonical JSON and ignore index fingerprints, coverage, packet
timestamps and storage mode. Identity/catalog version 2 is required on both
servers; older peers fail explicitly before a scan or repair starts.
Storage layouts may differ: short codes map to each receiver's own `level` or
`shortcode` directory layout. On first verification each server reads the
corresponding numerical tile, checks source SHA-256, and compares all attributes
with the current build algorithm. A durable local receipt then trusts the exact
compressed checksum for that source/profile namespace and validator version.
Unchanged previews use file metadata and receipts; sender reads checksum bytes,
and new imports are fully checked before publication. Different numerical data
fails explicitly even if generation labels
match. A declared different generation/profile requires configuration correction
or a rebuild, rather than automatic relabeling.

Legacy files carry only the old index-dependent namespace. During an explicit
preview, the tiles service validates each against the current numerical source
and profile before rewriting its portable header. An original-byte hard-link
backup named `<shortcode>.gz.pre-portable-<original-sha256>` is retained locally;
it is never served or shared. Backup failure prevents replacement. Backups also
preserve rejected stale/invalid originals replaced by a verified peer during
apply. Preview reports recovery and excluded-file counts. Missing sources,
corrupt geometry or incompatible profiles preserve their files and stay excluded; restore source
access or rebuild, then preview again. Normal startup/retrieval never performs
downloads or bulk migration. Preview may recover files even without applying a
transfer. See the tiles terrain README for journal/crash and backup semantics.

## Consistency and recovery

Preview acquires a short-lived reservation on each mesh store, reconciles file
observations with the local inventory, and displays per-level counts, conflicts,
and transfer totals. Reservations are released before the operator reviews it.
Inventory acquisition starts a background scan and polls authenticated status
requests, reporting checked-file counts in the preview progress text. This avoids
the old four-minute HTTP deadline on large or initially cold mesh volumes.
An acquisition is bounded to one hour. Abandoned scans finish their outstanding
reads before releasing the store; completed inventory observations remain durable.
Both source identities are compared before either file scan; incompatible
generations, profiles or protocol versions stop without scanning or repair.
Update both admin and tiles services on both servers together.
Status separates metadata scanning from receipt/source checks, with processed
and total counts plus trusted receipts/full validations. The UI displays those
phases rather than holding the scan's final count throughout source validation.
Warm receipts survive restart and partial checks; detected file changes, errors,
pending writes or source/profile/validator changes remove trust. Pre-receipt
installations need one warm-up pass, including meshes recovered by earlier code.
Numerical generations are assumed immutable; advance the generation label when
the underlying data changes. Receipt metadata is never imported from a peer.
Apply reacquires both stores and rejects changed preview catalogs. Mesh job
queues cannot start generation while a store is reserved; sync cannot acquire
a store with queued/running mesh jobs or pending mesh writes. Other terrain reads
remain available. External file writers must stay idle during synchronization.

Files transfer individually with bounded memory. Both source and receiver check
SHA-256, compressed length, short code, namespace, generation, numerical-source
SHA-256 and complete geometry against the current build profile.
The receiver checks the current target checksum, writes a durable temporary file,
atomically replaces the asset, and updates the inventory through its single
service owner. Paths are derived only from validated short codes, and symbolic
links/nonregular files in the destination path are rejected.

Completed status requires both stores' compatible ready-file catalogs to have
the same checksums as the planned union. Changes or transfer failures never
report success. Published files are retained on partial failure; preview again
and retry, and already matching files are skipped. This is incremental retry,
not a distributed rollback or a byte-offset resume of an incomplete file.
Abandoned reservations expire after five idle minutes; restarting the tiles
service also releases its in-memory reservation. Incomplete temporary files are
not exported. Successful publication is durable independently of the admin job.

Transfers support up to 500,000 catalog records (64 MiB encoded catalog) per
resulting store and 16 MiB compressed per mesh,
with the SDK's existing 16 MiB decompression limit. Larger inputs fail explicitly;
there is no aggregate mesh-store byte limit and no numerical tile traversal.
Destination disk capacity uses the existing tile/mesh free-space check.
Cheap metadata walks remain linear in the number of existing meshes. Tens of
millions of stored meshes need a future paged/incremental catalog protocol; the
current 500,000-record bound remains enforced. Potential numerical tiles that
have never been meshed do not participate in checking.

The browser uses the same preview/conflict/progress UI as database sync, with
independent session-storage job IDs and file/byte counters. Newest previews are
retained in admin-service memory (three, expiring for apply after 30 minutes).
Administrator and trusted-Origin checks protect browser mutations. Peer requests
use the dedicated pair secret, and internal mesh-store requests require the
private service token before parsing transfer bodies.

Anonymous isolated labs may explicitly enable `FRACTO_ADMIN_SYNC_LAB_BYPASS=true`
with `FRACTO_AUTH_MODE=none`, authentication not required, and an exact
`FRACTO_UI_ORIGIN`. This permits only the sync workflow from that origin; other
administrator actions and peer-secret requirements remain unchanged.

## Verification

From the root: `npm run test:mesh-sync`.

The integration tests use two temporary mesh stores and authenticated HTTP
services, exercise both file layouts, choose conflict preference, repair corrupt
meshes, check live inventory availability, preserve tile sentinels, recover from
lost transfer acknowledgement, block active mesh generation, reject changed
previews, mismatched source identities, checksum failures and symlink escapes,
and release abandoned reservations. No application meshes or tiles are copied
by these tests.
