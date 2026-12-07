# SyncSpace — Project Status

_Last updated: 2026-12-07 (M1a in progress: Phase 0 corrections applied)_

## Current phase

**M1a — Phase 0 corrections, toolchain, scaffold, database, CI: in progress.**

M1 is delivered in two parts:

- **M1a**: documentation corrections from the Phase 0 review, toolchain
  spike, repository scaffold, local infrastructure, database baseline and
  roles, three process skeletons with health checks, CI pipeline.
- **M1b**: Better Auth (sign-up, sign-in, sessions), the cross-cutting HTTP
  layer (error envelope, Origin check, CSP, rate limiting), profile endpoints
  and the design system foundation.

## Completed phases

| Phase | Completed | Outcome |
|---|---|---|
| Phase 0 — Planning | 2026-12-07 | PRD, architecture, 14 ADRs, schema, REST API, realtime protocol, threat model, permission matrix and roadmap written and cross-checked |

## Milestone tracker

| Milestone | State | Notes |
|---|---|---|
| M1a Toolchain, scaffold, database, CI | In progress | |
| M1b Identity, HTTP layer, design system | Not started | Next after M1a |
| M2 Tenancy and authorization | Not started | |
| M3 Messaging and realtime delivery | Not started | |
| M4 Collaborative documents | Not started | |
| M5 Presence, typing and notifications | Not started | |
| MR MVP hardening and release | Not started | MVP cut follows; ends with tag `v0.1.0` |
| M6 – M10 | Not started | Post-MVP |

## Phase 0 review corrections (applied 2026-12-07)

| # | Correction | Files |
|---|---|---|
| 1 | M5 reduced to presence, typing and notifications; new milestone MR (MVP hardening and release) holds the release gate and maps all NFRs | ROADMAP, PRD §7–§8, ARCHITECTURE, THREAT_MODEL, ADR 0011, ADR 0014, README |
| 2 | M1 gains the design system foundation and production container image builds in CI | ROADMAP |
| 3 | `message_mentions`, `notifications.message_id`, `document_states` and `document_snapshots` use composite tenant foreign keys; `messages` gains `UNIQUE (workspace_id, id)` | SCHEMA, ADR 0013 |
| 4 | DM membership restore on `dm.create`; last member of a private channel cannot leave, and the channel is soft-deleted if that member leaves the workspace; new error `LAST_MEMBER` | SCHEMA §4.11–4.12, PERMISSIONS §4.2, API §1.3, §4.2, §4.3, §4.5, ROADMAP M3 |
| 5 | Two more items to verify (document size rejection, sweep cost) | this file, ROADMAP M3 |
| — | Health endpoints renamed to `/api/health/live` and `/api/health/ready` to match the M1a brief | API §4.10, ARCHITECTURE §11.4 |

## Decisions

All fourteen default architecture decisions were confirmed and recorded as
[ADR 0001–0014](adr/README.md). **None was overturned.**

Refinements made inside those decisions during Phase 0:

| # | Refinement | Where |
|---|---|---|
| 1 | Durable writes (send, edit, delete, mark read) go over REST; the WebSocket only delivers events and carries control frames | ADR 0007 |
| 2 | Edits and deletions also consume a conversation sequence number; each message has `sequence` and `updated_sequence`, so one "changed after N" query resyncs everything | ADR 0009 |
| 3 | Unread counts are exact counts (index-only scan, capped at 99+), not sequence subtraction | ADR 0009, SCHEMA §4.13 |
| 4 | Channels, DMs and group DMs share one `conversations` table | SCHEMA §4.11 |
| 5 | Tickets live in Redis (hash only, 30 s, `GETDEL`), sent in the first frame, bound to session and audience | ADR 0008 |
| 6 | Revocation on live connections = push control events + 60 s pull revalidation | REALTIME_PROTOCOL §9 |
| 7 | Organization owners have no implicit workspace access; they can explicitly claim workspace ownership (audited) | ADR 0005 |
| 8 | Workspace owners and admins cannot read private channels, DMs or restricted documents they are not part of | PERMISSIONS §2 |
| 9 | Admins change roles only between member and guest; invitations grant only member or guest | PERMISSIONS §5 |
| 10 | Document restore is a forward edit preceded by a `pre_restore` snapshot | ADR 0010 |
| 11 | Composite foreign keys on `(workspace_id, id)` enforce tenant integrity in the database | ADR 0013 |
| 12 | Invitation credential travels in the URL fragment and is stored only as a hash | API §4.4 |
| 13 | No shared caching of tenant data anywhere; all authenticated responses are `no-store` | ARCHITECTURE §10 |

Version findings (2026-12-07): the stack is on current stable releases; see
[ARCHITECTURE §15](architecture/ARCHITECTURE.md#15-dependency-versions) for
the table and flags F-1 to F-6.

## Assumptions in force

Product: PRD A-01 to A-09 (no email verification, no self-service password
reset, link-only invitations, mentions in messages only, private read state,
fixed group DM membership, plain-text Markdown messages, operator-performed
account deletion, English-only web UI).

Technical: ARCHITECTURE AR-1 (Hocuspocus shares the realtime HTTP server),
AR-2 (container deployment with long-lived WebSockets), AR-3 (two subdomains
of one registrable domain).

## Items to verify during implementation

Each has an owner (the developer) and a milestone; none blocks starting M1.

| Item | Why open | Milestone | Fallback |
|---|---|---|---|
| TypeScript 7.0 works with Next.js 16.5, Drizzle Kit 0.31 and Vitest 5 | New major compiler; cannot be proven without code | M1, first task | Pin TypeScript 6.0.3 |
| Better Auth route paths and core schema match API §3 and SCHEMA §4.1–4.4 | Written from the library's documented conventions, not from a running instance | M1 | Conform the docs to the pinned version |
| Better Auth can store session credentials hashed | Would close residual risk R-2 | M1 | Keep R-2 as accepted |
| pg-boss schema installation can run in the migration step with runtime migration off | Keeps "no DDL from app processes" | M1 | Grant the app role the `pgboss` schema only |
| Hocuspocus 4 attaches to a shared HTTP server; provider fetches a fresh ticket per reconnect | Library integration details | M4, first task | Second port in the same process |
| `@hocuspocus/extension-redis` works across two instances alongside `ioredis` 6 | Extension pins `ioredis` 5.6 | MR | Route `/collab` by document ID |
| An update that pushes a document over 5 MiB can actually be rejected | By the time the server sees the size, Yjs has already merged the update into the in-memory document; a CRDT update cannot simply be un-applied | M4 spike, before feature work | Stop persisting the document, switch it to read-only for everyone, raise an alert; the last stored state under the limit stays valid |
| The 60 s revalidation sweep uses batched queries per connection | A per-subscription query would cost up to 500 queries per connection per minute | M3 | Required design, not optional: one query for the session, one set-based query for all conversation subscriptions, one for workspace subscriptions. Record the measured cost for a connection with 500 subscriptions |

## Open defects

None. There is no code yet.

Known documentation limitations:

- Endpoint shapes for `/api/auth/*` are Better Auth's and are summarized,
  not specified field by field (see the verification item above).
- Deferred tables in SCHEMA §6 and milestones M6–M10 are sketches by design.

## Deferred features (post-MVP)

| Feature | Milestone |
|---|---|
| Threads, reactions | M6 |
| File uploads | M7 |
| Search | M8 |
| Projects and tasks | M9 |
| Email delivery (verification, password reset, invitation emails, digests) | M10 |
| OAuth providers | M10 |
| Notification preferences | M10 |
| Client error telemetry | M10 |
| Mentions in documents, document comments, export, per-edit attribution | Not scheduled |
| Self-service account deletion | Not scheduled |
| Drizzle 1.0 upgrade | When 1.0 has been stable for 30 days |

## Open questions for the product owner

None blocks M1 – M5.

| Question | Needed by | Default if unanswered |
|---|---|---|
| Hosting provider and region for staging and production | Start of MR | A single-region container host with managed PostgreSQL and Redis (AR-2) |
| Project licence (README currently says all rights reserved) | Before the repository is made public | Remain all rights reserved |
| Should workspace owners be able to read or export private content for compliance? The current design says no | Before M3 UI work on channel settings | Keep "no" |

## Next task

**M1, task 1 — toolchain spike and scaffolding.**

1. Create the pnpm workspace skeleton from ARCHITECTURE §6 with TypeScript
   strict.
2. Verify TypeScript 7.0.2 with Next.js 16.5.1, Drizzle Kit 0.31.11 and
   Vitest 5.1.2 on a trivial build, typecheck and test; record the result in
   this file and in ARCHITECTURE §15 (flag F-2). Fall back to 6.0.3 if needed.
3. Add Docker Compose (PostgreSQL 18, Redis), the `db` package with an empty
   migration, and the GitHub Actions pipeline skeleton.
4. Then continue with Better Auth integration per ROADMAP M1.

Read first: `CLAUDE.md`, ROADMAP M1, ARCHITECTURE §5–§6 and §13, ADR 0002,
0004, 0006 and 0014.
