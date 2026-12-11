# SyncSpace — Permissions

| | |
|---|---|
| Status | Design for MVP (M1–M5, MR) |
| Version | 1.6 (2026-12-11) — M3a: conversation and message permissions (§4.2) implemented and in the matrix test |
| Related | [ADR 0005](../adr/0005-authorization-policy-module.md) · [API](../api/API.md) · [Threat model](THREAT_MODEL.md) · [Schema](../database/SCHEMA.md) |

## 1. Model

- **Authentication** answers "who is this?" (Better Auth session). It grants
  nothing by itself.
- **Organization role** (`organization_members.role`: `owner`, `member`)
  governs only the organization itself: its settings, its member list and the
  creation and recovery of workspaces. It gives **no access to anything inside
  a workspace**.
- **Workspace role** (`workspace_members.role`: `owner`, `admin`, `member`,
  `guest`) is the root of every resource permission.
- **Resource membership** narrows access further:
  `conversation_members` for conversations; `documents.workspace_access` and
  `document_members` for documents.
- One module, `@syncspace/authz`, exposes
  `can(actor, permission, resource) → allow | deny(reason)`. Route handlers, the
  realtime gateway, the collaboration server and worker jobs all call it.
  Nothing else compares roles. The default is deny.
- The policy loads its facts from PostgreSQL on every decision (primary-key
  lookups). Nothing is cached across requests, so a role change or removal is
  effective on the next check.

### Outcome mapping

| Situation | HTTP result | Realtime result |
|---|---|---|
| No valid session | `401 UNAUTHENTICATED` | Close `4001` |
| Not a member of the workspace, or the resource is in another workspace, or a private conversation/restricted document the actor cannot see | `404 NOT_FOUND` | `NOT_FOUND` for that topic |
| Member who can see the resource but lacks the permission | `403 FORBIDDEN` | `FORBIDDEN` |

Reporting "not found" for resources outside the actor's view prevents probing
for the existence of IDs.

## 2. Role definitions

| Role | Intent |
|---|---|
| **Owner** | Full control of the workspace: settings, deletion, all roles. At least one per workspace. |
| **Admin** | Day-to-day administration: invitations, members and guests, channel moderation. Cannot touch owners or other admins, workspace settings or deletion. |
| **Member** | Full participant: creates channels, conversations and documents. |
| **Guest** | External collaborator. Sees only the conversations and documents they were explicitly added to. Creates nothing. |

Workspace owners and admins have **no implicit access** to private channels,
direct messages or restricted documents they are not part of. Administration
does not imply reading private content.

## 3. Organization matrix

| Permission | Org owner | Org member | Notes |
|---|---|---|---|
| `org.read` | ✅ | ✅ | |
| `org.update` | ✅ | ❌ | |
| `org.delete` | ✅ | ❌ | Soft delete; revokes all live connections |
| `org.member.list` | ✅ | ❌ | |
| `org.member.update` | ✅ | ❌ | Promote or demote; last owner protected |
| `org.member.remove` | ✅ | ❌ | Also removes all workspace memberships. Last owner protected, for the organization and for each workspace the person alone owns (`409 LAST_OWNER`) |
| `org.workspace.list` | ✅ all | ✅ own only | Members see only workspaces they belong to |
| `org.workspace.create` | ✅ | ❌ | Creator becomes workspace owner |
| `org.workspace.claim` | ✅ | ❌ | Become owner of any workspace in the organization; audited (FR-021). Decided against the workspace: an organization member who is not in the workspace gets `404`, one who is gets `403` |
| `org.audit.read` | ✅ | ❌ | Organization-level entries only |

## 4. Workspace matrix

Legend: ✅ allowed · ❌ denied · ◐ allowed only under the stated condition.

### 4.1 Workspace, members, invitations

| Permission | Owner | Admin | Member | Guest | Condition / notes |
|---|---|---|---|---|---|
| `workspace.read` | ✅ | ✅ | ✅ | ✅ | |
| `workspace.update` | ✅ | ❌ | ❌ | ❌ | |
| `workspace.delete` | ✅ | ❌ | ❌ | ❌ | |
| `workspace.leave` | ◐ | ✅ | ✅ | ✅ | An owner may leave only if another owner exists |
| `member.list` | ✅ | ✅ | ✅ | ◐ | Guests see only people who share a conversation or document with them (since M3a: a conversation; documents join in M4), and themselves. Email addresses are returned to owners and admins only |
| `member.role.update` | ✅ | ◐ | ❌ | ❌ | Rules in §5 |
| `member.remove` | ✅ | ◐ | ❌ | ❌ | Admin: targets with role member or guest only. Last owner protected. Nobody removes themselves: that is `workspace.leave` |
| `invitation.create` | ✅ | ✅ | ❌ | ❌ | Invitation role is member or guest only |
| `invitation.list` | ✅ | ✅ | ❌ | ❌ | |
| `invitation.revoke` | ✅ | ✅ | ❌ | ❌ | |
| `audit.read` | ✅ | ✅ | ❌ | ❌ | |
| `presence.read` | ✅ | ✅ | ✅ | ◐ | Guests: only for people visible under `member.list` |

### 4.2 Conversations and messages

"Conv. member" means a row in `conversation_members`. "Can read" means
`conversation.read` is allowed.

| Permission | Owner | Admin | Member | Guest | Condition / notes |
|---|---|---|---|---|---|
| `channel.create` | ✅ | ✅ | ✅ | ❌ | Public or private |
| `channel.browse` | ✅ | ✅ | ✅ | ❌ | Lists public channels |
| `conversation.read` | ◐ | ◐ | ◐ | ◐ | Conv. member; **or** public channel and role ≥ member (preview without joining). Covers metadata, member list and message history |
| `channel.join` | ✅ | ✅ | ✅ | ❌ | Public channels only |
| `channel.leave` | ◐ | ◐ | ◐ | ◐ | Conv. member; not the default channel; not the last member of a private channel (`LAST_MEMBER`) |
| `channel.update` | ◐ | ◐ | ◐ | ❌ | Owner/admin who can read; or the channel's creator while a conv. member |
| `channel.archive` | ◐ | ◐ | ◐ | ❌ | Same as `channel.update`; not the default channel |
| `channel.delete` | ◐ | ◐ | ◐ | ❌ | Same as `channel.update`; not the default channel |
| `channel.member.add` | ◐ | ◐ | ◐ | ❌ | Actor is a conv. member (for public channels owner/admin need not be). Target must be a workspace member |
| `channel.member.remove` | ◐ | ◐ | ◐ | ❌ | Same as `channel.update`. Not on the default channel for non-guests. Not the last member of a private channel (`LAST_MEMBER`) |
| `dm.create` | ✅ | ✅ | ✅ | ❌ | All participants must be current workspace members. Guests may be included by others. If the conversation already exists, it is returned and the missing membership row of every keyed participant who is a current workspace member is restored (rule below) |
| `message.send` | ◐ | ◐ | ◐ | ◐ | Conv. member and the conversation is not archived |
| `message.edit` | ◐ | ◐ | ◐ | ◐ | Author only, still a conv. member, message not deleted, conversation not archived |
| `message.delete.own` | ◐ | ◐ | ◐ | ◐ | Author, still a conv. member |
| `message.delete.any` | ◐ | ◐ | ❌ | ❌ | Channels only, and the actor can read the channel |
| `conversation.mark_read` | ◐ | ◐ | ◐ | ◐ | Conv. member |
| `realtime.subscribe.workspace` | ✅ | ✅ | ✅ | ✅ | Same as `workspace.read` |
| `realtime.subscribe.conversation` | ◐ | ◐ | ◐ | ◐ | Conv. member only. Preview of a public channel does not allow subscribing |

Direct and group messages have no managers: nobody can rename, archive, delete
or change the membership of one (PRD A-06). A participant who is removed from
the workspace loses access; the conversation continues for the others.

**DM membership restore.** `dm.create` for a participant set whose
conversation already exists returns that conversation. Every participant the
conversation was keyed on whose `conversation_members` row is missing (they
left or were removed from the workspace and have since rejoined) gets the row
back, provided they are a current workspace member; this includes
participants other than the requester. Restored read positions are set to the
current head, so earlier messages are readable but not unread. The policy
still requires `dm.create` (role ≥ member) of the requester: a returning
**guest** cannot call it, but another participant with the member role who
creates the same DM restores the guest's row too. Restoring a row grants
nothing new: the participant set, and therefore who may read the
conversation, was fixed when the DM was created.

**Last member of a private channel.** A private channel always has at least
one member. The last member cannot leave or be removed from the channel
(`LAST_MEMBER`); they archive or delete it instead (`channel.archive`,
`channel.delete`, which the creator and owners/admins who are members hold;
a last member who holds neither asks an owner or admin to be added, or stays).
If the last member's workspace membership ends, the channel is soft-deleted
by the system in the same transaction and an audit entry
`conversation.orphan_deleted` is written. Nobody gains access to the
channel's content through this path.

### 4.3 Documents

Effective document access for an actor is the **higher** of:

1. `documents.workspace_access` (`none` < `view` < `edit`) — applies only to
   owners, admins and members, never to guests; and
2. the actor's `document_members.role` (`viewer` < `editor` < `manager`), if
   any.

`view` equals `viewer`; `edit` equals `editor`. `manager` exists only as a
per-user grant.

| Permission | Owner | Admin | Member | Guest | Condition / notes |
|---|---|---|---|---|---|
| `document.create` | ✅ | ✅ | ✅ | ❌ | Creator receives a `manager` grant |
| `document.read` | ◐ | ◐ | ◐ | ◐ | Effective access ≥ viewer. Also governs opening the collaboration socket read-only |
| `document.edit` | ◐ | ◐ | ◐ | ◐ | Effective access ≥ editor. Governs write access on the collaboration socket |
| `document.update` | ◐ | ◐ | ◐ | ◐ | Rename: effective access ≥ editor |
| `document.share` | ◐ | ◐ | ◐ | ❌ | Manager only. Changes `workspace_access` and per-user grants. Guests cannot be made manager |
| `document.delete` | ◐ | ◐ | ◐ | ❌ | Manager only |
| `document.snapshot.read` | ◐ | ◐ | ◐ | ◐ | Effective access ≥ editor (history can reveal removed content) |
| `document.snapshot.create` | ◐ | ◐ | ◐ | ◐ | Effective access ≥ editor |
| `document.snapshot.restore` | ◐ | ◐ | ◐ | ◐ | Effective access ≥ editor |

### 4.4 Self-service (any authenticated user)

Implemented in `@syncspace/authz` (`can()`, default deny) and covered by the
table-driven test `packages/authz/test/matrix.test.ts`: `account.read`,
`account.update`, `session.list` and `session.revoke` since M1b, `org.create`
since M2a, `invitation.preview` and `invitation.accept` since M2b. A denial is
reported as `404 NOT_FOUND`; for `session.revoke` that covers both an
unknown session ID and another user's session (sessions are named by ID; the
credential never leaves the server). For the two invitation permissions the
policy only requires a signed-in user: the invitation service checks the
credential, and every invalid one answers `410 INVITATION_INVALID`.

| Permission | Rule |
|---|---|
| `account.read`, `account.update` | Own account only |
| `session.list`, `session.revoke` | Own sessions only |
| `org.create` | Any authenticated user |
| `invitation.preview`, `invitation.accept` | Any authenticated user holding a valid invitation link |
| `notification.read`, `notification.update` | Own notifications only |
| `realtime.connect` | Any authenticated user, via a ticket issued for their own session |

## 5. Role-change rules (privilege escalation guard)

`member.role.update(actor, target, newRole)` is allowed only when **all** hold:

1. Actor and target are members of the same workspace.
2. Actor ≠ target — except an owner changing their own role to something lower
   while at least one other owner exists.
3. If the actor is an **owner**: any `newRole` is allowed.
4. If the actor is an **admin**: the target's current role is `member` or
   `guest`, **and** `newRole` is `member` or `guest`.
5. The change does not leave the workspace without an owner. The check and the
   update run in one transaction that locks the workspace row.

Additional effects:

- Demoting to `guest` keeps the target's existing conversation memberships and
  document grants, because they are explicit rows. Only role-derived access
  disappears: public channel preview, `channel.browse`, creation rights and
  `documents.workspace_access`. The person changing the role is shown the
  list of channels the new guest still belongs to. Live connections are
  re-evaluated (see [REALTIME_PROTOCOL.md](../api/REALTIME_PROTOCOL.md) §9).
- Promoting a guest to `member` adds them to the default channel.
- Every role change, removal and claim writes an `audit_log` entry with the
  old and new role.

Invitations can never grant `admin` or `owner`
(`CHECK (role IN ('member','guest'))` in the schema), so a leaked link cannot
escalate beyond member.

## 6. Permission → enforcement point

| Enforcement point | How |
|---|---|
| REST route handler | `requireSession()` then `authz.can(...)` before any read or write; the "Permission" column in [API.md](../api/API.md) names the check |
| Realtime gateway | On every `subscribe`, per topic; again on each revocation control event and in the 60-second sweep |
| Collaboration server | On connect (`document.read`), with the connection marked read-only unless `document.edit`; again on control events and in the sweep |
| Worker jobs | Mention fan-out re-checks `conversation.read` for each mentioned user at delivery time |
| Database | Composite foreign keys on `workspace_id` reject cross-tenant references even if a check is missed |

## 7. Testing the matrix

The matrix in this file is mirrored as a data table in
`packages/authz/test/matrix.test.ts`: every permission × role × condition
combination is one generated test case, so a permission cannot be added to the
code without a row here, and coverage of the policy table is measured
(NFR-017). Since M3a it covers §3, §4.1, §4.2, §4.4 and §5 in 656 generated
cases (every permission × every role and outsiders × the conditions above,
including the default channel, the last member of a private channel,
archived channels, DMs and messages by another author), and a coverage test
fails when the code and the table name different permissions. The document
permissions of §4.3 join it in M4.

A lint rule (`syncspace/no-role-comparison`) reports any comparison of role
values outside `packages/authz`. Clients receive what the caller may do
(`permissions` on organizations and workspaces, `actions` on members),
computed by the policy, so the interface never compares roles either. Which
role belongs in the default channel is the policy's `joinsDefaultChannel`.
