# SyncSpace — Realtime Protocol (v1)

| | |
|---|---|
| Status | Design for MVP (M3–M5) |
| Version | Protocol version 1 · document 1.1 (2026-12-11) — M3a: §6.5 publishing implemented in `web` |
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
    G->>G: check Origin against allowlist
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
| Audience | `gateway` or `collab`. A `collab` ticket is bound to one `documentId` |
| Binding | The ticket carries the session ID; the connection dies with that session (§9) |
| Transport | Sent in the first frame after the upgrade, never in the URL or a header that proxies log |
| Issuance limit | 30 per minute per user (`ticket` class) |

If Redis is unavailable, ticket issuance returns `503 UNAVAILABLE` and no new
connection can be made; existing durable data is unaffected.

## 3. Handshake (`/ws`)

1. The client obtains a `gateway` ticket and opens the WebSocket.
2. The gateway rejects the upgrade with HTTP 403 if `Origin` is not in the
   allowlist, and with 503 while draining.
3. The client must send `hello` within **5 seconds**. Any other first frame,
   or silence, closes the socket (`4002`).
4. The gateway redeems the ticket, loads the session, picks the protocol
   version and replies `welcome`. The connection is subscribed to
   `user:{userId}`.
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

Maximum frame size is 16 KiB in both directions; a larger client frame closes
the connection (`4009`). Unknown `t` from a client yields `error`
`UNKNOWN_EVENT`; clients must silently ignore unknown `t` and unknown
properties from the server.

## 5. Client → server events

Every client event is answered by exactly one `ack` or one `error` carrying
`re`, except `ping` (answered by `pong`).

| `t` | Payload `d` | Ack payload | Behaviour |
|---|---|---|---|
| `hello` | `{ "ticket", "protocolVersions": [1], "clientId", "client"? }` | — (`welcome` instead) | §3. Allowed once, first |
| `subscribe` | `{ "topics": ["workspace:<id>", "conversation:<id>"] }` — 1–200 topics | `{ "results": [ { "topic", "ok": true, "lastSequence"?: 418 } , { "topic", "ok": false, "code": "NOT_FOUND" } ] }` | Each topic is authorized separately (`realtime.subscribe.workspace`, `realtime.subscribe.conversation`). `lastSequence` (conversations only) is the head at subscribe time; a client that is behind runs resync (§10). Subscribing to a workspace triggers a `presence.snapshot`. Re-subscribing to a held topic re-authorizes and succeeds idempotently |
| `unsubscribe` | `{ "topics": ["…"] }` | `{}` | Unknown topics are ignored |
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

Guests subscribed to a workspace topic receive only `workspace.updated`,
`member.removed` for themselves and presence/member events about users visible
to them (`member.list` rule); the gateway filters per connection.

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
topic. `session.revoked` is published from M3b, with the gateway.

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
| `INVALID_FRAME` | no | Not JSON, or fails the envelope or payload schema | Stays open; third occurrence in 60 s closes `4000` |
| `UNKNOWN_EVENT` | no | Unknown `t` | Stays open |
| `UNSUPPORTED_VERSION` | no | No common protocol version | Closes `4005` |
| `NOT_FOUND` | no | Topic does not exist or is outside the user's view | Stays open |
| `FORBIDDEN` | no | Visible but not permitted | Stays open |
| `NOT_SUBSCRIBED` | no | Typing sent for a conversation without a subscription | Stays open |
| `LIMIT_REACHED` | no | Subscription limit exceeded | Stays open |
| `RATE_LIMITED` | yes | Frame rate exceeded; `d.retryAfterMs` set | Stays open; persistent abuse closes `4008` |
| `INTERNAL` | yes | Unexpected server error | Stays open |

Close codes:

| Code | Meaning | Client action |
|---|---|---|
| `1000` | Normal closure by the client | None |
| `1001` | Server going away (deploy, drain) | Reconnect after `reconnectAfterMs` + jitter |
| `1011` | Server error | Reconnect with backoff |
| `4000` | Protocol error | Reconnect with backoff; report to telemetry |
| `4001` | Ticket invalid, expired or already used | Fetch a new ticket and reconnect once; if the ticket request returns 401, go to sign-in |
| `4002` | `hello` not received in time | Reconnect with backoff |
| `4003` | Session revoked or expired | Do not reconnect; go to sign-in |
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
- Each received `ping` refreshes the connection's presence entry in Redis
  (TTL 60 s). If an instance crashes, its connections' entries simply expire;
  a sweeper on every instance removes expired entries every 15 s and emits
  `presence.changed` for users whose aggregate status changed.
- On close, the gateway synchronously removes the connection's subscriptions,
  typing state and presence entry.
- On graceful shutdown the instance stops accepting upgrades, sends
  `server.draining` to all connections, waits up to 10 s, then closes them
  with `1001`. Jittered reconnect delays prevent a thundering herd.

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
yields `NOT_FOUND`.

**Push revocation**: whenever `web` commits a change that can reduce access,
it publishes a control event on the Redis channel `rt:control` after the
commit. Every `realtime` instance applies it to its local connections:

| Control event | Published when | Gateway action | Collaboration server action |
|---|---|---|---|
| `session.revoked { sessionId }` | Sign-out, session revocation, password change | Send `session.expired`, close `4003` | Close the session's document connections |
| `workspace.access_revoked { workspaceId, userId }` | Member removed or left; organization member removed | Drop the user's subscriptions to the workspace and its conversations; send `subscription.revoked` for each and `workspace.access_revoked`; clear presence | Close the user's connections to documents of that workspace |
| `workspace.revoked_all { workspaceId }` | Workspace or organization soft-deleted | Same, for every user | Close all connections to its documents |
| `workspace.role_changed { workspaceId, userId }` | Role change | Re-authorize the user's subscriptions in that workspace; revoke those that now fail; send `workspace.role_changed` | Re-authorize the user's document connections; close or switch to read-only |
| `conversation.access_revoked { conversationId, userId }` | Removed from or left a conversation | Drop the subscription; send `subscription.revoked` and `conversation.left` | — |
| `conversation.revoked_all { conversationId }` | Conversation soft-deleted | Send `conversation.deleted` and `subscription.revoked` to all subscribers | — |
| `document.access_changed { documentId, userId? }` | Grant changed or removed, `workspace_access` lowered, document deleted (`userId` absent means everyone) | Send `document.access_changed` on the user topic | Re-authorize: close with "access revoked", or switch the connection to read-only |

**Pull revalidation (safety net)**: Redis pub/sub is at-most-once, so a
control event can be lost. Every instance therefore re-validates each
connection every **60 seconds**, staggered: the session still exists and is
unexpired; each subscription and document connection still passes the policy.
Failures are handled exactly like the corresponding control event. This bounds
the worst-case revocation delay at 60 s (NFR-013).

**Fan-out filtering**: before delivering a conversation event the gateway only
checks local subscription state, which the two mechanisms above keep correct.

**Session expiry**: at `sessionExpiresAt` the gateway re-reads the session; if
it was not extended, it sends `session.expired` and closes `4003`.

Target: p95 ≤ 2 s from commit to the last event delivered to the revoked user.

## 10. Reconnect and resync

### 10.1 Reconnect

1. On any close code that allows it, the client waits
   `min(30 s, 0.5 s × 2^attempt)` with ±50 % jitter (attempt resets after 60 s
   of stable connection), or `reconnectAfterMs` after a drain.
2. It requests a **new ticket** over HTTP. A `401` means the session is gone:
   stop and go to sign-in.
3. It connects, sends `hello` with the same `clientId`, and resubscribes.
4. It runs resync.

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

Resync is triggered by: a gap; a `subscribe` ack whose `lastSequence` is ahead
of `localSeq`; reconnect; the tab becoming visible after more than 30 s
hidden; and an HTTP send response whose `sequence` is ahead of
`localSeq + 1`.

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
| Frame size | 16 KiB | Close `4009` |
| Client frames | 30 per 10 s per connection (token bucket) | `error RATE_LIMITED`; 3 violations in 60 s close `4008` |
| `typing.start` | 1 per 2 s per conversation per connection | Dropped silently |
| Topics per `subscribe` frame | 200 | `error INVALID_FRAME` |
| Subscriptions per connection | 500 | `error LIMIT_REACHED` |
| Connections per user | 10 | The oldest is closed with `4011` |
| Connection attempts | 20 upgrades per minute per IP | HTTP 429 on upgrade |
| Time to `hello` | 5 s | Close `4002` |
| Send buffer per connection | 1 MiB of unsent data | Connection terminated (slow consumer); the client reconnects and resyncs |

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
  `4003` and the UI returns to sign-in.
- **Connection cap**: the eleventh connection closes the oldest with `4011`.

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
| `conversations`, `conversation_members` | Authorize conversation subscriptions; `last_sequence` in the subscribe ack |
| `documents`, `document_members` | Authorize document connections |
| `document_states` | Load and store Yjs state |
| `document_snapshots` | Written by the internal restore endpoint (`pre_restore`) |

The gateway never writes to `messages`, `message_mentions`, `notifications` or
`audit_log`; those are written by `web` and `worker`, whose events it relays.
