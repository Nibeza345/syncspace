# SyncSpace — Database Schema

| | |
|---|---|
| Status | Design for MVP (M1–M5); deferred tables sketched in §6 |
| Version | 1.5 (2026-12-11) — M3a: `conversations`, `conversation_members`, `messages`, `message_mentions` and the `invitation_channels` conversation FK migrated, default channels backfilled (`0004_messaging`) |
| Engine | PostgreSQL 18 (one database, schema `public`; pg-boss owns schema `pgboss`) |
| Related | [ADR 0006](../adr/0006-drizzle-orm.md) · [ADR 0009](../adr/0009-message-ordering.md) · [ADR 0013](../adr/0013-uuidv7-and-tenant-keys.md) · [API](../api/API.md) |

## 1. Conventions

- **Names**: tables plural `snake_case`; columns `snake_case`. Drizzle maps them
  to camelCase in TypeScript.
- **Primary keys**: `uuid`, UUIDv7, generated in the application (`uuid`
  package, `v7()`) so the ID is known before insert. Every `id` column also has
  `DEFAULT uuidv7()` (built into PostgreSQL 18) as a safety net for manual
  inserts. Join tables use composite primary keys.
- **Time**: every timestamp is `timestamptz`, stored in UTC, default `now()`.
- **Tenant key**: every tenant-owned table carries `workspace_id uuid NOT NULL`.
  Where a child references a parent inside the same workspace, the foreign key
  is **composite** — `(workspace_id, parent_id) → parent(workspace_id, id)` —
  so the database itself rejects a row that points across tenants. Parents
  therefore have a `UNIQUE (workspace_id, id)` constraint. There are no
  exceptions among tenant-owned tables: every reference from one tenant-owned
  row to another is composite. References to `users` are simple, because
  users are not tenant-owned.
- **Enums** are PostgreSQL enum types (listed in §2).
- **Text limits** are `CHECK (char_length(col) <= n)` on `text` columns.
- **Case-insensitive uniqueness** uses unique indexes on `lower(col)`.
- **Identity tables** (`users`, `sessions`, `accounts`, `verifications`) are
  owned by Better Auth. Their shape follows Better Auth's core schema,
  configured with plural table names, snake_case columns and UUIDv7 IDs.
  SyncSpace reads them but writes them only through Better Auth, except
  `users.name`.
- **Workspace filter**: every query on a tenant-owned table includes
  `workspace_id` in its predicate. The only reads that span workspaces are
  user-scoped by design: "my workspaces" (`workspace_members_user_idx`) and
  the memberships removed with an organization member, each of which is
  then deleted with its own `workspace_id` filter
  (`packages/db/src/tenancy.ts`).
- **Soft-deleted parents** are invisible: every read path joins the live
  workspace and its live organization (`deleted_at IS NULL` on both).
- **Roles**: the application connects as `syncspace_app` (DML only, no DDL; on
  `audit_log` only `INSERT` and `SELECT`). Migrations and purge jobs run as
  `syncspace_owner`.

## 2. Enum types

| Type | Values |
|---|---|
| `org_role` | `owner`, `member` |
| `workspace_role` | `owner`, `admin`, `member`, `guest` |
| `conversation_kind` | `channel`, `dm`, `group_dm` |
| `conversation_visibility` | `public`, `private` |
| `document_workspace_access` | `none`, `view`, `edit` |
| `document_role` | `viewer`, `editor`, `manager` |
| `snapshot_kind` | `auto`, `manual`, `pre_restore` |
| `notification_kind` | `mention` |

## 3. Entity-relationship diagram

```mermaid
erDiagram
    users ||--o{ sessions : has
    users ||--o{ accounts : has
    users ||--o{ organization_members : "belongs via"
    organizations ||--o{ organization_members : has
    organizations ||--o{ workspaces : contains
    workspaces ||--o{ workspace_members : has
    users ||--o{ workspace_members : "belongs via"
    workspaces ||--o{ invitations : issues
    invitations ||--o{ invitation_channels : grants
    conversations ||--o{ invitation_channels : "granted by"
    workspaces ||--o{ conversations : contains
    conversations ||--o{ conversation_members : has
    workspace_members ||--o{ conversation_members : "joins as"
    conversations ||--o{ messages : contains
    users ||--o{ messages : authors
    messages ||--o{ message_mentions : mentions
    users ||--o{ message_mentions : "mentioned in"
    messages ||--o{ notifications : triggers
    users ||--o{ notifications : receives
    workspaces ||--o{ documents : contains
    documents ||--o{ document_members : "shared via"
    workspace_members ||--o{ document_members : "granted as"
    documents ||--|| document_states : "current state"
    documents ||--o{ document_snapshots : "version history"
    workspaces ||--o{ audit_log : records

    users {
        uuid id PK
        text email UK
        text name
    }
    sessions {
        uuid id PK
        uuid user_id FK
        text token UK
        timestamptz expires_at
    }
    accounts {
        uuid id PK
        uuid user_id FK
        text provider_id
        text account_id
    }
    organizations {
        uuid id PK
        text slug UK
        timestamptz deleted_at
    }
    organization_members {
        uuid organization_id PK
        uuid user_id PK
        org_role role
    }
    workspaces {
        uuid id PK
        uuid organization_id FK
        text slug
        timestamptz deleted_at
    }
    workspace_members {
        uuid workspace_id PK
        uuid user_id PK
        workspace_role role
    }
    invitations {
        uuid id PK
        uuid workspace_id FK
        bytea token_hash UK
        workspace_role role
        timestamptz expires_at
    }
    invitation_channels {
        uuid invitation_id PK
        uuid conversation_id PK
    }
    conversations {
        uuid id PK
        uuid workspace_id FK
        conversation_kind kind
        conversation_visibility visibility
        bigint last_sequence
        timestamptz deleted_at
    }
    conversation_members {
        uuid conversation_id PK
        uuid user_id PK
        uuid workspace_id FK
        bigint last_read_sequence
    }
    messages {
        uuid id PK
        uuid workspace_id FK
        uuid conversation_id FK
        bigint sequence
        bigint updated_sequence
        uuid author_id FK
        uuid client_message_id
        timestamptz deleted_at
    }
    message_mentions {
        uuid message_id PK, FK
        uuid user_id PK, FK
        uuid workspace_id FK
    }
    notifications {
        uuid id PK
        uuid workspace_id FK
        uuid user_id FK
        uuid message_id FK
        timestamptz read_at
    }
    documents {
        uuid id PK
        uuid workspace_id FK
        document_workspace_access workspace_access
        timestamptz deleted_at
    }
    document_members {
        uuid document_id PK
        uuid user_id PK
        uuid workspace_id FK
        document_role role
    }
    document_states {
        uuid document_id PK, FK
        uuid workspace_id FK
        bytea state
    }
    document_snapshots {
        uuid id PK
        uuid document_id FK
        uuid workspace_id FK
        snapshot_kind kind
        bytea state
    }
    audit_log {
        uuid id PK
        uuid workspace_id
        uuid actor_id
        text action
    }
```

## 4. MVP tables

Notation: **NN** = `NOT NULL`. "On delete" describes what happens to rows of
this table when the referenced row is deleted.

### 4.1 `users` (Better Auth)

| Column | Type | Null | Default | Notes |
|---|---|---|---|---|
| `id` | uuid | NN | `uuidv7()` | PK |
| `name` | text | NN | | Display name, 1–80 chars (`CHECK`) |
| `email` | text | NN | | Stored lowercased; 3–254 chars (`CHECK`) |
| `email_verified` | boolean | NN | `false` | Always `false` in the MVP (PRD A-01) |
| `image` | text | null | | Unused until M7 |
| `created_at` | timestamptz | NN | `now()` | |
| `updated_at` | timestamptz | NN | `now()` | |

- Unique: `users_email_key` on `lower(email)` — serves sign-in lookup and
  sign-up uniqueness.
- Checks: `users_name_length` (`char_length(name) BETWEEN 1 AND 80`),
  `users_email_length` (`char_length(email) BETWEEN 3 AND 254`) and
  `users_email_lowercase` (`email = lower(email)`). Better Auth lowercases
  emails before writing; the check makes the database refuse any path that
  does not, so the unique index and the stored value always agree.
- Migration: `0001_identity.sql` (M1b) creates the four identity tables.
- Soft delete: none. See §5 for account erasure.

### 4.2 `sessions` (Better Auth)

| Column | Type | Null | Default | Notes |
|---|---|---|---|---|
| `id` | uuid | NN | `uuidv7()` | PK. This is the "session ID" bound into realtime tickets |
| `user_id` | uuid | NN | | FK → `users(id)` ON DELETE CASCADE |
| `token` | text | NN | | Session credential carried in the signed cookie |
| `expires_at` | timestamptz | NN | | 7-day sliding expiry |
| `ip_address` | text | null | | |
| `user_agent` | text | null | | |
| `created_at` | timestamptz | NN | `now()` | |
| `updated_at` | timestamptz | NN | `now()` | Last refresh |

- Unique: `sessions_token_key (token)` — serves the per-request session lookup.
- Index: `sessions_user_id_idx (user_id)` — list my sessions; revoke all for a user.
- Index: `sessions_expires_at_idx (expires_at)` — `sessions.cleanup` job.
- Rows are hard-deleted on sign-out, revocation and expiry.

### 4.3 `accounts` (Better Auth)

| Column | Type | Null | Default | Notes |
|---|---|---|---|---|
| `id` | uuid | NN | `uuidv7()` | PK |
| `user_id` | uuid | NN | | FK → `users(id)` ON DELETE CASCADE |
| `provider_id` | text | NN | | `credential` in the MVP |
| `account_id` | text | NN | | For `credential`: the user ID |
| `password` | text | null | | scrypt hash; set for `credential` |
| `access_token`, `refresh_token`, `id_token`, `scope` | text | null | | OAuth (M10); null in the MVP |
| `access_token_expires_at`, `refresh_token_expires_at` | timestamptz | null | | OAuth (M10) |
| `created_at`, `updated_at` | timestamptz | NN | `now()` | |

- Unique: `accounts_provider_account_key (provider_id, account_id)`.
- Index: `accounts_user_id_idx (user_id)` — credential lookup at sign-in.

### 4.4 `verifications` (Better Auth)

| Column | Type | Null | Default | Notes |
|---|---|---|---|---|
| `id` | uuid | NN | `uuidv7()` | PK |
| `identifier` | text | NN | | |
| `value` | text | NN | | |
| `expires_at` | timestamptz | NN | | |
| `created_at`, `updated_at` | timestamptz | NN | `now()` | |

- Index: `verifications_identifier_idx (identifier)`.
- Required by Better Auth's core schema. No MVP flow writes to it; it is used
  from M10 (email verification, password reset).

### 4.5 `organizations`

| Column | Type | Null | Default | Notes |
|---|---|---|---|---|
| `id` | uuid | NN | `uuidv7()` | PK |
| `name` | text | NN | | 1–80 chars |
| `slug` | text | NN | | 3–40 chars, `^[a-z0-9](-?[a-z0-9])*$` |
| `created_by` | uuid | NN | | FK → `users(id)` ON DELETE RESTRICT |
| `created_at`, `updated_at` | timestamptz | NN | `now()` | |
| `deleted_at` | timestamptz | null | | Soft delete |

- Unique: `organizations_slug_key (slug) WHERE deleted_at IS NULL` — slug lookup and uniqueness.
- Index: `organizations_deleted_at_idx (deleted_at) WHERE deleted_at IS NOT NULL` — purge job.
- Index: `organizations_created_by_idx (created_by)` — the per-creator limit of API §5 (10 organizations).
- Checks: `organizations_name_length` (1–80), `organizations_slug_length` (3–40), `organizations_slug_format` (the pattern above). Reserved slugs (`api`, `w`, `settings`, `admin`, `auth`, `sign-in`, `sign-up`) are rejected by the contract, not the database.

### 4.6 `organization_members`

| Column | Type | Null | Default | Notes |
|---|---|---|---|---|
| `organization_id` | uuid | NN | | PK part; FK → `organizations(id)` ON DELETE CASCADE |
| `user_id` | uuid | NN | | PK part; FK → `users(id)` ON DELETE CASCADE |
| `role` | org_role | NN | `member` | |
| `created_at` | timestamptz | NN | `now()` | |

- PK `(organization_id, user_id)` — membership check; list members of an organization.
- Index: `organization_members_user_idx (user_id)` — "my organizations".
- Invariant (service, in a transaction that locks the organization row): at
  least one `owner` per organization.
- Hard delete. Removing a row also deletes the user's `workspace_members` rows
  for every workspace of the organization, in the same transaction.

### 4.7 `workspaces`

| Column | Type | Null | Default | Notes |
|---|---|---|---|---|
| `id` | uuid | NN | `uuidv7()` | PK |
| `organization_id` | uuid | NN | | FK → `organizations(id)` ON DELETE CASCADE |
| `name` | text | NN | | 1–80 chars |
| `slug` | text | NN | | Same rule as organization slug |
| `created_by` | uuid | NN | | FK → `users(id)` ON DELETE RESTRICT |
| `created_at`, `updated_at` | timestamptz | NN | `now()` | |
| `deleted_at` | timestamptz | null | | Soft delete |

- Unique: `workspaces_org_slug_key (organization_id, slug) WHERE deleted_at IS NULL` — slug routing; list workspaces of an organization.
- Index: `workspaces_deleted_at_idx (deleted_at) WHERE deleted_at IS NOT NULL` — purge job.
- Checks: `workspaces_name_length`, `workspaces_slug_length`, `workspaces_slug_format` (same rules as organizations).

### 4.8 `workspace_members`

The single source of truth for resource permissions.

| Column | Type | Null | Default | Notes |
|---|---|---|---|---|
| `workspace_id` | uuid | NN | | PK part; FK → `workspaces(id)` ON DELETE CASCADE |
| `user_id` | uuid | NN | | PK part; FK → `users(id)` ON DELETE CASCADE |
| `role` | workspace_role | NN | | |
| `invited_by` | uuid | null | | FK → `users(id)` ON DELETE SET NULL |
| `invitation_id` | uuid | null | | FK → `invitations(id)` ON DELETE SET NULL. Added by migration `0003_invitations` (M2b) |
| `joined_at` | timestamptz | NN | `now()` | |

- PK `(workspace_id, user_id)` — the policy lookup on every request; member list.
- Index: `workspace_members_user_idx (user_id)` — "my workspaces".
- Index: `workspace_members_owner_idx (workspace_id) WHERE role = 'owner'` — last-owner check.
- Invariant (service, transaction locking the workspace row): at least one `owner`.
- Hard delete. Deleting a row cascades to `conversation_members`,
  `document_members` and `notifications` for that user in that workspace.
  History of the membership lives in `audit_log`.

### 4.9 `invitations`

| Column | Type | Null | Default | Notes |
|---|---|---|---|---|
| `id` | uuid | NN | `uuidv7()` | PK |
| `workspace_id` | uuid | NN | | FK → `workspaces(id)` ON DELETE CASCADE |
| `role` | workspace_role | NN | | `CHECK (role IN ('member','guest'))` |
| `token_hash` | bytea | NN | | SHA-256 of the 32-byte random invitation credential. The credential itself is never stored |
| `created_by` | uuid | NN | | FK → `users(id)` ON DELETE RESTRICT |
| `expires_at` | timestamptz | NN | | |
| `max_uses` | integer | NN | `1` | `CHECK (max_uses BETWEEN 1 AND 100)` |
| `use_count` | integer | NN | `0` | `CHECK (use_count BETWEEN 0 AND max_uses)` |
| `revoked_at` | timestamptz | null | | |
| `revoked_by` | uuid | null | | FK → `users(id)` ON DELETE SET NULL |
| `created_at` | timestamptz | NN | `now()` | |

- Unique: `invitations_token_hash_key (token_hash)` — preview and accept lookup.
- Unique: `(workspace_id, id)` — target of composite FKs.
- Index: `invitations_workspace_idx (workspace_id, id DESC)` — list invitations.
- Checks: `invitations_role`, `invitations_max_uses`, `invitations_use_count`
  (as in the table), and `invitations_token_hash_length`
  (`octet_length(token_hash) = 32`), so only a SHA-256 can be stored.
- Migration `0003_invitations` (M2b); `tenancy-schema.int.test.ts` asserts
  every constraint above.
- Acceptance is one statement:
  `UPDATE invitations SET use_count = use_count + 1 WHERE token_hash = $1 AND revoked_at IS NULL AND expires_at > now() AND use_count < max_uses RETURNING …`,
  so concurrent accepts cannot exceed `max_uses`.
- No soft delete: revocation sets `revoked_at`. Rows are purged 90 days after
  expiry or revocation.

### 4.10 `invitation_channels`

Channels a guest invitation grants on acceptance.

| Column | Type | Null | Default | Notes |
|---|---|---|---|---|
| `invitation_id` | uuid | NN | | PK part |
| `conversation_id` | uuid | NN | | PK part |
| `workspace_id` | uuid | NN | | |

- FK `(workspace_id, invitation_id) → invitations(workspace_id, id)` ON DELETE CASCADE.
- FK `invitation_channels_conversation_fk (workspace_id, conversation_id) → conversations(workspace_id, id)` ON DELETE CASCADE.
  Added by migration `0004_messaging` (M3a) with `conversations`; until then
  the table had its primary key and the invitation FK and stayed empty.
  The composite key means a grant can only name a channel of the
  invitation's own workspace. A soft-deleted or archived channel keeps its
  grant row; acceptance skips it (API §4.4).
- PK `(invitation_id, conversation_id)` — load grants on accept.

### 4.11 `conversations`

Channels, direct messages and group messages share one table so that messages,
read state, sequencing and realtime topics have one implementation.

| Column | Type | Null | Default | Notes |
|---|---|---|---|---|
| `id` | uuid | NN | `uuidv7()` | PK |
| `workspace_id` | uuid | NN | | FK → `workspaces(id)` ON DELETE CASCADE |
| `kind` | conversation_kind | NN | | |
| `visibility` | conversation_visibility | NN | | `CHECK (kind = 'channel' OR visibility = 'private')` |
| `name` | text | null | | Channels only: 1–80 chars, `^[a-z0-9][a-z0-9-]*$`. `CHECK ((kind = 'channel') = (name IS NOT NULL))` |
| `topic` | text | null | | ≤ 250 chars |
| `is_default` | boolean | NN | `false` | The `general` channel |
| `dm_key` | text | null | | `dm`/`group_dm` only: lowercase hex SHA-256 of the participant user IDs (the creator included), lowercased, sorted and joined with `,`. `CHECK ((kind = 'channel') = (dm_key IS NULL))` |
| `last_sequence` | bigint | NN | `0` | Per-conversation event counter (ADR 0009) |
| `last_message_sequence` | bigint | NN | `0` | `sequence` of the newest message |
| `last_message_at` | timestamptz | null | | |
| `created_by` | uuid | NN | | FK → `users(id)` ON DELETE RESTRICT |
| `created_at`, `updated_at` | timestamptz | NN | `now()` | |
| `archived_at` | timestamptz | null | | Read-only when set |
| `deleted_at` | timestamptz | null | | Soft delete |

- Unique: `(workspace_id, id)` — target of composite FKs.
- Unique: `conversations_channel_name_key (workspace_id, lower(name)) WHERE kind = 'channel' AND deleted_at IS NULL` — channel name uniqueness; lookup by name.
- Unique: `conversations_dm_key (workspace_id, dm_key) WHERE dm_key IS NOT NULL` — DM de-duplication on create.
  The key is computed once, at creation, from the participant set and never
  changes, even if a participant's `conversation_members` row later
  disappears. See "DM membership restore" in §4.12.
- Unique: `conversations_default_key (workspace_id) WHERE is_default` — one default channel per workspace; auto-join lookup.
- Index: `conversations_public_idx (workspace_id, name) WHERE kind = 'channel' AND visibility = 'public' AND deleted_at IS NULL` — browse public channels.
- Index: `conversations_deleted_at_idx (deleted_at) WHERE deleted_at IS NOT NULL` — purge job.
- Checks (named as in the migration): `conversations_visibility`,
  `conversations_name_kind`, `conversations_name_format`,
  `conversations_topic_length` and `conversations_dm_key_kind` (as in the
  table), plus three that make invalid states unrepresentable:
  `conversations_dm_key_format` (`dm_key ~ '^[0-9a-f]{64}$'`),
  `conversations_default_public_channel` (`NOT is_default OR (kind = 'channel' AND visibility = 'public')`)
  and `conversations_sequences`
  (`0 <= last_message_sequence <= last_sequence`).
- **Default channel.** Creating a workspace (with an organization, or in an
  existing one) creates its `general` channel (`is_default`, public) in the
  same transaction and adds the creator. Migration `0004_messaging` ends with
  a hand-written backfill: every live workspace gets its default channel,
  created by the workspace's creator, and every current member except guests
  joins it with `last_read_sequence` at the head. `messaging-schema.int.test.ts`
  migrates a seeded database from the M2 schema and asserts exactly one
  default channel per live workspace with the right members.
- Migration `0004_messaging` (M3a); `messaging-schema.int.test.ts` asserts
  every constraint, index and foreign-key action of §4.10–§4.14.

### 4.12 `conversation_members`

| Column | Type | Null | Default | Notes |
|---|---|---|---|---|
| `conversation_id` | uuid | NN | | PK part |
| `user_id` | uuid | NN | | PK part |
| `workspace_id` | uuid | NN | | |
| `last_read_sequence` | bigint | NN | `0` | Highest message `sequence` the user has read |
| `last_read_at` | timestamptz | null | | |
| `added_by` | uuid | null | | FK → `users(id)` ON DELETE SET NULL |
| `joined_at` | timestamptz | NN | `now()` | |

- FK `(workspace_id, conversation_id) → conversations(workspace_id, id)` ON DELETE CASCADE.
- FK `(workspace_id, user_id) → workspace_members(workspace_id, user_id)` ON DELETE CASCADE — losing workspace membership removes all conversation memberships.
- PK `(conversation_id, user_id)` — the authorization lookup for read, send and subscribe; member list.
- Index: `conversation_members_user_idx (workspace_id, user_id)` — "my conversations in this workspace" (sidebar); FK cascade.
- Check: `conversation_members_last_read (last_read_sequence >= 0)`.
- Read position moves forward only:
  `UPDATE conversation_members SET last_read_sequence = greatest(last_read_sequence, least($seq, conversations.last_message_sequence))`.
  Sending a message advances the author's position to it.
- Hard delete. When a workspace membership ends, the service deletes the
  rows explicitly in the same transaction (after locking the conversations,
  ARCHITECTURE §8.1); the FK cascade is the backstop.

**DM membership restore.** A participant's row in a `dm` or `group_dm` can go
missing: removal from the workspace cascades it away, and the person may later
rejoin. The conversation and its `dm_key` remain. When `dm.create` resolves to
an existing `dm_key`, the service — in the same transaction — inserts the
missing `conversation_members` row of **every participant the key was computed
from who is a current workspace member**: the requester and the other keyed
participants alike. Participants who are not current workspace members are
skipped and can be restored by a later `dm.create` once they have rejoined.
Each restored row gets `last_read_sequence = conversations.last_message_sequence`
(the current head), so nothing sent before or during the absence counts as
unread, `last_read_at = now()` and `added_by` = the requester. Rows that exist
are left untouched. History from before the absence is visible again, as it
would be to any member. The inserts use `ON CONFLICT DO NOTHING`, so two
concurrent `dm.create` calls for the same key restore each row once.

**Last member of a private channel.** A private channel (`kind = 'channel'`,
`visibility = 'private'`) must never become unreachable with zero members:

- *Leaving*: the last remaining member cannot leave
  (`409 LAST_MEMBER`); they must archive or delete the channel instead. The
  same error applies when the last member is the target of a member-removal
  request on the channel.
- *Removal from the workspace*: when a workspace membership ends (removal,
  leave, or organization-member removal), the service first finds private
  channels in which that user is the only member and soft-deletes them
  (`deleted_at = now()`) in the same transaction, before the cascade removes
  the membership rows. One `audit_log` entry per channel is written with
  action `conversation.orphan_deleted`, the acting user (or none for system
  actions) and the channel ID. The normal 30-day purge then applies.
- The check and the delete run under a row lock on the conversation
  (`SELECT … FOR UPDATE`), so two concurrent leaves cannot both succeed.
- Public channels may have zero members (anyone with the role can still
  join). DMs and group DMs cannot be left at all.

### 4.13 `messages`

| Column | Type | Null | Default | Notes |
|---|---|---|---|---|
| `id` | uuid | NN | `uuidv7()` | PK |
| `workspace_id` | uuid | NN | | |
| `conversation_id` | uuid | NN | | |
| `sequence` | bigint | NN | | Conversation counter value at creation. `CHECK (sequence > 0)` |
| `updated_sequence` | bigint | NN | | Counter value of the latest create/edit/delete. `CHECK (updated_sequence >= sequence)` |
| `author_id` | uuid | NN | | FK → `users(id)` ON DELETE RESTRICT |
| `client_message_id` | uuid | NN | | Client-generated idempotency key |
| `body` | text | NN | | ≤ 4,000 chars. `CHECK (deleted_at IS NULL OR body = '')` |
| `edited_at` | timestamptz | null | | |
| `deleted_at` | timestamptz | null | | Tombstone |
| `deleted_by` | uuid | null | | FK → `users(id)` ON DELETE SET NULL |
| `created_at` | timestamptz | NN | `now()` | |

- FK `(workspace_id, conversation_id) → conversations(workspace_id, id)` ON DELETE CASCADE.
- Unique: `messages_workspace_id_key (workspace_id, id)` — target of the composite FKs from `message_mentions` and `notifications`.
- Unique: `messages_conversation_sequence_key (conversation_id, sequence) INCLUDE (author_id, deleted_at)` — history pages (`ORDER BY sequence DESC`), and index-only unread counts. The `INCLUDE` clause is hand-written in the migration.
- Unread count (exact): `count(*) WHERE conversation_id = $1 AND sequence > last_read_sequence AND deleted_at IS NULL AND author_id <> $me`
  — an index-only range scan of the key above. The server does not cap it;
  clients display more than 99 as "99+" (FR-041). Mention count: the same
  range joined to `message_mentions` by primary key.
- Checks (named as in the migration): `messages_sequence_positive`,
  `messages_updated_sequence`, `messages_body_length` (`char_length(body) <= 4000`)
  and `messages_tombstone_body`. The API trims bodies and requires 1–4,000
  characters; the database allows `''` only for tombstones.
- Unique: `messages_idempotency_key (conversation_id, author_id, client_message_id)` — duplicate-send detection.
- Index: `messages_conversation_updated_idx (conversation_id, updated_sequence)` — resync "everything changed after N".
- Sequence assignment (same transaction as the insert):
  `UPDATE conversations SET last_sequence = last_sequence + 1, … WHERE id = $1 RETURNING last_sequence`.
  The row lock serializes writers per conversation; the send takes it first
  (`SELECT … FOR UPDATE`), then looks up `messages_idempotency_key`, so a
  repeated `clientMessageId` returns the original without consuming a
  sequence. Edits and deletes take a new counter value into
  `updated_sequence` and leave `last_message_sequence` unchanged.
- Soft delete: tombstone. The row stays, `body` is set to `''`, mentions and
  notifications for it are deleted. Tombstones are permanent until the
  conversation is purged.

### 4.14 `message_mentions`

The validated set of users a message mentions: `<@user-id>` tokens in the
body that name a current member of the conversation when it was sent or
edited, never the author, at most 50 per message. Mentions of anyone else
(including non-members who could preview a public channel) are not stored.
An edit replaces the set; a tombstone deletes it.

| Column | Type | Null | Default | Notes |
|---|---|---|---|---|
| `message_id` | uuid | NN | | PK part |
| `user_id` | uuid | NN | | PK part; FK → `users(id)` ON DELETE CASCADE |
| `workspace_id` | uuid | NN | | |
| `created_at` | timestamptz | NN | `now()` | |

- FK `(workspace_id, message_id) → messages(workspace_id, id)` ON DELETE CASCADE.
- PK `(message_id, user_id)` — load mentions with a message; diff on edit.
- Hard delete.

### 4.15 `notifications`

| Column | Type | Null | Default | Notes |
|---|---|---|---|---|
| `id` | uuid | NN | `uuidv7()` | PK |
| `workspace_id` | uuid | NN | | |
| `user_id` | uuid | NN | | Recipient |
| `kind` | notification_kind | NN | | `mention` in the MVP |
| `actor_id` | uuid | NN | | FK → `users(id)` ON DELETE CASCADE |
| `conversation_id` | uuid | NN | | |
| `message_id` | uuid | NN | | |
| `read_at` | timestamptz | null | | |
| `created_at` | timestamptz | NN | `now()` | |

- FK `(workspace_id, user_id) → workspace_members(workspace_id, user_id)` ON DELETE CASCADE.
- FK `(workspace_id, conversation_id) → conversations(workspace_id, id)` ON DELETE CASCADE.
- FK `(workspace_id, message_id) → messages(workspace_id, id)` ON DELETE CASCADE.
- Unique: `notifications_dedupe_key (user_id, message_id, kind)` — makes the fan-out job idempotent.
- Index: `notifications_user_idx (user_id, workspace_id, id DESC)` — notification list, newest first, keyset on `id`.
- Index: `notifications_unread_idx (user_id, workspace_id) WHERE read_at IS NULL` — unread badge count.
- Hard delete. When a user is removed from a conversation, their notifications
  for it are deleted in the same transaction. Read notifications older than 90
  days are pruned.

### 4.16 `documents`

| Column | Type | Null | Default | Notes |
|---|---|---|---|---|
| `id` | uuid | NN | `uuidv7()` | PK |
| `workspace_id` | uuid | NN | | FK → `workspaces(id)` ON DELETE CASCADE |
| `title` | text | NN | | 1–200 chars |
| `workspace_access` | document_workspace_access | NN | `edit` | Applies to owners, admins and members; never to guests |
| `created_by` | uuid | NN | | FK → `users(id)` ON DELETE RESTRICT |
| `created_at` | timestamptz | NN | `now()` | |
| `updated_at` | timestamptz | NN | `now()` | Bumped on metadata change and, at most once a minute, on content change |
| `deleted_at` | timestamptz | null | | Soft delete |

- Unique: `(workspace_id, id)` — target of composite FKs.
- Index: `documents_workspace_idx (workspace_id, updated_at DESC) WHERE deleted_at IS NULL` — document list.
- Index: `documents_deleted_at_idx (deleted_at) WHERE deleted_at IS NOT NULL` — purge job.

### 4.17 `document_members`

| Column | Type | Null | Default | Notes |
|---|---|---|---|---|
| `document_id` | uuid | NN | | PK part |
| `user_id` | uuid | NN | | PK part |
| `workspace_id` | uuid | NN | | |
| `role` | document_role | NN | | |
| `granted_by` | uuid | null | | FK → `users(id)` ON DELETE SET NULL |
| `created_at` | timestamptz | NN | `now()` | |

- FK `(workspace_id, document_id) → documents(workspace_id, id)` ON DELETE CASCADE.
- FK `(workspace_id, user_id) → workspace_members(workspace_id, user_id)` ON DELETE CASCADE.
- PK `(document_id, user_id)` — the per-user grant lookup in the policy; access list.
- Index: `document_members_user_idx (workspace_id, user_id)` — documents shared with a user (the only path for guests); FK cascade.
- Invariant (service, transaction locking the document row): at least one
  `manager`. Member removal transfers management first (PRD J4).
- Hard delete.

### 4.18 `document_states`

The current merged Yjs state of each document.

| Column | Type | Null | Default | Notes |
|---|---|---|---|---|
| `document_id` | uuid | NN | | PK |
| `workspace_id` | uuid | NN | | |
| `state` | bytea | NN | | `Y.encodeStateAsUpdate(doc)` |
| `size_bytes` | integer | NN | | `CHECK (size_bytes <= 5242880)` |
| `snapshot_pending` | boolean | NN | `true` | Set on every store, cleared by the snapshot job |
| `last_snapshot_at` | timestamptz | null | | |
| `updated_at` | timestamptz | NN | `now()` | |

- FK `(workspace_id, document_id) → documents(workspace_id, id)` ON DELETE CASCADE.
- PK `(document_id)` — load on open, upsert on store.
- Index: `document_states_snapshot_idx (last_snapshot_at NULLS FIRST) WHERE snapshot_pending` — the `documents.snapshot` job's work list.
- A row is created on the first store; a document with no row is empty.

### 4.19 `document_snapshots`

| Column | Type | Null | Default | Notes |
|---|---|---|---|---|
| `id` | uuid | NN | `uuidv7()` | PK |
| `document_id` | uuid | NN | | |
| `workspace_id` | uuid | NN | | |
| `kind` | snapshot_kind | NN | | |
| `label` | text | null | | ≤ 120 chars; manual snapshots |
| `state` | bytea | NN | | Full Yjs state at snapshot time |
| `size_bytes` | integer | NN | | |
| `created_by` | uuid | null | | FK → `users(id)` ON DELETE SET NULL. Null for `auto` |
| `created_at` | timestamptz | NN | `now()` | |

- FK `(workspace_id, document_id) → documents(workspace_id, id)` ON DELETE CASCADE.
- Index: `document_snapshots_document_idx (document_id, id DESC)` — version history list; retention pruning.
- Retention (`snapshots.prune`, daily): `auto` — keep all for 24 hours, then
  the newest per day for 30 days; `pre_restore` — 30 days; `manual` — kept
  until the document is purged, at most 100 per document.

### 4.20 `audit_log`

Append-only. It has **no foreign keys**, so entries outlive what they describe.

| Column | Type | Null | Default | Notes |
|---|---|---|---|---|
| `id` | uuid | NN | `uuidv7()` | PK |
| `organization_id` | uuid | null | | |
| `workspace_id` | uuid | null | | Null for organization-level and account-level events |
| `actor_id` | uuid | null | | Null for system actions |
| `action` | text | NN | | For example `workspace.member.removed`, `invitation.created`, `document.access.changed` |
| `target_type` | text | NN | | `user`, `workspace`, `conversation`, `document`, `invitation`, `session`, `organization` |
| `target_id` | uuid | null | | |
| `metadata` | jsonb | NN | `'{}'` | Before/after values. Never message bodies, document content or credentials |
| `ip` | inet | null | | |
| `created_at` | timestamptz | NN | `now()` | |

- Index: `audit_log_workspace_idx (workspace_id, id DESC)` — audit view for a workspace.
- Index: `audit_log_org_idx (organization_id, id DESC)` — organization-level events.
- Checks: `audit_log_action_length` (1–100), `audit_log_target_type` (one of the values listed for `target_type`).
- Migration `0002_tenancy` ends with the hand-written
  `REVOKE UPDATE, DELETE, TRUNCATE ON audit_log FROM syncspace_app`;
  `tenancy-schema.int.test.ts` asserts the privileges (`42501` for the three).
- `syncspace_app` has `INSERT` and `SELECT` only. Entries older than 365 days
  are deleted by the `audit.prune` job running as `syncspace_owner`.

## 5. Delete policy

| Table | Policy | Detail |
|---|---|---|
| `organizations`, `workspaces`, `conversations`, `documents` | **Soft delete** | `deleted_at` is set. The row disappears from every query immediately (all reads filter `deleted_at IS NULL`) and live connections are revoked. The `purge.soft_deleted` job hard-deletes rows 30 days later; foreign keys cascade to all children. No restore UI in the MVP; an operator can clear `deleted_at` within the window. |
| `messages` | **Tombstone** | `deleted_at` set, `body` erased. Kept for ordering and resync. |
| `invitations` | **Revocation flag** | `revoked_at`; purged after 90 days. |
| `organization_members`, `workspace_members`, `conversation_members`, `document_members`, `message_mentions`, `notifications`, `sessions`, `invitation_channels` | **Hard delete** | Recorded in `audit_log` where security-relevant. |
| `document_states`, `document_snapshots` | **Hard delete with parent** | Snapshots also pruned by retention. |
| `audit_log` | **Append-only** | Time-based pruning after 365 days. |
| `users` | **Operator erasure** | No self-service deletion in the MVP (PRD A-08). On request an operator runs the erasure procedure: delete `sessions` and `accounts`, set `name = 'Deleted user'`, replace `email` with `deleted+<id>@invalid.example`, remove all memberships. The `users` row remains so that `messages.author_id` stays valid. |

Soft-deleting a parent does not touch child rows; children are unreachable
because every access path resolves the parent first.

## 6. Deferred tables (sketch)

These are not created in the MVP. Shapes are indicative and will be finalized
in the milestone's own design step.

| Milestone | Table / change | Sketch |
|---|---|---|
| M6 | `messages.thread_root_id`, `messages.reply_count`, `messages.last_reply_at` | Nullable self-reference `(workspace_id, thread_root_id) → messages`. Replies take sequences from the same conversation counter. |
| M6 | `thread_participants` | `(message_id, user_id)`, `last_read_sequence` — per-thread read state. |
| M6 | `message_reactions` | PK `(message_id, user_id, emoji)`, `workspace_id`, `created_at`. A reaction change bumps the message's `updated_sequence`. |
| M7 | `files` | `id`, `workspace_id`, `uploader_id`, `storage_key`, `content_type`, `size_bytes`, `sha256`, `status (pending, ready, quarantined)`, `created_at`, `deleted_at`. Objects live in S3-compatible storage. |
| M7 | `message_attachments` | PK `(message_id, file_id)`, `workspace_id`, `position`. |
| M8 | `messages.search_vector`, `documents.search_text` | `tsvector` generated column with GIN index for messages; extracted plain text of documents refreshed by a job. |
| M9 | `projects` | `id`, `workspace_id`, `name`, `description`, `created_by`, timestamps, `archived_at`, `deleted_at`. |
| M9 | `tasks` | `id`, `workspace_id`, `project_id`, `title`, `description`, `status`, `priority`, `due_at`, `position`, `created_by`, `source_message_id`, `source_document_id`, timestamps, `deleted_at`. |
| M9 | `task_assignees` | PK `(task_id, user_id)`, `workspace_id`. |
| M10 | `notification_preferences` | PK `(workspace_id, user_id)`, `dnd_start`, `dnd_end`, `timezone`; plus `conversation_members.muted_until`. |
| M10 | `email_outbox` | `id`, `to_address`, `template`, `payload`, `status`, `attempts`, `sent_at` — written transactionally, sent by the worker. |
| M10 | OAuth | No new table: additional rows in `accounts` with `provider_id` `google` or `github`. |

## 7. Migrations

- Schema is defined in TypeScript in `packages/db/src/schema/`; SQL migrations
  are generated with Drizzle Kit, reviewed and committed under
  `packages/db/migrations/`.
- Migrations run as `syncspace_owner` in a dedicated deploy step before new
  code starts; application processes never run DDL.
- Changes are expand-then-contract: add nullable/defaulted columns first,
  backfill in a job, enforce constraints in a later migration.
- Partial indexes, `INCLUDE` columns, composite foreign keys and `CHECK`
  constraints that Drizzle Kit cannot express are written as hand-edited SQL in
  the generated migration, and covered by an integration test that asserts the
  constraint exists.
