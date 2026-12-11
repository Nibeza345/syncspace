# SyncSpace — Project Status

_Last updated: 2026-12-11 (M2 complete: M2a and M2b; M3 is next)_

## Current phase

**M2 — tenancy and authorization: complete.** M2a (tenancy, policy,
audit, workspace shell; CI green, run 48074915797) and M2b (invitations and
the join flow) are done; every ROADMAP M2 criterion has a named passing test.
Next: **M3 — messaging and realtime delivery**.

M1 was accepted on 2026-12-08 with CI run 48064787438 green on every job for
`157be3c`. The first run on `dfc2a2f` had failed one E2E test (a race in
the test's keyboard sequence, fixed in `157be3c`), and a lint failure had
reached `main` in `f3ca249` (fixed in `368e04a`); `pnpm verify` and a
CLAUDE.md rule now gate every push.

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
| M1a — Toolchain, scaffold, database, CI | 2026-12-07 | pnpm workspace with nine packages and three processes; TypeScript pinned to 6.0.3; baseline migration with owner and DML-only app roles; pg-boss schema installed by the migration step; health endpoints; Compose stack; three non-root container images; CI |
| M2 — Tenancy and authorization (M2a, M2b) | 2026-12-11 | Organizations, workspaces, members and roles; the policy matrix (218 cases); audited changes under row locks; invitation links with hashed credentials, the join flow for signed-in and signed-out visitors, and the first scheduled job (`invitations.purge`) |
| M1b — Identity, HTTP layer, design system | 2026-12-07 | Better Auth 1.7.29 behind a front door at `/api/auth`; `GET`/`PATCH /api/v1/me`; custom Node server owning client IP, request ID, nonce CSP and security headers; Origin check; Redis rate limiter with memory fallback; scrubbed logs; design tokens, light and dark themes, 19 core components, sign-up, sign-in, account settings and app shell screens |

## Milestone tracker

| Milestone | State | Notes |
|---|---|---|
| M1a Toolchain, scaffold, database, CI | Done | See "M1a results" below |
| M1b Identity, HTTP layer, design system | Done | See "M1b results"; CI green on `main` (run 48064787438) |
| M2a Follow-ups, tenancy, authorization, audit, workspace shell | Done | CI green on `main` (run 48074915797) |
| M2b Invitations and the join flow | Done | See "M2b results"; M2 complete |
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

## M1a results (2026-12-07)

| Topic | Result |
|---|---|
| TypeScript | **Pinned to 6.0.3.** Under 7.0.2 the spike's `next build`, `tsc`, `drizzle-kit generate` and `vitest run` passed, but `pnpm exec eslint .` failed with `Error: typescript-eslint does not support TS 7.0.` (typescript-eslint 8.74.0). Evidence in ARCHITECTURE §15.4 F-2 |
| Next.js | 16.5.0, not 16.5.1: pnpm's one-day release-age policy rejected 16.5.1 on its publish day (F-7) |
| pg-boss | Schema `pgboss` is installed by `pnpm db:migrate` as the owner; the worker runs as `syncspace_app` with `migrate: false` and `createSchema: false`, and enqueues and processes the heartbeat job. The fallback (granting the app role DDL on `pgboss`) was not needed |
| Database roles | `syncspace_app` is denied `CREATE TABLE`, `DROP TABLE`, `ALTER TABLE`, `TRUNCATE`, `CREATE SCHEMA`, temporary tables and DDL in `pgboss`; default privileges give it DML on tables created by later migrations. Proven by `packages/testing/test/database.int.test.ts` |
| Health | `web`: `/api/health/live`, `/api/health/ready`. `realtime`, `worker`: `/healthz`, `/readyz`. Status words only, `Cache-Control: no-store` |

Deviations from the Phase 0 documents, all recorded where they apply:

| Deviation | Reason | Recorded in |
|---|---|---|
| Test databases are migrated from empty, not cloned from a template | A template clone does not carry database-level privileges | ADR 0014, ARCHITECTURE §13 |
| The `server-only` guard is replaced by a tested lint rule | Same protection, no dependency | ARCHITECTURE §5.2 |
| Apps import infrastructure packages directly | Needed for start-up, health and shutdown | ARCHITECTURE §5.2 |
| One multi-target `Dockerfile`; `scripts/`; extra root config files | See ARCHITECTURE §6 | ARCHITECTURE §6 |
| The migration runner is a separate entry point, `@syncspace/db/migrate` | Keeps owner-only code out of the web bundle | `packages/db/package.json` |
| On Windows the processes also accept an IPC `{type:"shutdown"}` message | Windows has no SIGTERM delivery between processes; the tests use the IPC path on Windows and real SIGTERM on Linux (CI) | `packages/observability/src/lifecycle.ts` |

Known limits of M1a:

- Long-running pg-boss supervision and schedules under the DML-only role have
  only been exercised for minutes, not hours. If a maintenance step turns out
  to need DDL, apply the documented fallback. Re-check in M3 when real jobs
  exist.
- The `web` container exits with code 143 on SIGTERM (Next.js default) rather
  than draining; graceful shutdown for `web` is an MR item.
- No migration image or deploy step exists; deployment is out of scope until
  MR.
- `pnpm audit` reports one moderate, development-only advisory (F-8).

## Follow-ups from the M1a review (2026-12-07, start of M1b)

| # | Follow-up | Where |
|---|---|---|
| 1 | DM restore now re-creates the missing membership row of **every** keyed participant who is a current workspace member, not only the requester; restored rows start at the current head | SCHEMA §4.12, PERMISSIONS §4.2, API §4.5, ROADMAP M3 criterion 16 |
| 2 | The baseline migration's default privileges grant `syncspace_app` `UPDATE` and `DELETE` on **every** future table. The M2 migration that creates `audit_log` must revoke both from `syncspace_app`, and an integration test must prove `UPDATE` and `DELETE` fail while `INSERT` and `SELECT` work | ROADMAP M2 criterion 9, this file |
| 3 | The documentation consistency check is now `scripts/check-docs.mjs` (`pnpm check:docs`), run in CI. It also checks that `@syncspace/contracts` carries the same error codes as API §1.3, and no longer mistakes HTTP verbs for error codes | `scripts/check-docs.mjs`, CI |
| 4 | Next.js stays on 16.5.0: 16.5.1 is the only newer 16.5.x patch and is still inside pnpm's one-day release-age window. Its six commits (compare `v16.5.0...v16.5.1`) are documentation backports and packaging fixes; none is a security fix, and the GitHub advisory database lists no advisory affecting `next@16.5.0` | ARCHITECTURE §15 F-7 |
| 5 | Unused `ioredis` dev dependency removed from `packages/testing` | `packages/testing/package.json` |

## M1b results (2026-12-07)

| Topic | Result |
|---|---|
| Better Auth | 1.7.29, pinned (1.7.30 refused by the release-age policy). Mounted at `/api/auth` behind a front door that allows eight endpoints, validates bodies with the contracts, applies the Origin check and rate limits, and maps every error to the SyncSpace envelope. Database sessions, 7-day sliding expiry, UUIDv7 ids, plural snake_case tables from the SyncSpace Drizzle migration. API §3 and SCHEMA §4.1–§4.4 conformed; ADR 0004 implementation notes |
| R-2 | **Re-accepted with evidence**: 1.7.29 has no hashed session storage, but the cookie is HMAC-signed with `AUTH_SECRET`, so a database leak alone does not yield a usable session (E2E-tested). THREAT_MODEL §5.6 and §7 |
| Concurrent sign-up | 20 parallel sign-ups with case-differing emails create one user and 19 identical `409 CONFLICT` (E2E) |
| HTTP layer | Custom server `apps/web/server/main.ts`: client IP from `X-Forwarded-For` only with `TRUST_PROXY`, request ID, per-request CSP nonce, security headers, HSTS in production only, access log. Route wrappers: envelope, Origin check, 64 KiB bodies, `no-store`. ARCHITECTURE §4.1, §12 |
| Logging | Passwords, cookies, session tokens, the auth secret and emails never appear in logs, including thrown driver errors and library `console` output (E2E log capture against a healthy and a broken server) |
| Design system | Tokens defined once in `tokens.css`, Tailwind default palette removed, contrast tested for every pair in both themes; Radix UI (ADR 0015); self-hosted OFL fonts; showcase at `/showcase` outside production; six screenshots. DESIGN_SYSTEM.md |
| Screens | Landing, sign-up, sign-in, app shell with "You are not in a workspace yet", account settings (profile, password, sessions). Loading, error and success states; 360 px |

Deviations from the Phase 0 documents, all recorded where they apply:

| Deviation | Reason | Recorded in |
|---|---|---|
| A custom Node server runs in front of Next.js | Next.js cannot tell a client-sent `X-Forwarded-For` from a proxy's, and the nonce and headers belong at the edge | ARCHITECTURE §4.1, §12 |
| Own sliding-window rate limiter in `@syncspace/bus` instead of `rate-limiter-flexible` | Same algorithm in Redis and in the fallback, hashed keys, no dependency | API §6, ARCHITECTURE §15.2 |
| `/api/auth` errors use the SyncSpace envelope and only eight endpoints exist | One error format for clients; no unreviewed Better Auth endpoint is reachable | API §3, ADR 0004 |
| `session.revoked` publication and audit entries are not wired | The gateway (M3) and `audit_log` (M2) do not exist yet | API §3, ADR 0004 |
| Self-service permissions (`account.*`, `session.*`) added to `@syncspace/authz` in M1b | Every authorization decision goes through the policy module from the first endpoint | PERMISSIONS §4.4 |
| Public pages are rendered per request | Each response carries its own CSP nonce | ARCHITECTURE §10 |
| Pages carry Next.js's `private, no-cache, no-store, max-age=0, must-revalidate` | Next.js's own header for dynamic pages; it contains `private, no-store` | ARCHITECTURE §10 |
| Sign-ups are limited to four concurrent per process | Better Auth hashes inside a transaction; a burst would starve the connection pool | ADR 0004, `auth-routes.ts` |
| Dropdown menus are non-modal | Radix's modal menu triggers axe `aria-hidden-focus` | ADR 0015 |
| `radix-ui` 1.8.2, not 1.8.4 | Release-age policy | ADR 0015, ARCHITECTURE §15.2 |

Known limits of M1b:

- Server-rendered pages cannot set cookies, so a sliding-expiry renewal
  happens on the next API call from the page, not on the page load.
- The design screenshots are refreshed by hand (`pnpm --filter
  @syncspace/web screenshots`); CI does not compare them.
- `web` now installs the shared shutdown handlers in its custom server; the
  container's behaviour on SIGTERM has not been re-measured since M1a.

## M2a Part 1 — M1b review follow-ups (2026-12-08)

| # | Follow-up | Result | Where |
|---|---|---|---|
| 1 | No session credential in any response body | The front door removes every `token` property at any depth; sessions are named by `sessions.id`; `revoke-session` takes `{ sessionId }` and the server resolves the credential after the ownership check (unknown and foreign IDs give the same 404). `session-tokens.spec.ts` walks every successful auth response for `token` keys and live credential values | `auth-routes.ts`, contracts, account page, API §3 |
| 2 | Container smoke test in CI | The images job starts each image against migrated PostgreSQL and Redis and waits for readiness; the web image then passes sign-up, `GET /api/v1/me`, sign-out, header and Origin checks (`scripts/container-smoke.mjs`) | `.github/workflows/ci.yml`, ARCHITECTURE §13 |
| 3 | `drizzle-kit` out of the web production tree | **Excluded** with the scoped pnpm overrides `better-auth>drizzle-kit: "-"` and `better-auth>vitest: "-"` (both were optional peers that pnpm linked because the workspace has them). `pnpm why --prod` finds no `drizzle-kit`, `esbuild`, `vitest`, `vite` or `tsx` for `@syncspace/web`; CI fails if any appears in the web image | `pnpm-workspace.yaml`, ARCHITECTURE §15.4 F-8 |
| 4 | Type stripping recorded and enforced | ARCHITECTURE §15.5; `erasableSyntaxOnly` in `apps/web/tsconfig.json` plus an ESLint rule for `apps/web/server` (tested). One parameter property rewritten | `apps/web/tsconfig.json`, `eslint.config.mjs` |

## M2a Part 2 — tenancy and authorization (2026-12-08)

| Topic | Result |
|---|---|
| Database | Migration `0002_tenancy`: `org_role`, `workspace_role`, `organizations`, `organization_members`, `workspaces`, `workspace_members`, `audit_log` with the checks, partial unique slug indexes, the owner index and on-delete actions of SCHEMA §4.5–§4.8 and §4.20. Hand-written `REVOKE UPDATE, DELETE, TRUNCATE ON audit_log FROM syncspace_app`. `tenancy-schema.int.test.ts` asserts every constraint and the privileges (`42501`) |
| Policy | `@syncspace/authz`: `decide(permission, facts)` for PERMISSIONS §3, §4.1, §4.4 and §5; facts from PostgreSQL per decision, inside the locking transaction for changes. 27 permissions (5 self-service, 10 organization, 12 workspace); `matrix.test.ts` generates 216 cases and fails if code and table name different permissions. Lint rule `syncspace/no-role-comparison` outside the package |
| Services | `@syncspace/core` tenancy: every change locks the workspace or organization row, re-checks the policy and writes its audit entry in one transaction |
| API | API §4.1–§4.3 and the audit endpoints, plus slug availability; the endpoint catalogue `ENDPOINTS` drives the generated cross-tenant suite and a `check:docs` check |
| UI | Onboarding, workspace shell with switcher and drawer, members, workspace settings, audit log, organization settings; four new screenshots |

Deviations from the Phase 0 documents, all recorded where they apply:

| Deviation | Reason | Recorded in |
|---|---|---|
| `workspace_members.invitation_id` is not created yet | Its foreign key needs `invitations` (M2b) | SCHEMA §4.8 |
| No default channel on organization or workspace creation | Conversations arrive in M3 | API §4.2 |
| Removing an organization member who alone owns one of its workspaces is refused with `LAST_OWNER` | Removal would leave that workspace without an owner | API §4.2, PERMISSIONS §3 |
| `member.remove` on yourself is refused (`403`) | Leaving is `workspace.leave`, which has its own last-owner rule | PERMISSIONS §4.1 |
| A guest's member list holds only the guest | "People who share a conversation or document" is empty until M3/M4 | PERMISSIONS §4.1, API §4.3 |
| Responses carry `permissions` and member `actions` | The UI shows controls by policy without comparing roles (additive) | API §2 |
| New endpoint `GET /organizations/slug-availability` | Live slug feedback in onboarding | API §4.2 |
| Audit entries record no IP address | The brief allows no personal data beyond IDs; `ip` stays null | `packages/core/src/tenancy/audit.ts` |
| Document transfer and orphaned-channel handling on removal are not applied | Documents and channels arrive in M4 and M3 | API §4.2, §4.3 |
| Organization settings live at `/o/{organizationId}/settings` | ARCHITECTURE §6 names only workspace routes | ARCHITECTURE §6 |
| `matrix.test.ts` keeps its name and is added to the Vitest unit project explicitly | PERMISSIONS §7 names the file | `vitest.config.ts` |

Known limits of M2a:

- Members are added by seeding rows in tests; invitations arrive in M2b.
- No realtime events or connection revocation on removal (M3).
- The audit view names people from the current member list; IDs of former
  members are shown shortened.

## M2b results (2026-12-11)

| Topic | Result |
|---|---|
| Follow-ups | The audit log names actors and targets from `users` (former members keep their name; "Deleted user" after erasure); ARCHITECTURE §6 lists `/o/{organizationId}/settings` |
| Database | Migration `0003_invitations`: `invitations` and `invitation_channels` (SCHEMA §4.9–§4.10) and `workspace_members.invitation_id`; every constraint asserted in `tenancy-schema.int.test.ts` |
| Credentials | 32 CSPRNG bytes, base64url; only SHA-256 stored; shown once; never in a URL, log, audit row, error or other response; every invalid credential the same 410 |
| Endpoints | API §4.4: create, list, revoke (`admin`/`read`), preview and accept (`invite`, per user and per IP) |
| UI | "Invite people" dialog (link shown once, copy), Invitations tab with revoke, `/invite` page for signed-in and signed-out visitors; four new screenshots |
| Purge job | `invitations.purge`, daily 03:17 UTC through a pg-boss schedule registered by the worker |

**The accept transaction**, in order (`packages/core/src/tenancy/invitations.ts`):

1. `BEGIN`.
2. `SELECT` the usable invitation by `token_hash`, joined to its live
   workspace and organization (no row → `410`).
3. `SELECT … FROM workspaces WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`
   (no row → `410`). Concurrent accepts for one workspace queue here.
4. `SELECT role FROM workspace_members` for the caller (a row →
   `409 ALREADY_MEMBER`, no use consumed).
5. `SELECT count(*) FROM workspace_members` (500 or more →
   `409 LIMIT_REACHED`, no use consumed).
6. `UPDATE invitations SET use_count = use_count + 1 WHERE token_hash = $1 AND
   revoked_at IS NULL AND expires_at > now() AND use_count < max_uses
   RETURNING …` (no row → `410`).
7. `INSERT INTO organization_members … ON CONFLICT DO NOTHING` (role
   `member`).
8. `INSERT INTO workspace_members` with `invited_by` and `invitation_id`.
9. Two `INSERT INTO audit_log`: `invitation.accepted` and
   `workspace.member.joined`.
10. `COMMIT`. Any refusal raises and rolls back, so steps 4–6 never leave a
    consumed use behind.

**pg-boss under the DML-only role (the M1a item): settled.** As
`syncspace_app`, pg-boss 12.41.0 registers schedules, runs its maintenance
(`supervise()`) and processes queued jobs without errors
(`invitations-purge.int.test.ts`). One maintenance step does need more:
index rebuilds (`REINDEX INDEX CONCURRENTLY`, on by default) require index
ownership, so the application client sets `reindex: false`; rebuilding
bloated job indexes is an owner task (`getReindexCommands()`). Measured for
one test run, not for days; MR re-checks a long-running worker.

Deviations from the Phase 0 documents, all recorded where they apply:

| Deviation | Reason | Recorded in |
|---|---|---|
| `invitation_channels` has no foreign key to `conversations` yet | The table arrives in M3; the table exists and stays empty | SCHEMA §4.10 |
| Guest invitations are refused (`422`) and `channelIds` is not accepted | Guests need channels (M3) | API §4.4 |
| Joining does not add the default channel | Channels arrive in M3 | API §4.4 |
| Extra check `invitations_token_hash_length` (32 bytes) | Only a SHA-256 can be stored | SCHEMA §4.9 |
| ARCHITECTURE §4.3 named the job `invitations.prune` | Renamed to `invitations.purge`, as briefed and implemented | ARCHITECTURE §4.3 |
| Log redaction covers any field named like `invitation`, so `invitationId` is not logged | Matching is by substring; erring on the side of not logging | `packages/observability/src/redact.ts` |
| The Invitations "tab" is a second page with tab-styled links | Back button and links work per page | DESIGN_SYSTEM §7 |
| Workspace sidebar links do not prefetch | Each prefetch is a full dynamic render; under E2E load it multiplied server work several times | DESIGN_SYSTEM §6 |

## Decisions

All fourteen default architecture decisions were confirmed and recorded as
[ADR 0001–0014](adr/README.md). **None was overturned.** ADR 0015 (M1b)
adds Radix UI primitives, a choice ADR 0002 left open.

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
| pg-boss keeps working for days under the DML-only role | Settled for schedules, maintenance and processing in M2b (index rebuilds off); not yet observed over days | MR | Owner runs `getReindexCommands()` output; grant more only with evidence |
| The `audit_log` migration revokes `UPDATE` and `DELETE` from `syncspace_app` | Default privileges from the baseline grant both on every new table | M2 | None: required |
| `typescript-eslint` supports TypeScript 7 | Blocks the move from 6.0.3 | Check at each dependency update | Stay on 6.0.x |
| Hocuspocus 4 attaches to a shared HTTP server; provider fetches a fresh ticket per reconnect | Library integration details | M4, first task | Second port in the same process |
| `@hocuspocus/extension-redis` works across two instances alongside `ioredis` 6 | Extension pins `ioredis` 5.6 | MR | Route `/collab` by document ID |
| An update that pushes a document over 5 MiB can actually be rejected | By the time the server sees the size, Yjs has already merged the update into the in-memory document; a CRDT update cannot simply be un-applied | M4 spike, before feature work | Stop persisting the document, switch it to read-only for everyone, raise an alert; the last stored state under the limit stays valid |
| The 60 s revalidation sweep uses batched queries per connection | A per-subscription query would cost up to 500 queries per connection per minute | M3 | Required design, not optional: one query for the session, one set-based query for all conversation subscriptions, one for workspace subscriptions. Record the measured cost for a connection with 500 subscriptions |

## Open defects

None.

Known documentation limitations:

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

**M3 — messaging and realtime delivery**: channels and DMs
(`conversations`, `conversation_members`, `messages`, `message_mentions`),
the realtime gateway with tickets and the event envelope, the default
channel, guest invitations with channel grants (`invitation_channels` and its
`conversations` key), and the `session.revoked` and membership events
deferred from M1b and M2.

Read first: `CLAUDE.md`, ROADMAP M3, ADR 0007–0009, REALTIME_PROTOCOL,
SCHEMA §4.10–§4.15, API §4.5–§4.6 and §4.9, PERMISSIONS §4.2.

Before starting: `docker compose -f infra/docker/compose.yaml up -d --wait`
and `pnpm db:migrate`.
