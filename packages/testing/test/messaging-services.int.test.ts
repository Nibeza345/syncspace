import {
  acceptInvitation,
  addChannelMembers,
  createChannel,
  createDm,
  createInvitation,
  createOrganization,
  createWorkspaceIn,
  deleteChannel,
  deleteMessage,
  DomainError,
  editMessage,
  getConversation,
  joinChannel,
  leaveChannel,
  leaveWorkspace,
  listMessages,
  listMyConversations,
  markRead,
  removeChannelMember,
  removeMember,
  sendMessage,
  type ServiceContext,
  setChannelArchived,
  syncMessages,
  updateChannel,
  updateMemberRole,
} from "@syncspace/core";
import {
  closePool,
  createDatabase,
  createPool,
  type Database,
  newId,
  type Pool,
} from "@syncspace/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase, type TestDatabase } from "../src/index.js";

/**
 * Messaging services against a real, migrated PostgreSQL (no mocks):
 * ROADMAP M3 criteria 3, 4, 13, 16, 17 and the server part of 7, ordering
 * under concurrency, sync, read state, mentions, membership on workspace
 * removal, and guest invitations with channel grants (FR-014).
 */

let database: TestDatabase;
let pool: Pool;
let db: Database;

beforeAll(async () => {
  database = await createTestDatabase();
  pool = createPool({
    connectionString: database.appUrl,
    applicationName: "test-messaging",
    max: 40,
    // Hundreds of sends queue on one conversation row lock by design; the
    // default 2 s wait for a pooled connection would fail them, not the code.
    connectionTimeoutMs: 60_000,
  });
  db = createDatabase(pool);
});

afterAll(async () => {
  await closePool(pool);
  await database.drop();
});

async function newUser(name = "Member"): Promise<string> {
  const id = newId();
  await pool.query("INSERT INTO users (id, name, email) VALUES ($1, $2, $3)", [
    id,
    name,
    `messaging-${id}@example.test`,
  ]);
  return id;
}

const as = (userId: string): ServiceContext => ({ db, actor: { userId } });

async function codeOf(run: () => Promise<unknown>): Promise<string | undefined> {
  try {
    await run();
    return undefined;
  } catch (error) {
    if (error instanceof DomainError) return error.code;
    throw error;
  }
}

interface Tenant {
  ownerId: string;
  organizationId: string;
  workspaceId: string;
  generalId: string;
}

async function newTenant(): Promise<Tenant> {
  const ownerId = await newUser("Owner");
  const created = await createOrganization(as(ownerId), {
    name: "Tenant",
    slug: `m-${newId().slice(-12)}`,
    workspaceName: "General",
  });
  const workspaceId = created.workspace.id;
  const conversations = await listMyConversations(as(ownerId), workspaceId);
  const general = conversations.find((summary) => summary.conversation.isDefault);
  if (general === undefined) throw new Error("no default channel");
  return {
    ownerId,
    organizationId: created.organization.id,
    workspaceId,
    generalId: general.conversation.id,
  };
}

/** Joins through an invitation, exactly as a person would. */
async function invite(
  tenant: Tenant,
  userId: string,
  role: "member" | "guest" = "member",
  channelIds?: string[],
) {
  const { url } = await createInvitation(
    as(tenant.ownerId),
    tenant.workspaceId,
    {
      role,
      expiresInHours: 24,
      maxUses: 1,
      ...(channelIds !== undefined ? { channelIds } : {}),
    },
    "https://app.example.test",
  );
  const credential = url.slice(url.indexOf("#") + 1);
  await acceptInvitation(as(userId), credential);
}

async function newMember(tenant: Tenant, role: "member" | "admin" | "guest" = "member") {
  const userId = await newUser(role);
  if (role === "guest") {
    await invite(tenant, userId, "guest", [tenant.generalId]);
  } else {
    await invite(tenant, userId, "member");
    if (role === "admin")
      await updateMemberRole(as(tenant.ownerId), tenant.workspaceId, userId, "admin");
  }
  return userId;
}

const send = (userId: string, conversationId: string, body = "hello") =>
  sendMessage(as(userId), conversationId, { clientMessageId: newId(), body });

async function counter(conversationId: string) {
  const { rows } = await pool.query<{ last_sequence: string; last_message_sequence: string }>(
    "SELECT last_sequence, last_message_sequence FROM conversations WHERE id = $1",
    [conversationId],
  );
  return {
    lastSequence: Number(rows[0]?.last_sequence),
    lastMessageSequence: Number(rows[0]?.last_message_sequence),
  };
}

async function summaryOf(userId: string, workspaceId: string, conversationId: string) {
  const all = await listMyConversations(as(userId), workspaceId);
  return all.find((summary) => summary.conversation.id === conversationId);
}

// ---- default channel ------------------------------------------------------------

describe("default channel", () => {
  it("is created with every workspace, with its creator as a member", async () => {
    const tenant = await newTenant();
    const second = await createWorkspaceIn(as(tenant.ownerId), tenant.organizationId, {
      name: "Second",
      slug: `s-${newId().slice(-12)}`,
    });
    for (const workspaceId of [tenant.workspaceId, second.id]) {
      const { rows } = await pool.query(
        "SELECT name, visibility FROM conversations WHERE workspace_id = $1 AND is_default",
        [workspaceId],
      );
      expect(rows).toEqual([{ name: "general", visibility: "public" }]);
      const mine = await listMyConversations(as(tenant.ownerId), workspaceId);
      expect(mine.map((summary) => summary.conversation.isDefault)).toEqual([true]);
    }
  });

  it("cannot be archived, deleted, made private or left (DEFAULT_CHANNEL)", async () => {
    const tenant = await newTenant();
    const member = await newMember(tenant);
    const owner = as(tenant.ownerId);
    expect(await codeOf(() => setChannelArchived(owner, tenant.generalId, true))).toBe(
      "DEFAULT_CHANNEL",
    );
    expect(await codeOf(() => deleteChannel(owner, tenant.generalId))).toBe("DEFAULT_CHANNEL");
    expect(
      await codeOf(() => updateChannel(owner, tenant.generalId, { visibility: "private" })),
    ).toBe("DEFAULT_CHANNEL");
    expect(await codeOf(() => leaveChannel(as(member), tenant.generalId))).toBe("DEFAULT_CHANNEL");
    expect(await codeOf(() => removeChannelMember(owner, tenant.generalId, member))).toBe(
      "DEFAULT_CHANNEL",
    );
    // The topic may change.
    const updated = await updateChannel(owner, tenant.generalId, { topic: "Everything" });
    expect(updated.topic).toBe("Everything");
  });

  it("is joined by invited members and by a guest promoted to member", async () => {
    const tenant = await newTenant();
    const member = await newMember(tenant);
    expect(await summaryOf(member, tenant.workspaceId, tenant.generalId)).toBeDefined();
    const side = await createChannel(as(tenant.ownerId), tenant.workspaceId, {
      name: "side",
      visibility: "public",
    });
    const guest = await newUser("Guest");
    await invite(tenant, guest, "guest", [side.id]);
    expect(await summaryOf(guest, tenant.workspaceId, tenant.generalId)).toBeUndefined();
    await updateMemberRole(as(tenant.ownerId), tenant.workspaceId, guest, "member");
    expect(await summaryOf(guest, tenant.workspaceId, tenant.generalId)).toBeDefined();
  });
});

// ---- channels --------------------------------------------------------------------

describe("channels", () => {
  it("creates, renames, archives and unarchives, with name uniqueness", async () => {
    const tenant = await newTenant();
    const member = await newMember(tenant);
    const channel = await createChannel(as(member), tenant.workspaceId, {
      name: "design",
      visibility: "public",
    });
    expect(channel).toMatchObject({ kind: "channel", name: "design", createdBy: member });
    expect(
      await codeOf(() =>
        createChannel(as(tenant.ownerId), tenant.workspaceId, {
          name: "design",
          visibility: "private",
        }),
      ),
    ).toBe("NAME_TAKEN");
    const renamed = await updateChannel(as(member), channel.id, { name: "design-team" });
    expect(renamed.name).toBe("design-team");
    const archived = await setChannelArchived(as(member), channel.id, true);
    expect(archived.archivedAt).not.toBeNull();
    expect(await codeOf(() => send(member, channel.id))).toBe("CONVERSATION_ARCHIVED");
    const again = await setChannelArchived(as(member), channel.id, false);
    expect(again.archivedAt).toBeNull();
    expect((await send(member, channel.id)).created).toBe(true);
  });

  it("lets non-guests preview, join and leave a public channel", async () => {
    const tenant = await newTenant();
    const member = await newMember(tenant);
    const channel = await createChannel(as(tenant.ownerId), tenant.workspaceId, {
      name: "news",
      visibility: "public",
    });
    const preview = await getConversation(as(member), channel.id);
    expect(preview).toMatchObject({ isMember: false, lastReadSequence: null, memberCount: 1 });
    // The permissions are the policy's answer for this caller, here a previewer.
    expect(preview.permissions).toEqual(["conversation.read", "channel.join"]);
    expect(await codeOf(() => send(member, channel.id))).toBe("FORBIDDEN");
    await joinChannel(as(member), channel.id);
    const joined = await getConversation(as(member), channel.id);
    expect(joined.memberCount).toBe(2);
    expect(joined.permissions).toEqual(
      expect.arrayContaining([
        "message.send",
        "message.edit",
        "message.delete.own",
        "channel.leave",
      ]),
    );
    expect(joined.permissions).not.toContain("message.delete.any");
    expect(joined.permissions).not.toContain("channel.update");
    // The owner moderates: deleting anyone's message, and the channel's settings.
    expect((await getConversation(as(tenant.ownerId), channel.id)).permissions).toEqual(
      expect.arrayContaining(["message.delete.any", "channel.update", "channel.member.remove"]),
    );
    expect(await codeOf(() => joinChannel(as(member), channel.id))).toBe("ALREADY_MEMBER");
    await send(member, channel.id);
    await leaveChannel(as(member), channel.id);
    expect((await getConversation(as(member), channel.id)).isMember).toBe(false);
  });

  it("hides private channels and, from guests, public channels they are not in", async () => {
    const tenant = await newTenant();
    const member = await newMember(tenant);
    const guest = await newMember(tenant, "guest");
    const secret = await createChannel(as(tenant.ownerId), tenant.workspaceId, {
      name: "secret",
      visibility: "private",
    });
    const open = await createChannel(as(tenant.ownerId), tenant.workspaceId, {
      name: "open",
      visibility: "public",
    });
    expect(await codeOf(() => getConversation(as(member), secret.id))).toBe("NOT_FOUND");
    expect(await codeOf(() => getConversation(as(guest), open.id))).toBe("NOT_FOUND");
    expect(await codeOf(() => joinChannel(as(guest), open.id))).toBe("NOT_FOUND");
    expect(await codeOf(() => listMessages(as(guest), open.id, { limit: 50 }))).toBe("NOT_FOUND");
    // A guest sees the channel they were granted.
    expect((await getConversation(as(guest), tenant.generalId)).isMember).toBe(true);
  });

  it("criterion 17: the last member of a private channel gets LAST_MEMBER; removing them from the workspace soft-deletes it with an audit entry", async () => {
    const tenant = await newTenant();
    const member = await newMember(tenant);
    const channel = await createChannel(as(member), tenant.workspaceId, {
      name: "solo",
      visibility: "private",
    });
    expect(await codeOf(() => leaveChannel(as(member), channel.id))).toBe("LAST_MEMBER");
    expect(await codeOf(() => removeChannelMember(as(member), channel.id, member))).toBe(
      "LAST_MEMBER",
    );

    await removeMember(as(tenant.ownerId), tenant.workspaceId, member);

    const { rows } = await pool.query<{ deleted_at: Date | null }>(
      "SELECT deleted_at FROM conversations WHERE id = $1",
      [channel.id],
    );
    expect(rows[0]?.deleted_at).toBeInstanceOf(Date);
    const audit = await pool.query<{ action: string; target_type: string; metadata: unknown }>(
      "SELECT action, target_type, metadata FROM audit_log WHERE workspace_id = $1 AND target_id = $2",
      [tenant.workspaceId, channel.id],
    );
    expect(audit.rows).toContainEqual({
      action: "conversation.orphan_deleted",
      target_type: "conversation",
      metadata: { formerMemberId: member },
    });
    // Nobody gains access through this path.
    expect(await codeOf(() => getConversation(as(tenant.ownerId), channel.id))).toBe("NOT_FOUND");
  });

  it("adds and removes channel members; DMs have no managers", async () => {
    const tenant = await newTenant();
    const alice = await newMember(tenant);
    const bob = await newMember(tenant);
    const channel = await createChannel(as(alice), tenant.workspaceId, {
      name: "pair",
      visibility: "private",
    });
    expect(await addChannelMembers(as(alice), channel.id, [bob])).toEqual({ added: [bob] });
    expect(await addChannelMembers(as(alice), channel.id, [bob])).toEqual({ added: [] });
    const outsider = await newUser("Outsider");
    expect(await codeOf(() => addChannelMembers(as(alice), channel.id, [outsider]))).toBe(
      "NOT_FOUND",
    );
    // A member who did not create the channel cannot remove others.
    expect(await codeOf(() => removeChannelMember(as(bob), channel.id, alice))).toBe("FORBIDDEN");
    await removeChannelMember(as(alice), channel.id, bob);
    expect(await codeOf(() => getConversation(as(bob), channel.id))).toBe("NOT_FOUND");

    const { conversation: dm } = await createDm(as(alice), tenant.workspaceId, [bob]);
    expect(await codeOf(() => updateChannel(as(tenant.ownerId), dm.id, { topic: "x" }))).toBe(
      "NOT_FOUND",
    );
    expect(await codeOf(() => leaveChannel(as(alice), dm.id))).toBe("FORBIDDEN");
    expect(await codeOf(() => removeChannelMember(as(alice), dm.id, bob))).toBe("FORBIDDEN");
  });
});

// ---- DMs ----------------------------------------------------------------------------

describe("direct messages", () => {
  it("returns the existing DM for the same participant set, in any order", async () => {
    const tenant = await newTenant();
    const a = await newMember(tenant);
    const b = await newMember(tenant);
    const c = await newMember(tenant);
    const first = await createDm(as(a), tenant.workspaceId, [b, c]);
    expect(first.created).toBe(true);
    expect(first.conversation.kind).toBe("group_dm");
    expect([...(first.conversation.participantIds ?? [])].sort()).toEqual([a, b, c].sort());
    const again = await createDm(as(c), tenant.workspaceId, [b, a]);
    expect(again).toMatchObject({ created: false, conversation: { id: first.conversation.id } });
    const pair = await createDm(as(a), tenant.workspaceId, [b]);
    expect(pair.conversation.kind).toBe("dm");
    expect(await codeOf(() => createDm(as(a), tenant.workspaceId, [a]))).toBe("VALIDATION_FAILED");
  });

  it("refuses participants outside the workspace and guests as requesters", async () => {
    const tenant = await newTenant();
    const member = await newMember(tenant);
    const guest = await newMember(tenant, "guest");
    const outsider = await newUser("Outsider");
    expect(await codeOf(() => createDm(as(member), tenant.workspaceId, [outsider]))).toBe(
      "NOT_FOUND",
    );
    expect(await codeOf(() => createDm(as(guest), tenant.workspaceId, [member]))).toBe("FORBIDDEN");
    // Guests may be included by others.
    expect((await createDm(as(member), tenant.workspaceId, [guest])).created).toBe(true);
  });

  it("criterion 16: recreating a DM restores returning participants at the head, as requester and as the other participant, including a returning guest", async () => {
    const tenant = await newTenant();
    const alice = await newMember(tenant);
    const bob = await newMember(tenant);
    const guest = await newMember(tenant, "guest");
    const { conversation: dm } = await createDm(as(alice), tenant.workspaceId, [bob]);
    const { conversation: group } = await createDm(as(alice), tenant.workspaceId, [bob, guest]);
    for (let i = 0; i < 3; i += 1) {
      await send(alice, dm.id, `dm ${i}`);
      await send(alice, group.id, `group ${i}`);
    }

    // Bob leaves; messages continue; Bob comes back and recreates the DM himself.
    await leaveWorkspace(as(bob), tenant.workspaceId);
    await send(alice, dm.id, "while away");
    expect((await getConversation(as(alice), dm.id)).conversation.participantIds).toEqual([alice]);
    await invite(tenant, bob);
    const asRequester = await createDm(as(bob), tenant.workspaceId, [alice]);
    expect(asRequester).toMatchObject({ created: false, conversation: { id: dm.id } });
    const bobSummary = await summaryOf(bob, tenant.workspaceId, dm.id);
    expect(bobSummary).toMatchObject({ unreadCount: 0, lastReadSequence: 4 });
    // Earlier messages are readable.
    const history = await listMessages(as(bob), dm.id, { limit: 50 });
    expect(history.data.map((message) => message.body)).toContain("dm 0");

    // The guest is removed, rejoins as a guest, and Alice (not the guest)
    // recreates the group DM: the guest's row comes back too.
    await removeMember(as(tenant.ownerId), tenant.workspaceId, guest);
    await send(alice, group.id, "while the guest was away");
    await invite(tenant, guest, "guest", [tenant.generalId]);
    expect(await codeOf(() => getConversation(as(guest), group.id))).toBe("NOT_FOUND");
    const asOther = await createDm(as(alice), tenant.workspaceId, [guest, bob]);
    expect(asOther).toMatchObject({ created: false, conversation: { id: group.id } });
    const guestSummary = await summaryOf(guest, tenant.workspaceId, group.id);
    expect(guestSummary).toMatchObject({ unreadCount: 0, mentionCount: 0, lastReadSequence: 4 });
    expect((await getConversation(as(guest), group.id)).isMember).toBe(true);
    // A returning guest cannot recreate it themselves (dm.create needs member).
    expect(await codeOf(() => createDm(as(guest), tenant.workspaceId, [alice, bob]))).toBe(
      "FORBIDDEN",
    );
  });
});

// ---- messages -------------------------------------------------------------------------

describe("sending", () => {
  it("criterion 3: 100 parallel sends get 100 distinct, strictly increasing, gap-free sequences", async () => {
    const tenant = await newTenant();
    const results = await Promise.all(
      Array.from({ length: 100 }, (_, i) => send(tenant.ownerId, tenant.generalId, `m${i}`)),
    );
    const sequences = results.map((result) => result.message.sequence).sort((a, b) => a - b);
    expect(sequences).toEqual(Array.from({ length: 100 }, (_, i) => i + 1));
    expect(await counter(tenant.generalId)).toEqual({
      lastSequence: 100,
      lastMessageSequence: 100,
    });
    const { rows } = await pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM messages WHERE conversation_id = $1",
      [tenant.generalId],
    );
    expect(rows[0]?.n).toBe(100);
  });

  it("200 interleaved sends from two users read back in one identical order for both", async () => {
    const tenant = await newTenant();
    const other = await newMember(tenant);
    await Promise.all(
      Array.from({ length: 200 }, (_, i) =>
        send(i % 2 === 0 ? tenant.ownerId : other, tenant.generalId, `i${i}`),
      ),
    );
    const read = async (userId: string) => {
      const ids: string[] = [];
      let after = 0;
      for (;;) {
        const page = await listMessages(as(userId), tenant.generalId, { after, limit: 100 });
        ids.push(...page.data.map((message) => `${message.sequence}:${message.id}`));
        if (!page.hasMore) return ids;
        after = page.data.at(-1)?.sequence ?? after;
      }
    };
    const forOwner = await read(tenant.ownerId);
    const forOther = await read(other);
    expect(forOwner).toHaveLength(200);
    expect(forOther).toEqual(forOwner);
    expect(forOwner.map((entry) => Number(entry.split(":")[0]))).toEqual(
      Array.from({ length: 200 }, (_, i) => i + 1),
    );
  });

  it("criterion 4: the same clientMessageId sent 10 times in parallel gives one row and 10 identical messages", async () => {
    const tenant = await newTenant();
    const clientMessageId = newId();
    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        sendMessage(as(tenant.ownerId), tenant.generalId, { clientMessageId, body: "once" }),
      ),
    );
    expect(results.filter((result) => result.created)).toHaveLength(1);
    for (const result of results) expect(result.message).toEqual(results[0]?.message);
    const { rows } = await pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM messages WHERE conversation_id = $1",
      [tenant.generalId],
    );
    expect(rows[0]?.n).toBe(1);
    // A later retry, even with another body, returns the original.
    const retry = await sendMessage(as(tenant.ownerId), tenant.generalId, {
      clientMessageId,
      body: "changed",
    });
    expect(retry).toEqual({ created: false, message: results[0]?.message });
    expect(await counter(tenant.generalId)).toEqual({ lastSequence: 1, lastMessageSequence: 1 });
  });
});

describe("criterion 13: edit and delete rules", () => {
  it("authors edit and delete their own; admins delete but never edit others' in channels; nobody deletes another's DM message", async () => {
    const tenant = await newTenant();
    const admin = await newMember(tenant, "admin");
    const member = await newMember(tenant);
    const other = await newMember(tenant);

    const own = (await send(member, tenant.generalId, "mine")).message;
    const edited = await editMessage(as(member), tenant.generalId, own.id, "mine, edited");
    expect(edited).toMatchObject({ body: "mine, edited", sequence: own.sequence });
    expect(edited.updatedSequence).toBeGreaterThan(own.updatedSequence);
    expect(edited.editedAt).not.toBeNull();
    const tombstone = await deleteMessage(as(member), tenant.generalId, own.id);
    expect(tombstone).toMatchObject({ body: "", mentions: [] });
    expect(tombstone.deletedAt).not.toBeNull();
    // Deleting again returns the same tombstone.
    expect(await deleteMessage(as(member), tenant.generalId, own.id)).toEqual(tombstone);
    expect(await codeOf(() => editMessage(as(member), tenant.generalId, own.id, "back"))).toBe(
      "FORBIDDEN",
    );

    const theirs = (await send(member, tenant.generalId, "theirs")).message;
    expect(await codeOf(() => editMessage(as(other), tenant.generalId, theirs.id, "x"))).toBe(
      "FORBIDDEN",
    );
    expect(await codeOf(() => deleteMessage(as(other), tenant.generalId, theirs.id))).toBe(
      "FORBIDDEN",
    );
    expect(await codeOf(() => editMessage(as(admin), tenant.generalId, theirs.id, "x"))).toBe(
      "FORBIDDEN",
    );
    expect(
      await codeOf(() => editMessage(as(tenant.ownerId), tenant.generalId, theirs.id, "x")),
    ).toBe("FORBIDDEN");
    const removed = await deleteMessage(as(admin), tenant.generalId, theirs.id);
    expect(removed.deletedAt).not.toBeNull();
    const audit = await pool.query<{ action: string; metadata: { messageId?: string } }>(
      "SELECT action, metadata FROM audit_log WHERE workspace_id = $1 AND action = 'message.deleted'",
      [tenant.workspaceId],
    );
    expect(audit.rows.map((row) => row.metadata.messageId)).toEqual([theirs.id]);

    const { conversation: dm } = await createDm(as(member), tenant.workspaceId, [tenant.ownerId]);
    const inDm = (await send(member, dm.id, "private")).message;
    expect(await codeOf(() => deleteMessage(as(tenant.ownerId), dm.id, inDm.id))).toBe("FORBIDDEN");
    expect(await codeOf(() => editMessage(as(tenant.ownerId), dm.id, inDm.id, "x"))).toBe(
      "FORBIDDEN",
    );
    expect((await deleteMessage(as(member), dm.id, inDm.id)).deletedAt).not.toBeNull();
  });

  it("answers 404 for a message of another conversation", async () => {
    const tenant = await newTenant();
    const channel = await createChannel(as(tenant.ownerId), tenant.workspaceId, {
      name: "elsewhere",
      visibility: "public",
    });
    const message = (await send(tenant.ownerId, channel.id)).message;
    expect(
      await codeOf(() => editMessage(as(tenant.ownerId), tenant.generalId, message.id, "x")),
    ).toBe("NOT_FOUND");
    expect(
      await codeOf(() => deleteMessage(as(tenant.ownerId), tenant.generalId, message.id)),
    ).toBe("NOT_FOUND");
  });
});

describe("sync", () => {
  it("returns exactly the 30 creates, 3 edits and 2 deletes behind, in change order", async () => {
    const tenant = await newTenant();
    const before = (await counter(tenant.generalId)).lastSequence;
    const sent = [];
    for (let i = 0; i < 30; i += 1)
      sent.push((await send(tenant.ownerId, tenant.generalId, `s${i}`)).message);
    const editedIds = [sent[3], sent[10], sent[29]].map((message) => message!.id);
    for (const id of editedIds)
      await editMessage(as(tenant.ownerId), tenant.generalId, id, "edited");
    const deletedIds = [sent[0], sent[10]].map((message) => message!.id);
    for (const id of deletedIds) await deleteMessage(as(tenant.ownerId), tenant.generalId, id);

    const all = [];
    let after = before;
    for (;;) {
      const page = await syncMessages(as(tenant.ownerId), tenant.generalId, { after, limit: 7 });
      all.push(...page.data);
      expect(page.lastSequence).toBe(35);
      if (!page.hasMore) break;
      after = page.data.at(-1)!.updatedSequence;
    }
    // Every message once (upserted by id), ordered by updatedSequence.
    expect(all.map((message) => message.updatedSequence)).toEqual(
      [...all.map((message) => message.updatedSequence)].sort((a, b) => a - b),
    );
    expect(new Set(all.map((message) => message.id)).size).toBe(30);
    expect(all).toHaveLength(30);
    const byId = new Map(all.map((message) => [message.id, message]));
    expect(byId.get(sent[3]!.id)).toMatchObject({ body: "edited", deletedAt: null });
    expect(byId.get(sent[29]!.id)).toMatchObject({ body: "edited" });
    expect(byId.get(sent[10]!.id)).toMatchObject({ body: "" });
    expect(byId.get(sent[10]!.id)?.deletedAt).not.toBeNull();
    expect(byId.get(sent[0]!.id)?.deletedAt).not.toBeNull();
    // The edits took 31–33 and the deletes 34–35; sent[10] was edited (32)
    // and then deleted (35), so only its latest change is returned.
    expect(all.slice(-4).map((message) => message.updatedSequence)).toEqual([31, 33, 34, 35]);
    expect(all.slice(-4).map((message) => message.id)).toEqual([
      sent[3]!.id,
      sent[29]!.id,
      ...deletedIds,
    ]);
    expect(all.slice(-2).map((message) => message.id)).toEqual(deletedIds);
    // Nothing behind: empty.
    expect(
      await syncMessages(as(tenant.ownerId), tenant.generalId, { after: 35, limit: 50 }),
    ).toEqual({
      data: [],
      lastSequence: 35,
      hasMore: false,
    });
  });

  it("server part of criterion 7: more than 2,000 changes behind answers 409 SYNC_RESET_REQUIRED", async () => {
    const tenant = await newTenant();
    // 2,001 changes, written directly: the counter and the rows as the send
    // transaction leaves them.
    await pool.query(
      `INSERT INTO messages (workspace_id, conversation_id, sequence, updated_sequence, author_id, client_message_id, body)
       SELECT $1, $2, n, n, $3, uuidv7(), 'bulk' FROM generate_series(1, 2001) AS n`,
      [tenant.workspaceId, tenant.generalId, tenant.ownerId],
    );
    await pool.query(
      "UPDATE conversations SET last_sequence = 2001, last_message_sequence = 2001 WHERE id = $1",
      [tenant.generalId],
    );
    expect(
      await codeOf(() =>
        syncMessages(as(tenant.ownerId), tenant.generalId, { after: 0, limit: 200 }),
      ),
    ).toBe("SYNC_RESET_REQUIRED");
    const atLimit = await syncMessages(as(tenant.ownerId), tenant.generalId, {
      after: 1,
      limit: 200,
    });
    expect(atLimit).toMatchObject({ lastSequence: 2001, hasMore: true });
    expect(atLimit.data[0]?.updatedSequence).toBe(2);
  });
});

describe("read state", () => {
  it("is exact for 0, 1 and 150 unread, excludes the reader's own messages and moves forward only", async () => {
    const tenant = await newTenant();
    const reader = await newMember(tenant);
    const unread = async () =>
      (await summaryOf(reader, tenant.workspaceId, tenant.generalId))?.unreadCount;
    expect(await unread()).toBe(0);
    await send(tenant.ownerId, tenant.generalId);
    expect(await unread()).toBe(1);
    await send(reader, tenant.generalId, "my own");
    // Sending reads up to one's own message.
    expect(await unread()).toBe(0);
    for (let i = 0; i < 150; i += 1) await send(tenant.ownerId, tenant.generalId, `u${i}`);
    expect(await unread()).toBe(150);
    // A deleted message no longer counts.
    const last = await listMessages(as(reader), tenant.generalId, { limit: 1 });
    await deleteMessage(as(tenant.ownerId), tenant.generalId, last.data[0]!.id);
    expect(await unread()).toBe(149);

    const head = (await counter(tenant.generalId)).lastMessageSequence;
    const state = await markRead(as(reader), tenant.generalId, head - 10);
    expect(state.lastReadSequence).toBe(head - 10);
    expect(state.unreadCount).toBe(9);
    // Backwards is ignored; beyond the head is clamped.
    expect((await markRead(as(reader), tenant.generalId, 1)).lastReadSequence).toBe(head - 10);
    expect(await markRead(as(reader), tenant.generalId, head + 1000)).toEqual({
      lastReadSequence: head,
      unreadCount: 0,
      mentionCount: 0,
    });
  });

  it("never moves backwards under concurrent mark-read", async () => {
    const tenant = await newTenant();
    const reader = await newMember(tenant);
    for (let i = 0; i < 60; i += 1) await send(tenant.ownerId, tenant.generalId, `r${i}`);
    const targets = Array.from({ length: 60 }, (_, i) => i + 1).sort(() => Math.random() - 0.5);
    const results = await Promise.all(
      targets.map((sequence) => markRead(as(reader), tenant.generalId, sequence)),
    );
    for (const [index, result] of results.entries()) {
      expect(result.lastReadSequence).toBeGreaterThanOrEqual(targets[index]!);
    }
    const final = await summaryOf(reader, tenant.workspaceId, tenant.generalId);
    expect(final).toMatchObject({ lastReadSequence: 60, unreadCount: 0 });
  });

  it("requires membership", async () => {
    const tenant = await newTenant();
    const member = await newMember(tenant);
    const channel = await createChannel(as(tenant.ownerId), tenant.workspaceId, {
      name: "previewed",
      visibility: "public",
    });
    expect(await codeOf(() => markRead(as(member), channel.id, 0))).toBe("FORBIDDEN");
  });
});

describe("mentions", () => {
  it("stores mentions of conversation members only, re-parses on edit and counts them as unread mentions", async () => {
    const tenant = await newTenant();
    const alice = await newMember(tenant);
    const bob = await newMember(tenant);
    const channel = await createChannel(as(alice), tenant.workspaceId, {
      name: "mentions",
      visibility: "private",
    });
    const outsiderOfChannel = bob;
    const sent = (
      await send(
        alice,
        channel.id,
        `hi <@${tenant.ownerId.toUpperCase()}> and <@${outsiderOfChannel}> and <@${alice}>`,
      )
    ).message;
    // The owner is not in this private channel; Bob neither; Alice is the author.
    expect(sent.mentions).toEqual([]);

    await addChannelMembers(as(alice), channel.id, [bob]);
    const second = (await send(alice, channel.id, `<@${bob}> look, <@${bob}> twice`)).message;
    expect(second.mentions).toEqual([bob]);
    expect(await summaryOf(bob, tenant.workspaceId, channel.id)).toMatchObject({
      unreadCount: 1,
      mentionCount: 1,
    });
    const edited = await editMessage(as(alice), channel.id, second.id, "no mention now");
    expect(edited.mentions).toEqual([]);
    expect(await summaryOf(bob, tenant.workspaceId, channel.id)).toMatchObject({
      unreadCount: 1,
      mentionCount: 0,
    });
    const back = await editMessage(as(alice), channel.id, second.id, `again <@${bob}>`);
    expect(back.mentions).toEqual([bob]);
    await deleteMessage(as(alice), channel.id, second.id);
    expect(await summaryOf(bob, tenant.workspaceId, channel.id)).toMatchObject({
      unreadCount: 0,
      mentionCount: 0,
    });
  });
});

// ---- workspace membership ending ---------------------------------------------------------

describe("workspace removal and leave", () => {
  it("removes every conversation membership in the same transaction", async () => {
    const tenant = await newTenant();
    const member = await newMember(tenant);
    const other = await newMember(tenant);
    const publicChannel = await createChannel(as(member), tenant.workspaceId, {
      name: "pub",
      visibility: "public",
    });
    const privateChannel = await createChannel(as(member), tenant.workspaceId, {
      name: "priv",
      visibility: "private",
    });
    await addChannelMembers(as(member), privateChannel.id, [other]);
    const { conversation: dm } = await createDm(as(member), tenant.workspaceId, [other]);
    await send(member, dm.id, "before leaving");

    await leaveWorkspace(as(member), tenant.workspaceId);
    const { rows } = await pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM conversation_members WHERE workspace_id = $1 AND user_id = $2",
      [tenant.workspaceId, member],
    );
    expect(rows[0]?.n).toBe(0);
    // Channels with others in them live on; the DM continues for the other.
    for (const id of [publicChannel.id, privateChannel.id, dm.id]) {
      const { rows: live } = await pool.query(
        "SELECT deleted_at FROM conversations WHERE id = $1",
        [id],
      );
      expect(live[0]).toEqual({ deleted_at: null });
    }
    expect((await getConversation(as(other), dm.id)).conversation.participantIds).toEqual([other]);
    // Their messages remain.
    const history = await listMessages(as(other), dm.id, { limit: 10 });
    expect(history.data.map((message) => message.body)).toEqual(["before leaving"]);
  });

  it("does not deadlock with 50 concurrent sends (20 runs)", async () => {
    for (let run = 0; run < 20; run += 1) {
      const tenant = await newTenant();
      const member = await newMember(tenant);
      const sends = Array.from({ length: 50 }, (_, i) =>
        send(i % 2 === 0 ? member : tenant.ownerId, tenant.generalId, `race ${i}`).then(
          () => "sent",
          (error: unknown) => (error instanceof DomainError ? error.code : Promise.reject(error)),
        ),
      );
      const removal = removeMember(as(tenant.ownerId), tenant.workspaceId, member);
      const [outcomes] = await Promise.all([Promise.all(sends), removal]);
      // The member's sends either committed before the removal or were refused after it.
      for (const outcome of outcomes) expect(["sent", "NOT_FOUND", "FORBIDDEN"]).toContain(outcome);
      // Owner sends never fail.
      expect(outcomes.filter((_, i) => i % 2 === 1).every((outcome) => outcome === "sent")).toBe(
        true,
      );
      const count = await pool.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM messages WHERE conversation_id = $1",
        [tenant.generalId],
      );
      expect(count.rows[0]?.n).toBe(outcomes.filter((outcome) => outcome === "sent").length);
      expect(await counter(tenant.generalId)).toMatchObject({ lastSequence: count.rows[0]?.n });
    }
  }, 120_000);
});

// ---- guest invitations (FR-014) ----------------------------------------------------------

describe("guest invitations", () => {
  it("joins a guest to the granted channels only, and a member to the default channel", async () => {
    const tenant = await newTenant();
    const a = await createChannel(as(tenant.ownerId), tenant.workspaceId, {
      name: "granted-a",
      visibility: "private",
    });
    const b = await createChannel(as(tenant.ownerId), tenant.workspaceId, {
      name: "granted-b",
      visibility: "public",
    });
    await createChannel(as(tenant.ownerId), tenant.workspaceId, {
      name: "other",
      visibility: "public",
    });
    const created = await createInvitation(
      as(tenant.ownerId),
      tenant.workspaceId,
      { role: "guest", channelIds: [b.id, a.id], expiresInHours: 24, maxUses: 2 },
      "https://app.example.test",
    );
    expect([...created.invitation.channelIds].sort()).toEqual([a.id, b.id].sort());
    const guest = await newUser("Guest");
    await acceptInvitation(as(guest), created.url.slice(created.url.indexOf("#") + 1));
    const mine = await listMyConversations(as(guest), tenant.workspaceId);
    expect(mine.map((summary) => summary.conversation.id).sort()).toEqual([a.id, b.id].sort());

    const member = await newUser("Member");
    await invite(tenant, member, "member");
    const theirs = await listMyConversations(as(member), tenant.workspaceId);
    expect(theirs.map((summary) => summary.conversation.id)).toEqual([tenant.generalId]);
  });

  it("refuses channels the inviter cannot grant with 422 on channelIds", async () => {
    const tenant = await newTenant();
    const admin = await newMember(tenant, "admin");
    const secret = await createChannel(as(tenant.ownerId), tenant.workspaceId, {
      name: "owner-only",
      visibility: "private",
    });
    const archived = await createChannel(as(tenant.ownerId), tenant.workspaceId, {
      name: "archived",
      visibility: "public",
    });
    await setChannelArchived(as(tenant.ownerId), archived.id, true);
    const otherTenant = await newTenant();
    const { conversation: dm } = await createDm(as(tenant.ownerId), tenant.workspaceId, [admin]);
    const countInvitations = async () =>
      (
        await pool.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM invitations WHERE workspace_id = $1",
          [tenant.workspaceId],
        )
      ).rows[0]?.n;
    const before = await countInvitations();
    const attempt = (actor: string, channelIds: string[]) =>
      codeOf(() =>
        createInvitation(
          as(actor),
          tenant.workspaceId,
          { role: "guest", channelIds, expiresInHours: 24, maxUses: 1 },
          "https://app.example.test",
        ),
      );
    // An admin who is not in a private channel cannot grant it.
    expect(await attempt(admin, [secret.id])).toBe("VALIDATION_FAILED");
    expect(await attempt(tenant.ownerId, [archived.id])).toBe("VALIDATION_FAILED");
    expect(await attempt(tenant.ownerId, [otherTenant.generalId])).toBe("VALIDATION_FAILED");
    expect(await attempt(tenant.ownerId, [dm.id])).toBe("VALIDATION_FAILED");
    expect(await attempt(tenant.ownerId, [newId()])).toBe("VALIDATION_FAILED");
    // Nothing was created.
    expect(await countInvitations()).toBe(before);
  });

  it("skips deleted or archived grants, and answers 410 without consuming a use when none remain", async () => {
    const tenant = await newTenant();
    const keep = await createChannel(as(tenant.ownerId), tenant.workspaceId, {
      name: "keep",
      visibility: "public",
    });
    const drop = await createChannel(as(tenant.ownerId), tenant.workspaceId, {
      name: "drop",
      visibility: "public",
    });
    const both = await createInvitation(
      as(tenant.ownerId),
      tenant.workspaceId,
      { role: "guest", channelIds: [keep.id, drop.id], expiresInHours: 24, maxUses: 5 },
      "https://app.example.test",
    );
    await setChannelArchived(as(tenant.ownerId), drop.id, true);
    const first = await newUser("First");
    await acceptInvitation(as(first), both.url.slice(both.url.indexOf("#") + 1));
    expect(
      (await listMyConversations(as(first), tenant.workspaceId)).map((s) => s.conversation.id),
    ).toEqual([keep.id]);

    await deleteChannel(as(tenant.ownerId), keep.id);
    const second = await newUser("Second");
    expect(
      await codeOf(() => acceptInvitation(as(second), both.url.slice(both.url.indexOf("#") + 1))),
    ).toBe("INVITATION_INVALID");
    const { rows } = await pool.query<{ use_count: number }>(
      "SELECT use_count FROM invitations WHERE id = $1",
      [both.invitation.id],
    );
    expect(rows[0]?.use_count).toBe(1);
    const membership = await pool.query(
      "SELECT 1 FROM workspace_members WHERE workspace_id = $1 AND user_id = $2",
      [tenant.workspaceId, second],
    );
    expect(membership.rowCount).toBe(0);
  });
});
