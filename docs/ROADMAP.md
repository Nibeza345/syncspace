# SyncSpace — Roadmap

| | |
|---|---|
| Status | Planned; Phase 0, M1, M2 and M3 complete; M4 next |
| Version | 1.1 (2026-12-07) — M5 split into M5 and MR; M1 extended |
| Related | [PRD](product/PRD.md) · [Architecture](architecture/ARCHITECTURE.md) · [Project status](PROJECT_STATUS.md) |

## Overview

```mermaid
flowchart LR
    P0["Phase 0<br/>Planning"] --> M1["M1<br/>Foundation and identity"]
    M1 --> M2["M2<br/>Tenancy and authorization"]
    M2 --> M3["M3<br/>Messaging and realtime"]
    M3 --> M4["M4<br/>Collaborative documents"]
    M4 --> M5["M5<br/>Presence, typing, notifications"]
    M5 --> MR["MR<br/>MVP hardening and release"]
    MR --> CUT{{"MVP cut"}}
    CUT --> M6["M6<br/>Threads and reactions"]
    CUT --> M7["M7<br/>File uploads"]
    M7 --> M8["M8<br/>Search"]
    M6 --> M9["M9<br/>Projects and tasks"]
    CUT --> M10["M10<br/>Email, OAuth, preferences"]
```

| Milestone | Theme | Requirements |
|---|---|---|
| M1 | Foundation and identity | FR-001 – FR-005 |
| M2 | Tenancy and authorization | FR-010 – FR-021 |
| M3 | Messaging and realtime delivery | FR-030 – FR-043 and FR-062 (plus the socket half of FR-003 and the channel half of FR-012) |
| M4 | Collaborative documents | FR-050 – FR-057 |
| M5 | Presence, typing and notifications | FR-060, FR-061, FR-063, FR-064 |
| MR | MVP hardening and release | All NFRs (final verification); no new FRs |
| **— MVP cut —** | | |
| M6 | Threads and reactions | FR-100, FR-101 |
| M7 | File uploads | FR-110 |
| M8 | Search | FR-120 |
| M9 | Projects and tasks | FR-130 |
| M10 | Email delivery, OAuth, notification preferences | FR-140 – FR-142 |

Milestones are scope-boxed, not time-boxed: a milestone closes when every
acceptance criterion passes in CI on `main`. No dates are committed in
Phase 0; the product owner sets them after M1 gives a measured velocity.

Every milestone also carries these standing criteria (not repeated below):
quality gates in `CLAUDE.md` pass; new endpoints, events and tables are
reflected in the docs; `PROJECT_STATUS.md` is updated.

---

## M1 — Foundation and identity

**Scope**

M1 is delivered in two parts. **M1a**: toolchain, scaffold, local
infrastructure, database baseline, process skeletons, CI. **M1b**: identity
(Better Auth), the cross-cutting HTTP layer and the design system foundation.

- Repository scaffolding per ARCHITECTURE §6: pnpm workspace, TypeScript
  strict base config, ESLint with import-boundary rules, formatting.
- Packages: `contracts`, `config`, `observability`, `db`, `bus`, `jobs`,
  `testing` (skeletons with real wiring), and empty `authz` and `core`.
- Docker Compose with PostgreSQL 18 and Redis; migration tooling; database
  roles `syncspace_app` and `syncspace_owner`.
- `web` app shell with Tailwind; Better Auth mounted at `/api/auth`;
  sign-up, sign-in, sign-out, session list and revoke, change password,
  profile page (`GET`/`PATCH /api/v1/me`).
- Cross-cutting HTTP layer: error envelope, request IDs, Origin check,
  security headers and CSP, `no-store` policy, rate limiter with `auth-*`
  classes, structured logging with redaction.
- `realtime` and `worker` process skeletons with health endpoints.
- GitHub Actions pipeline with all stages of ADR 0014, including a Valkey
  variant of the integration job and a build of the production container
  images for `web`, `realtime` and `worker` (multi-stage, non-root).
- Design system foundation, documented in `docs/design/DESIGN_SYSTEM.md`:
  design tokens (colour, spacing, radius, shadow, motion), light and dark
  themes, a typography scale, a spacing scale, and the core accessible
  components the later milestones build on (button, text input, form field
  with label and error, dialog, menu, tooltip, toast, avatar, badge, skeleton,
  visually-hidden utility).
- Verification tasks: TypeScript 7 toolchain compatibility (flag F-2);
  pg-boss schema installation in the migration step (ADR 0012); whether
  Better Auth can store session credentials hashed (risk R-2).

**Exclusions**: organizations, workspaces, any messaging or document feature;
email verification and password reset (M10); deployment (MR); feature
screens beyond authentication and profile.

**Dependencies**: Phase 0 documents.

**Risks**

| Risk | Response |
|---|---|
| TypeScript 7 incompatibility in Next.js, Drizzle Kit or Vitest tooling | First task; fall back to TypeScript 6.0.3 |
| Better Auth route paths or schema differ from API.md §3 / SCHEMA §4.1–4.4 | Conform the docs to the pinned version in the same commit |
| CI time grows past 10 minutes early | Cache pnpm store and Playwright browsers; shard E2E |

**Acceptance criteria**

1. `pnpm install --frozen-lockfile && pnpm typecheck && pnpm lint && pnpm test && pnpm build` succeeds from a clean clone; CI is green on `main`.
2. E2E: a visitor signs up, is signed in, reloads and is still signed in, signs out, and cannot open `/api/v1/me` (401).
3. Sign-in with a wrong password and with an unknown email return the same status and message.
4. Six sign-in attempts from one IP within a minute: the sixth is `429` with `Retry-After`.
5. Revoking a session from a second browser context makes the first context's next request return 401.
6. Changing the password revokes all other sessions.
7. A `PATCH /api/v1/me` with a missing or foreign `Origin` returns `403 CSRF_REJECTED`.
8. Responses from `/api/v1/*` carry `Cache-Control: private, no-store`, `X-Request-Id` and the CSP header; an automated test asserts it.
9. A log-capture test proves that passwords and session credentials never appear in logs.
10. An import-boundary violation (an app importing another app; client code importing `@syncspace/db`) fails lint in a test fixture.
11. Migrations apply to an empty database and `syncspace_app` cannot run DDL (asserted by test).
12. CI builds the three production container images on every push; each image runs as a non-root user (asserted by inspecting the image configuration).
13. `docs/design/DESIGN_SYSTEM.md` exists and documents every token and core component; tokens are defined once and consumed through Tailwind theme variables, with no hard-coded colour values in components (lint or test asserted).
14. Light and dark themes both meet a 4.5:1 contrast ratio for body text and 3:1 for interactive component boundaries; the theme follows the system preference and a manual override persists across reloads.
15. Every core component is operable by keyboard, has a visible focus indicator and passes an automated axe check with zero serious violations in both themes.

---

## M2 — Tenancy and authorization

**Scope**

- Tables: `organizations`, `organization_members`, `workspaces`,
  `workspace_members`, `invitations`, `invitation_channels`, `audit_log`.
- `@syncspace/authz` with the organization and workspace matrices and the
  role-change rules; exhaustive matrix test.
- Endpoints of API §4.1–§4.4 (account bootstrap, organizations, workspaces
  and members, invitations) and the audit log endpoints.
- UI: onboarding (create organization), workspace switcher, members page,
  invitation management, invitation acceptance flow including sign-up
  hand-off, audit log view.
- Cross-tenant negative test generator driven by the contract list.

**Exclusions**: channels and messages. Because guests only have access
through channels, **guest invitations and the default channel are enabled in
M3**; in M2 the invitation endpoints accept the role `member` only and the
`invitation_channels` table exists but is unused. Also excluded: realtime
events for membership changes (M3); document transfer on removal (M4).

**Dependencies**: M1.

**Risks**

| Risk | Response |
|---|---|
| Policy module grows conditionals outside the table | Matrix test must enumerate every permission; review rule: no role comparison outside `authz` (lint) |
| Last-owner races | Dedicated concurrency tests; lock the workspace row |
| Invitation flow loses the credential across sign-up | E2E for both new and existing accounts |

**Acceptance criteria**

1. Journey J2 passes as a two-user E2E test (without the realtime presence step, which is asserted in M5).
2. The matrix test covers 100 % of permissions in PERMISSIONS §3, §4.1 and §5, for every role.
3. For every M2 endpoint, a user from another workspace receives `404` (generated tests).
4. An admin cannot: change their own role, promote anyone to admin or owner, change or remove an owner or another admin (each asserted, each `403`).
5. Twenty concurrent accepts of an invitation with `maxUses: 5` produce exactly five memberships.
6. Expired, revoked, exhausted and random invitation credentials all return the identical `410 INVITATION_INVALID` body.
7. Two concurrent requests that would each remove one of two owners leave exactly one owner; one request gets `409 LAST_OWNER`.
8. The invitation credential is absent from the database (only its hash is stored) and from logs.
9. Role change, removal, invitation create/accept/revoke and workspace claim each produce an `audit_log` row; `syncspace_app` cannot `UPDATE` or `DELETE` audit rows. The baseline migration's default privileges grant `syncspace_app` `SELECT, INSERT, UPDATE, DELETE` on every future table in `public`, so the migration that creates `audit_log` must explicitly `REVOKE UPDATE, DELETE ON audit_log FROM syncspace_app` (and `TRUNCATE`, which is not granted but is revoked for clarity); an integration test connects as `syncspace_app` and asserts that `UPDATE` and `DELETE` on `audit_log` fail with SQLSTATE `42501` while `INSERT` and `SELECT` succeed.
10. An organization owner who has not joined a workspace gets `404` for its resources until they claim it.

---

## M3 — Messaging and realtime delivery

**Scope**

- Tables: `conversations`, `conversation_members`, `messages`,
  `message_mentions` (mentions are parsed and stored; notifications come in
  M5).
- Endpoints of API §4.5, §4.6 and §4.9 (`gateway` audience).
- The default channel on workspace creation; guest invitations with channel
  grants (completing FR-014).
- `realtime` gateway per REALTIME_PROTOCOL §1–§11 and §13–§15: tickets,
  handshake, envelope, subscribe with per-topic authorization, conversation,
  workspace and user topic events (except presence, typing and notification
  events), heartbeat, limits, close codes, drain.
- Revocation on live gateway connections: control events and the 60 s sweep,
  including session revocation.
- `realtime.republish` job.
- Client: realtime connection manager (ticket, reconnect with backoff, gap
  detection, resync), optimistic send with idempotent retry, message list
  with history pagination, Markdown-subset renderer, edit and delete, unread
  badges and read tracking, channel browser, channel creation and settings,
  DM creation, and mention autocomplete in the composer (FR-062, moved here
  from M5: M3 already parses and stores mentions, and without the
  autocomplete nobody could write one).

**Exclusions**: presence, typing, notifications UI (M5); threads, reactions,
attachments, search; the `/collab` endpoint (M4).

**Dependencies**: M2.

**Risks**

| Risk | Response |
|---|---|
| Subtle ordering or duplication bugs under reconnect | Chaos E2E tests that drop frames and kill the gateway mid-stream; property test of the client reducer |
| Lost Redis publish leaves clients stale | Republish job; resync on focus and reconnect; test with publish failure injected |
| Gateway memory per connection too high for NFR-006 | Early load probe with 2,000 idle connections in this milestone |
| Markdown renderer XSS | Payload corpus in CI from the first commit of the renderer |

**Acceptance criteria**

1. Journey J1 passes end to end.
2. Two users in a channel: a message sent by one appears for the other without reload, in the same order for both, for 200 interleaved messages sent concurrently from both sides.
3. 100 parallel sends to one conversation yield 100 distinct, strictly increasing sequences with no gap in the conversation counter.
4. Resending a `POST` with the same `clientMessageId` returns `200` with the original message; exactly one row exists.
5. A client taken offline while 30 messages are sent, 3 edited and 2 deleted shows exactly the correct final state within 5 s of reconnecting, using the sync endpoint (asserted by network log).
6. With the Redis publish artificially failed for one message, recipients still receive it (republish job) and no duplicate is rendered.
7. A sync request more than 2,000 changes behind returns `409 SYNC_RESET_REQUIRED` and the client recovers by reloading.
8. Unread counts: exact for 0, 1 and 150 unread (shown as "99+"); marking read in one tab clears the badge in a second tab within 1 s.
9. Subscribe negatives: a private channel the user is not in, a conversation in another workspace and a public channel as a guest non-member each return `NOT_FOUND` and deliver no events.
10. A ticket cannot be used twice; a ticket older than 30 s is rejected; a connection without `hello` is closed after 5 s (`4002`).
11. Removing a user from a channel stops event delivery to their open socket within 2 s (p95 over 50 runs); with the control event suppressed, delivery stops within 60 s.
12. Revoking a session closes its sockets with `4003`.
13. Authors can edit and delete their own messages; an admin can delete another member's message in a channel but not edit it; nobody can delete another person's message in a DM.
14. The XSS corpus renders inert in the message list.
15. A gateway instance holds 2,000 idle authenticated connections under 1.5 GB RSS.
16. A user who was removed from the workspace and later rejoins gets an earlier DM back when any participant creates it again: the existing conversation is returned, the membership row of every participant who is a current workspace member is restored, and nothing earlier counts as unread for a restored participant (tested with the returning user as requester and as the other participant, including a returning guest).
17. The last member of a private channel gets `409 LAST_MEMBER` on leave; removing that member from the workspace soft-deletes the channel and writes an audit entry.
18. The 60 s revalidation sweep issues a bounded number of queries per connection regardless of subscription count; its measured cost for a connection with 500 subscriptions is recorded.

---

## M4 — Collaborative documents

**Scope**

- Tables: `documents`, `document_members`, `document_states`,
  `document_snapshots`.
- Endpoints of API §4.7 and the `collab` ticket audience.
- Hocuspocus server at `/collab` per REALTIME_PROTOCOL §12: ticket
  authentication, policy-based read/edit, PostgreSQL persistence with
  debounce, awareness identity, size limit, revocation on open documents.
- Internal `flush` and `restore` endpoints on the realtime private port.
- Worker jobs `documents.snapshot` and `snapshots.prune`.
- Document transfer on member removal and on leave.
- Client: document list, Tiptap editor with the MVP formatting set and
  collaboration cursors, sharing dialog, version history with preview and
  restore, offline indicator.
- Verification tasks first: Hocuspocus on the shared HTTP server (AR-1);
  fresh ticket on each provider reconnect.

**Exclusions**: mentions in documents, comments, images and embeds, export,
public sharing links, per-edit attribution.

**Dependencies**: M2 (permissions), M3 (ticket infrastructure, control-event
channel, realtime process).

**Risks**

| Risk | Response |
|---|---|
| Hocuspocus 4 integration differs from assumptions | Spike first; fallback of a second port documented |
| Restore semantics confuse concurrent editors | Restore is a forward edit preceded by a `pre_restore` snapshot; E2E with a second editor typing during restore |
| Yjs state growth | Size metric and 5 MiB cap; alert on large states |
| Edits lost on crash between debounced stores | Kill-test: crash the process mid-edit and assert convergence after client reconnect |

**Acceptance criteria**

1. Journey J3 passes as a three-user E2E test (two editors, one guest viewer).
2. Two editors typing simultaneously in the same paragraph converge to identical content (compared after quiescence) in 20 consecutive runs.
3. Edits made by a client while offline for 30 s merge on reconnect without loss on either side.
4. After the last editor closes the document, reopening it shows all content; killing `realtime` mid-edit loses nothing once the client reconnects.
5. A viewer's forged update (sent by a modified client) does not change the document for others or in the database.
6. Opening a document with a ticket issued for a different document fails.
7. Downgrading an editor to viewer makes their open editor read-only within 2 s (p95); removing the grant closes it; with the control event suppressed both happen within 60 s.
8. Journey J4 passes: a removed member's document tab and channel tab lose access within 2 s, and documents they solely managed are now managed by the remover.
9. An automatic snapshot appears within 15 minutes of an edit and not more than one per 10 minutes; a manual snapshot can be created, previewed and restored; restore creates a `pre_restore` snapshot.
10. A user with view access gets `403` on snapshot endpoints; a non-member gets `404` on every document endpoint.
11. Removing the last manager is rejected with `409 LAST_MANAGER`.
12. A document state above 5 MiB is rejected with a visible error and the stored state stays valid.
13. The XSS corpus inserted through forged Yjs updates renders inert in the editor and in snapshot preview.

---

## M5 — Presence, typing and notifications

**Scope**

- Presence (Redis model, `presence.set`, `presence.snapshot`,
  `presence.changed`, sweeper) and typing indicators.
- Table `notifications`; `mentions.fanout` job; endpoints of API §4.8;
  `notification.*` and `read.updated` interplay; notification list and
  badge. (Mention autocomplete, FR-062, was delivered with the M3 composer.)
- Multi-tab consistency pass (FR-064).

**Exclusions**: notification preferences, email or push notifications,
mentions in documents, `@channel`-style group mentions; load testing,
failure drills and deployment (MR).

**Dependencies**: M3 (messaging, gateway).

**Risks**

| Risk | Response |
|---|---|
| Presence storms in large workspaces | Coalesce changes per user (1 s), cap workspace size at 500 |
| Notification fan-out duplicates under job retry | Unique `(user_id, message_id, kind)`; retry test |
| Multi-tab races between read state and notification state | Server is the single coordinator; monotonic read positions; multi-context E2E |

**Acceptance criteria**

1. A user's status turns online for others within 2 s of connecting, away after 5 minutes idle, and offline within 60 s of closing their last tab; closing one of two tabs changes nothing.
2. Killing a gateway instance turns its users offline for others within 75 s (TTL plus sweep) unless they reconnect elsewhere first.
3. A typing indicator appears for other members within 1 s and clears within 6 s after typing stops.
4. Mentioning a member creates exactly one notification, delivered in real time to all their tabs; the job retried three times still yields one row.
5. Mentioning someone who cannot read the conversation notifies nobody.
6. Reading the conversation marks its mention notifications read in every tab.
7. A guest sees presence only for people who share a conversation or document with them.

---

## MR — MVP hardening and release

**Scope**

- Load tests for NFR-001 to NFR-006; two-instance test for NFR-007.
- Failure drills: Redis loss, gateway restart, database restart.
- Backup and restore drill.
- Accessibility audit and fixes.
- Monitoring and alerting live: the dashboards and alerts of ARCHITECTURE
  §11.5 running against the deployed environment.
- Multi-instance collaboration validation (extension-redis, flag F-4).
- Production deployment configuration (TLS, HSTS, secrets, database roles)
  and deployment to staging and production by a documented, repeatable
  procedure.
- Final security review: threat model walk-through, every mitigation linked
  to a test or configuration, dependency audit, secret scan.
- README with screenshots and rendered architecture diagrams.
- Demo seed script and a written demo walkthrough.
- Final repository review: dead code, stale docs, licence, consistency of
  docs with code.
- Release tag `v0.1.0`.

**Exclusions**: new features; anything from M6–M10.

**Dependencies**: M1 – M5 complete.

**Risks**

| Risk | Response |
|---|---|
| Load tests reveal a missed target | Targets are release criteria, not aspirations; fixing them is the purpose of this milestone |
| Multi-instance collaboration unreliable | Fallback routing by document ID (ARCHITECTURE §9); the MVP may ship with one collaboration instance |
| Hosting choice delays the release | Decision needed from the product owner at the start of MR (see PROJECT_STATUS open questions) |
| Hardening turns into open-ended polishing | Scope is the list above; anything else is logged for post-MVP |

**Acceptance criteria**

1. All four journeys J1–J4 pass in CI against a two-`web`, two-`realtime` deployment.
2. Every NFR in PRD §7 has a recorded measurement meeting its target, stored under `docs/reports/` with the method used.
3. Redis is stopped for 60 s under load: no acknowledged message is lost, clients converge after it returns, and rate limiting stayed active.
4. A database backup is restored into a clean environment and the application runs against it; the drill and its timings are recorded.
5. Zero serious axe violations on the workspace shell, conversation view, document editor and settings; all flows operable by keyboard.
6. `pnpm audit` shows no high or critical finding; the secret scan is clean; the final security review is recorded and every mitigation M-01 to M-38 is linked to a test or configuration.
7. Staging and production are deployed from `main` by a documented, repeatable procedure that a second person could follow from the repository alone.
8. Monitoring is live in production: the dashboards exist and each of the four alerts has been triggered once deliberately and observed.
9. The README shows screenshots of messaging and document editing and rendered architecture diagrams, and its quick-start works from a clean clone.
10. A demo seed script creates a demo organization, workspace, users, channels, messages and a document in one command, and `docs/DEMO.md` walks through journeys J1–J4 with it.
11. The final repository review is recorded in PROJECT_STATUS with no open item of severity high.
12. The commit that satisfies criteria 1–11 is tagged `v0.1.0` and CI is green on it.

---

## MVP cut

Everything above (M1 – M5 and MR) is the MVP. Everything below is post-MVP: scope is
indicative and each milestone begins with a short design step that updates
the PRD, schema, API, protocol, permissions and threat model before code.

---

## M6 — Threads and reactions

**Scope**: reply threads on a root message with their own read state and
notifications to participants; emoji reactions with realtime updates
(FR-100, FR-101). Schema per SCHEMA §6.

**Exclusions**: nested threads (replies to replies); custom emoji.

**Dependencies**: M3, M5.

**Risks**: unread semantics become two-level (conversation and thread);
reaction bursts create event storms — coalesce per message.

**Acceptance criteria**

1. A reply appears in the thread for all viewers in real time and does not appear in the main timeline; the root shows a live reply count.
2. Thread participants get an unread indicator; reading the thread clears it across tabs.
3. Adding and removing a reaction is reflected for all members within 1 s; a user cannot add the same emoji twice (unique constraint).
4. A client offline during thread replies and reaction changes converges through the existing sync endpoint.
5. Cross-tenant and non-member negatives exist for every new endpoint.

## M7 — File uploads

**Scope**: object storage integration; direct-to-storage uploads with
short-lived signed URLs; attachments on messages; images in documents;
avatars (FR-110). Content-type allowlist, size limits, malware scanning hook,
download through authorized, expiring URLs.

**Exclusions**: previews for office formats; video transcoding.

**Dependencies**: M3, M4. Introduces the first external runtime dependency
(object storage) — requires a new ADR.

**Risks**: stored XSS through served files (serve from a separate origin with
`Content-Disposition`); orphaned objects; storage cost; access revocation for
already issued URLs (short expiry).

**Acceptance criteria**

1. A member attaches a file up to the size limit to a message; other members can download it; a non-member cannot (403/404 and no usable URL).
2. A download URL stops working within its expiry (≤ 5 minutes) and after the user loses access a new one cannot be obtained.
3. Disallowed types and oversize files are rejected before upload completes.
4. An HTML or SVG upload is never rendered inline from the app origin.
5. Deleting a message or purging a conversation removes its objects within 24 hours.

## M8 — Search

**Scope**: permission-aware full-text search over messages and document text
using PostgreSQL full-text search (FR-120); filters by conversation, author,
date.

**Exclusions**: semantic search; search inside attachments.

**Dependencies**: M3, M4; M7 only for attachment-name search.

**Risks**: leaking existence of content through result counts or snippets;
index size and write cost on `messages`; document text extraction lag.

**Acceptance criteria**

1. Results contain only messages and documents the searcher can read at query time; verified with a private channel, a DM, a restricted document and a second tenant.
2. A user removed from a channel no longer finds its messages on the next query.
3. Query p95 ≤ 300 ms on a workspace with one million messages.
4. A new message is searchable within 5 s; an edited or deleted one is updated or gone within 5 s.
5. Snippets are rendered as text; the XSS corpus stays inert.

## M9 — Projects and tasks

**Scope**: projects containing tasks with status, assignees, due dates and
ordering; create a task from a message or a document selection; task
activity delivered in real time; "my tasks" view (FR-130).

**Exclusions**: Gantt and time tracking; recurring tasks; automation rules.

**Dependencies**: M3, M4, M5 (notifications for assignments); M6 helpful for
task discussion.

**Risks**: scope creep — this is a product in itself; permission model for
projects must reuse workspace roles rather than add a third system.

**Acceptance criteria**

1. A member creates a project and tasks; assignment notifies the assignee in app.
2. Two users reordering tasks concurrently converge to the same order.
3. A task created from a message links back to it; the link respects conversation access.
4. Guests see only projects they were added to.
5. Permission matrix and cross-tenant tests are extended to every new permission and endpoint.

## M10 — Email delivery, OAuth providers and notification preferences

**Scope**: transactional email through a provider with an outbox table;
email verification; self-service password reset; invitation by email bound
to the address; unread digests; Google and GitHub sign-in with account
linking; per-conversation mute and do-not-disturb (FR-140 – FR-142). Client
error telemetry endpoint. Closes residual risks R-3, R-4 and R-8.

**Exclusions**: SAML/OIDC single sign-on; SMS; mobile push.

**Dependencies**: M5. Introduces external dependencies (email provider,
OAuth providers) — requires new ADRs and a threat-model update (account
linking, reset-link abuse, email spoofing).

**Risks**: account takeover through OAuth account linking on unverified
email; deliverability; reset-link leakage.

**Acceptance criteria**

1. A new account must verify its email before joining a workspace; verification and reset links are single-use and expire.
2. Password reset revokes all sessions and closes open sockets.
3. OAuth sign-in links to an existing account only when the provider asserts a verified matching email.
4. An email-bound invitation cannot be accepted by a different address.
5. Muting a conversation suppresses its notifications and digest entries; do-not-disturb hours are honoured in the user's time zone.
6. Emails are sent exactly once per event under worker retry (outbox idempotency).
