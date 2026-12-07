# SyncSpace — Architecture

| | |
|---|---|
| Status | Approved design for MVP (M1–M5, MR) |
| Version | 1.0 (2026-12-07) |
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
- Hosts Better Auth at `/api/auth/*` (sign-up, sign-in, sessions).
- Hosts every REST endpoint under `/api/v1` as Next.js route handlers. Each
  handler is thin: parse with the Zod contract → `requireSession` → call a
  `@syncspace/core` service (which calls `@syncspace/authz`) → map to the
  response contract.
- Is the **only writer** of tenancy, conversation, message, notification-read
  and document-metadata data.
- Issues realtime connection tickets.
- Publishes domain events and access-control events to Redis after commit.
- Enforces HTTP rate limits, CSRF origin checks and security headers.

It does not hold WebSocket connections and does not run background work.

### 4.2 `realtime`

- **Gateway (`/ws`)**: authenticates connections by ticket, authorizes every
  subscription through `@syncspace/authz`, relays events from Redis to
  subscribed sockets, handles typing and presence, enforces revocation on live
  connections, heartbeats and limits.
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
| `invitations.prune` | Daily | Deletes invitations 90 days after expiry or revocation |
| `notifications.prune` | Daily | Deletes read notifications older than 90 days |
| `audit.prune` | Daily | Deletes audit entries older than 365 days (runs as `syncspace_owner`) |

## 5. Modules and boundaries

### 5.1 Packages

| Package | Responsibility | May import |
|---|---|---|
| `@syncspace/contracts` | Zod schemas and inferred types for REST and realtime; error codes; permission names; limits | `zod` only |
| `@syncspace/config` | Environment parsing and validation (Zod), one schema per process | `zod` |
| `@syncspace/observability` | Logger (pino), OpenTelemetry setup, metric helpers, request context | `config` |
| `@syncspace/db` | Drizzle schema, migrations, client factory, transaction helper, UUIDv7 helper | `config`, `observability` |
| `@syncspace/authz` | The policy: `can(actor, permission, resource)`; fact loaders | `contracts`, `db` |
| `@syncspace/bus` | Redis client factory; typed publish/subscribe for topic events and control events; ticket store; presence store; rate limiter | `contracts`, `config`, `observability` |
| `@syncspace/jobs` | pg-boss client, queue names, typed job payloads, transactional enqueue | `contracts`, `db`, `config` |
| `@syncspace/core` | Domain services grouped by module: `identity`, `tenancy`, `messaging`, `documents`, `notifications`, `audit` | `contracts`, `db`, `authz`, `bus`, `jobs`, `observability` |
| `@syncspace/testing` | Test database and Redis harness, factories, multi-user fixtures | any package (test-only) |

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

Rules, enforced by ESLint import-boundary rules in CI:

1. Dependencies point downward only, as drawn. No cycles.
2. Apps never import other apps.
3. Browser (client component) code imports only `@syncspace/contracts` among
   the shared packages. Server-only packages are marked with the
   `server-only` guard.
4. Only `@syncspace/db` imports `drizzle-orm` and `pg`. Only `@syncspace/bus`
   imports `ioredis`. Only `@syncspace/jobs` imports `pg-boss`. Only
   `apps/web` imports `better-auth` and `next`.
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

## 6. Planned repository layout

```text
syncspace/
├── apps/
│   ├── web/                  Next.js 16 app
│   │   ├── src/app/          routes: (marketing), (auth), (app)/w/[workspace]/..., api/v1/..., api/auth/[...all]
│   │   ├── src/features/     UI by feature: messaging, documents, members, notifications
│   │   ├── src/lib/          session helper, API client, realtime client, stores
│   │   └── e2e/              Playwright tests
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
│   └── docker/               compose.yaml (postgres, redis), Dockerfiles
├── docs/                     this documentation
├── .github/workflows/        ci.yml
├── package.json  pnpm-workspace.yaml  tsconfig.base.json
└── README.md  CLAUDE.md
```

None of this exists yet; it is created in M1.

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
(step 6 hits the unique constraint). If the publish in step 8 fails, `web`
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

## 10. Caching policy for authenticated routes

The rule is simple: **tenant data is never cached in a shared cache.**

| Layer | Policy |
|---|---|
| REST responses (`/api/v1`, `/api/auth`) | `Cache-Control: private, no-store`. No ETags, no CDN caching. |
| Authenticated pages (`/w/...`, settings) | Rendered dynamically per request. No `use cache` directive, no ISR, no static generation and no `fetch` caching for anything derived from the session or a tenant. The layout reads the session on the server and redirects when it is absent. A lint rule forbids `use cache` under `app/(app)/`. Responses carry `Cache-Control: private, no-store`. |
| Public pages (landing, sign-in, sign-up, invitation shell) | May be statically generated. They contain no user data; the invitation page reads its credential from the URL fragment in the browser. |
| Static assets (`/_next/static`) | `public, max-age=31536000, immutable` (content-hashed). |
| Server memory | No cross-request cache of users, roles, memberships or permissions. Authorization facts are read from PostgreSQL on every decision (primary-key lookups). Per-request memoization within one request is allowed. |
| Redis | Not used as a data cache. |
| Browser | An in-memory client store of conversations, messages and documents, keyed by workspace. It is cleared on sign-out, on `workspace.access_revoked` and on `subscription.revoked`. Nothing tenant-owned is written to `localStorage`, `sessionStorage`, IndexedDB or the Cache API in the MVP (the only stored items are a pending invitation credential in `sessionStorage` and UI preferences). No service worker. |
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
  `realtime` reports not-ready while draining.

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
- Security headers on all `web` responses: strict Content-Security-Policy with
  per-request nonces (no inline script without nonce, `connect-src` limited to
  self and the realtime origin, `frame-ancestors 'none'`), HSTS,
  `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`.
- Message bodies are plain text rendered by a Markdown-subset parser into
  React elements; no HTML string is ever injected. Document content is
  constrained by the Tiptap/ProseMirror schema; link targets are limited to
  `http`, `https` and `mailto`.
- Secrets come from environment variables validated at start-up by
  `@syncspace/config`; none are committed.

## 13. Local development, test and CI (planned for M1)

- **Local infra**: Docker Compose runs PostgreSQL 18 and Redis; the three
  processes run on the host with `pnpm dev`.
- **Tests**: Vitest for unit tests and for integration tests that run against
  the real PostgreSQL and Redis from Compose (each test file gets its own
  database created from a migrated template). Playwright for end-to-end tests
  using several browser contexts as different users.
- **CI (GitHub Actions)**: on every push and pull request — install with a
  frozen lockfile, typecheck, lint (including import boundaries), unit and
  integration tests with service containers, build, Playwright E2E,
  `pnpm audit`, a secret scan and the documentation consistency check.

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
| `next` | 16.5.1 | MIT | 2026-12-07 | `latest`. 16.6 exists only as canary |
| `react`, `react-dom` | 19.3.1 | MIT | 2026-10-14 | `latest` (registry modified 2026-12-04 by canary builds) |
| `typescript` | 7.0.2 | Apache-2.0 | 2026-07-08 | `latest`; 7.1 is RC (registry modified 2026-12-07). See flag F-2 |
| `tailwindcss` | 4.3.5 | MIT | 2026-11-06 | `latest` |
| `zod` | 4.6.7 | MIT | 2026-10-12 | `latest` |
| `better-auth` | 1.7.30 | MIT | 2026-12-07 | `latest`; 1.8 is beta. Peer ranges accept Next 16, React 19, `drizzle-orm ^0.45.2`, `pg ^8` |
| `drizzle-orm` | 0.45.4 | Apache-2.0 | 2026-10-08 | `latest`. 1.0.0-rc.6 (2026-11-20) is on the `rc` tag. See flag F-1 |
| `drizzle-kit` | 0.31.11 | MIT | 2026-09-21 | `latest`; pairs with `drizzle-orm` 0.45 |
| `pg` | 8.23.1 | MIT | 2026-09-30 | PostgreSQL driver; also required by pg-boss and accepted by Better Auth |
| `ws` | 8.23.1 | MIT | 2026-11-27 | `latest` |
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
| `rate-limiter-flexible` | 11.7.1 | ISC | 2026-12-05 | Redis-backed rate limiting with in-memory fallback |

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
| F-2 | **TypeScript 7 is a new major** (native compiler). | It is the stable `latest`. Compatibility of Next.js 16.5, Drizzle Kit and Vitest tooling with TypeScript 7 is verified in the first task of M1. Fallback: pin `typescript` 6.0.3 (latest 6.x), which needs no design change. |
| F-3 | **`y-prosemirror` is not used directly.** Its last publish was 2025-07-03 (1.3.7), about 17 months ago. | Tiptap 3 depends on its own maintained binding `@tiptap/y-tiptap` instead, so the low activity of `y-prosemirror` does not affect SyncSpace. Recorded because decision 10 implies a Yjs–ProseMirror binding. |
| F-4 | **`@hocuspocus/extension-redis` pins `ioredis ~5.6.1`**, while SyncSpace's own client is `ioredis` 6.1.1. | Two major versions of `ioredis` would coexist in `realtime` when the extension is enabled. pnpm isolates them and they do not share objects, so this is acceptable; it is re-checked when multi-instance collaboration is tested in MR. |
| F-5 | **Redis server licensing.** Redis 7.4 and later are not BSD-licensed; Redis 8 is offered under RSALv2, SSPLv1 or AGPLv3. | SyncSpace uses Redis as an unmodified network service and does not distribute it, which all three options permit. To keep the option of a permissive licence, only commands also present in Valkey (BSD-3-Clause) are used, and CI runs the integration suite against Valkey as well. |
| F-6 | `better-auth` and the Tiptap packages publish very frequently (both had releases on the verification date). | Healthy maintenance, but exact versions are pinned and upgraded deliberately, with the E2E suite as the gate. |

Nothing in the decided stack is pre-release, unmaintained or under a licence
incompatible with a closed- or open-source SyncSpace: all npm dependencies are
MIT, ISC or Apache-2.0.
