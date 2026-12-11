# SyncSpace — Architecture

| | |
|---|---|
| Status | Approved design for MVP (M1–M5, MR) |
| Version | 1.7 (2026-12-11) — M3c: the messaging client (§7.5), database admission in `web` (§9.1). 1.6 — M3a: lock order (§8.1), messaging back end, events after commit, `realtime.republish` |
| Related | [PRD](../product/PRD.md) · [ADR index](../adr/README.md) · [Schema](../database/SCHEMA.md) · [API](../api/API.md) · [Realtime protocol](../api/REALTIME_PROTOCOL.md) · [Threat model](../security/THREAT_MODEL.md) |

## 1. Summary

SyncSpace is a **modular monolith**: one pnpm workspace repository, one
PostgreSQL database, three deployable processes that share domain packages.

| Process | Runtime | Role in one line |
|---|---|---|
| `web` | Next.js 16 (App Router) on Node.js 24 | UI, REST API `/api/v1`, authentication, the only writer of messaging and tenancy data |
| `realtime` | Node.js 24, `ws` + Hocuspocus | Delivers events over WebSocket; hosts collaborative document sessions |
| `worker` | Node.js 24, pg-boss | Background jobs: mention fan-out, snapshots, republish, cleanup |

PostgreSQL holds all durable state. Redis holds only state that may be lost at
any time.

## 2. System context

```mermaid
flowchart LR
    owner["Organization owner / workspace admin"]
    member["Member"]
    guest["Guest"]
    operator["Operator (developer)"]

    subgraph syncspace["SyncSpace"]
        app["SyncSpace platform<br/>web · realtime · worker"]
    end

    owner -->|"HTTPS, WSS (browser)"| app
    member -->|"HTTPS, WSS (browser)"| app
    guest -->|"HTTPS, WSS (browser)"| app
    operator -->|"deploys, observes"| app
    app -->|"OTLP traces, metrics, logs"| obs["Observability backend<br/>(OpenTelemetry-compatible)"]
    app -. "post-MVP (M10)" .-> email["Email provider"]
    app -. "post-MVP (M10)" .-> oauth["OAuth providers"]
    app -. "post-MVP (M7)" .-> objstore["Object storage"]
```

The MVP has no external runtime dependency other than its own PostgreSQL,
Redis and an observability backend.

## 3. Containers

```mermaid
flowchart TB
    browser["Browser<br/>React 19 SPA shell + Tiptap editor"]

    subgraph edge["Reverse proxy / load balancer (TLS)"]
        lb["Routes app origin to web<br/>and realtime origin to realtime"]
    end

    subgraph procs["Application processes (stateless)"]
        web["web<br/>Next.js 16<br/>pages, /api/v1, /api/auth"]
        rt["realtime<br/>/ws gateway (ws)<br/>/collab (Hocuspocus)<br/>private port: /internal, /metrics"]
        worker["worker<br/>pg-boss consumers and schedules"]
    end

    pg[("PostgreSQL 18<br/>public schema + pgboss schema")]
    redis[("Redis<br/>tickets, presence, pub/sub, rate limits")]

    browser -->|"HTTPS: pages, REST"| lb
    browser -->|"WSS: /ws, /collab"| lb
    lb --> web
    lb --> rt
    web -->|"SQL (Drizzle, pg)"| pg
    rt -->|"SQL: authz reads, document state"| pg
    worker -->|"SQL + pg-boss"| pg
    web -->|"publish events, tickets, rate limits"| redis
    rt -->|"subscribe events, redeem tickets, presence"| redis
    worker -->|"publish events"| redis
    web -->|"HTTP (private network): flush, restore"| rt
```

## 4. Process responsibilities

### 4.1 `web`

- Serves the UI: static marketing and auth pages, and the dynamic workspace
  application.
- Runs as a small Node HTTP server (`apps/web/server/main.ts`) in front of
  Next.js. It owns the edge concerns that Next.js cannot do reliably on its
  own: the client IP (Next.js fills `X-Forwarded-For` from the socket only
  when the header is absent, so a spoofed value cannot be told apart), the
  request ID, the per-request CSP nonce, the security headers and the access
  log. Client-supplied internal headers are removed before Next.js sees the
  request.
- Hosts Better Auth at `/api/auth/*` (sign-up, sign-in, sessions) behind a
  front door that allows only the documented endpoints (API.md §3).
- Hosts every REST endpoint under `/api/v1` as Next.js route handlers. Each
  handler is thin: parse with the Zod contract → `requireSession` → call a
  `@syncspace/core` service (which calls `@syncspace/authz`) → map to the
  response contract.
- Is the **only writer** of tenancy, conversation, message, notification-read
  and document-metadata data.
- Issues realtime connection tickets.
- Publishes domain events and access-control events to Redis after commit.
- Enforces HTTP rate limits, CSRF origin checks and security headers.
- Admits `/api/v1` handlers to the database through a bounded in-process
  queue, so a burst waits briefly or is answered `503` with `Retry-After`
  and never `500` (§9.1).

It does not hold WebSocket connections and does not run background work.

### 4.2 `realtime`

- **Gateway (`/ws`)**: authenticates connections by ticket, authorizes every
  subscription through `@syncspace/authz`, relays events from Redis to
  subscribed sockets, handles typing and presence (M5), enforces revocation on
  live connections, heartbeats and limits. It only reads PostgreSQL. It
  listens on two ports: the public one (`REALTIME_PUBLIC_PORT`, default 4000)
  serves nothing but the `/ws` upgrade; the private one (`REALTIME_PORT`,
  default 4001) serves `/healthz`, `/readyz` and `/metrics` and is never
  exposed to the internet.
- **Collaboration (`/collab`)**: a Hocuspocus server. Authenticates by ticket,
  authorizes per document, loads and stores Yjs state in `document_states`,
  relays awareness, enforces read-only connections and revocation.
- **Private port**: `/internal/documents/{id}/flush` and `/restore` for `web`,
  `/healthz`, `/readyz`, `/metrics`.
- Reads PostgreSQL for authorization facts and document state. Writes only
  `document_states`, `documents.updated_at` and `pre_restore` rows in
  `document_snapshots`.

Both endpoints run in one process and share one HTTP server, dispatching the
upgrade by path. **Assumption AR-1**: Hocuspocus 4 can attach to an existing
Node HTTP server's upgrade handling. This is verified in the first task of M4;
the fallback is a second listening port in the same process, which changes
only the proxy routing.

### 4.3 `worker`

Consumes pg-boss queues and schedules. Jobs are idempotent and carry only IDs.

| Job | Trigger | Does |
|---|---|---|
| `mentions.fanout` | Enqueued in the message transaction | For each row in `message_mentions`: re-check `conversation.read`, insert `notifications` (idempotent), publish `notification.created` |
| `realtime.republish` | Enqueued when a post-commit Redis publish fails | Re-publishes the event from current database state, with retry and backoff |
| `documents.snapshot` | Every 5 minutes | For rows in `document_states` with `snapshot_pending` and no snapshot in the last 10 minutes: copy state into `document_snapshots` (`auto`) |
| `snapshots.prune` | Daily | Applies snapshot retention |
| `purge.soft_deleted` | Daily | Hard-deletes organizations, workspaces, conversations and documents soft-deleted more than 30 days ago |
| `sessions.cleanup` | Daily | Deletes expired `sessions` and `verifications` |
| `invitations.purge` | Daily, 03:17 UTC (**implemented, M2b**) | Deletes invitations more than 90 days past expiry or revocation |
| `notifications.prune` | Daily | Deletes read notifications older than 90 days |
| `audit.prune` | Daily | Deletes audit entries older than 365 days (runs as `syncspace_owner`) |

Queues are created by the migration step (`@syncspace/jobs` `QUEUES`); the
worker registers the schedules (`SCHEDULES`, an upsert) on every start and
runs as `syncspace_app`. Verified in M2b (`invitations-purge.int.test.ts`):
under that DML-only role pg-boss registers schedules, runs its maintenance
(`supervise()`) and processes jobs without errors. Its index rebuilds
(`REINDEX INDEX CONCURRENTLY`) need index ownership, so the application
client sets `reindex: false`; rebuilding bloated job indexes is an owner
task (`getReindexCommands()` lists the statements).

## 5. Modules and boundaries

### 5.1 Packages

| Package | Responsibility | May import |
|---|---|---|
| `@syncspace/contracts` | Zod schemas and inferred types for REST and realtime; error codes; permission names; limits | `zod` only |
| `@syncspace/config` | Environment parsing and validation (Zod), one schema per process | `zod` |
| `@syncspace/observability` | Logger (pino), OpenTelemetry setup, metric helpers, request context, health server, client IP resolution | `config` |
| `@syncspace/db` | Drizzle schema, migrations, client factory, transaction helper, UUIDv7 helper | `config`, `observability` |
| `@syncspace/authz` | The policy: `can(actor, permission, resource)`; fact loaders | `contracts`, `db` |
| `@syncspace/bus` | Redis client factory; typed publish/subscribe for topic events and control events; the reference-counted channel subscriber of a realtime instance; ticket store; presence store; rate limiter | `contracts`, `config`, `observability` |
| `@syncspace/jobs` | pg-boss client, queue names, typed job payloads, transactional enqueue | `contracts`, `db`, `config` |
| `@syncspace/core` | Domain services grouped by module: `identity`, `tenancy`, `messaging`, `documents`, `notifications`, `audit` | `contracts`, `db`, `authz`, `bus`, `jobs`, `observability` |
| `@syncspace/testing` | Test database and Redis harness, factories, multi-user fixtures, the Node realtime test client and gateway process harness | any package (test-only) |

### 5.2 Allowed dependencies

```mermaid
flowchart TD
    web["apps/web"] --> core
    web --> authz
    web --> contracts
    realtime["apps/realtime"] --> core
    realtime --> authz
    realtime --> bus
    worker["apps/worker"] --> core
    worker --> jobs
    core["core"] --> authz
    core --> bus
    core --> jobs
    core --> db
    authz["authz"] --> db
    authz --> contracts
    jobs["jobs"] --> db
    bus["bus"] --> contracts
    db["db"] --> config
    bus --> config
    config["config"]
    contracts["contracts"]
```

The diagram shows the domain dependencies. An app may also import the
infrastructure packages directly (`config`, `observability`, `db`, `bus`,
`jobs`) for start-up, health checks and shutdown. `@syncspace/testing` is
imported from test files only.

Rules 1–4 are enforced by ESLint (`eslint.config.mjs`: `no-restricted-imports`
generated from the table in §5.1, plus two local rules), and a unit test
(`packages/testing/test/lint-boundaries.unit.test.ts`) proves that violations
fail lint:

1. Dependencies point downward only, as drawn. No cycles.
2. Apps never import other apps.
3. Browser (client component) code imports only `@syncspace/contracts` among
   the shared packages, and nothing from `apps/web/src/lib/server`. Browser
   code is any file with the `"use client"` directive and everything under
   `apps/web/src/features` and `apps/web/src/components`. (Phase 0 planned the
   `server-only` package as the guard; the lint rule covers the same ground
   with no extra dependency and is tested.)
4. Only `@syncspace/db` imports `drizzle-orm` and `pg` (the test harness may
   also use `pg`, to create and drop test databases). Only `@syncspace/bus`
   imports `ioredis`. Only `@syncspace/jobs` imports `pg-boss`. Only
   `apps/web` imports `better-auth` and `next`. Only `apps/realtime` imports
   `ws` (the test harness may also use it, for the Node test client).
5. Inside `@syncspace/core`, a module may call another module only through
   its exported service interface (`core/messaging` may call
   `core/notifications.enqueueMentionFanout`, not its tables).
6. Only `@syncspace/authz` decides permissions. Other code may read roles for
   display, never for decisions.
7. All SQL on tenant-owned tables goes through repository functions that take
   `workspaceId` as a required argument.

### 5.3 Domain modules inside `core`

| Module | Owns tables | Publishes |
|---|---|---|
| `identity` | `users`, `sessions`, `accounts`, `verifications` (via Better Auth) | `session.revoked` |
| `tenancy` | `organizations`, `organization_members`, `workspaces`, `workspace_members`, `invitations`, `invitation_channels` | `member.*`, `workspace.*` and workspace control events |
| `messaging` | `conversations`, `conversation_members`, `messages`, `message_mentions` | `message.*`, `conversation.*`, `channel.*`, `read.updated` |
| `documents` | `documents`, `document_members`, `document_states`, `document_snapshots` | `document.access_changed` |
| `notifications` | `notifications` | `notification.*` |
| `audit` | `audit_log` | — |

Implemented in M2a: `tenancy` (`packages/core/src/tenancy/`), whose
changes write their `audit_log` entries in the same transaction through the
audit helper; it publishes nothing until the realtime gateway exists (M3).
All SQL lives in `packages/db` (`src/tenancy.ts`), all decisions in
`packages/authz`.

## 6. Planned repository layout

```text
syncspace/
├── apps/
│   ├── web/                  Next.js 16 app
│   │   ├── src/app/          routes: (auth), (app)/(account)/{home,onboarding,settings,o/[organizationId]}, (app)/w/[workspaceId]/..., (dev)/showcase, api/v1/..., api/auth/[...all]
│   │   │                     URLs: /w/{workspaceId}/… (…/c/{conversationId}, …/channels, …/members, …/invitations), /o/{organizationId}/settings (organization owners), /invite, /onboarding, /home, /settings/account
│   │   ├── src/components/   design system components (ui/), client providers
│   │   ├── src/styles/       design tokens (tokens.css; the only file with colour values)
│   │   ├── src/features/     UI by feature: auth, account, shell, tenancy (onboarding, workspace shell, members, settings, audit), invitations, realtime (connection manager), messaging (§7.5), showcase; later documents, notifications
│   │   ├── src/lib/          session helper, API client, realtime client, stores
│   │   ├── server/           custom HTTP server: client IP, request ID, CSP nonce, headers
│   │   └── e2e/              Playwright tests (support/: test database and server harness)
│   ├── realtime/
│   │   └── src/              server.ts, gateway/, collab/, internal/, sweeps/
│   └── worker/
│       └── src/              index.ts, handlers/
├── packages/
│   ├── contracts/            src/rest/, src/realtime/v1/, src/errors.ts, src/permissions.ts
│   ├── config/
│   ├── observability/
│   ├── db/                   src/schema/, migrations/, drizzle.config.ts
│   ├── authz/                src/policy.ts, src/facts.ts, test/matrix.test.ts
│   ├── bus/
│   ├── jobs/
│   ├── core/                 src/identity/, tenancy/, messaging/, documents/, notifications/, audit/
│   └── testing/
├── infra/
│   └── docker/               compose.yaml (postgres, redis, valkey profile),
│                             Dockerfile (targets web, realtime, worker),
│                             postgres/init-roles.sh
├── scripts/                  dev.mjs, clean.mjs, secret-scan.mjs (Node, cross-platform)
├── docs/                     this documentation
├── .github/workflows/        ci.yml
├── package.json  pnpm-workspace.yaml  pnpm-lock.yaml
├── tsconfig.base.json  tsconfig.json  tsconfig.tests.json
├── eslint.config.mjs  vitest.config.ts  .prettierrc.json  .prettierignore
├── .env.example  .gitignore  .gitattributes  .dockerignore  .node-version
└── README.md  CLAUDE.md
```

The skeleton was created in M1a. Additions to the Phase 0 plan, each with its
reason: `scripts/` (the brief requires cross-platform scripts, so they are
Node files rather than shell); `infra/docker/postgres/init-roles.sh` (role
creation is scripted once and shared by Compose and CI); one multi-target
`Dockerfile` instead of three files (the three images share every build
stage); `tsconfig.json` and `tsconfig.tests.json` (project references for
`tsc -b`, and a typecheck of the test files); the root configuration files of
ESLint, Vitest, Prettier, Docker and Node. Tests live in `test/` beside each
package's `src/`, named `*.unit.test.ts` or `*.int.test.ts`.

## 7. Key flows

### 7.1 Send a message

```mermaid
sequenceDiagram
    autonumber
    participant A as Sender (browser)
    participant W as web
    participant P as PostgreSQL
    participant R as Redis
    participant G as realtime (any instance)
    participant B as Recipient (browser)
    participant K as worker

    A->>A: render optimistic message (clientMessageId)
    A->>W: POST /api/v1/conversations/{id}/messages
    W->>W: Zod parse, session, rate limit
    W->>P: BEGIN, authz facts (membership, archived?)
    W->>P: UPDATE conversations SET last_sequence = last_sequence + 1 RETURNING
    W->>P: INSERT messages (sequence), message_mentions, advance author read position
    W->>P: enqueue mentions.fanout (if mentions), COMMIT
    W->>R: PUBLISH rt:conv:{id} message.created (seq, message)
    W-->>A: 201 Message
    R-->>G: event
    G->>G: local subscribers of conversation:{id}
    G-->>B: message.created (seq)
    G-->>A: message.created (seq), reconciled by clientMessageId
    K->>P: mentions.fanout: authorize, INSERT notifications
    K->>R: PUBLISH rt:user:{mentioned} notification.created
```

Failure handling: a duplicate `clientMessageId` returns the original message
(found under the conversation lock before step 5, so a retry consumes no
sequence; the unique index is the backstop). The `mentions.fanout` job and
the notification steps arrive in M5; M3 stores mentions only. If the publish in step 8 fails, `web`
enqueues `realtime.republish`; recipients also self-heal through gap detection
on the next event or on reconnect.

### 7.2 Reconnect and resync

```mermaid
sequenceDiagram
    autonumber
    participant C as Client
    participant W as web
    participant R as Redis
    participant G as realtime

    Note over C: socket closed (network loss, deploy, sleep)
    C->>C: backoff with jitter
    C->>W: POST /api/v1/realtime/tickets
    W->>R: SET rt:ticket:{hash} EX 30
    W-->>C: ticket
    C->>G: connect, hello(ticket, clientId)
    G->>R: GETDEL rt:ticket:{hash}
    G-->>C: welcome
    C->>W: GET /api/v1/workspaces/{id}/conversations (heads, unread)
    C->>G: subscribe(workspace, conversations)
    G-->>C: ack (per-topic result, lastSequence)
    loop each conversation where lastSequence > localSeq
        C->>W: GET /api/v1/conversations/{id}/sync?after=localSeq
        W-->>C: changed messages (new, edited, deleted)
    end
    C->>C: apply buffered live events with seq > localSeq
```

Details, including gap detection and the reset path, are in
[REALTIME_PROTOCOL.md](../api/REALTIME_PROTOCOL.md) §10.

### 7.3 Open and edit a document

```mermaid
sequenceDiagram
    autonumber
    participant C as Editor (browser)
    participant W as web
    participant R as Redis
    participant H as realtime (/collab)
    participant P as PostgreSQL
    participant O as Other editors

    C->>W: GET /api/v1/documents/{id}
    W-->>C: Document (title, effective access)
    C->>W: POST /api/v1/realtime/tickets {audience: collab, documentId}
    W->>P: authorize document.read
    W->>R: SET rt:ticket:{hash} EX 30
    W-->>C: ticket
    C->>H: connect, authenticate(ticket) for doc:{id}
    H->>R: GETDEL rt:ticket:{hash}
    H->>P: session + policy (document.read, document.edit)
    alt first connection to this document
        H->>P: SELECT state FROM document_states
    end
    H-->>C: Yjs sync step 1 and 2 (full state)
    C->>H: Yjs update (keystrokes), awareness (cursor)
    H->>H: reject update if connection is read-only
    H-->>O: Yjs update, awareness
    H->>P: debounced UPSERT document_states (2 s idle, 10 s max)
```

### 7.4 Revoke access on a live connection

```mermaid
sequenceDiagram
    autonumber
    participant Ad as Admin (browser)
    participant W as web
    participant P as PostgreSQL
    participant R as Redis
    participant G as realtime (all instances)
    participant X as Removed user (channel tab + document tab)

    Ad->>W: DELETE /api/v1/workspaces/{ws}/members/{user}
    W->>P: BEGIN, authorize member.remove, lock workspace
    W->>P: transfer sole-managed documents, DELETE workspace_members (cascades), INSERT audit_log, COMMIT
    W->>R: PUBLISH rt:control workspace.access_revoked {ws, user}
    W-->>Ad: 204
    R-->>G: control event
    G->>G: drop user's subscriptions for the workspace, clear presence
    G-->>X: subscription.revoked (each topic), workspace.access_revoked
    G->>G: close user's /collab connections for the workspace's documents
    G-->>X: collab close "access revoked"
    Note over G: Safety net: 60 s sweep re-validates every connection against PostgreSQL
    X->>W: any further request for the workspace
    W-->>X: 404 NOT_FOUND
```

The same mechanism handles conversation removal, document permission changes,
role changes and session revocation; the full table is in
[REALTIME_PROTOCOL.md](../api/REALTIME_PROTOCOL.md) §9.

### 7.5 The messaging client

The browser side of §7.1 and §7.2 is four layers, each testable without the
one above it:

| Layer | File (`apps/web/src/features/`) | Does | Does not |
|---|---|---|---|
| Connection manager | `realtime/connection.ts` (+ `browser.ts`, which supplies `fetch`, `WebSocket`, timers and the window's online, offline and focus events) | One socket per tab: ticket, `hello`, heartbeat, reconnect with full-jitter backoff and a fresh ticket per attempt, drain, close codes, resubscribing every wanted topic. Parses frames with the contracts package | Know what a message is. The application declares the set of topics it wants and receives typed events; it never sends a frame |
| Message reducer | `messaging/reducer.ts` | The state of one conversation as a pure function of its inputs: history pages, sync results, events, head hints, optimistic sends and their outcomes. Applies an event only when its `seq` is the next one, buffers what is ahead, ignores what is behind, and says when a sync or a reload is wanted | Any I/O, timers or randomness. Covered by a property test against a model of the server |
| Store | `messaging/store.ts` (+ `transport.ts`) | The I/O the reducer asks for: HTTP reads and writes validated with the contracts schemas, the conversation list and its unread counts, read marking, drafts, one send at a time per conversation in the order written (retries keep the `clientMessageId`), dropping data when access is lost | Render anything. One store per workspace shell, created after mount and disposed on sign-out |
| Views | `messaging/*.tsx`, `markdown.ts`, `markdown-view.ts` | React components over `useSyncExternalStore`; the Markdown-subset parser that turns message text into React elements | Decide permissions (controls follow the `permissions` the API returned) or build HTML strings (lint rule `syncspace/no-inner-html`) |

Only the open conversation holds messages; the others are summaries, kept
current by their conversation topics (the tab subscribes to every
conversation in the list, up to the protocol's limit of 500 topics) and by
`read.updated` on the user topic. Each tab has its own socket and store
(REALTIME_PROTOCOL §13); tabs agree because each applies the same events.

## 8. Data ownership and consistency

- **PostgreSQL is the system of record.** A user-visible change is committed
  there before anyone is told about it.
- **Publish after commit.** Events are published to Redis only after the
  transaction commits, so a subscriber can never see an event for a rolled-back
  change. The cost is that a publish can be lost; this is repaired by the
  `realtime.republish` job and by sequence-based resync.
- **Per-conversation ordering** comes from `conversations.last_sequence`,
  incremented under a row lock in the writing transaction (ADR 0009).
- **Documents** are eventually consistent CRDTs: the collaboration server's
  in-memory Yjs document is authoritative while a document is open and is
  persisted with a 2–10 s debounce. Clients re-send unacknowledged updates
  after a server crash.
- **Redis contents** (complete list): connection tickets (30 s), presence
  (60 s TTL), rate-limit counters, pub/sub channels. Flushing Redis loses
  nothing durable.

### 8.1 Lock order

Transactions that take explicit row locks (`SELECT … FOR UPDATE`) take them
in one global order, so two transactions can never wait on each other in a
cycle:

1. **organization** row;
2. **workspace** rows (several: ascending ID);
3. **conversation** rows (several: ascending ID).

No code path locks a workspace or organization after it holds a
conversation. A message send, edit or delete locks only its conversation row
(the sequence counter, ADR 0009); it never locks the workspace. Ending a
workspace membership (removal, leave, organization-member removal) holds the
organization and/or workspace rows, then locks every conversation the user
belongs to there in ascending ID before deleting their memberships, so a
send racing the removal either commits first or sees the membership gone.
Organization creation also locks the creator's `users` row first (the
per-creator limit); it locks no existing organization, workspace or
conversation. Foreign-key checks take `KEY SHARE` locks implicitly; they do
not conflict with each other, and no path waits on one while holding a lock
later in the order. Every lock helper in `@syncspace/db` repeats this rule
in its comment. Verified by the removal-versus-50-concurrent-sends test
(20 runs, no deadlock).

## 9. Horizontal scaling

| Component | Strategy |
|---|---|
| `web` | Stateless. Add instances behind the load balancer; no sticky sessions (sessions are in PostgreSQL). |
| `realtime` gateway | Stateless apart from its sockets. Any instance can serve any user. Fan-out uses Redis pub/sub: channels `rt:conv:{id}`, `rt:ws:{id}`, `rt:user:{id}` and `rt:control`. An instance subscribes to a channel only while it has a local subscriber, so Redis traffic scales with active topics, not with instance count squared. No sticky sessions. |
| `realtime` collaboration | Each open document needs its updates shared between instances. With one instance (default MVP deployment) nothing is needed. With several, `@hocuspocus/extension-redis` synchronizes documents across instances over Redis pub/sub, and stores are serialized with its lock. Fallback if that proves unreliable in the MR test: route `/collab` by consistent hash of the document ID at the proxy. |
| `worker` | pg-boss gives each job to one worker; add instances for throughput. Scheduled jobs are deduplicated by pg-boss. |
| PostgreSQL | Single primary, vertical scaling first. Connection budget: each process uses a pool (`web` 10, `realtime` 10, `worker` 5 per instance); a pooler (PgBouncer, transaction mode) is added when the instance count requires it. pg-boss and `LISTEN`-free design keep the app pooler-compatible. Read replicas are not used in the MVP. |
| Redis | Single instance. Pub/sub volume at MVP scale is far below one node's capacity. Loss is tolerated by design. |

Known limits and the plan beyond them:

- The row lock on `conversations` serializes writes per conversation. A single
  very hot channel tops out at roughly the single-row update rate of the
  database (thousands per second), far above MVP needs.
- Presence fan-out is O(members online) per status change per workspace.
  Workspaces are capped at 500 members in the MVP.
- Split of gateway and collaboration into separate processes is possible
  without code changes to the domain packages if their scaling needs diverge.

NFR-007 is verified in MR with two `web` and two `realtime` instances.

### 9.1 Database admission in `web`

A request that cannot get a database connection must never be a `500`. One
`web` process therefore budgets its pool explicitly (constants in
`apps/web/src/lib/server/resources.ts`):

| Constant | Value | Meaning |
|---|---|---|
| `DB_POOL_SIZE` | 10 | Connections in the pool |
| `DB_POOL_WAIT_MS` | 2,000 ms | The longest a query waits for a pooled connection |
| `API_DB_CONCURRENCY` | 8 | `/api/v1` handlers running at once; the other two connections are left for page renders, `/api/auth` and health checks |
| `API_DB_QUEUE_SIZE` | 256 | Requests that may wait, in arrival order, for one of those eight slots |
| `API_DB_QUEUE_WAIT_MS` | 2,000 ms | The longest a request waits in that queue |

`apiRoute` runs everything after the Origin check (session lookup, rate
limit, handler) inside the queue (`AdmissionQueue`,
`apps/web/src/lib/server/concurrency.ts`). A request that finds the queue
full, or waits longer than the limit, is answered `503 UNAVAILABLE` with
`Retry-After: 1` before it has read the session, spent a rate-limit token
or touched the database, so repeating it is always safe; a send repeats
with the same `clientMessageId`. A handler uses one connection at a time
(`GET /me` reads its two lists in turn for this reason). As a backstop, a
pool wait that still times out anywhere under `/api` (the pool's "timeout
exceeded when trying to connect") is mapped to the same `503`, not to
`500`.

Measured on the development machine (PostgreSQL in Docker Desktop, one
`web` process, a second E2E worker running other tests against it): 200
`POST …/messages` to one conversation issued at the same instant by 20
members (10 each, under the `message` rate limit) returned 49 × `201` and
151 × `503` within 3.5 s, and no `500`; the refused sends, retried one
second apart with the same `clientMessageId`, were all accepted within two
rounds (206 retry requests), leaving exactly 200 rows and
`last_sequence = 200`. Before the queue the same burst produced 111
responses of `500` (PROJECT_STATUS, M3b findings). Sends to one
conversation are serialized by its row lock, at roughly 25 per second on
this machine; the queue bounds the wait, it does not raise that rate. Test:
`apps/web/e2e/messaging-api.spec.ts` › "burst: 200 simultaneous sends …".
The numbers are re-measured with the load test in MR.

## 10. Caching policy for authenticated routes

The rule is simple: **tenant data is never cached in a shared cache.**

| Layer | Policy |
|---|---|
| REST responses (`/api/v1`, `/api/auth`) | `Cache-Control: private, no-store`. No ETags, no CDN caching. |
| Authenticated pages (`/w/...`, settings) | Rendered dynamically per request. No `use cache` directive, no ISR, no static generation and no `fetch` caching for anything derived from the session or a tenant. The layout reads the session on the server and redirects when it is absent. A lint rule forbids every `use cache` directive under `app/(app)/` (`eslint.config.mjs`, tested in `lint-boundaries.unit.test.ts`). Responses carry Next.js's dynamic-page header `Cache-Control: private, no-cache, no-store, max-age=0, must-revalidate`, which includes `private, no-store` (asserted by an E2E test). |
| Public pages (landing, sign-in, sign-up, invitation shell) | Rendered per request like every page, because each response carries its own CSP nonce (the root layout reads the request). They contain no user data; the invitation page reads its credential from the URL fragment in the browser. |
| Static assets (`/_next/static`) | `public, max-age=31536000, immutable` (content-hashed). |
| Server memory | No cross-request cache of users, roles, memberships or permissions. Authorization facts are read from PostgreSQL on every decision (primary-key lookups). Per-request memoization within one request is allowed. |
| Redis | Not used as a data cache. |
| Browser | An in-memory client store per workspace tab (§7.5): the conversation list with its counts, the messages of the one conversation that is open, and unsent drafts. It is dropped on sign-out and on `workspace.access_revoked`; a conversation's part is dropped on `subscription.revoked`, `conversation.left` and any `404` for it. Nothing tenant-owned is written to `localStorage`, `sessionStorage`, IndexedDB or the Cache API in the MVP (the only stored items are a pending invitation credential in `sessionStorage`, UI preferences, and two cookies holding IDs only: the last workspace and the last conversation opened in each workspace). Message bodies, drafts and tickets are never written to storage, the URL or the console. No service worker. |
| Router | Next.js client router cache is not relied on for tenant data: data is fetched through the REST client, not through cached server component payloads. |

Reasoning: correctness of revocation and tenant isolation outweighs the
latency gain of caching at MVP scale. Introducing any cache for tenant data
later requires an ADR that states the invalidation path for every revocation
event in the threat model.

## 11. Observability

### 11.1 Logs

- Structured JSON via pino, one line per event, to stdout.
- Standard fields: `time`, `level`, `service` (`web`, `realtime`, `worker`),
  `env`, `version` (git SHA), `requestId`, `traceId`, `userId`,
  `workspaceId`, `route` or `event`, `durationMs`, `status`.
- A request ID is generated at the edge of `web` (or accepted from the proxy),
  returned as `X-Request-Id`, placed in published events and job payloads, and
  logged by `realtime` and `worker` when they act on them.
- **Never logged**: message bodies, document content, passwords, session
  credentials, tickets, invitation credentials, cookies, `Authorization`
  headers. pino redaction paths enforce this, and a test asserts it (NFR-023).
- Security events (sign-in failure, rate-limit hit, authorization denial,
  CSRF rejection, ticket rejection) are logged at `warn` with a stable
  `securityEvent` field.

### 11.2 Metrics (OpenTelemetry, exported over OTLP)

| Area | Metrics |
|---|---|
| HTTP | Request count and latency histogram by route and status; rate-limit rejections by class |
| Messaging | Messages sent; send transaction duration; publish failures; `realtime.republish` queue depth; end-to-end delivery latency (sampled: event `ts` vs commit time) |
| Gateway | Open connections; subscriptions; frames in/out by type; handshake failures by close code; fan-out duration; slow-consumer disconnects; revocations applied (push vs sweep) and revocation latency |
| Collaboration | Open documents; connections per document; store duration and failures; state size histogram; rejected read-only updates |
| Jobs | Queue depth, age of oldest job, duration and failures per queue |
| Dependencies | PostgreSQL pool in use / waiting, query latency; Redis command latency, reconnects |
| Runtime | Event-loop delay, heap, RSS, CPU per process |

### 11.3 Traces

OpenTelemetry tracing with automatic instrumentation for HTTP, `pg` and
`ioredis`. Trace context is propagated in published events and job payloads, so
one trace covers `POST message → commit → publish → gateway fan-out` and
`→ mentions.fanout`. Head sampling at 10 % in production, 100 % for errors.

### 11.4 Health

- `web`: `/api/health/live` (liveness), `/api/health/ready` (PostgreSQL and
  Redis). Responses carry status words only.
- `realtime`, `worker`: `/healthz`, `/readyz` on the private port.
  `realtime` reports not-ready while draining, and its readiness has a third
  check, `subscriber`: the instance's Redis subscriber connection is up and
  subscribed to every channel it holds.
- `realtime` also serves `/metrics` on the private port: the gateway's
  counters and gauges as JSON (open connections, subscriptions, events
  delivered, closes by code, handshake failures, slow-consumer disconnects,
  revocations by push and by sweep, head hints, sweep count and duration,
  Redis channels, RSS). They are plain functions in `apps/realtime`; the
  OpenTelemetry exporter of MR reads the same ones.

### 11.5 Dashboards and alerts (delivered in MR)

Dashboards: API overview, messaging pipeline, realtime gateway, collaboration,
jobs, database and Redis.

| Alert | Condition |
|---|---|
| API error rate | 5xx > 1 % of requests for 5 minutes |
| Delivery latency | End-to-end p95 > 1 s for 10 minutes |
| Stuck jobs | Oldest job in any queue older than 5 minutes, or `realtime.republish` depth > 100 |
| Document store failures | Any failed `document_states` store in 5 minutes |

### 11.6 Client

Browser-side error reporting is **not** part of the MVP. Client errors and
unexpected realtime close codes (`4000`, `4005`, `4009`) are visible in the
browser console and are asserted on in Playwright runs; the server side of
every such close is already counted in the gateway metrics. A client telemetry
endpoint is a post-MVP item in the roadmap (M10).

## 12. Security architecture (summary)

Full analysis: [THREAT_MODEL.md](../security/THREAT_MODEL.md).

- Two origins: the app origin (`web`) and the realtime origin. The session
  cookie is host-only on the app origin and never reaches `realtime`;
  tickets bridge the two.
- Security headers on all `web` responses, set by the custom server
  (`apps/web/server/edge.ts`): strict Content-Security-Policy with
  per-request nonces (`script-src 'self' 'nonce-…' 'strict-dynamic'`, no
  `unsafe-inline` or `unsafe-eval` for scripts outside `next dev`,
  `connect-src` limited to self and exactly the realtime gateway's origin
  (scheme, host and port of `REALTIME_URL`; no wildcard, since M3c),
  `frame-ancestors 'none'`, `object-src 'none'`, `base-uri 'none'`),
  `X-Content-Type-Options: nosniff`,
  `Referrer-Policy: strict-origin-when-cross-origin`, a `Permissions-Policy`
  that disables device APIs, `X-Frame-Options: DENY`,
  `Cross-Origin-Opener-Policy` and `Cross-Origin-Resource-Policy`
  `same-origin`, and HSTS when `APP_ENV=production`. Styles allow
  `'unsafe-inline'` because React and Radix set `style` attributes.
- Message bodies are plain text rendered by a Markdown-subset parser into
  React elements; no HTML string is ever injected. Document content is
  constrained by the Tiptap/ProseMirror schema; link targets are limited to
  `http`, `https` and `mailto`.
- Secrets come from environment variables validated at start-up by
  `@syncspace/config`; none are committed.

## 13. Local development, test and CI

- **Local infra**: Docker Compose runs PostgreSQL 18 and Redis; the three
  processes run on the host with `pnpm dev`.
- **Tests**: Vitest for unit tests and for integration tests that run against
  the real PostgreSQL and Redis from Compose (each test file gets its own
  database, created empty and migrated by the same two steps as
  `pnpm db:migrate`, and its own Redis key prefix). Playwright for end-to-end tests
  using several browser contexts as different users. The E2E global setup
  creates a migrated test database and starts the built app behind its
  custom server, and (since M3b) the built realtime gateway that the app
  hands out tickets for; tests that need other settings (no trusted proxy, Redis
  unreachable, database unreachable) start their own server and read its
  logs.
- **CI (GitHub Actions)**: on every push and pull request — install with a
  frozen lockfile, typecheck, lint (including import boundaries), unit and
  integration tests with service containers, build, Playwright E2E,
  `pnpm audit` at high severity, a secret scan, and a build of the three
  container images. Since M2a each image is also started against migrated
  PostgreSQL and Redis and must pass its readiness check; the web image then
  passes a smoke test (sign-up, `GET /api/v1/me`, sign-out, the security
  headers and the Origin check, `scripts/container-smoke.mjs`) and must not
  contain `drizzle-kit`, `esbuild`, `vitest` or `vite`. Since M3b the realtime
  image passes a handshake smoke test (a foreign `Origin` refused with 403;
  twelve connections authenticated with real tickets and held open), and a
  separate **load-probe** job starts one gateway process with the production
  timings, opens 2,000 authenticated idle connections (200 users, 10 each),
  holds them for 75 s with only the heartbeat, and fails unless all are
  still open and the gateway's RSS stayed under 1.5 GB (NFR-006; ROADMAP M3
  criterion 15). Both use `packages/testing/src/realtime-probe.ts`; the
  result is written to the job summary and as a public annotation. The load
  probe runs in CI only. E2E failures appear as
  public annotations (Playwright's `github` reporter), and the report, traces
  and server log are uploaded as an artifact for 7 days, only on failure.
  The integration suite runs twice, against Redis and
  against Valkey. Third-party actions are pinned to commit SHAs and the
  workflow token is read-only. The documentation consistency check
  (`pnpm check:docs`) runs in CI since M1b. A newer push cancels an
  unfinished run for the same branch or pull request, except on `main`:
  since M3a every commit on `main` gets a finished run.

## 14. Deployment assumptions

**Assumption AR-2**: the MVP is deployed as three containers plus managed
PostgreSQL and Redis on a host that supports long-lived WebSocket connections
(a VM or container platform; not a serverless functions platform, which cannot
host `realtime`). The choice of provider does not affect this design and is
made at the start of milestone MR.

**Assumption AR-3**: the app and realtime endpoints are served from two
subdomains of one registrable domain (for example `app.` and `rt.`), both
behind TLS. In local development they are two ports on `localhost`.

## 15. Dependency versions

Verified on **2026-12-07** with `npm view <package> version`,
`npm view <package> license` and `npm view <package> time` (the publish time
of the listed version; `time.modified` is shown where it differs materially,
because it also moves when a pre-release is published).

### 15.1 Decided stack

| Package | Stable version | Licence | Version published | Notes |
|---|---|---|---|---|
| `next` | 16.5.0 | MIT | 2026-12-02 | Pinned one patch behind `latest` (16.5.1, published 2026-12-07): pnpm 12's default release-age policy refuses versions less than one day old. See flag F-7 |
| `react`, `react-dom` | 19.3.1 | MIT | 2026-10-14 | `latest` (registry modified 2026-12-04 by canary builds) |
| `typescript` | 6.0.3 | Apache-2.0 | 2026-04-16 | Latest 6.x. `latest` is 7.0.2, rejected in the M1a spike. See flag F-2 |
| `tailwindcss` | 4.3.5 | MIT | 2026-11-06 | `latest` |
| `zod` | 4.6.7 | MIT | 2026-10-12 | `latest` |
| `better-auth` | 1.7.29 | MIT | 2026-11-28 | Installed in M1b, pinned exactly. `latest` is 1.7.30 (published 2026-12-07), refused by the release-age policy (F-7); 1.8 is beta. Peer ranges accept Next 16, React 19, `drizzle-orm ^0.45.2`, `pg ^8` |
| `drizzle-orm` | 0.45.4 | Apache-2.0 | 2026-10-08 | `latest`. 1.0.0-rc.6 (2026-11-20) is on the `rc` tag. See flag F-1 |
| `drizzle-kit` | 0.31.11 | MIT | 2026-09-21 | `latest`; pairs with `drizzle-orm` 0.45 |
| `pg` | 8.23.1 | MIT | 2026-09-30 | PostgreSQL driver; also required by pg-boss and accepted by Better Auth |
| `ws` | 8.23.2 | MIT | 2026-12-09 | `latest`. Installed in M3b, pinned exactly: the gateway in `apps/realtime` and the Node test client in `@syncspace/testing`. No native add-ons (`bufferutil` is not installed) |
| `@tiptap/core`, `@tiptap/react`, `@tiptap/pm`, `@tiptap/starter-kit`, `@tiptap/extension-collaboration` | 3.35.2 | MIT | 2026-12-07 | `latest`. Version-locked to each other |
| `@tiptap/y-tiptap` | 3.3.2 | MIT | 2026-12-07 | Yjs ↔ ProseMirror binding required by `@tiptap/extension-collaboration` 3.x. See flag F-3 |
| `yjs` | 13.6.33 | MIT | 2026-09-23 | `latest`. 14.0 is beta; Tiptap and Hocuspocus require `^13` |
| `@hocuspocus/server`, `@hocuspocus/provider`, `@hocuspocus/extension-database` | 4.9.0 | MIT | 2026-11-20 | `latest`. Requires Node ≥ 22 |
| `@hocuspocus/extension-redis` | 4.9.0 | MIT | 2026-11-20 | Used only when `realtime` runs more than one instance. See flag F-4 |
| `ioredis` | 6.1.1 | MIT | 2026-12-02 | Redis client for `@syncspace/bus` |
| `pg-boss` | 12.41.0 | MIT | 2026-12-04 | `latest`. Requires Node ≥ 22.12 |
| `uuid` | 14.0.3 | MIT | 2026-10-10 | Provides `v7()` |
| `vitest` | 5.1.2 | MIT | 2026-11-25 | `latest`. Requires Node 22.12+, 24 or ≥ 26 |
| `@playwright/test` | 1.65.2 | Apache-2.0 | 2026-12-01 | `latest` |
| `pnpm` | 12.26.0 | MIT | 2026-12-02 | `latest`; pinned through `packageManager` |

### 15.2 Supporting libraries introduced by this design

| Package | Stable version | Licence | Version published | Use |
|---|---|---|---|---|
| `pino` | 10.4.0 | MIT | 2026-10-02 | Structured logging |
| `@opentelemetry/api` | 1.10.0 | Apache-2.0 | 2026-10-20 | Tracing and metrics API |
| `radix-ui` | 1.8.2 | MIT | 2026-12-04 | Accessible interactive primitives for the design system ([ADR 0015](../adr/0015-radix-ui-primitives.md)). `latest` is 1.8.4 (2026-12-07), refused by the release-age policy (F-7) |
| `@fontsource-variable/inter` | 5.3.1 | OFL-1.1 | 2026-12-06 | Interface typeface, self-hosted |
| `@fontsource-variable/newsreader` | 5.3.1 | OFL-1.1 | 2026-12-06 | Document typeface, self-hosted |
| `@fontsource-variable/jetbrains-mono` | 5.3.1 | OFL-1.1 | 2026-12-06 | Code typeface, self-hosted |
| `rate-limiter-flexible` | 11.7.1 | ISC | 2026-12-05 | **Not used** (M1b): `@syncspace/bus` implements the sliding window itself (one Lua script, about 200 lines, Redis and Valkey compatible, memory fallback with the same algorithm), which keeps the fallback semantics and the hashed keys under test without another dependency |

Development tooling added in M1a (each checked with `npm view` on 2026-12-07):

| Package | Version | Licence | Version published | Use |
|---|---|---|---|---|
| `eslint` | 10.16.0 | MIT | 2026-11-27 | Linting and import boundaries |
| `typescript-eslint` | 8.74.0 | MIT | 2026-11-23 | TypeScript parser and rules for ESLint |
| `@eslint/js` | 10.0.1 | MIT | 2026-02-06 | ESLint's recommended rule set |
| `globals` | 17.15.0 | MIT | 2026-12-01 | Global variable lists for ESLint |
| `prettier` | 3.10.2 | MIT | 2026-12-03 | Formatting |
| `@tailwindcss/postcss` | 4.3.5 | MIT | 2026-11-06 | Tailwind 4 PostCSS plugin used by Next.js |
| `postcss` | 8.5.34 | MIT | 2026-11-27 | Required by the Tailwind plugin |
| `@types/node` | 24.19.4 | MIT | 2026-11-25 | Node 24 types |
| `@types/pg` | 8.23.1 | MIT | 2026-08-17 | Types for `pg` |
| `@types/ws` | 8.18.2 | MIT | 2026-09-29 | Types for `ws` (M3b). Development only |
| `@types/react` | 19.3.3 | MIT | 2026-11-25 | React types |
| `@types/react-dom` | 19.3.0 | MIT | 2026-09-09 | React DOM types |
| `@axe-core/playwright` | 4.14.1 | MPL-2.0 | 2026-11-24 | Accessibility checks in the E2E suite (M1b; brings `axe-core` 4.14.1, MPL-2.0). Development only, never shipped |
| `fast-check` | 4.11.0 | MIT | 2026-11-21 | Property-based tests of the message reducer (M3c; `latest`; brings `pure-rand` 8, MIT). Development only, never shipped |

Installed in M1a from §15.1 and the table above: `next`, `react`,
`react-dom`, `typescript`, `tailwindcss`, `zod`, `drizzle-orm`,
`drizzle-kit`, `pg`, `ioredis`, `pg-boss`, `uuid`, `vitest`,
`@playwright/test`, `pino`. Installed in M1b: `better-auth` (and `zod` as a
direct dependency of `apps/web`, same version), `radix-ui`, the three
`@fontsource-variable` fonts and `@axe-core/playwright`. Installed in M3b:
`ws` and `@types/ws`. Installed in M3c: `fast-check` (development only, in
`apps/web`). Not yet installed: Tiptap, Yjs, Hocuspocus,
`@opentelemetry/api`.

Container images used by Compose, CI and the Dockerfile: `postgres:18.1`,
`redis:8.4-alpine`, `valkey/valkey:8.1-alpine`, `node:24.22.3-slim`.

### 15.3 Runtime and infrastructure (not npm packages)

| Component | Version line | Licence | Notes |
|---|---|---|---|
| Node.js | 24.x LTS | MIT | Satisfies every `engines` constraint above. The development machine runs v24.22.3 |
| PostgreSQL | 18 | PostgreSQL Licence | Provides the built-in `uuidv7()` used as column default |
| Redis | Open-source Redis 8 or Valkey 8 | See flag F-5 | Used only through commands available in both |

### 15.4 Flags

| # | Flag | Assessment |
|---|---|---|
| F-1 | **Drizzle 1.0 is at release-candidate stage** (`1.0.0-rc.6`). | Decision 6 requires the stable line, so SyncSpace pins `drizzle-orm` 0.45.x / `drizzle-kit` 0.31.x. A migration to 1.0 is expected during the project; it is scheduled as a task after 1.0 has been stable for 30 days, and the schema avoids APIs documented as changing. Not a pre-release dependency today. |
| F-2 | **TypeScript 7 is a new major** (native compiler). | **Resolved in M1a: pinned to 6.0.3.** The spike (2026-12-07) ran a trivial project under TypeScript 7.0.2: `next build` (16.5.0), `tsc --noEmit`, `drizzle-kit generate` (0.31.11) and `vitest run` (5.1.2) all exited 0, but `pnpm exec eslint .` with `typescript-eslint` 8.74.0 exited 2 with `Error: typescript-eslint does not support TS 7.0.` (it points to its issue 10940, which tracks support for TS ≥ 7.1). Linting, including the import-boundary rules, is a quality gate, so the fallback applies. With 6.0.3 all five commands exited 0. Revisit when `typescript-eslint` supports TypeScript 7. |
| F-3 | **`y-prosemirror` is not used directly.** Its last publish was 2025-07-03 (1.3.7), about 17 months ago. | Tiptap 3 depends on its own maintained binding `@tiptap/y-tiptap` instead, so the low activity of `y-prosemirror` does not affect SyncSpace. Recorded because decision 10 implies a Yjs–ProseMirror binding. |
| F-4 | **`@hocuspocus/extension-redis` pins `ioredis ~5.6.1`**, while SyncSpace's own client is `ioredis` 6.1.1. | Two major versions of `ioredis` would coexist in `realtime` when the extension is enabled. pnpm isolates them and they do not share objects, so this is acceptable; it is re-checked when multi-instance collaboration is tested in MR. |
| F-5 | **Redis server licensing.** Redis 7.4 and later are not BSD-licensed; Redis 8 is offered under RSALv2, SSPLv1 or AGPLv3. | SyncSpace uses Redis as an unmodified network service and does not distribute it, which all three options permit. To keep the option of a permissive licence, only commands also present in Valkey (BSD-3-Clause) are used, and CI runs the integration suite against Valkey as well. |
| F-6 | `better-auth` and the Tiptap packages publish very frequently (both had releases on the verification date). | Healthy maintenance, but exact versions are pinned and upgraded deliberately, with the E2E suite as the gate. |
| F-7 | **pnpm 12 refuses packages published less than one day ago** (`minimumReleaseAge`, a supply-chain default). | Kept on. On 2026-12-07 it rejected `next` 16.5.1 (published that day), so 16.5.0 is pinned; take 16.5.1 or later in the next dependency update. Re-checked at the start of M1b (2026-12-07 19:47 UTC): 16.5.1 is still inside the window; its changes are documentation backports and packaging fixes, with no security advisory against 16.5.0. pnpm also blocks dependency build scripts by default; only `esbuild` is allowed (`allowBuilds` in `pnpm-workspace.yaml`). |
| F-8 | `pnpm audit` reports one **moderate** advisory (GHSA-67mh-4wv8-2f99) in `esbuild` ≤ 0.24.2, reached only through `drizzle-kit` → `@esbuild-kit/esm-loader` (deprecated). | Development-time only: it concerns esbuild's dev server, which `drizzle-kit generate` does not start. Until M2a, `drizzle-kit` also reached the web production tree as a resolved optional peer of `better-auth` (pnpm links an optional peer that the workspace already has). Since M2a the scoped overrides `better-auth>drizzle-kit: "-"` and `better-auth>vitest: "-"` in `pnpm-workspace.yaml` remove both peers from `better-auth` only (`packages/db` keeps `drizzle-kit` as a dev dependency), and the CI images job fails if `drizzle-kit`, `esbuild`, `vitest` or `vite` is present in the web image. CI fails the audit at high severity and above. Goes away with the Drizzle 1.0 upgrade (F-1). |

Nothing in the decided stack is pre-release, unmaintained or under a licence
incompatible with a closed- or open-source SyncSpace: npm runtime dependencies
are MIT, ISC or Apache-2.0, the self-hosted fonts are OFL-1.1, and the
development-only `@axe-core/playwright` and `axe-core` are MPL-2.0.

### 15.5 Production web process and Node type stripping

The production `web` process runs `node server/main.ts` (the image's `CMD`),
using Node 24's built-in type stripping instead of a compile step. The custom
server is about 300 lines in two files; compiling it separately would add a
second build pipeline and a `dist` directory to keep in step with the Next.js
build, while type stripping runs the reviewed source directly and the same
file runs in development (`--dev`), E2E and the image.

Type stripping only removes type annotations; it cannot transform code. So
`apps/web/server` may use only **erasable** TypeScript syntax: no `enum`, no
`namespace` with runtime code, no constructor parameter properties
(`constructor(private x: T)`), no legacy decorators, and type-only imports
must be marked `type`. Two guards enforce it:

- `apps/web/tsconfig.json` sets `erasableSyntaxOnly`, so `tsc` rejects
  non-erasable syntax anywhere in the web app (it found one parameter
  property in `src/lib/server/concurrency.ts`, rewritten in M2a);
- an ESLint rule for `apps/web/server/**` reports enums, namespaces and
  parameter properties, tested in `lint-boundaries.unit.test.ts`, so the
  guarantee holds even if the tsconfig changes.
