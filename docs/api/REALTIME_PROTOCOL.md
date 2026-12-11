# SyncSpace — Realtime Protocol (v1)

| | |
|---|---|
| Status | Design for MVP (M3–M5) |
| Version | Protocol version 1 · document 1.3 (2026-12-11) — M3c: the browser client of §10 is implemented; §10.1 now specifies full jitter. M3b: the gateway of §1–§11 and §13–§15 is implemented; adds `conversation.head` (§6.2, §9), `reason` on `session.revoked` (§9) and the clarifications listed in §17 |
| Related | [ADR 0007](../adr/0007-ws-gateway-and-event-envelope.md) · [ADR 0008](../adr/0008-realtime-connection-tickets.md) · [ADR 0009](../adr/0009-message-ordering.md) · [ADR 0010](../adr/0010-collaborative-documents.md) · [API](API.md) |

## 1. Overview

The `realtime` process exposes two WebSocket endpoints:

| Endpoint | Purpose | Protocol |
|---|---|---|
| `wss://<realtime-host>/ws` | Messaging gateway: delivery of message, membership, presence, typing and notification events | The JSON envelope protocol in §3–§11, §13–§15 |
| `wss://<realtime-host>/collab` | Collaborative documents | Hocuspocus/Yjs binary sync protocol (§12) |

Design rules:

1. **Durable writes go over HTTP.** Sending, editing and deleting messages,
   marking read, and every membership change are REST calls
   ([API.md](API.md)). The gateway only *delivers* the resulting events.
   Clients send over the socket only control frames and ephemeral signals
   (subscribe, typing, presence, ping).
2. **The socket is a hint channel; PostgreSQL is the truth.** Every durable
   event can be recovered over HTTP by sequence number, so a lost frame is
   never lost data.
3. **Every frame is validated** with a Zod schema from `@syncspace/contracts`.
4. **A connection belongs to one user and one session**, not to a workspace.
   It subscribes to topics.

### Topics

| Topic | Subscribed how | Carries |
|---|---|---|
| `user:{userId}` | Automatically after `hello` | Notifications, read state, the user's own membership changes, access revocations |
| `workspace:{workspaceId}` | `subscribe` | Presence, workspace membership and role changes, public channel changes |
| `conversation:{conversationId}` | `subscribe` | Messages, typing, conversation membership and settings changes |

## 2. Connection tickets

The browser cannot attach the HttpOnly session cookie to a cross-origin
WebSocket in a way the gateway can trust, and credentials must not appear in
URLs. So `web` exchanges the session for a ticket.

```mermaid
sequenceDiagram
    participant B as Browser
    participant W as web
    participant R as Redis
    participant G as realtime
    B->>W: POST /api/v1/realtime/tickets (session cookie, Origin)
    W->>W: validate session, authorize
    W->>R: SET rt:ticket:{sha256(ticket)} {userId, sessionId, audience, documentId?} EX 30
    W-->>B: 201 { ticket, expiresAt, url }
    B->>G: WebSocket upgrade to url (Origin header)
    G->>G: check Origin is the web app's origin
    G-->>B: 101 Switching Protocols
    B->>G: hello { ticket, ... }
    G->>R: GETDEL rt:ticket:{sha256(ticket)}
    R-->>G: ticket record, or nil
    G->>G: load session row, check not expired
    G-->>B: welcome { connectionId, ... }
```

| Property | Value |
|---|---|
| Format | 32 random bytes, base64url (43 chars). Opaque |
| Storage | Redis key `rt:ticket:{sha256 hex}`, value `{ userId, sessionId, audience, documentId?, issuedAt }`. Only the hash is stored |
| Lifetime | 30 seconds |
| Use | Single use: redeemed with `GETDEL`, which is atomic. A second presentation fails |
| Audience | `gateway` or `collab`. A `collab` ticket is bound to one `documentId`. Until the collaboration server exists (M4) the endpoint issues only `gateway` tickets (`collab` is `422`) and the gateway refuses any other audience with `4001` |
| Binding | The ticket carries the session ID; the connection dies with that session (§9) |
| Transport | Sent in the first frame after the upgrade, never in the URL or a header that proxies log |
| Issuance limit | 30 per minute per user (`ticket` class) |

If Redis is unavailable, ticket issuance returns `503 UNAVAILABLE` and no new
connection can be made; existing durable data is unaffected.

## 3. Handshake (`/ws`)

1. The client obtains a `gateway` ticket and opens the WebSocket.
2. The gateway rejects the upgrade with HTTP 403 unless `Origin` is exactly
   the web app's origin (`APP_ORIGIN`; a missing `Origin` is refused too),
   with 503 while draining, with 429 over the connection-attempt limit (§11)
   and with 404 for any path other than `/ws`.
3. The client must send `hello` within **5 seconds**. Any other first frame,
   or silence, closes the socket (`4002`).
4. The gateway picks the protocol version (no common version: `error`
   `UNSUPPORTED_VERSION` and close `4005`, with the ticket left unspent),
   redeems the ticket (unknown, expired, already used or not of the
   `gateway` audience: close `4001`), loads the session row (missing,
   expired or not the ticket's user: close `4003`) and replies `welcome`.
   The connection is subscribed to `user:{userId}`. If Redis or PostgreSQL
   cannot be reached during these steps the socket closes with `1011`.
5. The client sends `subscribe` for the active workspace and for the
   conversations it is a member of (from
   `GET /api/v1/workspaces/{workspaceId}/conversations`).

`hello`:

```json
{
  "v": 1, "t": "hello", "id": "0193a5b2-7c1e-7a10-9f6b-000000000001",
  "d": { "ticket": "FAKE-TICKET-VALUE", "protocolVersions": [1],
         "clientId": "0193a5b2-7c1e-7a10-9f6b-0000000000aa", "client": "web/1.0.0" }
}
```

`clientId` is a random UUID per browser tab, stable across reconnects of that
tab. `welcome`:

```json
{
  "v": 1, "t": "welcome", "ts": "2026-12-07T10:00:00.000Z",
  "d": { "protocolVersion": 1, "connectionId": "uuid", "userId": "uuid",
         "heartbeatIntervalMs": 25000, "idleTimeoutMs": 60000,
         "sessionExpiresAt": "2026-12-14T10:00:00.000Z",
         "limits": { "maxFrameBytes": 16384, "maxSubscriptions": 500 } }
}
```

## 4. Envelope

Every frame is one UTF-8 JSON text message. Binary frames are a protocol error
on `/ws`.

| Field | Type | Client → server | Server → client | Meaning |
|---|---|---|---|---|
| `v` | integer | required | required | Protocol version (1) |
| `t` | string | required | required | Event type |
| `id` | UUID | required | absent | Client frame ID, echoed in `ack`/`error` as `re` |
| `re` | UUID | absent | on `ack` and `error` | The client frame this answers |
| `ts` | ISO 8601 | absent | required | Server time of emission |
| `topic` | string | absent | on topic events | Topic the event was published on |
| `seq` | integer | absent | on durable conversation events | The conversation's `last_sequence` value assigned to this change |
| `d` | object | required (may be `{}`) | required | Payload |

Maximum size of a client frame is 16 KiB (`limits.maxFrameBytes` in
`welcome`); a larger one closes the connection (`4009`). The WebSocket
library refuses it from the frame header, before the payload is read, so it
never reaches the JSON parser. Server frames are not subject to this limit:
they are bounded by the resources they carry (a message event holds one
message of at most 4,000 characters, which can exceed 16 KiB once escaped).
Unknown `t` from a client yields `error` `UNKNOWN_EVENT`; clients must
silently ignore unknown `t` and unknown properties from the server. Topic
names are compared in lowercase and echoed in that form.

## 5. Client → server events

Every client event is answered by exactly one `ack` or one `error` carrying
`re`, except `ping` (answered by `pong`). Two errors carry no `re`, because
the frame was not read far enough to know its `id`: `INVALID_FRAME` for a
frame that is not JSON, and `RATE_LIMITED` (a refused frame is not parsed).

`typing.start`, `typing.stop` and `presence.set` arrive with M5. Until then
the gateway answers them with `error` `UNKNOWN_EVENT`, sends no
`presence.snapshot` and writes no presence entry; `ping` only keeps the
connection alive.

| `t` | Payload `d` | Ack payload | Behaviour |
|---|---|---|---|
| `hello` | `{ "ticket", "protocolVersions": [1], "clientId", "client"? }` | — (`welcome` instead) | §3. Allowed once, first |
| `subscribe` | `{ "topics": ["workspace:<id>", "conversation:<id>"] }` — 1–200 topics | `{ "results": [ { "topic", "ok": true, "lastSequence"?: 418 } , { "topic", "ok": false, "code": "NOT_FOUND" } ] }` | Each topic is authorized separately (`realtime.subscribe.workspace`, `realtime.subscribe.conversation`). `lastSequence` (conversations only) is the head at subscribe time; a client that is behind runs resync (§10), and a `conversation.head` follows the ack for each conversation whose head is past zero (§9). Subscribing to a workspace triggers a `presence.snapshot` (M5). Re-subscribing to a held topic re-authorizes and succeeds idempotently; if it no longer passes, the result is `NOT_FOUND` and a `subscription.revoked` is sent. `user:` topics are never needed: the caller's own answers `ok`, anyone else's `NOT_FOUND` |
| `unsubscribe` | `{ "topics": ["…"] }` — 1–200 names | `{}` | Unknown topics are ignored; the user topic cannot be unsubscribed |
| `typing.start` | `{ "conversationId": "uuid" }` | `{}` | Requires an active subscription to the conversation. Broadcasts `typing` (`active: true`) to other subscribers. Clients resend every 3 s while typing. Dropped silently if sent more than once per 2 s |
| `typing.stop` | `{ "conversationId": "uuid" }` | `{}` | Broadcasts `typing` (`active: false`). Optional: indicators expire by themselves |
| `presence.set` | `{ "status": "active" }` or `"away"` | `{}` | Per-connection status. Clients send `away` after 5 minutes without input or when the tab is hidden |
| `ping` | `{}` | — (`pong`) | Heartbeat (§8) |

## 6. Server → client events

### 6.1 Control

| `t` | Payload `d` | Meaning |
|---|---|---|
| `welcome` | §3 | Handshake complete |
| `ack` | per request (§5), with `re` | Request succeeded |
| `error` | `{ "code", "message", "retryable": false }`, with `re` when it answers a frame | §7 |
| `pong` | `{}`, with `re` | Heartbeat reply |
| `subscription.revoked` | `{ "topic", "reason": "membership_removed" }` — reasons: `membership_removed`, `workspace_access_revoked`, `conversation_deleted`, `workspace_deleted` | The server removed the subscription. The client drops cached data for the topic and stops showing it |
| `server.draining` | `{ "reconnectAfterMs": 1500 }` | The instance is shutting down. The client reconnects after the delay plus jitter. The socket then closes with `1001` |

### 6.2 Conversation topic (`conversation:{id}`)

Durable events carry `seq`. Their payload is the full current resource, so
applying an event is an upsert.

| `t` | `seq` | Payload `d` | Emitted when |
|---|---|---|---|
| `message.created` | ✅ | `{ "message": Message }` | A message is sent |
| `message.updated` | ✅ | `{ "message": Message }` | A message is edited |
| `message.deleted` | ✅ | `{ "message": Message }` (tombstone) | A message is deleted |
| `conversation.updated` | — | `{ "conversation": Conversation }` | Rename, topic, visibility, archive or unarchive |
| `conversation.member_added` | — | `{ "conversationId", "user": User }` | Someone joins or is added |
| `conversation.member_removed` | — | `{ "conversationId", "userId" }` | Someone leaves or is removed |
| `conversation.deleted` | — | `{ "conversationId" }` | Followed by `subscription.revoked` |
| `conversation.head` | — | `{ "conversationId", "lastSequence": 418 }` | Sent by the gateway to one connection, never published: the conversation's head in PostgreSQL is past the highest `seq` this connection has been sent (§9). The client runs resync (§10.3) if `lastSequence` is ahead of its `localSeq`, and otherwise ignores it |
| `typing` | — | `{ "conversationId", "userId", "active": true, "expiresAt": "…" }` | Ephemeral. `expiresAt` is 6 s after the last `typing.start`. Never sent back to the typing connection |

`Message`, `Conversation` and `User` are the shapes in [API.md](API.md) §2.

### 6.3 Workspace topic (`workspace:{id}`)

| `t` | Payload `d` | Emitted when |
|---|---|---|
| `presence.snapshot` | `{ "workspaceId", "users": [ { "userId", "status": "online" } ] }` — only users who are `online` or `away`; everyone else is offline | Sent to the subscribing connection right after a successful workspace subscribe |
| `presence.changed` | `{ "workspaceId", "userId", "status": "away" }` — `online`, `away` or `offline` | A user's aggregate status changes |
| `member.joined` | `{ "workspaceId", "member": { "user": User, "role", "joinedAt" } }` — a WorkspaceMember without `email` and without `actions` (those depend on the viewer) | Invitation accepted or workspace claimed |
| `member.updated` | `{ "workspaceId", "userId", "role": "admin" }` | Role change |
| `member.removed` | `{ "workspaceId", "userId" }` | Removal or leave |
| `channel.created` | `{ "conversation": Conversation }` | A public channel is created. Private channels are never announced on the workspace topic; their members learn of them through `conversation.joined` |
| `channel.updated` | `{ "conversation": Conversation }` | A public channel is renamed, archived or changes topic |
| `channel.removed` | `{ "conversationId" }` | A public channel is deleted or made private |
| `workspace.updated` | `{ "workspace": Workspace }` | Rename |

Guests subscribed to a workspace topic receive only `workspace.updated` and
the `member.joined`, `member.updated` and `member.removed` events about
themselves; the gateway filters per connection. Whether a connection is
filtered is the policy's answer (the restricted member list of
`member.list`), read on subscribe and on every revalidation. Events about
the other people a guest can see (those who share a conversation with them)
are not relayed: deciding that per event would cost a query per event per
guest, so a guest's client learns of them from `conversation.member_added`
and `conversation.member_removed` on the conversations it holds, and from
refetching the member list. Presence events (M5) follow the same rule.

### 6.4 User topic (`user:{id}`)

| `t` | Payload `d` | Emitted when |
|---|---|---|
| `conversation.joined` | `{ "summary": ConversationSummary }` | The user was added to a conversation, joined one in another tab, or a DM was started with them. The client subscribes to it |
| `conversation.left` | `{ "conversationId" }` | The user left or was removed (accompanied by `subscription.revoked` on connections that held it) |
| `read.updated` | `{ "conversationId", "lastReadSequence": 415, "unreadCount": 0, "mentionCount": 0 }` | The user marked a conversation read on any tab or device |
| `notification.created` | `{ "notification": Notification, "unreadCount": 4 }` | A mention notification was created |
| `notification.read` | `{ "workspaceId", "ids": ["uuid"], "unreadCount": 0 }` — `ids` empty means all | Notifications were marked read on any tab or device |
| `workspace.joined` | `{ "workspace": Workspace }` | The user joined a workspace in another tab |
| `workspace.access_revoked` | `{ "workspaceId", "reason": "removed" }` — `removed`, `left`, `workspace_deleted`, `organization_deleted` | The user lost the workspace. All its subscriptions are revoked |
| `workspace.role_changed` | `{ "workspaceId", "role": "guest" }` | The user's own role changed; the client refetches its conversation list |
| `document.access_changed` | `{ "documentId", "access": "viewer" }` — `manager`, `editor`, `viewer` or `none` | The user's effective access to a document changed |
| `session.expired` | `{ "reason": "revoked" }` — `revoked`, `expired`, `password_changed` | Sent immediately before close `4003` |

### 6.5 Publishing (M3a)

`web` publishes every event of §6.2–§6.4 and every control event of §9 that
a committed change produces, **after the commit**, to these Redis pub/sub
channels; the gateway (M3b) relays topic events unchanged:

| Redis channel | Carries |
|---|---|
| `rt:conv:{conversationId}` | §6.2 events of that conversation (`message.*` with `seq` = the message's `updatedSequence`) |
| `rt:ws:{workspaceId}` | §6.3 events of that workspace (presence arrives with the gateway) |
| `rt:user:{userId}` | §6.4 events for that user (notification events arrive in M5) |
| `rt:control` | §9 control events, without `topic` |

The message is the §4 envelope as JSON, its payload validated with the
contract schema of `@syncspace/contracts` (`toWire`), which also strips
fields the topic may not carry. A service collects events while its
transaction runs and hands them to the publisher only once `COMMIT` has
returned; a refused or rolled-back change publishes nothing. Publishing
never fails a request: if a sequenced event cannot be published, `web`
enqueues one `realtime.republish` job per conversation (IDs and the lowest
failed `seq` only), and the worker re-publishes, from current database
state, every message of that conversation with `updatedSequence` at or
after it (at most 500; clients that are further behind resync, §10.3).
Subscribers ignore a `seq` they already have (§14). Unsequenced events are
not re-published; clients recover them by refetching on reconnect, and the
60 s sweep re-checks access. Private channels never appear on a workspace
topic.

A publish that is lost without failing (the process dies between `COMMIT`
and `PUBLISH`, or Redis drops the message) queues no job. The gateway's
sweep finds it: it compares each subscribed conversation's `last_sequence`
with what the connection was sent and sends `conversation.head` (§9).

`session.revoked` is published by the auth front door of `web`. Before a
request that can end sessions (sign-out, revoke one session, revoke the
other sessions, change password) it reads the IDs of the user's sessions;
after a successful response it reads them again and publishes one
`session.revoked { sessionId, reason }` for each that is gone. A password
change ends every session of the user, the caller's included (Better Auth
issues the caller a new one), with `reason: "password_changed"`.

## 7. Acknowledgement and error semantics

- Each client frame gets one `ack` or one `error` with `re` set to its `id`,
  normally within 1 second. A client treats a frame with no answer after 10
  seconds as failed and may resend it with the **same** `id`; all client
  events are idempotent.
- `subscribe` is partially successful by design: the `ack` lists a result per
  topic. `error` is used only when the frame as a whole is rejected.
- Server events are **not** acknowledged by clients. Delivery is at-most-once
  on the socket and made reliable by sequence-based resync (§10).

| `code` | `retryable` | Meaning | Connection |
|---|---|---|---|
| `INVALID_FRAME` | no | Not JSON, fails the envelope or payload schema, carries a `v` other than the negotiated one, or is a second `hello` | Stays open; third occurrence in 60 s closes `4000`. A binary frame closes `4000` at once |
| `UNKNOWN_EVENT` | no | Unknown `t` | Stays open |
| `UNSUPPORTED_VERSION` | no | No common protocol version | Closes `4005` |
| `NOT_FOUND` | no | Topic does not exist or is outside the user's view | Stays open |
| `FORBIDDEN` | no | Visible but not permitted (not used by any M3 event) | Stays open |
| `NOT_SUBSCRIBED` | no | Typing sent for a conversation without a subscription (M5) | Stays open |
| `LIMIT_REACHED` | no | The `subscribe` frame would take the connection past its subscription limit; nothing in it is subscribed | Stays open |
| `RATE_LIMITED` | yes | Frame rate exceeded; `d.retryAfterMs` set; no `re` | Stays open; the third violation in 60 s closes `4008` |
| `INTERNAL` | yes | Unexpected server error | Stays open |

Close codes:

| Code | Meaning | Client action |
|---|---|---|
| `1000` | Normal closure by the client | None |
| `1001` | Server going away (deploy, drain) | Reconnect after `reconnectAfterMs` + jitter |
| `1011` | Server error, including Redis or PostgreSQL unreachable during the handshake | Reconnect with backoff |
| `4000` | Protocol error | Reconnect with backoff; report to telemetry |
| `4001` | Ticket invalid, expired or already used | Fetch a new ticket and reconnect once; if the ticket request returns 401, go to sign-in |
| `4002` | `hello` not received in time | Reconnect with backoff |
| `4003` | Session revoked or expired | Request a new ticket once. `401`: the session is gone, go to sign-in. `201`: this browser has a newer session (it changed the password itself, which replaces the session), so reconnect with that ticket |
| `4004` | Heartbeat timeout | Reconnect immediately |
| `4005` | Unsupported protocol version | Do not reconnect; prompt a page reload |
| `4008` | Rate limit abuse | Reconnect after 30 s |
| `4009` | Frame too large | Reconnect with backoff; report to telemetry |
| `4011` | Too many connections for this user; this was the oldest | Do not reconnect automatically; show "open in another tab" with a reconnect button |

## 8. Heartbeat and stale-connection cleanup

- The client sends `ping` every `heartbeatIntervalMs` (25 s). The server
  answers `pong`. A client that receives nothing for 10 s after a `ping`
  considers the connection dead, closes it and reconnects.
- The server closes any connection from which it has received no frame for
  `idleTimeoutMs` (60 s) with `4004`.
- Independently, the server sends a WebSocket protocol-level ping every 30 s
  and terminates sockets that miss two pongs, which catches half-open TCP
  connections.
- From M5, each received `ping` refreshes the connection's presence entry in Redis
  (TTL 60 s). If an instance crashes, its connections' entries simply expire;
  a sweeper on every instance removes expired entries every 15 s and emits
  `presence.changed` for users whose aggregate status changed.
- On close, the gateway synchronously removes the connection's subscriptions
  (and, from M5, its typing state and presence entry). The instance
  unsubscribes from a Redis channel when its last local subscriber is gone.
- On graceful shutdown the instance reports not-ready, stops accepting
  upgrades (503), sends `server.draining` to all connections, waits up to
  10 s for them to leave, then closes whoever is left (unfinished
  handshakes included) with `1001` and exits 0. Events are still delivered
  during the wait. The wait is never longer than the process's shutdown
  budget minus 2 s (`SHUTDOWN_TIMEOUT_MS`). Jittered reconnect delays
  prevent a thundering herd.
- **Redis connection loss.** Each instance holds one Redis connection in
  subscriber mode for all its sockets, subscribed to a channel only while a
  local connection holds the topic. If that connection drops, client sockets
  stay open, the instance reports not-ready (`/readyz` check `subscriber`)
  and new handshakes close with `1011`. On reconnect it resubscribes every
  held channel and immediately revalidates every connection (§9), which
  revokes what was revoked meanwhile and sends `conversation.head` for every
  conversation that moved.

### Presence model

- Redis sorted set `presence:{workspaceId}`: member `{userId}|{connectionId}`,
  score = expiry time; hash `presence:status:{workspaceId}`: same member →
  `active` or `away`. A connection has an entry for each workspace topic it
  subscribes to.
- A user's aggregate status: `online` if any live connection is `active`;
  `away` if all live connections are `away`; `offline` if there are none.
- Presence is ephemeral: never written to PostgreSQL. After a Redis loss it
  rebuilds within one heartbeat interval.

## 9. Authorization and revocation on live connections

Authorization is checked when a subscription is made and enforced for as long
as it lives.

**On subscribe**: the gateway calls `@syncspace/authz` with facts read from
PostgreSQL for every topic in the frame. Nothing from the client other than
the topic ID is trusted. A workspace ID or conversation ID from another tenant
yields `NOT_FOUND`, as does every other refusal: a client cannot tell a topic
that does not exist from one it may not see. The facts for all topics of a
frame come from one statement per topic kind. The order is: authorize;
subscribe at Redis and record the subscription; then read the facts once
more. A change committed before that second read is seen by it, and one
committed after it is published after the subscription existed, so neither a
revocation nor a message can fall between the head reported in the ack and
the first event delivered.

**Push revocation**: whenever `web` commits a change that can reduce access,
it publishes a control event on the Redis channel `rt:control` after the
commit. Every `realtime` instance applies it to its local connections:

| Control event | Published when | Gateway action | Collaboration server action |
|---|---|---|---|
| `session.revoked { sessionId, reason }` — `revoked` or `password_changed` | Sign-out, session revocation, password change (§6.5) | Send `session.expired` with that reason, close `4003` | Close the session's document connections |
| `workspace.access_revoked { workspaceId, userId }` | Member removed or left; organization member removed | Drop the user's subscriptions to the workspace and its conversations; send `subscription.revoked` (`workspace_access_revoked`) for each; clear presence (M5) | Close the user's connections to documents of that workspace |
| `workspace.revoked_all { workspaceId }` | Workspace or organization soft-deleted | Same, for every user, with reason `workspace_deleted` | Close all connections to its documents |
| `workspace.role_changed { workspaceId, userId }` | Role change | Re-authorize the user's subscriptions in that workspace now (one revalidation of each of the user's connections that holds a topic of the workspace); revoke those that now fail; apply the guest filter of §6.3 from then on | Re-authorize the user's document connections; close or switch to read-only |
| `conversation.access_revoked { conversationId, userId }` | Removed from or left a conversation | Drop the subscription; send `subscription.revoked` (`membership_removed`) | — |
| `conversation.revoked_all { conversationId }` | Conversation soft-deleted | Send `subscription.revoked` (`conversation_deleted`) to all subscribers | — |
| `document.access_changed { documentId, userId? }` | Grant changed or removed, `workspace_access` lowered, document deleted (`userId` absent means everyone) | Send `document.access_changed` on the user topic | Re-authorize: close with "access revoked", or switch the connection to read-only |

The topic events that accompany a revocation (`workspace.access_revoked`,
`workspace.role_changed` and `conversation.left` on the user topic,
`conversation.deleted` on the conversation topic) are published by `web`
with the change (§6.5) and relayed like any other event; the gateway
originates only `subscription.revoked` and `session.expired`. After a
`subscription.revoked` nothing further is delivered for that topic.

**Pull revalidation (safety net)**: Redis pub/sub is at-most-once, so a
control event can be lost. Every instance therefore re-validates each
connection every **60 seconds**, staggered (the first run of a connection is
at a random point of the interval): the session still exists and is
unexpired; each subscription and document connection still passes the policy.
Failures are handled exactly like the corresponding control event
(`membership_removed` for a conversation, `workspace_access_revoked` for a
workspace). This bounds the worst-case revocation delay at 60 s (NFR-013).

One revalidation is **at most three statements, whatever the number of
subscriptions**: the session row; one set-based statement over every
subscribed workspace (the caller's workspace and organization roles); one
set-based statement over every subscribed conversation (its workspace, kind,
visibility, the caller's role and membership, and `last_sequence`). A
statement is skipped when the connection holds no topic of its kind. The
statements run one after another on a single pool connection (since M3c;
run concurrently, as in M3b, one sweep held three connections). The
decisions are made by `@syncspace/authz` from those rows. If PostgreSQL
cannot be reached nothing is decided and the next run retries.

**Head hints**: the gateway keeps, per subscription to a conversation, the
highest sequence that connection has been sent (as an event's `seq`, or as a
hint). After a subscribe, and on every revalidation, it compares that with
the conversation's `last_sequence` from the same statement; if the database
is ahead it sends `conversation.head { conversationId, lastSequence }`
(§6.2) once for that head. This is what repairs a publish that was lost
without an error, for which no republish job exists (§6.5): the client
learns of the change within one revalidation interval and fetches it with
the sync endpoint (§10.3). A hint is advisory and carries no data.

**Fan-out filtering**: before delivering a conversation event the gateway only
checks local subscription state, which the two mechanisms above keep correct.

**Session expiry**: at `sessionExpiresAt` the gateway revalidates the
connection, whatever the interval; if the session was not extended, it sends
`session.expired` (`expired`) and closes `4003`.

Target: p95 ≤ 2 s from commit to the last event delivered to the revoked user.

## 10. Reconnect and resync

### 10.1 Reconnect

1. On any close code that allows it, the client waits a time drawn uniformly
   from `[0, min(30 s, 0.5 s × 2^attempt))` (full jitter; attempt resets after
   60 s of stable connection), or `reconnectAfterMs` plus up to 1 s of jitter
   after a drain. A `Retry-After` from the ticket endpoint is honoured when it
   is longer.
2. It requests a **new ticket** over HTTP. A `401` means the session is gone:
   stop and go to sign-in.
3. It connects, sends `hello` with the same `clientId`, and resubscribes.
4. It runs resync.

While the browser reports that it is offline the client makes no attempts; it
tries again at once on the `online` event and when the tab gains focus. Focus
also cuts a backoff wait short. The "reconnect immediately" and "reconnect
once" actions of §7 (`4001`, `4003`, `4004`) skip the wait once per stable
connection; a second such close in a row waits for the backoff, so a gateway
that keeps refusing cannot be hammered.

The browser client is `apps/web/src/features/realtime/connection.ts`. It reads
frames with `parseServerEvent` (`@syncspace/contracts`), which applies §4 and
§15 from the receiving side: an unknown event type, an unknown error code or
revocation reason, and extra payload fields are all tolerated, and a frame
that does not fit is dropped rather than closing the connection.

There is no server-side session resumption or event replay buffer: the server
keeps no per-client queue. Recovery is entirely sequence-based.

### 10.2 Gap detection

For each conversation the client stores `localSeq`: the highest `seq` it has
applied contiguously.

- An event with `seq == localSeq + 1` is applied and `localSeq` advances.
- An event with `seq <= localSeq` is a duplicate and is dropped (§14).
- An event with `seq > localSeq + 1` reveals a gap. The client buffers the
  event, waits 250 ms for late frames, then runs resync for that conversation.

### 10.3 Resync

Resync is triggered by: a gap; a `subscribe` ack or a `conversation.head`
whose `lastSequence` is ahead of `localSeq`; reconnect; the tab regaining
focus or becoming visible; and an HTTP send response whose `sequence` is
ahead of `localSeq + 1`. While a resync is running, further triggers are
folded into it.

```mermaid
sequenceDiagram
    participant C as Client
    participant W as web (HTTP)
    C->>W: GET /api/v1/conversations/{id}/sync?after={localSeq}
    alt lastSequence - after <= 2000
        W-->>C: 200 { data: [messages with updatedSequence > after], lastSequence, hasMore }
        C->>C: upsert each message by id; localSeq = max(updatedSequence)
        opt hasMore
            C->>W: GET .../sync?after={localSeq}
        end
        C->>C: apply buffered events with seq > localSeq, in order
    else too far behind
        W-->>C: 409 SYNC_RESET_REQUIRED
        C->>C: discard cached messages for the conversation
        C->>W: GET /api/v1/conversations/{id}/messages (newest page)
        C->>C: localSeq = lastSequence from the response
    end
```

Because edits and deletions also take a sequence number and bump the
message's `updatedSequence`, a single "changed after N" query returns new
messages, edits and tombstones alike (ADR 0009).

After a reconnect the client also refetches
`GET /api/v1/workspaces/{workspaceId}/conversations` to learn about
conversations it joined or lost while offline, and
`GET /api/v1/notifications?workspaceId=…&unreadOnly=true`. Non-sequenced
events (membership, settings, presence) are recovered by these refetches and
by `presence.snapshot`.

## 11. Limits and rate limits

| Limit | Value | On violation |
|---|---|---|
| Client frame size | 16 KiB | Close `4009`, before the frame is parsed |
| Client frames | 30 per 10 s per connection (token bucket; `hello` is not counted) | `error RATE_LIMITED` and the frame is not parsed; the third violation in 60 s closes `4008` |
| `typing.start` | 1 per 2 s per conversation per connection | Dropped silently |
| Topics per `subscribe` frame | 200 | `error INVALID_FRAME` |
| Subscriptions per connection | 500, not counting the automatic user topic | `error LIMIT_REACHED` for the whole frame |
| Connections per user | 10 per gateway instance | The oldest on that instance is closed with `4011` |
| Connection attempts | 20 upgrades per minute per IP (shared across instances through Redis; in-memory per instance if Redis is down) | HTTP 429 on upgrade, with `Retry-After` |
| Time to `hello` | 5 s | Close `4002` |
| Send buffer per connection | 1 MiB of unsent data | Connection terminated (slow consumer); the client reconnects and resyncs |

The connection cap is counted per instance because instances share nothing
but Redis pub/sub (ADR 0011) and the MVP runs one instance; with several
instances behind a load balancer a user could hold up to 10 connections on
each. The client IP is taken from the last `X-Forwarded-For` entry when the
gateway runs behind the trusted proxy (`TRUST_PROXY`), otherwise from the
socket.

## 12. Collaboration socket (`/collab`)

Documents use Hocuspocus's own wire protocol (Yjs sync and awareness messages
in binary frames), not the JSON envelope. SyncSpace specifies only the parts
it controls.

| Aspect | Specification |
|---|---|
| Document name | `doc:{documentId}` |
| Authentication | The Hocuspocus provider's credential is a `collab` ticket (§2) bound to that `documentId`, fetched immediately before each connect or reconnect. The server's `onAuthenticate` hook redeems it with `GETDEL`, loads the session and calls the policy |
| Authorization | `document.read` is required to connect. Without `document.edit` the connection is read-only: the server discards its document updates. Awareness (cursor, name, colour) is allowed for read-only connections |
| Load | `document_states.state` is loaded when the first client opens the document. No row means an empty document |
| Store | Debounced: 2 s after the last change, at most 10 s after the first unsaved change, and when the last client disconnects. Upserts `document_states` (`state`, `size_bytes`, `snapshot_pending = true`) and bumps `documents.updated_at` at most once a minute |
| Size limit | A state over 5 MiB is not stored; the offending update is rejected and the client shows "document too large" |
| Awareness identity | The server overwrites the awareness `user` field with the authenticated user's ID and name; clients cannot impersonate another cursor |
| Revocation | §9: on `document.access_changed`, `workspace.access_revoked`, `workspace.role_changed` and `session.revoked` the server re-runs the policy for the affected connections and closes them or makes them read-only. The 60 s sweep applies too |
| Offline edits | The client keeps unsynced updates in memory and Yjs merges them on reconnect. If access was reduced meanwhile, the server discards them and the client shows that the changes could not be saved |
| Snapshots | Taken from `document_states` by the worker; restore is applied on the server as a normal edit ([API.md](API.md) §4.7) |
| Internal control | `web` calls `POST /internal/documents/{documentId}/flush` and `/restore` on the `realtime` private port, authenticated with an HMAC over the request using a shared key; not reachable from the internet |

## 13. Multi-tab and multi-device behaviour

- Each tab has its own connection, ticket and `clientId`. Nothing is shared
  between tabs in the browser; the server is the coordination point.
- **Sent messages**: the sending tab shows the message optimistically, keyed by
  `clientMessageId`. The HTTP response and the `message.created` event may
  arrive in either order; both are reconciled by `clientMessageId` and then by
  `id`. The user's other tabs receive `message.created` like anyone else.
- **Read state**: marking read in one tab emits `read.updated` on the user
  topic; all tabs update their badges. `lastReadSequence` only moves forward.
- **Notifications**: `notification.created` and `notification.read` reach
  every tab.
- **Presence**: aggregated over all of a user's connections (§8). Closing one
  of two tabs does not change the user's status.
- **Typing**: per user per conversation. If two tabs type, others see one
  indicator.
- **Sign-out** in one tab revokes the session; every tab's socket closes with
  `4003`, the ticket request that follows answers `401` and the UI returns to
  sign-in. After a **password change** every socket of the user closes with
  `4003` (`password_changed`); the browser that made the change has a new
  session, gets a ticket and reconnects, every other one goes to sign-in.
- **Connection cap**: the eleventh connection on an instance closes the
  oldest with `4011`.

## 14. Duplicate handling

| Duplicate source | Handling |
|---|---|
| Client retries a send after a timeout | `clientMessageId` plus the unique constraint `(conversation_id, author_id, client_message_id)`; the server returns the original message with `200` |
| The same durable event arrives by socket and by resync | Dropped by the `seq <= localSeq` rule; applying it anyway would be harmless because events are full-state upserts keyed by message `id` and guarded by `updatedSequence` (an older `updatedSequence` never overwrites a newer one) |
| A Redis publish is retried by the `realtime.republish` job | Same rule |
| Client resends a control frame with the same `id` | `subscribe`, `unsubscribe`, `typing.*` and `presence.set` are idempotent |
| Mention fan-out job retried | Unique `(user_id, message_id, kind)` on `notifications` |
| Ticket presented twice | Second `GETDEL` returns nil → close `4001` |

## 15. Protocol versioning

- `v` is a single integer. The client lists the versions it supports in
  `hello`; the server picks the highest common one, reports it in `welcome`
  and uses it for the whole connection.
- **Compatible changes** do not change `v`: new server event types, new
  optional payload properties, new error codes, new close codes in the 4xxx
  range. Clients must ignore what they do not understand.
- **Breaking changes** (removing or renaming an event or property, changing a
  type or the meaning of a field, new required client behaviour) increment
  `v`. The server supports versions N and N−1 for at least 90 days.
- A client with no common version receives `error UNSUPPORTED_VERSION` and
  close `4005`, and prompts a reload to fetch the current client.
- The Zod schemas for each version live in
  `packages/contracts/src/realtime/v{n}/`; contract tests replay recorded
  frames of every supported version against the gateway.

## 16. Tables used by the realtime process

| Table | Use |
|---|---|
| `sessions` | Validate the session behind a ticket; expiry and revocation sweep |
| `users` | Name for awareness and event payloads |
| `workspaces`, `workspace_members` | Authorize workspace subscriptions; role for policy decisions |
| `organizations`, `organization_members` | A soft-deleted organization hides its workspaces; the organization role is a policy fact for workspace topics |
| `conversations`, `conversation_members` | Authorize conversation subscriptions; `last_sequence` in the subscribe ack and for head hints |
| `documents`, `document_members` | Authorize document connections |
| `document_states` | Load and store Yjs state |
| `document_snapshots` | Written by the internal restore endpoint (`pre_restore`) |

The gateway never writes to `messages`, `message_mentions`, `notifications` or
`audit_log`; those are written by `web` and `worker`, whose events it relays.
The messaging gateway writes to no table at all: every statement it issues
is a `SELECT`.

## 17. Changes in document 1.2 (M3b)

What implementing the gateway added to or corrected in this document. None
of it changes `v`: the additions are compatible changes in the sense of §15.

| Section | Change | Reason |
|---|---|---|
| §6.2, §9, §10.3 | New event `conversation.head` and the head-hint rule | A publish lost without an error left clients stale until their next reconnect or focus; the sweep already reads each conversation row, so the head costs nothing more |
| §9, §6.5 | `session.revoked` carries `reason`; how `web` finds the sessions a request ended | `session.expired` has a `password_changed` reason the gateway could not otherwise know. Better Auth's password change deletes every session and issues a new one, so the sessions are found by reading the rows before and after |
| §7, §13 | Close `4003`: request a ticket once before going to sign-in | The tab that changed the password holds a valid new session; "do not reconnect" would have signed it out of realtime |
| §4, §11 | The 16 KiB limit applies to client frames only | A message event with a 4,000-character body can exceed 16 KiB; the previous text ("both directions") could not be honoured |
| §5 | `typing.*` and `presence.set` are `UNKNOWN_EVENT` until M5; no presence entries | Presence and typing are M5 scope |
| §6.3 | Guests receive membership events about themselves only | Relaying events about "users visible to them" needs a query per event per guest |
| §9 | The gateway originates only `subscription.revoked` and `session.expired`; the accompanying topic events come from `web` | That is what M3a publishes (§6.5); the table read as if the gateway sent them |
| §9 | The subscribe order (authorize, subscribe, re-read) and the three-statement bound of a revalidation | Stated so that they can be tested (ROADMAP M3 criterion 18) |
| §3, §7 | Upgrade answers 404 and 429; `1011` when a store is unreachable during the handshake; the version is negotiated before the ticket is spent | Not stated before |
| §5, §7, §11 | `RATE_LIMITED` and non-JSON `INVALID_FRAME` carry no `re`; `LIMIT_REACHED` refuses the whole frame; the user topic is not counted | A refused frame is not parsed |
| §8 | Drain wait bounded by the shutdown budget; behaviour on Redis connection loss | Not stated before |
| §11 | The per-user connection cap is per instance | Instances share only Redis pub/sub (ADR 0011) |
| §10.1 | Backoff uses full jitter instead of ±50 %; immediate reconnects are limited to one per stable connection; no attempts while the browser is offline | With ±50 % every client of a restarted gateway waits at least half the step, so reconnects still arrive in waves; full jitter spreads them over the whole interval. The other two were not stated |
| §10.3 | Resync on every return to the tab, not only after 30 s hidden | The 30 s threshold saved one small request per return and left a reader who glanced away looking at a list that might be stale; the request is one indexed read that usually returns nothing |
| §16 | `organizations` and `organization_members` are read | Workspace policy facts include the organization role and its soft-deletion |
