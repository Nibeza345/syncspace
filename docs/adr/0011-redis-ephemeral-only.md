# ADR 0011: Redis for ephemeral state only

- Status: Accepted
- Date: 2026-12-07

## Context

Several needs are a natural fit for an in-memory store with expiry and
publish/subscribe: presence, fan-out of events between realtime instances,
rate-limit counters and connection tickets. A second durable store, however,
would create two sources of truth, two backup regimes and consistency
problems between them.

## Decision

Redis is used **only for data that can be lost at any moment without losing
user data**:

| Use | Mechanism | If lost |
|---|---|---|
| Presence | Sorted set and hash per workspace, entries expire after 60 s | Rebuilt within one heartbeat interval |
| Fan-out between realtime instances | Pub/sub channels `rt:conv:{id}`, `rt:ws:{id}`, `rt:user:{id}`, `rt:control` | Clients detect gaps and resync over HTTP; revocations are caught by the 60 s sweep |
| Rate limiting | Counters with TTL | Limiter falls back to per-instance memory |
| Connection tickets | Hash-keyed values with 30 s TTL, redeemed by `GETDEL` | Client requests a new ticket |
| Multi-instance document sync (only when enabled) | Hocuspocus Redis extension pub/sub and lock | Instances reload from PostgreSQL |

**No durable data lives in Redis**: no messages, no read state, no
notifications, no sessions, no job queues, no document state. Redis
persistence (RDB/AOF) is not relied on and may be disabled.

The rule of thumb for future work: *if flushing Redis right now would lose
something a user created or was promised, it does not belong in Redis.*

Client library: `ioredis` 6.1.1 (MIT), used only inside `@syncspace/bus`.

## Alternatives considered

| Alternative | Why not |
|---|---|
| No Redis: PostgreSQL `LISTEN/NOTIFY` for fan-out, tables for presence and rate limits | `NOTIFY` holds a connection per listener, has payload limits and is incompatible with transaction-mode pooling; presence and rate limits would generate constant write load and vacuum work for throwaway data. |
| Redis Streams as a durable event log | Makes Redis a second source of truth for message delivery, contradicting the single-store principle; sequence-based resync from PostgreSQL already provides durability. |
| Sessions in Redis | Sessions must survive a Redis flush and be revocable transactionally with other changes; they stay in PostgreSQL (ADR 0004). |
| Job queue in Redis (BullMQ) | See ADR 0012. |
| NATS or Kafka for fan-out | Additional infrastructure to run for a single developer; pub/sub with at-most-once delivery is sufficient given resync. |

## Consequences

- PostgreSQL is the only store that needs backup, restore drills and
  durability guarantees.
- Redis can be restarted, flushed or replaced (including by a compatible
  server such as Valkey) with brief degradation and no data loss.
- Pub/sub is at-most-once, so every consumer of it has a recovery path:
  sequences and resync for messages, periodic revalidation for revocations,
  refetch on reconnect for everything else. These paths are tested by
  deliberately dropping events.
- A Redis outage blocks new realtime connections (no tickets) and cross-
  instance delivery, while HTTP reads and writes continue. This degradation
  mode is documented and exercised in the M5 failure drill.
- **Licence flag**: recent open-source Redis server versions are not
  BSD-licensed (version table flag F-5). SyncSpace uses the server unmodified
  as a network service and restricts itself to commands also available in
  Valkey, which CI also tests against.
