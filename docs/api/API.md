# SyncSpace — REST API (v1)

| | |
|---|---|
| Status | Design for MVP (M1–M5, MR) |
| Version | 1.8 (2026-12-11) — M3c: `503 UNAVAILABLE` with `Retry-After` when the server is busy (§1.3). 1.7: M3a, §4.5 conversations and §4.6 messages implemented; guest invitations with channels (§4.4) |
| Related | [ADR 0003](../adr/0003-rest-api-and-zod-contracts.md) · [Permissions](../security/PERMISSIONS.md) · [Schema](../database/SCHEMA.md) · [Realtime protocol](REALTIME_PROTOCOL.md) |

## 1. Conventions

- **Base path**: `/api/v1`. Authentication endpoints are served by Better Auth
  under `/api/auth` (§3) and are not versioned by SyncSpace.
- **Format**: JSON, UTF-8, camelCase properties. Requests with a body must send
  `Content-Type: application/json`. Timestamps are ISO 8601 UTC strings. IDs
  are UUID strings. Sequences are JSON numbers (safe up to 2^53).
- **Contracts**: every request and response below is a Zod schema in
  `@syncspace/contracts`. Unknown request properties are rejected.
- **Authentication**: the Better Auth session cookie. "Session" in the tables
  below means a valid session is required; otherwise `401 UNAUTHENTICATED`.
- **CSRF**: every `POST`, `PATCH`, `PUT` and `DELETE` must carry an `Origin`
  header equal to the application origin, otherwise `403 CSRF_REJECTED`.
- **Authorization**: the "Permission" column names the check performed by
  `@syncspace/authz`. Every name appears in
  [PERMISSIONS.md](../security/PERMISSIONS.md).
- **Tenant scope** comes from the path only. A path ID that is not a UUID,
  an unknown ID, a soft-deleted resource and another tenant's resource all
  answer the same `404 NOT_FOUND` body. Request bodies never carry
  `workspaceId` or `organizationId` (unknown properties are rejected).
  The endpoints of §4.1–§4.3 are also listed in
  `packages/contracts/src/endpoints.ts`, from which the cross-tenant tests
  are generated; `pnpm check:docs` keeps the two in step.
- **Caching**: every response carries `Cache-Control: private, no-store`.
- **Request ID**: every response carries `X-Request-Id`; it is also in error
  bodies and logs.

### 1.1 Success envelope

```json
{ "data": { } }
```

Lists:

```json
{ "data": [ ], "page": { "nextCursor": "b3BhcXVl" } }
```

### 1.2 Pagination

Cursor (keyset) pagination. Query parameters: `limit` (default 50, max 100) and
`cursor` (opaque string from the previous page's `page.nextCursor`).
`nextCursor` is `null` on the last page. Message history uses explicit sequence
parameters instead (§4.6). Endpoints marked "unpaged" return the full set and
are bounded by a hard product limit stated on the endpoint.

### 1.3 Errors

```json
{
  "error": {
    "code": "VALIDATION_FAILED",
    "message": "Request body is invalid.",
    "requestId": "0193a5b2-7c1e-7a10-9f6b-2f1d3c4b5a69",
    "details": { "fields": { "name": "Must be between 1 and 80 characters." } }
  }
}
```

| HTTP | `code` | Meaning |
|---|---|---|
| 400 | `BAD_REQUEST` | Malformed JSON, wrong content type, or a NUL character (U+0000) anywhere in the body or the query string (PostgreSQL text cannot hold it) |
| 401 | `UNAUTHENTICATED` | No valid session |
| 403 | `FORBIDDEN` | Visible resource, missing permission |
| 403 | `CSRF_REJECTED` | Missing or foreign `Origin` |
| 404 | `NOT_FOUND` | Unknown ID, soft-deleted resource, or a resource outside the caller's view (other tenant, private conversation, restricted document) |
| 409 | `CONFLICT` | Generic state conflict |
| 409 | `NAME_TAKEN` | Slug or channel name already used |
| 409 | `ALREADY_MEMBER` | Target is already a member |
| 409 | `LAST_OWNER` | Would leave an organization or workspace without an owner |
| 409 | `LAST_MANAGER` | Would leave a document without a manager |
| 409 | `LAST_MEMBER` | Would leave a private channel without a member; archive or delete it instead |
| 409 | `CONVERSATION_ARCHIVED` | Write to an archived conversation |
| 409 | `DEFAULT_CHANNEL` | Archive, delete or leave attempted on the default channel |
| 409 | `SYNC_RESET_REQUIRED` | Resync range too large; reload from the newest page |
| 409 | `LIMIT_REACHED` | A product limit was hit (`details.limit` names it) |
| 410 | `INVITATION_INVALID` | Invitation unknown, expired, revoked or exhausted (deliberately not distinguished) |
| 413 | `PAYLOAD_TOO_LARGE` | Body over 64 KiB |
| 422 | `VALIDATION_FAILED` | Schema validation failed; `details.fields` lists problems |
| 429 | `RATE_LIMITED` | See §6; `Retry-After` header set |
| 500 | `INTERNAL` | Unexpected error; no details leaked |
| 503 | `UNAVAILABLE` | Dependency down (for example Redis for tickets), or the server is too busy to take the request now; then `Retry-After: 1` is set |

Every endpoint can return `400`, `401`, `413`, `422`, `429`, `500`, `503`. The
"Errors" column lists the additional, endpoint-specific codes.

**Busy (`503` with `Retry-After`).** `/api/v1` handlers reach the database
through a bounded queue (ARCHITECTURE §9.1). When the queue is full, or a
request has waited 2 s in it, the answer is `503 UNAVAILABLE` with
`Retry-After: 1`. The request was not processed: no session was read, no
rate-limit token spent and nothing written. Clients retry after the stated
delay; a message send retries with the same `clientMessageId`, so it cannot
be duplicated. A request that cannot get a database connection is never a
`500`.

## 2. Resource shapes

```jsonc
// User (email only where noted)
{ "id": "uuid", "name": "Mei Tanaka", "image": null }

// Organization (in GET /me lists)
{ "id": "uuid", "name": "Acme", "slug": "acme", "role": "owner", "createdAt": "…" }

// OrganizationDetail = Organization + the caller's permissions there
{ …Organization, "permissions": ["org.read", "org.update", …] }

// Workspace (in GET /me lists; in an organization's workspace list "role" may be null)
{ "id": "uuid", "organizationId": "uuid", "name": "Design", "slug": "design",
  "role": "member", "createdAt": "…" }

// WorkspaceDetail = Workspace + organization name + the caller's permissions there
{ …Workspace, "organizationName": "Acme", "permissions": ["workspace.read", "member.list", …] }

// WorkspaceMember
{ "user": { "id": "uuid", "name": "Mei Tanaka", "image": null, "email": "mei@example.test" },
  "role": "member", "joinedAt": "…",              // email: owners and admins only
  "actions": { "roles": ["guest"], "remove": true } }  // what the caller may do to this member

// OrganizationMember
{ "user": { "id": "uuid", "name": "Mei Tanaka", "image": null, "email": "mei@example.test" },
  "role": "member", "createdAt": "…", "actions": { "roles": ["owner"], "remove": true } }

// Invitation
{ "id": "uuid", "role": "guest", "channelIds": ["uuid"], "expiresAt": "…",
  "maxUses": 1, "useCount": 0, "revokedAt": null,
  "createdBy": "uuid", "createdAt": "…" }

// Conversation
{ "id": "uuid", "workspaceId": "uuid", "kind": "channel", "visibility": "public",
  "name": "launch", "topic": "Q1 launch", "isDefault": false,
  "participantIds": null,                           // dm and group_dm: user IDs
  "lastSequence": 418, "lastMessageSequence": 415, "lastMessageAt": "…",
  "createdBy": "uuid", "createdAt": "…", "archivedAt": null }

// ConversationSummary = Conversation + caller state (sidebar)
{ "conversation": { }, "lastReadSequence": 400, "unreadCount": 12, "mentionCount": 1 }

// Message
{ "id": "uuid", "conversationId": "uuid", "sequence": 415, "updatedSequence": 418,
  "authorId": "uuid", "clientMessageId": "uuid",
  "body": "Ship it, <@0193a5b2-7c1e-7a10-9f6b-2f1d3c4b5a69>",
  "mentions": ["0193a5b2-7c1e-7a10-9f6b-2f1d3c4b5a69"],
  "createdAt": "…", "editedAt": null, "deletedAt": null }
// A deleted message has body "" , mentions [] and deletedAt set.

// Document
{ "id": "uuid", "workspaceId": "uuid", "title": "Launch plan",
  "workspaceAccess": "edit", "access": "manager",   // caller's effective access
  "createdBy": "uuid", "createdAt": "…", "updatedAt": "…" }

// DocumentGrant
{ "user": { "id": "uuid", "name": "Priya N", "image": null }, "role": "viewer",
  "grantedBy": "uuid", "createdAt": "…" }

// Snapshot (list item; "state" only on the single-snapshot endpoint)
{ "id": "uuid", "kind": "manual", "label": "Before review", "sizeBytes": 18234,
  "createdBy": "uuid", "createdAt": "…" }

// Notification
{ "id": "uuid", "workspaceId": "uuid", "kind": "mention", "actorId": "uuid",
  "conversationId": "uuid", "messageId": "uuid", "messageSequence": 415,
  "excerpt": "Ship it, @Mei", "readAt": null, "createdAt": "…" }

// AuditEntry — names come from `users` at read time, so former members keep
// theirs ("Deleted user" after operator erasure); targetName only for user targets
{ "id": "uuid", "actorId": "uuid", "actorName": "Mei Tanaka", "action": "workspace.member.removed",
  "targetType": "user", "targetId": "uuid", "targetName": "Lin Park", "metadata": { "role": "guest" },
  "createdAt": "…" }
```

`permissions` and `actions` are computed by `@syncspace/authz` for the
caller, so clients show only the controls the policy allows without
comparing roles themselves. They are hints: every request is checked again.

## 3. Authentication (`/api/auth`, Better Auth)

These routes are implemented by Better Auth 1.7.29 (email and password) and
mounted at `/api/auth` behind a SyncSpace front door
(`apps/web/src/lib/server/auth-routes.ts`). Paths and success bodies are
Better Auth's, verified against the pinned version in M1b. The front door
applies the `/api/v1` rules before Better Auth runs:

- Only the eight endpoints below exist. Every other Better Auth path
  (`update-user`, `delete-user`, `ok`, `error`, OAuth and verification
  routes, and so on) answers `404 NOT_FOUND`.
- Origin check (§1), JSON bodies of at most 64 KiB validated by the
  contracts in `@syncspace/contracts` (`identity.ts`; unknown properties are
  rejected), rate limits (§6), `Cache-Control: private, no-store` and
  `X-Request-Id`.
- **Errors use the SyncSpace envelope** (§1.3), not Better Auth's
  `{ code, message }` bodies. Better Auth's errors are mapped as listed in
  the "Errors" column; anything else becomes `400 BAD_REQUEST` (or
  `500 INTERNAL` for a server error) with no library message.
- **No session credential reaches the browser.** Every property named
  `token` is removed from every response body at any depth (sign-up,
  sign-in, get-session, list-sessions, change-password and the rest), and
  `url` and `redirect` are dropped from the top level. The credential
  travels only in the `HttpOnly` cookie. Clients identify sessions by
  `sessions.id`; the server resolves the credential itself after the
  ownership check. The E2E test `session-tokens.spec.ts` walks every
  successful response body and fails on a `token` property or any live
  credential value.

| Method | Path | Auth | Request | Response | Errors | Tables | Rate limit |
|---|---|---|---|---|---|---|---|
| POST | `/api/auth/sign-up/email` | none | `{ "name", "email", "password" }`: name 1–80 chars after trimming, email ≤ 254 chars, password 10–128 chars | `200 { "user" }` + session cookie (signed in) | `409 CONFLICT` when the email (case-insensitive) is taken, including the loser of a concurrent sign-up | `users`, `accounts`, `sessions` | `auth-signup` |
| POST | `/api/auth/sign-in/email` | none | `{ "email", "password" }` | `200 { "user" }` + session cookie | `401 UNAUTHENTICATED` "Email or password is incorrect." for unknown email and wrong password alike (same status, body and hashing work) | `users`, `accounts`, `sessions` | `auth-signin` |
| POST | `/api/auth/sign-out` | Session | none (any body is ignored) | `200 { "success": true }`; cookie cleared, session row deleted | — | `sessions` | `write` |
| GET | `/api/auth/get-session` | optional | — | `200 { "user", "session" }` or `200 null`; `session` has `id`, `userId`, `createdAt`, `updatedAt`, `expiresAt`, `ipAddress`, `userAgent` and no credential | — | `sessions`, `users` | `read` (keyed by client IP when signed out) |
| POST | `/api/auth/change-password` | Session | `{ "currentPassword", "newPassword", "revokeOtherSessions"?: true }`; `revokeOtherSessions` is forced to `true` and `false` is rejected | `200 { "user" }` + a new session cookie | `422 VALIDATION_FAILED` with `details.fields.currentPassword` when the current password is wrong | `accounts`, `sessions` | `auth-signin` (IP, and the account's email) |
| GET | `/api/auth/list-sessions` | Session | — | `200` array of the caller's sessions: `id`, `userId`, `createdAt`, `updatedAt`, `expiresAt`, `ipAddress`, `userAgent` (no credential) | — | `sessions` | `read` |
| POST | `/api/auth/revoke-session` | Session | `{ "sessionId": "uuid" }` of one of the caller's own sessions; the front door looks up the credential and passes it to Better Auth | `200 { "status": true }` | `404 NOT_FOUND`, with an identical body, for an unknown ID and for another user's session (`session.revoke`) | `sessions` | `write` |
| POST | `/api/auth/revoke-other-sessions` | Session | none | `200 { "status": true }` | — | `sessions` | `write` |

Session cookie: `syncspace.session_token` (`__Secure-syncspace.session_token`
when `APP_ORIGIN` is `https`), `HttpOnly`, `SameSite=Lax`, `Path=/`,
host-only, `Max-Age` 7 days, re-issued when the sliding expiry is extended.
Its value is the session token followed by an HMAC signature made with
`AUTH_SECRET`; Better Auth rejects an unsigned or wrongly signed value.

The current session is the one in `list-sessions` whose `id` equals
`get-session`'s `session.id`.

Hooks: after sign-out, session revocation and password change, `web` will
publish a `session.revoked` control event so open sockets close
([REALTIME_PROTOCOL.md](REALTIME_PROTOCOL.md) §9, from M3, when the gateway
exists) and write `audit_log` (from M2, when the table exists). In M1b
there is no socket to close and no audit table, so no hook is registered.

## 4. Endpoints (`/api/v1`)

### 4.1 Account

| Method | Path | Auth | Permission | Request | Response | Errors | Tables | Rate limit |
|---|---|---|---|---|---|---|---|---|
| GET | `/me` | Session | `account.read` | — | `200 { "data": { "user": User + "email", "organizations": [Organization], "workspaces": [Workspace] } }` — live (not soft-deleted) organizations and workspaces the caller belongs to | — | `users`, `organization_members`, `organizations`, `workspace_members`, `workspaces` | `read` |
| PATCH | `/me` | Session | `account.update` | `{ "name": "Mei T." }` | `200 { "data": User }` | — | `users` | `write` |

### 4.2 Organizations

| Method | Path | Auth | Permission | Request | Response | Errors | Tables | Rate limit |
|---|---|---|---|---|---|---|---|---|
| POST | `/organizations` | Session | `org.create` | `{ "name": "Acme", "slug": "acme", "workspaceName": "General" }` | `201 { "data": { "organization": OrganizationDetail, "workspace": WorkspaceDetail } }` — also creates the first workspace (slug derived from `workspaceName`, else `general`), with the creator as owner of both, audited (`organization.created`, `workspace.created`). The default channel is added in M3 | `NAME_TAKEN`, `LIMIT_REACHED` (10 organizations per creator) | `organizations`, `organization_members`, `workspaces`, `workspace_members`, `conversations`, `conversation_members`, `audit_log` | `admin` |
| GET | `/organizations/slug-availability` | Session | `org.create` | `?slug=acme` | `200 { "data": { "slug", "available": boolean, "reason"? } }` — onboarding feedback; reserved and malformed slugs are unavailable | — | `organizations` | `read` |
| GET | `/organizations/{organizationId}` | Session | `org.read` | — | `200 { "data": OrganizationDetail }` | `NOT_FOUND` | `organizations`, `organization_members` | `read` |
| PATCH | `/organizations/{organizationId}` | Session | `org.update` | `{ "name"?, "slug"? }` (at least one) | `200 { "data": OrganizationDetail }` | `NOT_FOUND`, `FORBIDDEN`, `NAME_TAKEN` | `organizations`, `audit_log` | `admin` |
| DELETE | `/organizations/{organizationId}` | Session | `org.delete` | — | `204` (soft delete; all live connections for its workspaces are revoked) | `NOT_FOUND`, `FORBIDDEN` | `organizations`, `audit_log` | `admin` |
| GET | `/organizations/{organizationId}/members` | Session | `org.member.list` | cursor | `200` list of OrganizationMember | `NOT_FOUND`, `FORBIDDEN` | `organization_members`, `users` | `read` |
| PATCH | `/organizations/{organizationId}/members/{userId}` | Session | `org.member.update` | `{ "role": "owner" }` | `200 { "data": OrganizationMember }` | `NOT_FOUND`, `FORBIDDEN`, `LAST_OWNER` | `organization_members`, `audit_log` | `admin` |
| DELETE | `/organizations/{organizationId}/members/{userId}` | Session | `org.member.remove` | — | `204` (removes all workspace memberships in the organization in the same transaction, each audited; from M3/M4 also the document-transfer and orphaned-private-channel rules of workspace member removal, and live-connection revocation). `LAST_OWNER` also when the person is the only owner of one of the organization's workspaces (`details.workspaceId`): make someone else its owner, or claim it, first | `NOT_FOUND`, `FORBIDDEN`, `LAST_OWNER` | `organization_members`, `workspace_members`, `conversations`, `document_members`, `audit_log` | `admin` |
| GET | `/organizations/{organizationId}/workspaces` | Session | `org.workspace.list` | unpaged (limit 50 workspaces per organization) | `200 { "data": [Workspace] }` — `role` is `null` for workspaces an organization owner has not joined | `NOT_FOUND` | `workspaces`, `workspace_members` | `read` |
| POST | `/organizations/{organizationId}/workspaces` | Session | `org.workspace.create` | `{ "name": "Design", "slug": "design" }` | `201 { "data": WorkspaceDetail }` — the creator becomes its owner | `NOT_FOUND`, `FORBIDDEN`, `NAME_TAKEN`, `LIMIT_REACHED` | `workspaces`, `workspace_members`, `conversations`, `conversation_members`, `audit_log` | `admin` |
| GET | `/organizations/{organizationId}/audit-log` | Session | `org.audit.read` | cursor | `200` list of AuditEntry (entries with no workspace) | `NOT_FOUND`, `FORBIDDEN` | `audit_log` | `read` |

### 4.3 Workspaces and members

| Method | Path | Auth | Permission | Request | Response | Errors | Tables | Rate limit |
|---|---|---|---|---|---|---|---|---|
| GET | `/workspaces/{workspaceId}` | Session | `workspace.read` | — | `200 { "data": WorkspaceDetail }` | `NOT_FOUND` | `workspaces`, `workspace_members` | `read` |
| PATCH | `/workspaces/{workspaceId}` | Session | `workspace.update` | `{ "name"?, "slug"? }` (at least one) | `200 { "data": WorkspaceDetail }` | `NOT_FOUND`, `FORBIDDEN`, `NAME_TAKEN` | `workspaces`, `audit_log` | `admin` |
| DELETE | `/workspaces/{workspaceId}` | Session | `workspace.delete` | — | `204` (soft delete; live connections revoked) | `NOT_FOUND`, `FORBIDDEN` | `workspaces`, `audit_log` | `admin` |
| POST | `/workspaces/{workspaceId}/claim` | Session | `org.workspace.claim` | — | `200 { "data": WorkspaceDetail }` with `role: "owner"`; audited as `workspace.claimed` | `NOT_FOUND`, `FORBIDDEN` | `workspaces`, `organization_members`, `workspace_members`, `conversation_members`, `audit_log` | `admin` |
| GET | `/workspaces/{workspaceId}/members` | Session | `member.list` | cursor; `role?` filter; `query?` name prefix (mention autocomplete) | `200` list of WorkspaceMember (filtered for guests: until conversations and documents exist (M3, M4) a guest sees only themselves) | `NOT_FOUND` | `workspace_members`, `users`, `conversation_members`, `document_members` | `read` |
| PATCH | `/workspaces/{workspaceId}/members/{userId}` | Session | `member.role.update` | `{ "role": "admin" }` | `200 { "data": WorkspaceMember }` | `NOT_FOUND`, `FORBIDDEN`, `LAST_OWNER` | `workspace_members`, `conversation_members`, `audit_log` | `admin` |
| DELETE | `/workspaces/{workspaceId}/members/{userId}` | Session | `member.remove` | — | `204`. In one transaction: documents solely managed by the target get the caller as manager; private channels whose only member is the target are soft-deleted (audited as `conversation.orphan_deleted`); the membership row is deleted (cascading to conversation memberships, document grants, notifications). Then live connections are revoked | `NOT_FOUND`, `FORBIDDEN`, `LAST_OWNER` | `workspace_members`, `conversations`, `conversation_members`, `document_members`, `notifications`, `audit_log` | `admin` |
| POST | `/workspaces/{workspaceId}/leave` | Session | `workspace.leave` | `{ "transferDocumentsTo"?: "uuid" }` — required if the caller is the only manager of any document | `204`. Private channels whose only member is the caller are soft-deleted (audited) | `NOT_FOUND`, `LAST_OWNER`, `LAST_MANAGER` | `workspace_members`, `conversations`, `conversation_members`, `document_members`, `notifications`, `audit_log` | `admin` |
| GET | `/workspaces/{workspaceId}/audit-log` | Session | `audit.read` | cursor; `action?`, `actorId?` filters | `200` list of AuditEntry | `NOT_FOUND`, `FORBIDDEN` | `audit_log` | `read` |

### 4.4 Invitations

The invitation link is `<APP_ORIGIN>/invite#<credential>`. The credential is
32 random bytes from a CSPRNG, base64url-encoded (43 characters); only its
SHA-256 is stored (`invitations.token_hash`). It sits in the URL fragment, so
it is never sent in a request line, stored in server logs or leaked through
`Referer`. On `/invite` an inline script carrying the request's CSP nonce
runs while the HTML is parsed, before hydration and before
`DOMContentLoaded`: it moves the credential to `sessionStorage` and removes
the fragment with `history.replaceState`. The page then sends the credential
in request bodies only. The plain
credential appears in exactly one response: the create response.

**Invalid credentials.** Unknown, malformed, expired, revoked and exhausted
credentials, and credentials of a soft-deleted workspace or organization, all
answer the same `410 INVITATION_INVALID` with the same message (bodies differ
only in `requestId`). A credential of the wrong shape is a 410, not a 422.

**Guests (M3a, FR-014).** A guest invitation must name 1–50 distinct
`channelIds`; a member invitation must not name any (`422
VALIDATION_FAILED`, `details.fields.channelIds`). Each channel must be a
live, unarchived channel of this workspace that the inviter may add members
to (`channel.member.add`: a member of it, or an owner/admin for a public
channel); otherwise the answer is the same `422` on `channelIds`, which does
not say which rule failed, so a private channel's existence is not revealed.
The checks run under the workspace row lock with the channels locked in
ascending ID (ARCHITECTURE §8.1). On acceptance a member joins the default
channel; a guest joins the granted channels that are still live and
unarchived, and never the default channel. If none of a guest invitation's
channels remain, acceptance answers `410 INVITATION_INVALID` and consumes no
use. Creating a workspace, and an organization owner claiming one, also join
the default channel.

| Method | Path | Auth | Permission | Request | Response | Errors | Tables | Rate limit |
|---|---|---|---|---|---|---|---|---|
| POST | `/workspaces/{workspaceId}/invitations` | Session | `invitation.create` | `{ "role": "member" \| "guest", "channelIds"?: ["uuid"] (guests: required, 1–50; members: not allowed), "expiresInHours"?: 1–720 (default 168), "maxUses"?: 1–100 (default 1) }` | `201 { "data": { "invitation": Invitation, "url": "https://app.example.test/invite#FAKE-INVITE-CREDENTIAL" } }` — the only time the link is returned. Audited (`invitation.created`; no credential, no hash) | `NOT_FOUND`, `FORBIDDEN`, `VALIDATION_FAILED` (`channelIds`), `LIMIT_REACHED` (50 active invitations per workspace, checked under the workspace row lock) | `invitations`, `invitation_channels`, `conversations`, `conversation_members`, `audit_log` | `admin` |
| GET | `/workspaces/{workspaceId}/invitations` | Session | `invitation.list` | cursor; `status?` = `active`, `expired`, `revoked` or `exhausted` | `200` list of Invitation, newest first (status derived on the server; never the hash) | `NOT_FOUND`, `FORBIDDEN` | `invitations`, `users` | `read` |
| DELETE | `/workspaces/{workspaceId}/invitations/{invitationId}` | Session | `invitation.revoke` | — | `204`; sets `revoked_at` and `revoked_by` once (revoking again is `204` and changes nothing). People who already joined stay. Audited (`invitation.revoked`) | `NOT_FOUND`, `FORBIDDEN` | `invitations`, `audit_log` | `admin` |
| POST | `/invitations/preview` | Session | `invitation.preview` | `{ "token": "FAKE-INVITE-CREDENTIAL" }` | `200 { "data": { "workspace": { "id", "name" }, "organization": { "name" }, "role": "member", "alreadyMember": false } }`. Consumes no use | `INVITATION_INVALID` | `invitations`, `workspaces`, `organizations`, `workspace_members` | `invite` (per user and per IP) |
| POST | `/invitations/accept` | Session | `invitation.accept` | `{ "token": "FAKE-INVITE-CREDENTIAL" }` | `200 { "data": WorkspaceDetail }`. One transaction, in this order: resolve by hash → lock the workspace row → already a member? → member cap? → for a guest invitation, at least one granted channel still live and unarchived? → consume one use (the conditional `UPDATE` of SCHEMA §4.9) → organization membership (role `member`) if missing → workspace membership with `invited_by` and `invitation_id` → conversation memberships (members: the default channel; guests: the remaining granted channels), at the head → audit `invitation.accepted` and `workspace.member.joined`. A refusal rolls back, so it consumes no use. Events after commit: `member.joined`, `workspace.joined`, `conversation.member_added`, `conversation.joined` | `INVITATION_INVALID`, `ALREADY_MEMBER` (`details.workspaceId`), `LIMIT_REACHED` (500 members per workspace) | `invitations`, `invitation_channels`, `organization_members`, `workspace_members`, `conversations`, `conversation_members`, `audit_log` | `invite` (per user and per IP) |

```jsonc
// Invitation
{ "id": "uuid", "role": "guest", "channelIds": ["uuid"], "status": "active",
  "expiresAt": "…", "maxUses": 1, "useCount": 0, "revokedAt": null,
  "createdBy": "uuid", "createdByName": "Mei Tanaka", "createdAt": "…" }
```

A signed-out visitor is sent to sign-in or sign-up (`?next=/invite`, no
credential in the URL) and returns to `/invite`, which continues from
`sessionStorage`. The credential is cleared from `sessionStorage` after a
successful join, after an invalid response and on sign-out.

### 4.5 Conversations

| Method | Path | Auth | Permission | Request | Response | Errors | Tables | Rate limit |
|---|---|---|---|---|---|---|---|---|
| GET | `/workspaces/{workspaceId}/conversations` | Session | `workspace.read` | unpaged (limit 500 memberships per user per workspace) | `200 { "data": [ConversationSummary] }` — every conversation the caller is a member of, with exact unread and mention counts (not capped by the server; clients show "99+"). This is also the "heads" list used after reconnect | `NOT_FOUND` | `conversation_members`, `conversations`, `messages`, `message_mentions` | `read` |
| GET | `/workspaces/{workspaceId}/channels` | Session | `channel.browse` | cursor; `query?` name prefix | `200` list of `{ "conversation": Conversation, "isMember": true, "memberCount": 14 }` for public channels | `NOT_FOUND`, `FORBIDDEN` | `conversations`, `conversation_members` | `read` |
| POST | `/workspaces/{workspaceId}/channels` | Session | `channel.create` | `{ "name": "launch", "visibility": "private", "topic"?: "…", "memberIds"?: ["uuid"] }` | `201 { "data": Conversation }` — creator is added as a member | `NOT_FOUND`, `FORBIDDEN`, `NAME_TAKEN`, `LIMIT_REACHED` | `conversations`, `conversation_members`, `workspace_members`, `audit_log` | `write` |
| POST | `/workspaces/{workspaceId}/dms` | Session | `dm.create` | `{ "userIds": ["uuid"] }` — the other participants, not the caller: 1 ID creates a `dm`, 2–8 a `group_dm` | `201 { "data": Conversation }`, or `200` with the existing conversation for the same participant set. In the `200` case the missing membership row of every participant who is a current workspace member, the caller included, is restored with `lastReadSequence` set to the current head (SCHEMA §4.12) | `NOT_FOUND` (a listed user is not a current workspace member), `FORBIDDEN`, `VALIDATION_FAILED` (the caller is listed) | `conversations`, `conversation_members`, `workspace_members` | `write` |
| GET | `/conversations/{conversationId}` | Session | `conversation.read` | — | `200 { "data": { "conversation": Conversation, "isMember": true, "lastReadSequence": 400, "memberCount": 14, "permissions": ["conversation.read", "message.send", …] } }`; `lastReadSequence` is `null` when a non-member previews a public channel. `permissions` lists the conversation permissions (PERMISSIONS §4.2) the policy grants the caller here, without a target member or message: a hint for showing controls (§2), decided again on every request. Since M3c | `NOT_FOUND` | `conversations`, `conversation_members`, `workspace_members` | `read` |
| PATCH | `/conversations/{conversationId}` | Session | `channel.update` | `{ "name"?, "topic"?, "visibility"? }` — `visibility` may change from public to private only | `200 { "data": Conversation }` | `NOT_FOUND`, `FORBIDDEN`, `NAME_TAKEN`, `DEFAULT_CHANNEL` | `conversations`, `audit_log` | `write` |
| POST | `/conversations/{conversationId}/archive` | Session | `channel.archive` | — | `200 { "data": Conversation }` | `NOT_FOUND`, `FORBIDDEN`, `DEFAULT_CHANNEL` | `conversations`, `audit_log` | `write` |
| POST | `/conversations/{conversationId}/unarchive` | Session | `channel.archive` | — | `200 { "data": Conversation }` | `NOT_FOUND`, `FORBIDDEN` | `conversations`, `audit_log` | `write` |
| DELETE | `/conversations/{conversationId}` | Session | `channel.delete` | — | `204` (soft delete; subscriptions revoked) | `NOT_FOUND`, `FORBIDDEN`, `DEFAULT_CHANNEL` | `conversations`, `audit_log` | `admin` |
| POST | `/conversations/{conversationId}/join` | Session | `channel.join` | — | `200 { "data": ConversationSummary }` | `NOT_FOUND`, `FORBIDDEN`, `ALREADY_MEMBER`, `CONVERSATION_ARCHIVED` | `conversations`, `conversation_members` | `write` |
| POST | `/conversations/{conversationId}/leave` | Session | `channel.leave` | — | `204` | `NOT_FOUND`, `DEFAULT_CHANNEL`, `LAST_MEMBER` (last member of a private channel), `FORBIDDEN` (DMs and group DMs cannot be left) | `conversations`, `conversation_members`, `notifications` | `write` |
| GET | `/conversations/{conversationId}/members` | Session | `conversation.read` | cursor | `200` list of `{ "user": User, "joinedAt" }` | `NOT_FOUND` | `conversation_members`, `users` | `read` |
| POST | `/conversations/{conversationId}/members` | Session | `channel.member.add` | `{ "userIds": ["uuid"] }` (1–50) | `200 { "data": { "added": ["uuid"] } }` | `NOT_FOUND`, `FORBIDDEN`, `CONVERSATION_ARCHIVED` | `conversation_members`, `workspace_members`, `audit_log` | `write` |
| DELETE | `/conversations/{conversationId}/members/{userId}` | Session | `channel.member.remove` | — | `204` (the target's subscription is revoked and their notifications for the conversation are deleted) | `NOT_FOUND`, `FORBIDDEN`, `DEFAULT_CHANNEL`, `LAST_MEMBER` | `conversations`, `conversation_members`, `notifications`, `audit_log` | `write` |

### 4.6 Messages

| Method | Path | Auth | Permission | Request | Response | Errors | Tables | Rate limit |
|---|---|---|---|---|---|---|---|---|
| GET | `/conversations/{conversationId}/messages` | Session | `conversation.read` | `before?` or `after?` (sequence, exclusive; not both), `limit` (default 50, max 100). Without either: the newest page | `200 { "data": [Message], "page": { "hasMore": true }, "lastSequence": 418 }` — ordered by `sequence` descending (`after`: ascending, for reading forward from a position); includes tombstones | `NOT_FOUND` | `messages`, `message_mentions`, `conversations`, `conversation_members` | `read` |
| GET | `/conversations/{conversationId}/sync` | Session | `conversation.read` | `after` (sequence, required), `limit` (default 200, max 200) | `200 { "data": [Message], "lastSequence": 418, "hasMore": false }` — every message whose `updatedSequence > after`, ordered by `updatedSequence` ascending: new messages, edits and tombstones. The client upserts by `id` and repeats while `hasMore` | `NOT_FOUND`, `SYNC_RESET_REQUIRED` (when `lastSequence − after > 2000`) | `messages`, `message_mentions`, `conversations`, `conversation_members` | `read` |
| POST | `/conversations/{conversationId}/messages` | Session | `message.send` | `{ "clientMessageId": "uuid", "body": "Ship it" }` — body 1–4,000 chars after trimming | `201 { "data": Message }`; `200 { "data": Message }` with the original message when `clientMessageId` was already used by the caller in this conversation | `NOT_FOUND`, `FORBIDDEN`, `CONVERSATION_ARCHIVED` | `conversations`, `conversation_members`, `messages`, `message_mentions` | `message` |
| PATCH | `/conversations/{conversationId}/messages/{messageId}` | Session | `message.edit` | `{ "body": "Ship it tomorrow" }` | `200 { "data": Message }` with a new `updatedSequence` and `editedAt` | `NOT_FOUND`, `FORBIDDEN`, `CONVERSATION_ARCHIVED` | `conversations`, `messages`, `message_mentions`, `notifications` | `message` |
| DELETE | `/conversations/{conversationId}/messages/{messageId}` | Session | `message.delete.own` or `message.delete.any` | — | `200 { "data": Message }` (the tombstone). Deleting an already deleted message returns the same tombstone | `NOT_FOUND`, `FORBIDDEN` | `conversations`, `messages`, `message_mentions`, `notifications`, `audit_log` (when deleting another user's message) | `message` |
| POST | `/conversations/{conversationId}/read` | Session | `conversation.mark_read` | `{ "sequence": 415 }` | `200 { "data": { "lastReadSequence": 415, "unreadCount": 0, "mentionCount": 0 } }`. Sets `last_read_sequence = greatest(current, least(sequence, last_message_sequence))`; never moves backwards. Marks the caller's notifications for messages up to that sequence as read | `NOT_FOUND` | `conversation_members`, `conversations`, `notifications`, `messages` | `write` |

Write path, common to send, edit and delete (one transaction, see
[ADR 0009](../adr/0009-message-ordering.md)):

1. `SELECT … FROM conversations WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL FOR UPDATE`
   — the only lock a write takes (ARCHITECTURE §8.1).
2. Authorize under that lock (`@syncspace/authz`: membership, archived,
   authorship).
3. Send only: look up `(conversation_id, author_id, client_message_id)`; if
   found, return it (`200`) without taking a sequence. Edit with an
   unchanged body: return the message unchanged.
4. `UPDATE conversations SET last_sequence = last_sequence + 1 (, last_message_sequence, last_message_at on send) … RETURNING last_sequence`.
5. Insert or update the `messages` row with that value as `updated_sequence`
   (and as `sequence` on insert).
6. Replace `message_mentions` with the validated mention set (a tombstone
   has none). On send, also advance the author's `last_read_sequence`.
7. Commit, then publish the event to Redis (`message.created`,
   `message.updated` or `message.deleted` with `seq` = `updatedSequence`). A
   failed publish enqueues a `realtime.republish` job; the request still
   succeeds. The `mentions.fanout` job arrives with notifications in M5.

Mentions are written in the body as `<@userId>`. The server stores only
tokens that name a current member of the conversation other than the author
(at most 50); other tokens stay in the body as text and notify nobody.
Previewers of a public channel are not members and are not stored.

### 4.7 Documents

| Method | Path | Auth | Permission | Request | Response | Errors | Tables | Rate limit |
|---|---|---|---|---|---|---|---|---|
| GET | `/workspaces/{workspaceId}/documents` | Session | `workspace.read` | cursor | `200` list of Document — those where the caller's effective access ≥ viewer, newest `updatedAt` first | `NOT_FOUND` | `documents`, `document_members`, `workspace_members` | `read` |
| POST | `/workspaces/{workspaceId}/documents` | Session | `document.create` | `{ "title": "Launch plan", "workspaceAccess"?: "edit" }` | `201 { "data": Document }` | `NOT_FOUND`, `FORBIDDEN`, `LIMIT_REACHED` | `documents`, `document_members` | `write` |
| GET | `/documents/{documentId}` | Session | `document.read` | — | `200 { "data": Document }` | `NOT_FOUND` | `documents`, `document_members`, `workspace_members` | `read` |
| PATCH | `/documents/{documentId}` | Session | `document.update` (title); `document.share` (workspaceAccess) | `{ "title"?, "workspaceAccess"? }` | `200 { "data": Document }`. Lowering `workspaceAccess` re-evaluates open collaboration connections | `NOT_FOUND`, `FORBIDDEN` | `documents`, `audit_log` | `write` |
| DELETE | `/documents/{documentId}` | Session | `document.delete` | — | `204` (soft delete; open connections closed) | `NOT_FOUND`, `FORBIDDEN` | `documents`, `audit_log` | `admin` |
| GET | `/documents/{documentId}/access` | Session | `document.read` | unpaged (limit 200 grants per document) | `200 { "data": { "workspaceAccess": "edit", "grants": [DocumentGrant] } }` | `NOT_FOUND` | `documents`, `document_members`, `users` | `read` |
| PUT | `/documents/{documentId}/access/{userId}` | Session | `document.share` | `{ "role": "viewer" }` | `200 { "data": DocumentGrant }` (creates or changes the grant; a downgrade re-evaluates open connections) | `NOT_FOUND`, `FORBIDDEN` (guest as manager), `LAST_MANAGER`, `LIMIT_REACHED` | `document_members`, `workspace_members`, `documents`, `audit_log` | `write` |
| DELETE | `/documents/{documentId}/access/{userId}` | Session | `document.share` | — | `204` (open connections re-evaluated) | `NOT_FOUND`, `FORBIDDEN`, `LAST_MANAGER` | `document_members`, `documents`, `audit_log` | `write` |
| GET | `/documents/{documentId}/snapshots` | Session | `document.snapshot.read` | cursor | `200` list of Snapshot, newest first | `NOT_FOUND`, `FORBIDDEN` | `document_snapshots`, `documents` | `read` |
| POST | `/documents/{documentId}/snapshots` | Session | `document.snapshot.create` | `{ "label"?: "Before review" }` | `201 { "data": Snapshot }` (kind `manual`; flushes the live state first) | `NOT_FOUND`, `FORBIDDEN`, `LIMIT_REACHED` (100 manual snapshots) | `document_snapshots`, `document_states`, `documents` | `write` |
| GET | `/documents/{documentId}/snapshots/{snapshotId}` | Session | `document.snapshot.read` | — | `200 { "data": Snapshot + { "state": "<base64 Yjs update>" } }` for read-only preview | `NOT_FOUND`, `FORBIDDEN` | `document_snapshots`, `documents` | `read` |
| POST | `/documents/{documentId}/snapshots/{snapshotId}/restore` | Session | `document.snapshot.restore` | — | `200 { "data": { "preRestoreSnapshot": Snapshot } }`. Saves the current state as a `pre_restore` snapshot, then replaces the live content with the snapshot's content as a new edit that all open editors receive | `NOT_FOUND`, `FORBIDDEN`, `UNAVAILABLE` | `document_snapshots`, `document_states`, `documents`, `audit_log` | `admin` |

Document content is never read or written through REST. It flows over the
collaboration socket ([REALTIME_PROTOCOL.md](REALTIME_PROTOCOL.md) §12) and is
persisted to `document_states`.

### 4.8 Notifications

| Method | Path | Auth | Permission | Request | Response | Errors | Tables | Rate limit |
|---|---|---|---|---|---|---|---|---|
| GET | `/notifications` | Session | `notification.read` | cursor; `workspaceId` (required); `unreadOnly?` | `200` list of Notification plus `"unreadCount": 3` | `NOT_FOUND` | `notifications`, `messages`, `workspace_members` | `read` |
| POST | `/notifications/read` | Session | `notification.update` | `{ "workspaceId": "uuid", "ids": ["uuid"] }` or `{ "workspaceId": "uuid", "all": true }` | `200 { "data": { "unreadCount": 0 } }` | `NOT_FOUND` | `notifications` | `write` |

### 4.9 Realtime tickets

| Method | Path | Auth | Permission | Request | Response | Errors | Tables | Rate limit |
|---|---|---|---|---|---|---|---|---|
| POST | `/realtime/tickets` | Session | `realtime.connect` (plus `document.read` when `audience` is `collab`) | `{ "audience": "gateway" }` or `{ "audience": "collab", "documentId": "uuid" }` | `201 { "data": { "ticket": "FAKE-TICKET-VALUE", "expiresAt": "…", "url": "wss://rt.example.test/ws" } }` | `NOT_FOUND`, `UNAVAILABLE` | `sessions`, `documents`, `document_members`, `workspace_members` (the ticket itself lives in Redis) | `ticket` |

Ticket semantics are specified in
[REALTIME_PROTOCOL.md](REALTIME_PROTOCOL.md) §2.

Implemented in M3b for the `gateway` audience only. Until the collaboration
server exists (M4), `{ "audience": "collab", … }` and every other body is
`422 VALIDATION_FAILED`, so `NOT_FOUND` cannot occur yet and only `sessions`
is read. The ticket is issued for the caller's own session (the one the
cookie names); a client cannot name a user or a session. `ticket` is 32
random bytes as base64url (43 characters), `expiresAt` is 30 seconds after
issue, and `url` is the gateway's public WebSocket URL from the server's
configuration (`REALTIME_URL`), never taken from the request. Redis stores
the SHA-256 of the ticket, never the ticket. Like every `POST`, the request
needs the app's `Origin` (`403 CSRF_REJECTED` otherwise) and the response is
`Cache-Control: private, no-store`. `503 UNAVAILABLE` when Redis cannot
store the ticket.

The auth endpoints of §3 that end sessions (`sign-out`, `revoke-session`,
`revoke-other-sessions`, `change-password`) publish `session.revoked` for
each session they ended, and the gateway closes those sessions' sockets with
`4003` (REALTIME_PROTOCOL §6.5, §9).

### 4.10 Health (unversioned, no auth)

| Method | Path | Response | Notes |
|---|---|---|---|
| GET | `/api/health/live` | `200 { "status": "ok" }` | Liveness; touches nothing |
| GET | `/api/health/ready` | `200 { "status": "ok", "checks": { "postgres": "ok", "redis": "ok" } }` or `503` with `"status": "unavailable"` and each check `"ok"` or `"fail"` | Checks PostgreSQL and Redis. Exposes status words only: no versions, hostnames or error text |

Both carry `Cache-Control: no-store`. `realtime` and `worker` expose the same
two checks as `/healthz` and `/readyz` on their private port. `realtime`
adds a third readiness check, `subscriber` (its Redis subscriber connection
is up and subscribed), and serves its gateway counters as JSON at `/metrics`
on the same private port (ARCHITECTURE §11.4).

## 5. Product limits

| Limit | Value | Error |
|---|---|---|
| Organizations created per user | 10 | `LIMIT_REACHED` |
| Workspaces per organization | 50 | `LIMIT_REACHED` |
| Members per workspace | 500 | `LIMIT_REACHED` |
| Channels per workspace | 500 | `LIMIT_REACHED` |
| Conversation memberships per user per workspace | 500 | `LIMIT_REACHED` |
| Active invitations per workspace | 50 | `LIMIT_REACHED` |
| Documents per workspace | 5,000 | `LIMIT_REACHED` |
| Grants per document | 200 | `LIMIT_REACHED` |
| Manual snapshots per document | 100 | `LIMIT_REACHED` |
| Message body | 4,000 chars | `VALIDATION_FAILED` |
| Request body | 64 KiB | `PAYLOAD_TOO_LARGE` |

## 6. Rate limits

Enforced in `web` with Redis-backed sliding windows (a two-window weighted
counter, one atomic Lua script per decision, `@syncspace/bus`
`RateLimiter`). Keys are SHA-256 hashed before they reach Redis, so no IP
address or email is stored there. Responses carry `RateLimit-Limit`,
`RateLimit-Remaining` and `RateLimit-Reset` (for the most constrained
window); a rejected request returns `429 RATE_LIMITED` with `Retry-After` in
seconds. If Redis is unavailable the limiter falls back to a per-instance
in-memory window with the same algorithm (fail-safe, not fail-open).

The client IP is the socket address. Only when `TRUST_PROXY=true` is it
taken from `X-Forwarded-For` (the last address, the one the trusted proxy
appended); otherwise forwarding headers from the client are discarded, so a
spoofed header cannot select another rate-limit key.

| Class | Limit | Key |
|---|---|---|
| `auth-signup` | 5 per hour | client IP |
| `auth-signin` | 5 per minute per IP **and** 10 per 15 minutes per email | client IP; lowercased email |
| `invite` | 10 per minute | client IP and user |
| `ticket` | 30 per minute | user |
| `message` | 20 per 10 seconds | user |
| `write` | 120 per minute | user |
| `admin` | 30 per minute | user |
| `read` | 600 per minute | user |

## 7. Versioning and compatibility

- Additive changes (new endpoints, new optional request properties, new
  response properties, new error codes on new endpoints) ship within `v1`.
  Clients must ignore unknown response properties.
- Breaking changes require `/api/v2`; `v1` stays available for at least 90
  days after `v2` ships.
- The Zod contracts are the source of truth. A CI check fails if a contract
  changes without a matching edit to this file.
