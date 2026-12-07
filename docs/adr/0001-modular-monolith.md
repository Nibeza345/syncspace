# ADR 0001: Modular monolith, one repository, one database, three processes

- Status: Accepted
- Date: 2026-12-07

## Context

SyncSpace is built and operated by one developer and must reach production
quality. It has three kinds of workload with different runtime shapes:
request/response (pages and API), long-lived connections (messaging and
document collaboration) and deferred work (notifications, snapshots,
cleanup). The domain is tightly coupled: a message, its conversation, its
workspace and the permission that guards it are read and written together.

## Decision

- One repository managed as a **pnpm workspace**.
- One **PostgreSQL** database shared by all code.
- Three processes built from that repository:
  `web` (Next.js: UI and REST API), `realtime` (WebSocket gateway and
  collaboration server) and `worker` (background jobs).
- Domain logic lives in shared packages with explicit boundaries and an
  allowed-dependency graph enforced by lint
  ([ARCHITECTURE.md §5](../architecture/ARCHITECTURE.md#5-modules-and-boundaries)).
  The processes are thin hosts around those packages.

## Alternatives considered

| Alternative | Why not |
|---|---|
| Microservices (auth, messaging, documents, notifications as services with their own stores) | Distributed transactions for something as basic as "send a message and notify"; several deploy pipelines and on-call surfaces for one person; no scaling need that justifies it. |
| A single process (custom Next.js server that also holds WebSockets and runs jobs) | Long-lived sockets and CPU-heavy jobs would share an event loop and deploy lifecycle with page rendering; every web deploy would drop every socket; cannot scale the three workloads independently. |
| Separate repositories per process | Shared contracts and schema would need publishing and versioning; atomic cross-cutting changes become multi-repo changes. |
| Serverless functions plus a managed realtime service | Introduces a vendor for the core feature, makes ordering and revocation guarantees depend on a third party, and hides the engineering this project is meant to demonstrate. |

## Consequences

- One transaction can span tenancy, messaging and job enqueueing. Consistency
  is simple.
- One schema, one migration history, one set of types from database to
  browser.
- The three processes scale and deploy independently; `realtime` can drain
  connections without affecting `web`.
- All processes must be deployed with compatible versions. Migrations are
  expand-then-contract so that old and new code can overlap during a deploy.
- Module boundaries are a discipline, not a network boundary. They are kept by
  lint rules and review, and they keep later extraction possible (for example
  splitting collaboration out of `realtime`).
- The database is a shared dependency and a single point of failure; this is
  accepted at MVP scale with backups and a defined recovery objective
  (NFR-012).
