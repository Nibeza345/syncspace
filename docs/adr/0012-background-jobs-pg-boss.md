# ADR 0012: Background jobs with pg-boss

- Status: Accepted
- Date: 2026-12-07

## Context

Some work must not run inside a request: notification fan-out for mentions,
document snapshots, retrying a failed event publish, retention and purge
tasks. Jobs must not be lost when a process crashes, and — most importantly —
a job that belongs to a database change must exist if and only if that change
committed.

## Decision

- Use **pg-boss** (verified 12.41.0, MIT), a job queue stored in PostgreSQL
  (its own `pgboss` schema in the same database), consumed by the `worker`
  process.
- Jobs that accompany a data change are **enqueued in the same transaction**
  as the change (for example `mentions.fanout` with the message insert).
- Job payloads contain **IDs only**. Handlers re-read current state and
  re-authorize, so a stale or replayed job cannot act on outdated
  assumptions.
- Every handler is **idempotent** (unique constraints or state checks), since
  delivery is at-least-once.
- Scheduled work uses pg-boss schedules (cron expressions), which run once
  regardless of the number of worker instances.
- Retries use exponential backoff with a retry limit and a dead-letter queue
  per queue; queue depth and oldest-job age are monitored.
- Only `@syncspace/jobs` imports pg-boss; queue names and payload schemas are
  typed and shared.
- The job list is in
  [ARCHITECTURE.md §4.3](../architecture/ARCHITECTURE.md#43-worker).

## Alternatives considered

| Alternative | Why not |
|---|---|
| BullMQ (Redis) | Would put durable data in Redis, contradicting ADR 0011, and cannot enqueue atomically with a PostgreSQL transaction, so an outbox table and relay would be needed anyway. |
| Hand-written outbox table and poller | pg-boss is that pattern, already implemented with retries, scheduling, dead-lettering and `SKIP LOCKED` consumption. |
| Hosted workflow or queue services (Temporal, Inngest, SQS and similar) | External dependency and, again, no transactional enqueue with the application database. |
| In-process timers or `setImmediate` after the response | Lost on crash or deploy; no retries; no visibility. |
| Database triggers and `NOTIFY` | Hides logic in the database and offers no retry or scheduling. |

## Consequences

- Transactional enqueue removes the dual-write problem: there is never a
  message with mentions and no fan-out job, nor a job for a rolled-back
  message.
- No extra infrastructure: jobs are backed up and restored with the database.
- Queue throughput is bounded by PostgreSQL (thousands of jobs per second),
  well beyond MVP needs. Job tables add write and vacuum load to the primary
  database; pg-boss's archival settings are tuned and monitored.
- pg-boss requires Node ≥ 22.12 and uses the `pg` driver, both consistent
  with the rest of the stack.
- pg-boss installs and upgrades its own `pgboss` schema. To keep the rule
  that application processes never run DDL, that installation runs in the
  deploy migration step as `syncspace_owner`, and `web` and `worker` start
  pg-boss with its automatic migration switched off. This is verified in M1
  against the pinned version; the fallback is to grant `syncspace_app`
  ownership of the `pgboss` schema only, which leaves the `public` schema
  rule intact.
- Notification delivery is asynchronous: a mention notification typically
  arrives within a second of the message, not in the same instant.
