# Server-owned mesh levels

## Operator v3 copies

For paired operator hosts, assignments govern production. A receiver advertising
`operator_v3.replica_index` opens its own indexed coverage for each new level.
The authenticated POST /level-policy/operator-page uses one descriptor with
`indexed` and `independent` true and offset zero. Receivers can also open
coverage on first replication. Older peers use the existing exact count exchange.

Offers and writes return individual outcomes. The sender splits bounded
operator requests on content rejection to isolate the affected files.
Transport outages still use peer backoff. Per-file deferrals keep their
own deadlines and leave the remaining queue eligible for delivery.

## Assignment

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
owner: restore the saved configuration to clear the hold. New servers join through the invitation and approval flow below. Removal and replacement of existing members still require coordinated maintenance.
Never delete ownership records or remove an unreachable peer to acquire its level.

New installations and unresolved legacy candidates start paused until peer checks
establish ownership. A server with previously committed levels can continue
production through a peer outage, including after its own restart: admin checks
the local group, persisted membership and peer configuration before recovering
those exact durable levels. It never borrows an offline server's levels. Pending
level/membership transactions and known duplicate identities or overlaps remain
held; safety holds survive process restarts. Reachable peers are still checked
for conflicting ownership even while another member is unavailable.

New level acquisition and membership changes still require all members. Pausing
or removing local levels remains available offline; release notices retry after
reconnection. Distribution failures affect peer copies, not local mesh generation:
the persistent replication outbox retries delivery, and later mesh synchronization
can reconcile remaining gaps without changing generation ownership.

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
carry the policy revision. Persisted jobs resume after validated activation or recovery of unchanged committed ownership.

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

The mesh level assignment protocol (version 1) coordinates which server builds
each level. The Mesh v3 protocol transfers the resulting files between servers.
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

## UI onboarding for new lab machines

After installing this version on the lab servers, membership can be created or
extended without editing environment files, copying peer secrets or restarting
servers for each join. Normal local administrator access or the existing explicit
lab UI policy remains required.

1. On an existing server, open **This server → Meshes → Lab mesh membership**.
   Enter its LAN/proxy address reachable by the other machines and choose
   **Create invitation**. Copy the one-use invitation code; it expires after ten
   minutes if unclaimed. This is an enrollment capability, not a group peer secret.
2. Open the new machine's own UI. Its saved levels must be empty and it must not
   already belong to a multi-server group. Enter its reachable address, the
   inviting server's address and the invitation code, then **Request to join**.
   It remains unassigned and held while approval is pending.
3. On the inviting server, compare the candidate address and server identity with
   the new server's own display, then choose **Approve membership**. All existing
   members must be online, idle and running membership protocol 1. Any assigned
   level overlap or changed snapshot rejects approval.
4. Wait for reconciliation. Existing level lists stay unchanged; the new server
   still has no assigned levels. Assign levels only through that server's own UI
   after its group is verified. **Reject request** and **Cancel join request**
   handle unprepared requests; prepared changes recover from their durable decision.

The tiles-owned `terrain/Membership.js` stores invitation hashes, scoped temporary
credentials, requests, coordinator decisions, participant barriers and the current
private mesh-only connection registry in SQLite. Browser status returns only
allowlisted public summaries; incident peer credentials are never returned to
browsers, copied to another service's configuration, or enabled for database/file
replication. `handlers/mesh_onboarding.js` owns HTTP orchestration. SDK
`terrain/Membership.js` validates canonical descriptors and bounded, additive-only
proposals; it owns no service storage.

Each proposal contains the exact old membership/revision, one unassigned candidate,
canonical identities/addresses and every member's level/revision snapshot. Every
participant serializes a prepare barrier and validates its snapshot before granting.
The inviter durably commits only with all grants. Participants confirm that decision
back at the inviter before applying it. A separate completion receipt proves all
members committed before barriers are released. Lost replies, concurrent invitations
and restarts cannot turn an unknown outcome into a rollback or duplicate membership.
Aborted operations and completed decisions retain replay protection.

On every startup, admin loads the persisted private registry before authorizing mesh
coordination or discovering membership. After a UI-managed join, that registry is
authoritative over old bootstrap peer selections and group IDs. It checks each
canonical endpoint against its stored server identity and requires the same member
set/revision and disjoint levels before establishing new ownership. Unreachable
members do not invalidate unchanged committed local levels. Detected cloned
identities, corrupt/lost registry data and interrupted transitions remain held;
there is no automatic eviction, timeout-based claim release or forced activation.
The supervisor now supplies a private sibling-service token even in anonymous lab
mode, so a new machine does not need a manually configured internal token.

Browser mutations use `POST /mesh-levels/membership/{invite,join,approve,reject,cancel}`
with exact local Origin and existing authorization. Peer membership commands use
`/mesh-sync/peer/level-policy/membership/{status,prepare,apply,finish}` with mesh-only
credentials and endpoint identity checks. Bootstrap enrollment uses
`/mesh-sync/peer/enrollment/{request,verify,decision,decline,cancel,prepare,apply,finish}`:
unclaimed requests require a valid invitation before any outbound callback, and all
other commands require the candidate's scoped temporary credential. Bodies remain
bounded to 64 KiB; proposals are capped to leave room for incident credentials.
No browser input can set another server's level list.

Run `npm run test:mesh-onboarding` for SDK, UI, multi-server HTTP, disk reopen,
concurrent coordinator, partial commit and SQLite rollback checks. Installing or
upgrading the software is still a deployment step; routine machine enrollment and
level assignment afterward happen in the UI.

### Mixed identity endpoint versions

Older protocol-1 admin processes expose endpoint identity challenges only at
`/replication/identify`. New peers first use `/level-policy/identify`, and retry
that older fixed path only when the newer route is unsupported (404 or the
legacy browser-Origin fallback). The same fresh nonce, configured destination,
process identity proof and policy-owner check are required. A credential error,
invalid proof or timeout does not trigger compatibility fallback, and this does
not grant replication access to mesh-only credentials.

A successful status poll alone does not establish mutation authorization.
If levels do not save, inspect the actual save error and operation record. Check
`/api/main/healthz` build repository revisions on every running server; an updated
checkout or completed build does not prove the serving container was replaced.
