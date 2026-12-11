# SyncSpace — Threat Model

| | |
|---|---|
| Status | Design for MVP (M1–M5, MR); reviewed again in milestone MR |
| Version | 1.3 (2026-12-11) — M3b: gateway controls implemented (§4.3, §5.4, §5.5, §5.9); R-6 measured; R-9 and R-10 added |
| Method | STRIDE per component, plus focused analysis of ten named threats |
| Related | [Permissions](PERMISSIONS.md) · [Architecture](../architecture/ARCHITECTURE.md) · [API](../api/API.md) · [Realtime protocol](../api/REALTIME_PROTOCOL.md) · [PRD](../product/PRD.md) |

## 1. Scope and assumptions

In scope: the three SyncSpace processes, their PostgreSQL and Redis, and the
browser client. Out of scope: the hosting provider's physical and hypervisor
security, the user's device, denial of service at network level (delegated to
the hosting edge).

Assumptions:

- TLS terminates at a trusted reverse proxy; traffic between the proxy and the
  processes, and to PostgreSQL and Redis, stays on a private network.
- PostgreSQL and Redis are not reachable from the internet and require
  authentication.
- The operator (sole developer) is trusted; operator access is protected by
  the hosting provider's account security with multi-factor authentication.
- Attackers may be: anonymous internet users; authenticated users of another
  tenant; authenticated low-privilege users (member, guest) of the same
  workspace; former members; someone who obtained a leaked link or credential.

## 2. Assets

| ID | Asset | Why it matters |
|---|---|---|
| AS-1 | Message content and history | Confidential team communication |
| AS-2 | Document content and snapshots | Confidential work product; history can contain removed text |
| AS-3 | Account credentials (password hashes) | Account takeover; password reuse elsewhere |
| AS-4 | Session credentials (cookie, `sessions.token`) | Full impersonation of a user |
| AS-5 | Realtime tickets | Short-lived impersonation on a socket |
| AS-6 | Invitation credentials | Entry into a workspace |
| AS-7 | Tenancy and permission data (memberships, roles, grants) | Integrity of every access decision |
| AS-8 | Personal data (names, email addresses, IP addresses in sessions and audit log) | Privacy obligations |
| AS-9 | Audit log | Accountability; must not be alterable by those it records |
| AS-10 | Service secrets (database URL, Redis URL, auth signing secret, internal HMAC key) | Compromise of everything |
| AS-11 | Availability of messaging and editing | Core product value |

## 3. Trust boundaries

```mermaid
flowchart LR
    subgraph internet["Untrusted: internet"]
        browser["Browser (user-controlled)"]
        attacker["Attacker"]
    end
    subgraph edge["Boundary TB-1: TLS reverse proxy"]
        proxy["Proxy"]
    end
    subgraph private["Private network"]
        web["web"]
        rt["realtime"]
        worker["worker"]
        subgraph data["Boundary TB-4: data stores"]
            pg[("PostgreSQL")]
            redis[("Redis")]
        end
    end
    browser -->|"TB-1"| proxy
    attacker -->|"TB-1"| proxy
    proxy --> web
    proxy --> rt
    web -->|"TB-3: internal HMAC"| rt
    web --> pg
    web --> redis
    rt --> pg
    rt --> redis
    worker --> pg
    worker --> redis
```

| Boundary | Between | What crosses | Control |
|---|---|---|---|
| TB-1 | Internet ↔ application | HTTP requests, WebSocket frames, Yjs updates | TLS, validation of every input, authentication, authorization, rate limits |
| TB-2 | Tenant ↔ tenant (logical, inside every process) | Any ID supplied by a client | Policy module, `workspace_id` scoping, composite foreign keys |
| TB-3 | `web` ↔ `realtime` internal port | Flush and restore commands | Private network, HMAC-signed requests with timestamp |
| TB-4 | Processes ↔ data stores | SQL, Redis commands | Network isolation, credentials, least-privilege database role |
| TB-5 | Server-rendered/stored content ↔ another user's browser | Message bodies, document content, names | Output encoding, schema-constrained rich text, CSP |

## 4. STRIDE per component

Mitigation IDs (M-xx) are defined in §6.

### 4.1 Browser client

| STRIDE | Threat | Mitigations |
|---|---|---|
| Spoofing | Phishing page imitates sign-in | Out of product control; HSTS (M-27), no credential in URLs (M-12) |
| Tampering | User modifies client code to send forged requests, events or Yjs updates | Server never trusts the client: M-01, M-02, M-05, M-17, M-20 |
| Repudiation | User denies an administrative action | Server-side audit log (M-30) |
| Information disclosure | Tenant data left in browser storage on a shared device; XSS reads the DOM | No persistent tenant storage (M-26); XSS controls M-21–M-24 |
| Denial of service | Malicious content crashes other users' clients (huge message, deeply nested document) | Size limits (M-29), schema-constrained content (M-22) |
| Elevation of privilege | UI hides a button, attacker calls the API directly | All checks are server-side (M-01) |

### 4.2 `web` (pages, `/api/v1`, `/api/auth`)

| STRIDE | Threat | Mitigations |
|---|---|---|
| Spoofing | Credential stuffing, session theft, session fixation | M-08, M-09, M-10, M-11, M-28 |
| Tampering | IDOR: changing an ID to reach another tenant's resource; mass assignment of `role` or `workspaceId` in a body; CSRF | M-01, M-02, M-03, M-04, M-13 |
| Repudiation | Disputed role change or removal | M-30 |
| Information disclosure | Existence oracle on IDs, slugs, emails; verbose errors; cached responses served to another user | M-06, M-07, M-25, M-31 |
| Denial of service | Expensive endpoints hammered; oversized bodies | M-28, M-29 |
| Elevation of privilege | Admin promotes self or a confederate to owner; invitation minted for a higher role; org member acts as org owner | M-14, M-15, M-16 |

### 4.3 `realtime` gateway (`/ws`)

| STRIDE | Threat | Mitigations |
|---|---|---|
| Spoofing | Connecting as another user; replaying a captured ticket; cross-site WebSocket hijacking | M-17, M-18 |
| Tampering | Forged frames (for example a client sending `message.created`) | M-05: clients can only send control events (`hello`, `subscribe`, `unsubscribe`, `ping` in M3; typing and presence in M5), anything else is `UNKNOWN_EVENT`; server events originate from Redis only, and the gateway never writes to PostgreSQL |
| Repudiation | — (no durable writes happen here) | Security events logged (M-32) |
| Information disclosure | Subscribing to a conversation or workspace the user is not in; continuing to receive events after removal; presence of users a guest must not see | M-19, M-20, per-connection filtering of workspace events |
| Denial of service | Connection floods, frame floods, slow consumers, giant frames | M-28, M-29 (connection caps, token bucket, send-buffer limit). A frame over 16 KiB is refused by the WebSocket library from its header and never reaches the JSON parser; a refused (rate-limited) frame is not parsed either; compression is off, so there is no decompression bomb |
| Elevation of privilege | Subscription outlives a role downgrade | M-20 |

### 4.4 `realtime` collaboration (`/collab`)

| STRIDE | Threat | Mitigations |
|---|---|---|
| Spoofing | Opening a document with someone else's ticket, or a ticket for another document; impersonating another user's cursor | M-17 (ticket bound to `documentId`), server-set awareness identity |
| Tampering | A viewer sending document updates; malicious Yjs update that injects script-bearing nodes | Read-only enforcement on the server (M-20), schema validation on render (M-22) |
| Repudiation | Disputed destructive edit | Snapshots (auto and `pre_restore`) allow recovery; restore is audited (M-30). Per-keystroke attribution is not provided in the MVP — accepted (R-5) |
| Information disclosure | Keeping a document open after access is removed; reading history through snapshots as a viewer | M-20; `document.snapshot.read` requires editor |
| Denial of service | Growing a document without bound; update floods | 5 MiB state limit, frame limits (M-29) |
| Elevation of privilege | Offline edits applied after downgrade to viewer | Policy re-checked on reconnect; updates from read-only connections discarded |

### 4.5 `worker`

| STRIDE | Threat | Mitigations |
|---|---|---|
| Spoofing | Forged job inserted into the queue | Only the application database role can enqueue (TB-4); payloads carry IDs only and are re-validated |
| Tampering | Job payload manipulated to notify or purge the wrong tenant | Jobs re-read state and re-authorize (mention fan-out re-checks `conversation.read`); purge acts only on rows whose `deleted_at` is older than 30 days |
| Repudiation | Silent data purge | Purge counts logged per run (M-32) |
| Information disclosure | Notification for a message the recipient can no longer read | Authorization at delivery time; notifications deleted on access loss |
| Denial of service | Poison job blocks a queue | pg-boss retry limit with backoff and dead-letter queue; alert on job age |
| Elevation of privilege | Purge job's broader database role misused | Only `audit.prune` and migrations use `syncspace_owner`; credentials separate from the app role (M-33) |

### 4.6 PostgreSQL

| STRIDE | Threat | Mitigations |
|---|---|---|
| Spoofing | Unauthorized client connects | Private network, password/TLS auth (M-33) |
| Tampering | SQL injection; cross-tenant row linkage by a buggy query | Parameterized queries only through Drizzle (M-34); composite FKs (M-03) |
| Repudiation | Audit entries altered | `audit_log`: app role has INSERT/SELECT only (M-30) |
| Information disclosure | Backup or dump leak exposes session credentials and content | Encrypted backups, restricted access; residual risk R-2 |
| Denial of service | Connection exhaustion; lock contention on a hot conversation | Bounded pools; short transactions; statement timeout 5 s for `web` |
| Elevation of privilege | App role performs DDL | App role has no DDL rights (M-33) |

### 4.7 Redis

| STRIDE | Threat | Mitigations |
|---|---|---|
| Spoofing | Attacker with network access publishes forged events or control messages | Private network and authentication (M-33); events are validated against Zod contracts on receipt; control events can only *reduce* access |
| Tampering | Forged ticket written to Redis | Same; ticket redemption also re-reads the session row in PostgreSQL |
| Repudiation | — | — |
| Information disclosure | Pub/sub carries message content in clear inside the private network | Network isolation; TLS to Redis where the provider offers it; tickets stored only as hashes |
| Denial of service | Redis down: no tickets, no fan-out, no shared rate limits | Degradation defined: HTTP writes still succeed and persist; rate limiter falls back to in-memory; clients resync on recovery |
| Elevation of privilege | Lost revocation control event leaves a subscription alive | 60 s pull revalidation (M-20) |

## 5. Focused analysis of required threats

### 5.1 Cross-tenant access (IDOR)

*Scenario*: Mallory, a member of workspace A, requests
`GET /api/v1/conversations/{id}` or subscribes to `conversation:{id}` with an
ID from workspace B; or creates a message in her own conversation that
references another tenant's resource.

*Controls*: every handler and every subscribe resolves the resource, then its
workspace, then the caller's membership through the policy module (M-01).
Repository functions require `workspaceId` (M-02). Composite foreign keys make
cross-tenant references impossible at the database level (M-03). The answer is
`404 NOT_FOUND`, identical to a nonexistent ID (M-06). IDs are UUIDv7 —
unguessable in practice but never relied on for secrecy. Request bodies cannot
carry `workspaceId` for nested resources: it is always derived from the path
resource (M-04). Every endpoint and subscribe path has an automated negative
test with a second tenant (M-35).

### 5.2 Privilege escalation via role changes

*Scenarios*: an admin sets their own role to owner; an admin promotes a
confederate to admin or owner; an admin demotes or removes an owner; a member
calls the role endpoint directly; two concurrent demotions remove the last
owner; an organization member claims a workspace.

*Controls*: the role-change rules in [PERMISSIONS.md](PERMISSIONS.md) §5
(M-14): no self-change, admins limited to member ↔ guest, owner-only for
anything involving admin or owner. The last-owner check and the update run in
one transaction that locks the workspace row (M-15). `org.workspace.claim` is
restricted to organization owners and audited (M-16). All role changes are
audited (M-30) and re-evaluate live connections (M-20). The policy matrix is
table-tested exhaustively (M-36).

### 5.3 Invitation token abuse

*Scenarios*: guessing invitation credentials; a link leaking through logs,
`Referer` headers or browser history sync; reuse beyond the intended number
of people; a race of concurrent accepts; using a link after revocation;
minting a link for a privileged role; probing which links are valid; a
database leak exposing usable links.

*Controls*: 256-bit random credentials (M-12). The credential travels in the
URL **fragment** and is submitted in a request body, so it never reaches
server logs or `Referer` (M-12). Only its SHA-256 hash is stored (M-12).
Expiry (≤ 30 days), `max_uses` (≤ 100, default 1) and revocation are enforced
in a single atomic `UPDATE … WHERE` (M-13). Invitation roles are limited to
member and guest by a database `CHECK` (M-14). All failure causes return the
same `410 INVITATION_INVALID` (M-06). Preview and accept are rate-limited per
IP and user (M-28). Acceptance requires an authenticated session, and
creation, acceptance and revocation are audited with the invitation ID
(M-30). Guest invitations can grant only channels the inviter could add
members to. Residual risk R-3: a link is a bearer credential; whoever receives
it within its validity can join.

*Implemented in M2b* (evidence in parentheses):

- The credential is 32 bytes from `crypto.randomBytes`, base64url; only
  `SHA-256(bytes)` is stored, and a `CHECK` allows only 32-byte hashes
  (`invitations.int.test.ts`, `tenancy-schema.int.test.ts`). It appears in
  exactly one response, the create response; never in list, preview or
  accept responses, audit rows or error messages (`invitations-api.spec.ts`).
- The `/invite` page moves the fragment to `sessionStorage` and removes it
  from the address bar before first paint; no request URL during the join
  flow contains it (browser network log), the server log of the whole J2 run
  does not contain it, and a scan of every text, JSON and binary column finds
  it nowhere (`invitations-ui.spec.ts`). `sessionStorage` is cleared after
  joining, after an invalid response and on sign-out. Log redaction also
  covers any field named like `invitation` or `credential`.
- Unknown, malformed, expired, revoked, exhausted and deleted-workspace
  credentials give byte-identical `410` bodies apart from the request ID
  (`invitations-api.spec.ts`).
- Accept locks the workspace row and consumes a use with the single
  conditional `UPDATE`; twenty concurrent accepts of a five-use link make
  exactly five members (`invitations.int.test.ts`). Preview and accept are
  limited by the `invite` class per user and per IP (10 a minute).
- Guest invitations are refused until channels exist (M3), so the guest
  channel-grant control is not yet exercised.

### 5.4 WebSocket subscription to unauthorised channels

*Scenarios*: subscribing to a private channel's topic by ID; subscribing to a
workspace topic of another tenant; subscribing to a public channel as a guest;
sending `typing.start` to a conversation the user is not in; receiving
workspace-level events about a private channel.

*Controls*: every topic in every `subscribe` frame is authorized individually
with facts from PostgreSQL (M-19); the client supplies only an ID.
Conversation subscription requires a `conversation_members` row — public
channel preview does not grant it. Typing requires an existing subscription.
Private channels are never announced on the workspace topic. Results are
`NOT_FOUND` for anything outside the user's view (M-06). Subscriptions are
capped (M-29) and covered by cross-tenant tests (M-35).

*As implemented (M3b)*: the only thing taken from the client is the topic ID.
The decision is `@syncspace/authz`'s, over rows read in the same frame; a
refusal is `NOT_FOUND` whether the topic exists or not, and is logged as a
`subscription_denied` security event without the topic. After a
subscription is recorded the facts are read a second time, so a removal
committed during the subscribe cannot leave a subscription behind. A
`user:` topic other than the caller's own is refused. On a workspace topic a
guest receives the workspace itself and membership events about themselves
only. Typing arrives in M5 and is an unknown event until then. Tests:
`apps/realtime/test/gateway-subscriptions.int.test.ts` (ROADMAP M3
criterion 9 and the cross-tenant cases).

### 5.5 Access revocation on open sockets and open documents

*Scenario*: a removed member keeps a tab open and continues to receive
messages and document updates, or keeps typing into a document.

*Controls* (M-20): (1) **push** — every access-reducing commit publishes a
control event that all realtime instances apply immediately to subscriptions
and document connections; (2) **pull** — every connection is re-validated
against PostgreSQL every 60 s, covering lost control events; (3) **HTTP** —
authorization is read fresh on every request with no permission cache, so
REST access ends at commit; (4) **reconnect** — a new ticket requires a valid
session and each subscribe or document open is re-authorized; (5) updates
from a connection that is read-only or closed are discarded server-side, so
offline edits cannot be smuggled in after revocation. Targets: p95 ≤ 2 s,
worst case ≤ 60 s (NFR-013). Verified by E2E tests for journeys J3 and J4 and
by a test that drops the control event and asserts the sweep catches it.
Residual risk R-1: content already delivered to the browser before revocation
cannot be recalled.

*As implemented for the gateway (M3b)*: measured on the development machine
over 50 removals from a channel with the socket open, the time from the removal request to
`subscription.revoked` on the socket was p50 33 ms, p95 52 ms, maximum 58 ms
with the control event, across two gateway instances. With the control event
dropped, the sweep alone revoked all 50 within one interval (measured with
the interval shortened to 1 s for the test: maximum 1.4 s; in production the
interval, and so the bound, is 60 s). Session revocation is the same
mechanism: sign-out, session revocation and password change publish
`session.revoked`, and the sweep re-reads the session row. A sweep is at
most three statements per connection whatever it holds, so the safety net
does not become a load problem. After a Redis reconnect every connection is
re-validated at once. Tests:
`apps/realtime/test/gateway-revocation.int.test.ts`,
`apps/web/e2e/realtime.spec.ts`.

### 5.6 Session fixation and theft

*Fixation*: an attacker plants a session identifier in the victim's browser
before sign-in. *Control*: Better Auth issues a new random session credential
on every successful sign-in and never adopts a client-supplied one; there are
no pre-authentication sessions (M-09).

*Theft scenarios*: XSS reading the cookie; network interception; a stolen
device; a database or backup leak; a ticket captured from a log.

*Controls*: cookie flags `HttpOnly`, `Secure`, `SameSite=Lax`, host-only on
the app origin with the `__Secure-` prefix (M-08), HSTS (M-27). Sessions are
database-backed with no client-side session cache, so revocation is immediate
(M-10); users can list and revoke sessions; password change revokes all other
sessions (M-11). 7-day sliding expiry. Tickets are single-use, live 30 s, are
bound to a session and never appear in URLs (M-17). XSS controls M-21–M-24
protect the cookie's confidentiality indirectly and, more importantly, the
authenticated DOM. Residual risk R-2: `sessions.token` is stored as issued by
Better Auth (1.7.29 has no hashed-storage option for sessions). The cookie
carries the token with an HMAC signature made with the auth secret, and
Better Auth accepts only a correctly signed cookie, so a database or backup
leak alone does not let an attacker present a session; a leak of both the
database and the auth secret does, for up to 7 days. Verified by the E2E test
"a session token alone, without the cookie signature, is not accepted (R-2)".

### 5.7 CSRF

*Scenario*: a malicious site makes the victim's browser send a state-changing
request with the session cookie, or opens a WebSocket to the gateway.

*Controls* (M-13): `SameSite=Lax` cookies are not sent on cross-site `POST`,
`PATCH`, `PUT`, `DELETE` or subresource requests. Every state-changing request
must have an `Origin` equal to the app origin (`403 CSRF_REJECTED` otherwise);
Better Auth applies its own trusted-origin check to `/api/auth`. The API
accepts only `application/json`, which cross-site forms cannot send without a
CORS preflight, and no CORS headers are emitted for other origins. No `GET`
endpoint changes state. WebSocket: the upgrade's `Origin` must be allowlisted
(M-18), and because authentication uses a ticket obtained over the
CSRF-protected API rather than the cookie, a cross-site page cannot
authenticate a socket.

### 5.8 XSS through message and document content

*Scenarios*: a message containing `<script>` or an event-handler attribute; a
Markdown link with a `javascript:` URL; a display name or channel topic
containing markup; a forged Yjs update that inserts a node or attribute the
editor would render as active content; a snapshot preview rendering stored
content.

*Controls*: messages are stored as plain text and rendered by a
Markdown-subset parser that outputs React elements — no HTML string is ever
created and `dangerouslySetInnerHTML` is banned by lint (M-21). Links are
emitted only for `http`, `https` and `mailto` and carry
`rel="noopener noreferrer nofollow"` (M-23). All other user strings are
rendered as React text nodes. Documents: the Tiptap/ProseMirror schema is a
closed allowlist of nodes, marks and attributes; content outside it is dropped
on load, including in snapshot previews, and link attributes pass the same
protocol allowlist (M-22). A strict nonce-based Content-Security-Policy with
no `unsafe-inline` or `unsafe-eval` for scripts limits the impact of any miss
(M-24). A corpus of XSS payloads runs against the message renderer and the
editor in CI (M-37).

*As built (M3c)*: the parser is `apps/web/src/features/messaging/markdown.ts`
(text to a tree, linear time, nesting capped) and `markdown-view.ts` (tree
to React elements from a fixed list of fourteen element types). The lint
rule `syncspace/no-inner-html` fails the build on `dangerouslySetInnerHTML`,
`innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write` and the
other HTML-parsing entry points anywhere in `apps/web/src`, with two listed
exceptions (the nonce-carrying theme and invitation scripts, whose content
is constant). A URL becomes a link only if it parses as `http`, `https` or
`mailto`, has a host, carries no credentials, control, zero-width or
direction-override characters and is at most 2,048 characters. The corpus
(`apps/web/test/fixtures/xss-corpus.ts`, 140 hostile bodies) runs twice:
as a unit test on the rendered markup, and in a real browser
(`messaging-xss.spec.ts`), where each body is sent through the API,
delivered live and read again from history, and the test asserts that no
script ran, no element outside the list exists, the Content-Security-Policy
reported no violation and no request left for another origin. The same
test gives a user a display name and a channel a topic made of markup. It
found one defect, fixed with it: a NUL character in a request body reached
PostgreSQL and came back as a 500; request bodies and query strings
containing U+0000 are now refused with `400` before any query.

### 5.9 Rate limiting

*Scenarios*: password guessing; sign-up spam; invitation probing; message
flooding of a channel; ticket farming; socket and frame floods; scraping
history.

*Controls* (M-28): the per-class HTTP limits in [API.md](../api/API.md) §6
(sign-in limited per IP and per email; uniform error for unknown email and
wrong password), and the gateway limits in
[REALTIME_PROTOCOL.md](../api/REALTIME_PROTOCOL.md) §11 (upgrades per IP,
frames per connection, connections per user). Counters live in Redis with an
in-memory per-instance fallback, so a Redis outage does not disable limiting.
The gateway's per-connection limits (frames, invalid frames, subscriptions,
send buffer) are in the process's memory and need no store; its per-user
connection cap is counted per instance (R-9).
The client IP is taken from the proxy's forwarded header only when
`TRUST_PROXY=true`; the custom server in front of Next.js otherwise discards
client-sent forwarding headers and uses the socket address (Next.js alone
cannot tell the two apart), and an E2E test proves a spoofed
`X-Forwarded-For` does not change the key. Limit hits are logged as security events
(M-32). Product limits (M-29) bound resource creation.

### 5.10 Secrets

*Inventory* (AS-10): database URLs for `syncspace_app` and `syncspace_owner`;
Redis URL; Better Auth signing secret; the `web` ↔ `realtime` internal HMAC
key; from M10, email and OAuth provider credentials.

*Controls* (M-33): secrets are supplied only through environment variables
injected by the host's secret store and validated at start-up by
`@syncspace/config`; a process refuses to start with a missing or weak value.
Nothing secret is committed: `.env*` files are git-ignored except an
`.env.example` with obviously fake values, and CI runs a secret scanner and
a dependency audit on every push (M-38). Secrets are never logged (pino redaction, M-25; error messages are
scrubbed of driver query parameters and URL credentials, and anything that
libraries print with `console` directly passes the same scrubbing) and never sent to
the browser: only variables explicitly prefixed for public use are exposed to
client bundles, and none of those is secret. Each process receives only the
secrets it needs (`worker` and `realtime` do not get the auth signing secret).
Database roles are least-privilege. Rotation: the internal HMAC key and
database passwords support dual-key rotation; rotating the auth secret signs
all users out, which is acceptable. Passwords are hashed with scrypt by Better
Auth and never stored or logged in clear (M-08).

## 6. Mitigations mapped to requirements

| ID | Mitigation | Requirements | Delivered |
|---|---|---|---|
| M-01 | Single server-side policy module, deny by default, called on every request, subscribe and job | FR-019, FR-042 | M2, M3 |
| M-02 | Repository functions require `workspaceId`; lint rule against unscoped queries on tenant tables | FR-019 | M2 |
| M-03 | Composite foreign keys on `(workspace_id, id)` | FR-019 | M2–M4 |
| M-04 | Strict Zod schemas reject unknown properties; tenant and role fields never taken from bodies except where the endpoint is defined to set them | FR-019, FR-017 | M2 |
| M-05 | Durable writes only over authenticated REST; gateway accepts only control frames; all frames Zod-validated | FR-036, FR-042 | M3 |
| M-06 | Uniform `NOT_FOUND` for out-of-view resources; uniform `INVITATION_INVALID`; uniform sign-in failure | FR-016, FR-019 | M1, M2 |
| M-07 | Email addresses returned only to owners and admins; guests see a filtered member list | FR-019 | M2 |
| M-08 | Cookie flags HttpOnly, Secure, SameSite=Lax, `__Secure-` prefix, host-only; scrypt password hashing; password length 10–128 | FR-001, FR-002, NFR-015 | M1 |
| M-09 | New session credential on every sign-in; no pre-authentication sessions | FR-002, NFR-015 | M1 |
| M-10 | Database-backed sessions checked on every request; no cookie session cache | FR-002, FR-003, NFR-015 | M1 |
| M-11 | Session list and revoke; password change revokes other sessions; revocation closes sockets | FR-003, FR-004, FR-043 | M1, M3 |
| M-12 | Invitation credentials: 256-bit random, stored hashed, carried in the URL fragment, sent in bodies | FR-014, FR-016 | M2 |
| M-13 | Origin check on state-changing requests; JSON-only bodies; no state-changing GET; atomic invitation consumption | FR-016, NFR-015 | M1, M2 |
| M-14 | Role-change rules; invitation roles limited to member and guest by `CHECK` | FR-014, FR-017 | M2 |
| M-15 | Last-owner and last-manager invariants enforced in locking transactions | FR-017, FR-018, FR-055 | M2, M4 |
| M-16 | Organization role confers no workspace access; claim is explicit and audited | FR-021 | M2 |
| M-17 | Realtime tickets: single-use (`GETDEL`), 30 s, session-bound, audience- and document-bound, never in URLs | FR-042 | M3, M4 |
| M-18 | WebSocket `Origin` allowlist (exactly the web app's origin; a missing `Origin` is refused); cookie not used on the realtime origin | FR-042 | M3 |
| M-19 | Per-topic authorization on every subscribe from database facts | FR-042 | M3 |
| M-20 | Revocation: push control events + 60 s pull revalidation + read-only enforcement on documents | FR-003, FR-043, FR-056, NFR-013 | M3, M4 |
| M-21 | Messages rendered from plain text to React elements; `dangerouslySetInnerHTML` banned | FR-034 | M3 |
| M-22 | Closed ProseMirror schema for documents and snapshot previews | FR-052, FR-054 | M4 |
| M-23 | Link protocol allowlist and `rel` attributes | FR-034, FR-052 | M3, M4 |
| M-24 | Nonce-based Content-Security-Policy, `frame-ancestors 'none'`, `nosniff` | NFR-014 | M1 |
| M-25 | No content, credentials or tickets in logs (redaction + test); generic 500 errors | NFR-023 | M1, M3 |
| M-26 | No tenant data in persistent browser storage; client store cleared on sign-out and revocation | FR-043, FR-056 | M3, M4 |
| M-27 | TLS everywhere on the public edge; HSTS | NFR-015 | MR |
| M-28 | Rate limits per class and per connection with in-memory fallback | NFR-016 | M1–M3 |
| M-29 | Size and count limits (message, frame, body, document, subscriptions, connections, product limits) | NFR-022 | M2–M4 |
| M-30 | Append-only audit log of security-relevant actions; app role cannot update or delete it | FR-020 | M2 |
| M-31 | `Cache-Control: private, no-store` on all authenticated responses; no shared caching of tenant data | FR-019 | M1 |
| M-32 | Security event logging and metrics (denials, limit hits, ticket rejections, revocations) | NFR-019 | M2, M3, MR |
| M-33 | Secrets via environment and secret store; start-up validation; least-privilege database roles; data stores on a private network | NFR-014 | M1, MR |
| M-34 | Parameterized SQL only (Drizzle); raw SQL fragments forbidden outside reviewed migration files | NFR-014 | M1 |
| M-35 | Automated cross-tenant negative test for every endpoint and subscribe path | NFR-014 | M2–M5, MR |
| M-36 | Exhaustive table-driven test of the permission matrix | NFR-017 | M2 |
| M-37 | XSS payload corpus in CI against the message renderer and editor | NFR-014 | M3, M4 |
| M-38 | Dependency audit and secret scan in CI; pinned versions | NFR-014 | M1 |

## 7. Residual risks (accepted for the MVP)

| ID | Risk | Rationale and follow-up |
|---|---|---|
| R-1 | Content delivered before revocation stays on the former member's screen or in their memory | Inherent to any system that shows data. The client store is cleared on revocation to limit casual access. |
| R-2 | Session credentials are stored unhashed in `sessions.token`; a leak of the database together with the auth secret allows impersonation until expiry | Re-accepted in M1b with evidence: Better Auth 1.7.29 offers no hashed session storage (its only plain-or-hashed option is `verification.storeIdentifier`, `@better-auth/core/dist/types/init-options.d.mts`), and the cookie is HMAC-signed with `AUTH_SECRET`, so the database alone is not enough (E2E-tested). Mitigated further by restricted database access, encrypted backups and 7-day expiry. Re-check at every Better Auth upgrade. Owner: developer. |
| R-3 | Invitation links are bearer credentials | Accepted. Default of one use and 7 days (at most 100 uses and 30 days); revocation that keeps members who joined; every create, accept and revoke audited with the invitation ID; the link is shown once. Re-checked in M2b with the controls of §5.3 implemented. Email-bound invitations arrive with email delivery (M10). |
| R-4 | Without email verification, a user can sign up with an address they do not own, and sign-up reveals whether an address is registered | Accepted with rate limiting until M10. Membership still requires an invitation, so an unverified account gains nothing by itself. |
| R-5 | No per-edit attribution inside documents | Snapshots give recovery but not blame. Revisit with document history improvements after the MVP. |
| R-6 | Worst-case revocation delay of 60 s when a control event is lost | Bounded and measured (§5.5); the interval can be lowered at the cost of database load, which is three statements per connection per interval. |
| R-9 | The cap of 10 connections per user is enforced per gateway instance, so a user could hold 10 on each instance | Accepted for the MVP, which runs one instance. Instances share only Redis pub/sub (ADR 0011); a global count needs shared connection state, which arrives with presence (M5) and is re-checked then. The per-IP upgrade limit is shared across instances and still applies. |
| R-10 | The gateway's `/metrics` and health endpoints have no authentication | They are served on the private port only, which is never published; they carry counts and status words, no identifiers or content. Network isolation of that port is a deployment requirement (M-33), checked in MR. |
| R-7 | The operator can read all data in the database | Inherent without end-to-end encryption, which is out of scope. Operator access is audited by the hosting provider. |
| R-8 | No self-service password reset; a locked-out user depends on the operator | Operator procedure with identity check; removed in M10. |

## 8. Review triggers

This document is updated whenever: an endpoint, event or table is added; a
new external dependency or integration is introduced (each deferred feature
in M6–M10 adds a section before implementation — uploads and search in
particular); a cache for tenant data is proposed; or a security defect is
found. A full review is part of milestone MR.
