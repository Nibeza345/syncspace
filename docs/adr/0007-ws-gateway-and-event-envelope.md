# ADR 0007: Messaging realtime — `ws` gateway with a versioned, validated envelope

- Status: Accepted
- Date: 2026-12-07

## Context

Messaging needs server-to-client push with low latency, explicit control over
authentication, subscription authorization, revocation, heartbeats and
backpressure, and a wire protocol that can evolve without breaking open
clients. Collaborative documents use a different protocol (ADR 0010); this
ADR covers messaging, presence, typing and notifications.

## Decision

- A dedicated gateway in the `realtime` process built on the **`ws`** library
  (verified 8.23.1, MIT). **Not Socket.IO.**
- A single JSON **event envelope** with a protocol version field `v`, an event
  type `t`, a payload `d`, and correlation and sequence fields. Every frame in
  both directions is validated with **Zod** schemas from
  `@syncspace/contracts`.
- The complete protocol is specified in
  [REALTIME_PROTOCOL.md](../api/REALTIME_PROTOCOL.md).

## Refinements made in Phase 0

- **Durable writes do not travel over the socket.** Sending, editing and
  deleting messages and marking read are REST calls (ADR 0003). The socket
  delivers the resulting events and carries only client control frames
  (`hello`, `subscribe`, `unsubscribe`, `typing.*`, `presence.set`, `ping`).
  Reasons: one write path to validate, authorize, rate-limit, audit and test;
  HTTP gives request/response and retry semantics for free; the gateway needs
  no write access to message tables; a socket outage does not block sending.
- **Topic model**: `user:{id}` (automatic), `workspace:{id}` and
  `conversation:{id}` (explicit subscribe, authorized per topic).
- **No server-side replay buffer.** Reliability comes from per-conversation
  sequence numbers and HTTP resync (ADR 0009), not from per-client queues.
- Fan-out between instances uses Redis pub/sub (ADR 0011).

## Alternatives considered

| Alternative | Why not |
|---|---|
| Socket.IO | Its own framing, acknowledgement and room semantics would sit between SyncSpace and the wire; long-polling fallback is unnecessary for the supported browsers; ordering and recovery would still have to be built on sequences. A thin, fully specified protocol is easier to reason about and test. |
| Server-Sent Events | One-directional; typing, presence and subscription management would need parallel HTTP calls; per-connection subscription state is awkward. |
| A hosted realtime service (Pusher, Ably and similar) | External dependency for the core feature; revocation and per-topic authorization would depend on vendor semantics. |
| WebSocket handling inside Next.js | Not supported by the framework's standard server model; couples socket lifetime to web deploys (ADR 0001). |
| WebTransport | Browser and infrastructure support is still uneven; no requirement that WebSocket fails to meet. |
| uWebSockets.js | Higher raw throughput than `ws`, but a native dependency with a non-standard API; `ws` comfortably meets NFR-006. |

## Consequences

- Full control and full responsibility: heartbeats, timeouts, backpressure,
  connection caps and close codes are implemented and tested by SyncSpace.
- The protocol is a documented contract with contract tests per version.
  Clients ignore unknown events and fields, so additive evolution is cheap.
- Because writes are HTTP, a sender sees its own message through two channels
  (HTTP response and socket event); reconciliation by `clientMessageId` is
  required and specified.
- Latency adds one hop (HTTP → PostgreSQL → Redis → gateway → socket); the
  target of p95 ≤ 300 ms end to end (NFR-002) accommodates it.
- The gateway holds per-connection state in memory only; an instance restart
  disconnects its clients, who reconnect and resync.
