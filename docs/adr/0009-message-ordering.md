# ADR 0009: Message ordering, idempotency and resync by sequence

- Status: Accepted
- Date: 2026-12-07

## Context

Members of a conversation must see the same messages in the same order
(FR-037). Clients retry sends over unreliable networks, sockets drop frames,
laptops sleep, and Redis pub/sub is at-most-once. Timestamps cannot define
order: clocks differ between instances and two messages can share a
timestamp. UUIDv7 IDs are only approximately ordered across writers. The
client also needs a cheap, exact way to know whether it has missed anything.

## Decision

1. **Per-conversation sequence.** `conversations.last_sequence` is a `bigint`
   counter. A writer increments it and uses the new value **in the same
   transaction as the insert**:

   ```sql
   UPDATE conversations
      SET last_sequence = last_sequence + 1
    WHERE id = $1
   RETURNING last_sequence;
   ```

   The row lock serializes writers per conversation, so values are strictly
   increasing and gap-free in commit order. `messages` has
   `UNIQUE (conversation_id, sequence)`.

2. **Idempotency key.** The client generates `clientMessageId` (a UUID) per
   message. `UNIQUE (conversation_id, author_id, client_message_id)` turns a
   retried send into a no-op that returns the original message.

3. **Gap detection.** Realtime events for a conversation carry `seq`. A
   client that sees `seq > localSeq + 1` knows it missed something.

4. **Resync over HTTP by "after sequence N".**
   `GET /api/v1/conversations/{id}/sync?after=N` returns what changed after N.
   The socket never replays.

## Refinements made in Phase 0

- **Edits and deletions also take a sequence number.** The counter numbers
  every durable change to a conversation's messages, not only inserts. Each
  message stores `sequence` (assigned at creation; defines display order and
  read positions) and `updated_sequence` (the value of its latest create,
  edit or delete). Resync is then one indexed query —
  `WHERE conversation_id = $1 AND updated_sequence > $2 ORDER BY updated_sequence` —
  which returns new messages, edits and tombstones alike. Without this, a
  client that was offline during an edit or deletion would never learn of it.
- Consequently message `sequence` values are strictly increasing but **not
  contiguous** (an edit consumes a number). Unread counts are therefore
  computed by counting messages after the read position (an index-only range
  scan capped at 100), not by subtraction;
  `conversations.last_message_sequence` gives an O(1) "anything unread?" test.
  *Implementation note (M3a, 2026-12-11):* the server returns the exact
  count without a cap, still by an index-only range scan
  (`messages_conversation_sequence_key … INCLUDE (author_id, deleted_at)`),
  and clients display more than 99 as "99+" (FR-041). The decision —
  counting rows, not subtracting sequences — is unchanged; the cap moved to
  display only. A conversation with a very large unread backlog costs a
  longer scan; that is accepted for the MVP's sizes.
- A resync range larger than 2,000 changes returns `SYNC_RESET_REQUIRED`; the
  client discards its cache for that conversation and loads the newest page.
- Events are published to Redis **after commit**; a failed publish is retried
  by the `realtime.republish` job.

## Refinement made in M3b: head hints

*Added 2026-12-11. The decision above is unchanged; this closes a gap in how
clients learn that they are behind.*

The republish job repairs a publish that **failed**. It cannot repair one
that was **lost without failing**: `web` dies between `COMMIT` and
`PUBLISH`, or Redis accepts the message and drops it (pub/sub is
at-most-once, and an instance whose subscriber connection is reconnecting
receives nothing). No job is queued, the next event may be a long time
coming, and until then nothing tells a connected client that the
conversation moved: gap detection needs a later event to arrive, and the
other resync triggers (reconnect, the tab becoming visible) may not happen
on an open, visible tab.

So the gateway tells the client. For each subscription to a conversation it
remembers the highest sequence that connection has been sent. After a
subscribe, and on every 60 s revalidation (which already reads each
subscribed conversation's row to re-check access), it compares that with
`conversations.last_sequence`; when the database is ahead it sends
`conversation.head { conversationId, lastSequence }` to that connection,
once per head, and the client resyncs over HTTP if it is behind
(REALTIME_PROTOCOL §6.2, §9, §10.3). After a Redis reconnect the instance
revalidates every connection at once.

- The hint carries no data and needs no ordering guarantee: it is a prompt
  to run the same sync query, so the source of truth and the order stay in
  PostgreSQL.
- It costs no extra statement: `last_sequence` is one more column of the
  set-based statement the sweep runs anyway (three statements per connection
  whatever the number of subscriptions).
- The worst-case staleness of a connected client after a silently lost
  publish drops from "until the next event, reconnect or focus" to one
  revalidation interval (60 s).
- Rejected: a per-connection replay buffer in the gateway (see the
  alternatives below), and an outbox table polled by the worker, which would
  make every publish reliable at the cost of a second write path and a
  polling loop; the hint reaches the same end state with the mechanism
  already in place.

## Alternatives considered

| Alternative | Why not |
|---|---|
| Order by server timestamp | Not unique, not monotonic across instances; no way to detect a gap. |
| Order by UUIDv7 message ID | Roughly time-ordered but generated before commit and on different hosts; does not reflect commit order and gives no gap detection. |
| One global PostgreSQL sequence | Monotonic but not gap-free per conversation, and values become visible out of commit order, so "after N" can skip a row that commits late. |
| `SELECT max(sequence) + 1` | Racy without a lock; the counter row is that lock, made explicit. |
| Advisory locks per conversation | Equivalent serialization but a second mechanism; the counter row is needed anyway. |
| A separate event-log table for edits and deletes | Works, but doubles the storage and query paths for the same information that `updated_sequence` provides. |
| Server-side replay buffers per connection | State in the gateway, bounded memory, lost on restart; HTTP resync from the source of truth is simpler and always correct. |
| Sending over the socket with acknowledgements | See ADR 0007. |

## Consequences

- A single total order per conversation that is identical for every member
  and survives restarts.
- Exactly-once effect for sends from the user's point of view: retries are
  safe, and duplicates from the socket or resync are dropped by `seq` or
  upserted harmlessly by message ID.
- Writes to one conversation are serialized. Throughput per conversation is
  bounded by the single-row update rate, far above MVP needs; transactions
  are kept short (no network calls inside).
- Delivery order equals commit order **per conversation** even though
  publishing happens after commit, because clients order by `seq`, buffer
  briefly on a gap, and resync when a gap persists.
- Read positions are message sequences; "mark read up to N" is monotonic and
  conflict-free across tabs.
- The same counter can number thread replies and reaction changes later
  (M6) without protocol changes.
