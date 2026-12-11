import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { closePool, createPool, newId, type Pool } from "@syncspace/db";
import { MIGRATIONS_FOLDER, runMigrations } from "@syncspace/db/migrate";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase, type TestDatabase } from "../src/index.js";

/**
 * SCHEMA.md §4.10–§4.14 as migrated (0004_messaging): every constraint,
 * index and foreign-key action exists and holds, and the backfill gives
 * every live workspace exactly one default channel with every non-guest
 * member in it (M3a).
 */

let database: TestDatabase;
let owner: Pool;
let app: Pool;

async function sqlState(run: () => Promise<unknown>): Promise<string | undefined> {
  try {
    await run();
    return undefined;
  } catch (error) {
    return (error as { code?: string }).code;
  }
}

async function seedUser(pool: Pool, name = "Seed User"): Promise<string> {
  const id = newId();
  await pool.query("INSERT INTO users (id, name, email) VALUES ($1, $2, $3)", [
    id,
    name,
    `messaging-${id}@example.test`,
  ]);
  return id;
}

/** An organization with one workspace; the creator owns both. */
async function seedWorkspace(pool: Pool, creator: string, deleted = false) {
  const organizationId = newId();
  const workspaceId = newId();
  await pool.query(
    "INSERT INTO organizations (id, name, slug, created_by) VALUES ($1, 'Seed', $2, $3)",
    [organizationId, `seed-${organizationId.slice(-12)}`, creator],
  );
  await pool.query(
    "INSERT INTO workspaces (id, organization_id, name, slug, created_by, deleted_at) VALUES ($1, $2, 'Seed', $3, $4, $5)",
    [
      workspaceId,
      organizationId,
      `ws-${workspaceId.slice(-12)}`,
      creator,
      deleted ? new Date() : null,
    ],
  );
  await seedMember(pool, organizationId, workspaceId, creator, "owner");
  return { organizationId, workspaceId };
}

async function seedMember(
  pool: Pool,
  organizationId: string,
  workspaceId: string,
  userId: string,
  role: "owner" | "admin" | "member" | "guest",
) {
  await pool.query(
    "INSERT INTO organization_members (organization_id, user_id, role) VALUES ($1, $2, 'member') ON CONFLICT DO NOTHING",
    [organizationId, userId],
  );
  await pool.query(
    "INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1, $2, $3)",
    [workspaceId, userId, role],
  );
}

async function insertChannel(
  workspaceId: string,
  createdBy: string,
  values: Partial<Record<"kind" | "visibility" | "name" | "dm_key" | "topic", string | null>> & {
    is_default?: boolean;
  } = {},
): Promise<string> {
  const id = newId();
  await app.query(
    `INSERT INTO conversations (id, workspace_id, kind, visibility, name, topic, dm_key, is_default, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      id,
      workspaceId,
      values.kind ?? "channel",
      values.visibility ?? "public",
      values.name === undefined ? `c-${id.slice(-12)}` : values.name,
      values.topic ?? null,
      values.dm_key ?? null,
      values.is_default ?? false,
      createdBy,
    ],
  );
  return id;
}

beforeAll(async () => {
  database = await createTestDatabase();
  owner = createPool({
    connectionString: database.ownerUrl,
    applicationName: "test-owner",
    max: 2,
  });
  app = createPool({ connectionString: database.appUrl, applicationName: "test-app", max: 5 });
});

afterAll(async () => {
  await closePool(owner);
  await closePool(app);
  await database.drop();
});

describe("messaging tables (SCHEMA §4.10–§4.14)", () => {
  it("defines the conversation enums", async () => {
    const { rows } = await owner.query<{ typname: string; labels: string[] }>(
      `SELECT t.typname, array_agg(e.enumlabel ORDER BY e.enumsortorder)::text[] AS labels
         FROM pg_type t JOIN pg_enum e ON e.enumtypid = t.oid
        WHERE t.typname IN ('conversation_kind', 'conversation_visibility')
        GROUP BY t.typname ORDER BY t.typname`,
    );
    expect(rows).toEqual([
      { typname: "conversation_kind", labels: ["channel", "dm", "group_dm"] },
      { typname: "conversation_visibility", labels: ["public", "private"] },
    ]);
  });

  it("has every documented constraint", async () => {
    const { rows } = await owner.query<{ table: string; name: string; type: string }>(
      `SELECT conrelid::regclass::text AS table, conname AS name, contype::text AS type
         FROM pg_constraint
        WHERE conrelid::regclass::text IN
              ('conversations', 'conversation_members', 'messages', 'message_mentions')
          AND contype <> 'n' -- PostgreSQL 18 lists NOT NULL as constraints too
        ORDER BY 1, 2`,
    );
    expect(rows.map((row) => `${row.table}.${row.name}:${row.type}`)).toEqual([
      "conversation_members.conversation_members_added_by_users_id_fk:f",
      "conversation_members.conversation_members_conversation_fk:f",
      "conversation_members.conversation_members_last_read:c",
      "conversation_members.conversation_members_member_fk:f",
      "conversation_members.conversation_members_pkey:p",
      "conversations.conversations_created_by_users_id_fk:f",
      "conversations.conversations_default_public_channel:c",
      "conversations.conversations_dm_key_format:c",
      "conversations.conversations_dm_key_kind:c",
      "conversations.conversations_name_format:c",
      "conversations.conversations_name_kind:c",
      "conversations.conversations_pkey:p",
      "conversations.conversations_sequences:c",
      "conversations.conversations_topic_length:c",
      "conversations.conversations_visibility:c",
      "conversations.conversations_workspace_id_id_key:u",
      "conversations.conversations_workspace_id_workspaces_id_fk:f",
      "message_mentions.message_mentions_message_fk:f",
      "message_mentions.message_mentions_pkey:p",
      "message_mentions.message_mentions_user_id_users_id_fk:f",
      "messages.messages_author_id_users_id_fk:f",
      "messages.messages_body_length:c",
      "messages.messages_conversation_fk:f",
      "messages.messages_deleted_by_users_id_fk:f",
      "messages.messages_pkey:p",
      "messages.messages_sequence_positive:c",
      "messages.messages_tombstone_body:c",
      "messages.messages_updated_sequence:c",
      "messages.messages_workspace_id_key:u",
    ]);
  });

  it("uses the documented foreign keys and on-delete actions", async () => {
    const { rows } = await owner.query<{ name: string; def: string }>(
      `SELECT conname AS name, pg_get_constraintdef(oid) AS def FROM pg_constraint
        WHERE contype = 'f' AND conrelid::regclass::text IN
              ('conversations', 'conversation_members', 'messages', 'message_mentions', 'invitation_channels')
        ORDER BY 1`,
    );
    const defs = Object.fromEntries(rows.map((row) => [row.name, row.def]));
    expect(defs).toEqual({
      conversation_members_added_by_users_id_fk:
        "FOREIGN KEY (added_by) REFERENCES users(id) ON DELETE SET NULL",
      conversation_members_conversation_fk:
        "FOREIGN KEY (workspace_id, conversation_id) REFERENCES conversations(workspace_id, id) ON DELETE CASCADE",
      conversation_members_member_fk:
        "FOREIGN KEY (workspace_id, user_id) REFERENCES workspace_members(workspace_id, user_id) ON DELETE CASCADE",
      conversations_created_by_users_id_fk:
        "FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE RESTRICT",
      conversations_workspace_id_workspaces_id_fk:
        "FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE",
      invitation_channels_conversation_fk:
        "FOREIGN KEY (workspace_id, conversation_id) REFERENCES conversations(workspace_id, id) ON DELETE CASCADE",
      invitation_channels_invitation_fk:
        "FOREIGN KEY (workspace_id, invitation_id) REFERENCES invitations(workspace_id, id) ON DELETE CASCADE",
      message_mentions_message_fk:
        "FOREIGN KEY (workspace_id, message_id) REFERENCES messages(workspace_id, id) ON DELETE CASCADE",
      message_mentions_user_id_users_id_fk:
        "FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE",
      messages_author_id_users_id_fk:
        "FOREIGN KEY (author_id) REFERENCES users(id) ON DELETE RESTRICT",
      messages_conversation_fk:
        "FOREIGN KEY (workspace_id, conversation_id) REFERENCES conversations(workspace_id, id) ON DELETE CASCADE",
      messages_deleted_by_users_id_fk:
        "FOREIGN KEY (deleted_by) REFERENCES users(id) ON DELETE SET NULL",
    });
  });

  it("has the documented indexes, partial predicates and INCLUDE columns", async () => {
    const { rows } = await owner.query<{ name: string; def: string }>(
      `SELECT indexname AS name, indexdef AS def FROM pg_indexes
        WHERE tablename IN ('conversations', 'conversation_members', 'messages', 'message_mentions')`,
    );
    const index = new Map(rows.map((row) => [row.name, row.def]));
    expect(index.get("conversations_channel_name_key")).toMatch(
      /UNIQUE INDEX .*\(workspace_id, lower\(name\)\) WHERE \(\(kind = 'channel'.*\) AND \(deleted_at IS NULL\)\)/,
    );
    expect(index.get("conversations_dm_key")).toMatch(
      /UNIQUE INDEX .*\(workspace_id, dm_key\) WHERE \(dm_key IS NOT NULL\)/,
    );
    expect(index.get("conversations_default_key")).toMatch(
      /UNIQUE INDEX .*\(workspace_id\) WHERE is_default/,
    );
    expect(index.get("conversations_public_idx")).toMatch(/\(workspace_id, name\) WHERE/);
    expect(index.get("conversations_deleted_at_idx")).toMatch(
      /\(deleted_at\) WHERE \(deleted_at IS NOT NULL\)/,
    );
    expect(index.get("conversation_members_user_idx")).toMatch(/\(workspace_id, user_id\)$/);
    expect(index.get("messages_conversation_sequence_key")).toMatch(
      /UNIQUE INDEX .*\(conversation_id, sequence\) INCLUDE \(author_id, deleted_at\)$/,
    );
    expect(index.get("messages_idempotency_key")).toMatch(
      /UNIQUE INDEX .*\(conversation_id, author_id, client_message_id\)$/,
    );
    expect(index.get("messages_conversation_updated_idx")).toMatch(
      /\(conversation_id, updated_sequence\)$/,
    );
    expect(index.get("message_mentions_pkey")).toMatch(/\(message_id, user_id\)$/);
  });

  it("enforces the conversation checks and unique indexes", async () => {
    const creator = await seedUser(app);
    const { workspaceId } = await seedWorkspace(app, creator);
    const dmKey = "a".repeat(64);
    // Name format and length.
    expect(await sqlState(() => insertChannel(workspaceId, creator, { name: "Bad Name" }))).toBe(
      "23514",
    );
    expect(
      await sqlState(() => insertChannel(workspaceId, creator, { name: "a".repeat(81) })),
    ).toBe("23514");
    expect(await sqlState(() => insertChannel(workspaceId, creator, { name: null }))).toBe("23514");
    expect(
      await sqlState(() => insertChannel(workspaceId, creator, { topic: "t".repeat(251) })),
    ).toBe("23514");
    // DMs: no name, a dm_key of the right shape, always private.
    expect(
      await sqlState(() =>
        insertChannel(workspaceId, creator, { kind: "dm", visibility: "private", name: null }),
      ),
    ).toBe("23514");
    expect(
      await sqlState(() =>
        insertChannel(workspaceId, creator, {
          kind: "dm",
          visibility: "public",
          name: null,
          dm_key: dmKey,
        }),
      ),
    ).toBe("23514");
    expect(
      await sqlState(() =>
        insertChannel(workspaceId, creator, {
          kind: "dm",
          visibility: "private",
          name: null,
          dm_key: "not-hex",
        }),
      ),
    ).toBe("23514");
    expect(await sqlState(() => insertChannel(workspaceId, creator, { dm_key: dmKey }))).toBe(
      "23514",
    );
    await insertChannel(workspaceId, creator, {
      kind: "dm",
      visibility: "private",
      name: null,
      dm_key: dmKey,
    });
    expect(
      await sqlState(() =>
        insertChannel(workspaceId, creator, {
          kind: "group_dm",
          visibility: "private",
          name: null,
          dm_key: dmKey,
        }),
      ),
    ).toBe("23505");
    // The default channel is public, and there is one per workspace (the
    // backfill or workspace creation made it: this workspace was seeded
    // after the migration, so it has none yet).
    expect(
      await sqlState(() =>
        insertChannel(workspaceId, creator, { visibility: "private", is_default: true }),
      ),
    ).toBe("23514");
    await insertChannel(workspaceId, creator, { name: "general", is_default: true });
    expect(await sqlState(() => insertChannel(workspaceId, creator, { is_default: true }))).toBe(
      "23505",
    );
    // Channel names are unique case-insensitively among live channels only.
    expect(await sqlState(() => insertChannel(workspaceId, creator, { name: "general" }))).toBe(
      "23505",
    );
    await insertChannel(workspaceId, creator, { name: "retired" });
    await app.query(
      "UPDATE conversations SET deleted_at = now() WHERE workspace_id = $1 AND name = 'retired'",
      [workspaceId],
    );
    await insertChannel(workspaceId, creator, { name: "retired" });
    // Sequences: the message head never passes the change head.
    expect(
      await sqlState(() =>
        app.query(
          "UPDATE conversations SET last_message_sequence = last_sequence + 1 WHERE workspace_id = $1",
          [workspaceId],
        ),
      ),
    ).toBe("23514");
  });

  it("enforces membership, message and mention constraints", async () => {
    const creator = await seedUser(app);
    const outsider = await seedUser(app, "Outsider");
    const { workspaceId } = await seedWorkspace(app, creator);
    const conversationId = await insertChannel(workspaceId, creator);
    // Only workspace members can be conversation members.
    expect(
      await sqlState(() =>
        app.query(
          "INSERT INTO conversation_members (conversation_id, user_id, workspace_id) VALUES ($1, $2, $3)",
          [conversationId, outsider, workspaceId],
        ),
      ),
    ).toBe("23503");
    expect(
      await sqlState(() =>
        app.query(
          "INSERT INTO conversation_members (conversation_id, user_id, workspace_id, last_read_sequence) VALUES ($1, $2, $3, -1)",
          [conversationId, creator, workspaceId],
        ),
      ),
    ).toBe("23514");
    await app.query(
      "INSERT INTO conversation_members (conversation_id, user_id, workspace_id) VALUES ($1, $2, $3)",
      [conversationId, creator, workspaceId],
    );
    // A conversation member row cannot point at another workspace's conversation.
    const elsewhere = await seedUser(app, "Elsewhere");
    const other = await seedWorkspace(app, elsewhere);
    expect(
      await sqlState(() =>
        app.query(
          "INSERT INTO conversation_members (conversation_id, user_id, workspace_id) VALUES ($1, $2, $3)",
          [conversationId, elsewhere, other.workspaceId],
        ),
      ),
    ).toBe("23503");

    const insertMessage = (values: {
      sequence: number;
      updated?: number;
      body?: string;
      deleted?: boolean;
      clientMessageId?: string;
    }) =>
      app.query(
        `INSERT INTO messages (id, workspace_id, conversation_id, sequence, updated_sequence, author_id, client_message_id, body, deleted_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          newId(),
          workspaceId,
          conversationId,
          values.sequence,
          values.updated ?? values.sequence,
          creator,
          values.clientMessageId ?? newId(),
          values.body ?? "hello",
          values.deleted === true ? new Date() : null,
        ],
      );
    expect(await sqlState(() => insertMessage({ sequence: 0 }))).toBe("23514");
    expect(await sqlState(() => insertMessage({ sequence: 2, updated: 1 }))).toBe("23514");
    expect(await sqlState(() => insertMessage({ sequence: 1, body: "x".repeat(4001) }))).toBe(
      "23514",
    );
    expect(await sqlState(() => insertMessage({ sequence: 1, deleted: true }))).toBe("23514");
    const clientMessageId = newId();
    await insertMessage({ sequence: 1, clientMessageId });
    expect(await sqlState(() => insertMessage({ sequence: 1 }))).toBe("23505");
    expect(await sqlState(() => insertMessage({ sequence: 2, clientMessageId }))).toBe("23505");
    await insertMessage({ sequence: 2, body: "", deleted: true });

    const { rows } = await app.query<{ id: string }>(
      "SELECT id FROM messages WHERE conversation_id = $1 AND sequence = 1",
      [conversationId],
    );
    const messageId = rows[0]?.id;
    expect(
      await sqlState(() =>
        app.query(
          "INSERT INTO message_mentions (message_id, user_id, workspace_id) VALUES ($1, $2, $3)",
          [messageId, creator, other.workspaceId],
        ),
      ),
    ).toBe("23503");
    await app.query(
      "INSERT INTO message_mentions (message_id, user_id, workspace_id) VALUES ($1, $2, $3)",
      [messageId, creator, workspaceId],
    );
    expect(
      await sqlState(() =>
        app.query(
          "INSERT INTO message_mentions (message_id, user_id, workspace_id) VALUES ($1, $2, $3)",
          [messageId, creator, workspaceId],
        ),
      ),
    ).toBe("23505");

    // Removing the workspace membership cascades to conversation memberships.
    await app.query("DELETE FROM workspace_members WHERE workspace_id = $1 AND user_id = $2", [
      workspaceId,
      creator,
    ]);
    const left = await app.query("SELECT 1 FROM conversation_members WHERE conversation_id = $1", [
      conversationId,
    ]);
    expect(left.rowCount).toBe(0);
  });

  it("keeps a message's author (ON DELETE RESTRICT)", async () => {
    const creator = await seedUser(app);
    const writer = await seedUser(app, "Writer");
    const { organizationId, workspaceId } = await seedWorkspace(app, creator);
    await seedMember(app, organizationId, workspaceId, writer, "member");
    const conversationId = await insertChannel(workspaceId, creator);
    await app.query(
      `INSERT INTO messages (workspace_id, conversation_id, sequence, updated_sequence, author_id, client_message_id, body)
       VALUES ($1, $2, 1, 1, $3, $4, 'kept')`,
      [workspaceId, conversationId, writer, newId()],
    );
    // 23001 restrict_violation: RESTRICT is checked immediately.
    expect(await sqlState(() => app.query("DELETE FROM users WHERE id = $1", [writer]))).toBe(
      "23001",
    );
  });
});

describe("backfill (migration 0004)", () => {
  it("gives every live workspace exactly one default channel with its non-guest members", async () => {
    // A database at the M2 schema: the migrations folder with the journal
    // cut after 0003, then seeded, then migrated to the head.
    const m2 = await createTestDatabase({ migrate: false });
    const folder = mkdtempSync(path.join(tmpdir(), "syncspace-m2-"));
    let pool: Pool | undefined;
    try {
      cpSync(MIGRATIONS_FOLDER, folder, { recursive: true });
      const journalPath = path.join(folder, "meta", "_journal.json");
      const journal = JSON.parse(readFileSync(journalPath, "utf8")) as {
        entries: { tag: string }[];
      };
      const m2Index = journal.entries.findIndex((entry) => entry.tag === "0003_invitations");
      expect(m2Index).toBeGreaterThanOrEqual(0);
      journal.entries = journal.entries.slice(0, m2Index + 1);
      writeFileSync(journalPath, JSON.stringify(journal));
      await runMigrations(m2.ownerUrl, folder);

      pool = createPool({
        connectionString: m2.ownerUrl,
        applicationName: "test-backfill",
        max: 2,
      });
      const before = await pool.query("SELECT to_regclass('conversations') AS t");
      expect(before.rows[0]).toEqual({ t: null });

      const alice = await seedUser(pool, "Alice");
      const bob = await seedUser(pool, "Bob");
      const carol = await seedUser(pool, "Carol");
      const guest = await seedUser(pool, "Guest");
      const first = await seedWorkspace(pool, alice);
      await seedMember(pool, first.organizationId, first.workspaceId, bob, "admin");
      await seedMember(pool, first.organizationId, first.workspaceId, carol, "member");
      await seedMember(pool, first.organizationId, first.workspaceId, guest, "guest");
      const second = await seedWorkspace(pool, bob);
      await seedMember(pool, second.organizationId, second.workspaceId, guest, "guest");
      const gone = await seedWorkspace(pool, carol, true);

      const result = await runMigrations(m2.ownerUrl);
      expect(result.applied).toBeGreaterThanOrEqual(1);

      const { rows: channels } = await pool.query<{
        workspace_id: string;
        name: string;
        kind: string;
        visibility: string;
        created_by: string;
        n: number;
      }>(
        `SELECT workspace_id, name, kind::text, visibility::text, created_by,
                count(*) OVER (PARTITION BY workspace_id)::int AS n
           FROM conversations WHERE is_default ORDER BY workspace_id`,
      );
      expect(channels.map((row) => row.workspace_id).sort()).toEqual(
        [first.workspaceId, second.workspaceId].sort(),
      );
      for (const row of channels) {
        expect(row).toMatchObject({ name: "general", kind: "channel", visibility: "public", n: 1 });
      }
      expect(channels.find((row) => row.workspace_id === first.workspaceId)?.created_by).toBe(
        alice,
      );
      expect(channels.some((row) => row.workspace_id === gone.workspaceId)).toBe(false);

      const members = async (workspaceId: string) =>
        (
          await pool!.query<{ user_id: string; last_read_sequence: string }>(
            `SELECT cm.user_id, cm.last_read_sequence FROM conversation_members cm
               JOIN conversations c ON c.id = cm.conversation_id
              WHERE c.workspace_id = $1 AND c.is_default ORDER BY cm.user_id`,
            [workspaceId],
          )
        ).rows;
      expect((await members(first.workspaceId)).map((row) => row.user_id)).toEqual(
        [alice, bob, carol].sort(),
      );
      expect(
        (await members(first.workspaceId)).every((row) => row.last_read_sequence === "0"),
      ).toBe(true);
      expect((await members(second.workspaceId)).map((row) => row.user_id)).toEqual([bob]);
      expect(await members(gone.workspaceId)).toEqual([]);
    } finally {
      if (pool !== undefined) await closePool(pool);
      rmSync(folder, { recursive: true, force: true });
      await m2.drop();
    }
  });
});
