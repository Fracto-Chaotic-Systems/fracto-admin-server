# Server-owned mesh levels

Each server owns the exact levels it generates. Open **This server → Meshes**
on that server's UI, enter levels 2–34, and save. An empty list pauses production.
Another browser on that server reads the same durable setting. Remote server
views show levels read-only and link to that server's UI. Moving a level from A
to B requires removing it on A, then adding it on B. No partner selection or
remote assignment edit is involved.

This policy controls generation, including manual jobs, priority targets and
browser/local workers. It does not restrict mesh reads or replica receipt.
Replicas at the same level are expected; overlapping generation responsibility
is the conflict being prevented.

## Configuration and membership

Set `FRACTO_MESH_LEVEL_PEERS` to a JSON array of canonical public URL keys from
`FRACTO_DATABASE_SYNC_PEERS`, excluding this installation. This explicit selection
separates generation membership from the larger database/transfer address book
and its aliases. Every selected member participates regardless of browser address
books, selected destinations, health filtering or replication enablement. If the
setting is absent, the initial group retains the all-trusted-peers default. Configure
reciprocal full-mesh trusted connections. Every member must use this level-policy
protocol and the same `FRACTO_MESH_GROUP_ID` (default `default`). At most 64
installations are supported. A standalone installation has a one-member group with an explicit empty selection. Invalid selections fail closed.

For the three-server lab, use the root deployment guide `deploy/MESH_LEVEL_ROLLOUT.md`. Its native Node configuration helper preserves unrelated connections and existing credentials and excludes each server from its own selected peers. The managed Windows replacement path carries both the explicit selection and selected active peer entries without putting credentials in its policy contract.

On first successful discovery, the tiles service pins the sorted installation
IDs, group digest and local peer-address configuration in its SQLite settings.
URLs are not installation IDs. Duplicate live IDs and mismatching membership
hold generation. Later peer-map changes cannot silently remove an offline
owner: restore the saved configuration to clear the hold. Group resizing is a
coordinated maintenance task, not an operation exposed by this settings editor.
Never delete ownership records or remove an unreachable peer to acquire its level.

New installations start paused. Each tiles process holds generation at startup
until authenticated peer reconciliation completes. After valid ownership is
established, a network partition preserves existing ownership, but blocks new
level acquisition. Pausing/removing local levels remains available; release
notifications retry when peers reconnect. A peer being running but unreachable
is insufficient to verify a new acquisition.

## Durable coordination

`terrain/LevelPolicy.js` in the tiles service owns local policy, operation records,
participant decisions and exclusive level claims in the inventory SQLite store.
The installation ID is independent of inventory epochs. The previous `division`
record is retained as the migration backup. `handlers/mesh_levels.js` in admin
coordinates HTTP exchanges and serializes local setting operations; peers never
write another installation's configured levels.

A local change installs a generation barrier after checking idle state and the
browser's expected revision. For additions, every member, including self, must
persist an exclusive reservation. Only then can the requester atomically commit
its local setting and terminal decision. The requester persists each received
grant and retries decision delivery after restart. Lost replies use the same
operation ID. Ambiguous local commit results are read back before aborting.
Reservations do not expire with browser sessions, process restarts or worker leases.

Committed and aborted operation tombstones remain durable, including acknowledged
operations, to reject stale replays. Sequence fencing prevents an earlier release
from deleting a later reservation. Recovery processes at most eight undelivered
operations per poll; peer requests use bounded concurrency, 64 KiB bodies and
30-second coordination deadlines (five seconds for peer status). Periodic reconciliation runs every ten seconds. A settings
change requires no active local work, sync lease or publication intent. Claims,
renewals, uploads and publication check effective policy; worker results also
carry the policy revision. Persisted jobs resume only after startup activation.

An overlap discovered outside the normal protocol holds affected generation.
Resolve it through local edits on the involved servers. There is no automatic
winner or offline takeover. Mesh files, validation receipts and unrelated settings
are preserved.

## Browser contract

Use administrator authorization, or the existing explicit isolated-lab sync
policy, plus an exact UI origin belonging to this installation. Browser bodies
cannot select a server to edit. No peer credential is sent to the browser.

- `POST /mesh-levels/status` with `{}` returns `local`, read-only `members` and an
  optional verification `issue`. Member summaries come from the background
  exchange so an unreachable peer cannot block local status reads. Local state distinguishes saved `levels` from
  `effective_levels`, with `hold`, `pending`, `busy` and revisions.
- `POST /mesh-levels/save` accepts only `{levels, expected_revision,
  membership_revision, request_id}`. `request_id` is an opaque unique ID and is
  reused for retries. The response includes the durable operation result.
- `GET /mesh-levels/operations/:id` reads a durable local operation, including
  after reconnect or an ambiguous response.
- Old paired save payloads, `/release`, and peer `/levels` assignment commands
  return an explicit upgrade error.

Invalid input returns 400; unauthorized origin/identity returns 403; ownership,
revision and busy conflicts return 409; unavailable/incompatible membership
returns 503. Ownership errors include controlled member/level details. Do not
interpret a timeout as rollback: reload saved levels or query the operation.

## Peer and internal contract

Level-policy protocol 1 is independent of mesh file transfer protocol 3.
Authenticated `POST /mesh-sync/peer/level-policy/status` reads policy (or the
requester's operation decision when supplied `{id}`). `/reserve` accepts a
canonical `{operation}`. `/decision` accepts `{operation, phase}` and modifies
participant grant records only. Before applying it, the receiver checks the
terminal decision back at the requester's configured endpoint. Operations bind
the ID, requester, monotonic sequence, exact membership revision, levels and
additions. Shared lab secrets use the existing endpoint identity challenge;
a caller-supplied installation ID cannot impersonate another endpoint.

Admin talks only to its own token-protected
`POST /internal/mesh-sync/levels` endpoint. Local intent/commit commands and peer
reservation/decision commands are separate actions. HTTP exchanges never hold
an inventory queue lock or SQLite transaction open.

## Upgrade and recovery

1. Let active generation and mesh sync finish or stop them through their existing
   controls. Back up the complete tiles-owned SQLite inventory using the existing
   operational backup procedure while the owner is stopped; retain mesh files.
2. Upgrade SDK, admin, tiles and UI code on **every** configured group member.
   Old peers cannot grant new ownership. Do not roll back one member to old paired
   assignment code while the group is generating.
3. Restart affected services. A committed legacy level list becomes a held
   candidate and is activated automatically only after all-member reservations
   succeed. Empty lists stay paused. Unrestricted `null` and interrupted pending
   divisions become empty/paused; review them locally. The old division record
   remains unchanged for audit/recovery.
4. Resolve overlapping candidates by clearing one on its own server. The next
   reconciliation activates the remaining valid candidate. Check the local
   saved/active level display and the complete member table.
5. For interrupted saves, leave the services running: durable intent and decision
   delivery resume. Restore unreachable connections rather than expiring claims.
   Rebuilt/lost coordination storage must rejoin while paused; never restore a
   cloned installation ID into a second active server.

Rollback keeps generation stopped until a consistent ownership map is restored.
Existing geometry needs no conversion and remains readable throughout a hold.

Run `npm run test:mesh-levels`, then `npm run test:mesh-sync` and
`npm run test:terrain-cache` from the workspace root. Tests use isolated stores,
three-node HTTP groups and separate admin processes for shared-secret identity
checks. They do not modify application meshes or deployed assignments.

## Diagnosing legacy route failures

An older peer may pass an unknown `/level-policy/status` path to its browser
Origin guard and reply `Untrusted request origin`. This is not proof of a wrong
peer secret. The transport reports `mesh_peer_origin_rejected` separately. Admin
checks the existing authenticated `/levels` status route read-only; an accepted
legacy response becomes `mesh_policy_upgrade_required`, and its saved levels
are shown for diagnosis. An unrestricted legacy `null` is displayed as all
levels, never as paused. No legacy status is accepted as an exclusive reservation.
Upgrade the peer before production activation; do not rotate working secrets or
add browser Origin headers to bypass this guard. A real `sync_peer_unauthorized`
response remains an authentication error.
