# ADR 0008: Realtime authentication with single-use connection tickets

- Status: Accepted
- Date: 2026-12-07

## Context

The session lives in an HttpOnly cookie on the app origin (ADR 0004). The
`realtime` process runs on a different origin and must know which user and
session a WebSocket belongs to. Browsers cannot set custom headers on a
WebSocket upgrade, cookies on WebSocket upgrades are exposed to cross-site
WebSocket hijacking unless carefully restricted, and anything placed in a URL
ends up in logs. Access must also be re-evaluated over the lifetime of a
connection, because a connection can outlive the permissions it started with.

## Decision

- `web` issues **short-lived, single-use connection tickets** from the user's
  session at `POST /api/v1/realtime/tickets`.
- A ticket is 32 random bytes (base64url). `web` stores only its SHA-256 hash
  in Redis with a **30-second** TTL, with `{ userId, sessionId, audience,
  documentId? }`.
- The client sends the ticket in its **first frame** (`hello` on `/ws`; the
  provider's authentication message on `/collab`), never in the URL.
- `realtime` redeems it with **`GETDEL`**, which is atomic, so a ticket works
  exactly once. It then loads the session row to confirm the session still
  exists.
- A ticket has an **audience**: `gateway`, or `collab` bound to one document.
- The WebSocket upgrade is accepted only from allowlisted `Origin` values.
- **Authorization is re-checked on every subscribe** (and every document
  open) through the policy module (ADR 0005); the ticket proves identity
  only and carries no permissions.
- Connections are bound to their session: they close when it is revoked or
  expires, and every connection is re-validated every 60 seconds.

Storing tickets in Redis is consistent with ADR 0011: a ticket is ephemeral
by definition, and losing one only means the client asks for another.

## Alternatives considered

| Alternative | Why not |
|---|---|
| Send the session cookie on the WebSocket upgrade | Requires a parent-domain cookie shared with the realtime origin, widening where the session credential travels; relies solely on `Origin` checks against cross-site WebSocket hijacking; gives `realtime` the raw session credential. |
| Signed JWT ticket verified without a store | Cannot be made single-use without a store of used IDs; a captured ticket is replayable until expiry; adds key distribution to `realtime`. |
| Ticket in the query string | Leaks into proxy and access logs and browser history. |
| Ticket in the `Sec-WebSocket-Protocol` header | Works, but abuses a header that proxies may log and that needs echoing; the first-frame approach is simpler and also fits Hocuspocus's authentication message. |
| Long-lived realtime credential per session | A second long-lived credential to protect and revoke. |
| Tickets in PostgreSQL | Write and delete on every connect for data with a 30-second life; Redis `GETDEL` gives atomic single use directly. |

## Consequences

- The session cookie never leaves the app origin, and `realtime` never sees
  it.
- A stolen ticket is useful for at most 30 seconds and only if it has not
  been used; it still cannot outlive its session.
- Every connect and reconnect costs one HTTP request for a ticket. This also
  gives a natural point to detect an ended session (the request returns 401)
  and to rate-limit connection attempts per user.
- If Redis is unavailable, no new realtime connections can be established.
  This is acceptable: the gateway depends on Redis for fan-out anyway.
- Subscription authorization is independent of connection authentication, so
  permission changes never require a new ticket.
- The Hocuspocus provider must obtain a fresh ticket before each reconnect
  attempt; this is verified in the first M4 task.
