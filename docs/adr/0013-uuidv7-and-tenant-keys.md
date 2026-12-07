# ADR 0013: UUIDv7 primary keys and `workspace_id` on tenant-owned tables

- Status: Accepted
- Date: 2026-12-07

## Context

Identifiers appear in URLs, API payloads, realtime topics and logs. They must
not reveal counts or be enumerable, should be creatable by any process
without coordination, and should index well in PostgreSQL. Separately, in a
multi-tenant database every access path must be scoped to a tenant, and the
schema should make an unscoped or cross-tenant reference hard to write.

## Decision

**Primary keys**

- Entity tables use `uuid` primary keys holding **UUIDv7** values (time-
  ordered: 48-bit millisecond timestamp followed by random bits).
- IDs are generated in the application with the `uuid` package (14.0.3,
  `v7()`), so an ID is known before the insert. Each `id` column also
  defaults to PostgreSQL 18's built-in `uuidv7()`.
- Better Auth is configured to generate UUIDv7 IDs for its tables.
- Pure join tables use composite primary keys instead of a surrogate ID.
- Ordering guarantees never rely on IDs. Message order comes from the
  per-conversation sequence (ADR 0009). IDs are used as keyset cursors only
  where approximate creation order is sufficient (notifications, audit log,
  invitations, snapshots).

**Tenant key**

- **Every tenant-owned table carries `workspace_id NOT NULL`.**
- Parents expose `UNIQUE (workspace_id, id)`. Children reference them with
  **composite foreign keys** `(workspace_id, parent_id)`, so a child row
  cannot reference a parent in another workspace.
- The rule has no exceptions among tenant-owned tables. In particular
  `message_mentions` and `notifications` reference
  `messages (workspace_id, id)`, and `document_states` and
  `document_snapshots` reference `documents (workspace_id, id)`.
- Membership-dependent tables (`conversation_members`, `document_members`,
  `notifications`) reference `workspace_members (workspace_id, user_id)` with
  `ON DELETE CASCADE`: removing a workspace membership removes all derived
  access in the same statement.
- Repository functions take `workspaceId` as a required argument and include
  it in every predicate.
- Identity tables (`users`, `sessions`, `accounts`, `verifications`) and
  `organizations` are not tenant-owned and have no `workspace_id`.

## Alternatives considered

| Alternative | Why not |
|---|---|
| `bigserial` / identity columns | Enumerable and reveal volume; need the database to mint an ID; awkward for client-generated idempotency and for any future multi-writer topology. |
| UUIDv4 | Random insertion order fragments B-tree indexes and hurts cache locality on large tables such as `messages`. |
| ULID, KSUID, nanoid | Similar properties to UUIDv7 but not a native PostgreSQL type; stored as text or need custom casts. UUIDv7 is standardized (RFC 9562) and fits the `uuid` type. |
| Tenant scoping only in application code | A single forgotten predicate becomes a cross-tenant leak with nothing behind it. |
| Row-level security as the tenant boundary | See ADR 0005: session variables on pooled connections and split logic. Kept as a possible additional layer later. |
| Schema or database per tenant | Operationally heavy (migrations × tenants) and unnecessary at this scale. |
| Tenant key at organization level | Permissions resolve at workspace level (ADR 0005); the tenant key matches the permission boundary. |

## Consequences

- IDs are safe to expose, unguessable in practice (though authorization never
  relies on that) and insert in near-sequential order.
- A UUIDv7 embeds its creation time to the millisecond. That is acceptable
  for all current entities; nothing whose creation time is sensitive uses its
  ID as a public handle (invitation links use a separate random credential).
- Composite foreign keys add one unique index per parent table and slightly
  wider child indexes. In exchange, the database rejects cross-tenant
  references even if application code is wrong.
- The most expensive instance is `UNIQUE (workspace_id, id)` on `messages`,
  the largest table: one more index to maintain on every insert. UUIDv7 keeps
  inserts into it append-mostly within a workspace, and the write cost is
  accepted for a uniform rule. It is measured in the MR load test (NFR-001).
- `workspace_id` is denormalized onto children. It is immutable after insert,
  so it cannot drift.
- Deleting a workspace (after the soft-delete window) cascades through every
  tenant-owned table by foreign key.
- Requires PostgreSQL 18 for the `uuidv7()` default; application-side
  generation works on any version if that ever needs to change.
