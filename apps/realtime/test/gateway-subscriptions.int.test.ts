import { randomUUID } from "node:crypto";
import { addChannelMembers, updateWorkspace } from "@syncspace/core";
import type { GatewayProcess, TestUser } from "@syncspace/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  conversationTopic,
  createWorld,
  messageEvents,
  type Tenant,
  until,
  userTopic,
  workspaceTopic,
  type World,
} from "./support.js";

/**
 * Subscriptions (REALTIME_PROTOCOL §5, §6, §9): every topic is authorized
 * through `@syncspace/authz` with facts from PostgreSQL; a refusal is
 * `NOT_FOUND` whatever the reason, and nothing is delivered for it.
 * ROADMAP M3 criterion 9 and the cross-tenant negative tests of the
 * subscribe path.
 */

let world: World;
let gateway: GatewayProcess;
let tenant: Tenant;
let other: Tenant;
let member: TestUser;
let guest: TestUser;
let privateId: string;
let publicId: string;
let grantedId: string;

beforeAll(async () => {
  world = await createWorld();
  gateway = await world.gateway();
  tenant = await world.newTenant();
  other = await world.newTenant();
  privateId = await world.newChannel(tenant, "private");
  publicId = await world.newChannel(tenant, "public");
  grantedId = await world.newChannel(tenant, "public");
  member = await world.newMember(tenant);
  guest = await world.newMember(tenant, "guest", [grantedId]);
});

afterAll(async () => {
  await world.close();
});

describe("subscribe authorization", () => {
  it("criterion 9: a private channel the user is not in, a conversation in another workspace and a public channel as a guest non-member each return NOT_FOUND and deliver no events", async () => {
    const asMember = await world.client(gateway, member);
    const asGuest = await world.client(gateway, guest);

    const memberResults = await asMember.subscribe([
      conversationTopic(privateId),
      conversationTopic(other.generalId),
      conversationTopic(tenant.generalId),
    ]);
    expect(memberResults).toEqual([
      { topic: conversationTopic(privateId), ok: false, code: "NOT_FOUND" },
      { topic: conversationTopic(other.generalId), ok: false, code: "NOT_FOUND" },
      { topic: conversationTopic(tenant.generalId), ok: true, lastSequence: 0 },
    ]);
    const guestResults = await asGuest.subscribe([
      conversationTopic(publicId),
      conversationTopic(tenant.generalId),
      conversationTopic(grantedId),
    ]);
    expect(guestResults).toEqual([
      { topic: conversationTopic(publicId), ok: false, code: "NOT_FOUND" },
      { topic: conversationTopic(tenant.generalId), ok: false, code: "NOT_FOUND" },
      { topic: conversationTopic(grantedId), ok: true, lastSequence: 0 },
    ]);

    // Events in every refused conversation, then one each may receive.
    await world.say(tenant.owner, privateId, "private");
    await world.say(other.owner, other.generalId, "other tenant");
    await world.say(tenant.owner, publicId, "public");
    const forMember = await world.say(tenant.owner, tenant.generalId, "general");
    const forGuest = await world.say(tenant.owner, grantedId, "granted");
    await asMember.waitFor((frame) => frame.seq === forMember.sequence);
    await asGuest.waitFor((frame) => frame.seq === forGuest.sequence);

    expect(asMember.frames.filter((frame) => frame.topic?.startsWith("conversation:"))).toEqual(
      messageEvents(asMember, tenant.generalId),
    );
    expect(messageEvents(asMember, tenant.generalId)).toHaveLength(1);
    expect(asGuest.frames.filter((frame) => frame.topic?.startsWith("conversation:"))).toEqual(
      messageEvents(asGuest, grantedId),
    );
    expect(messageEvents(asGuest, grantedId)).toHaveLength(1);
    asMember.close();
    asGuest.close();
  });

  it("a refusal looks the same whether the conversation exists or not", async () => {
    const client = await world.client(gateway, member);
    const missing = randomUUID();
    const results = await client.subscribe([
      conversationTopic(missing),
      conversationTopic(privateId),
      // A public channel the member has not joined: previewing is not subscribing.
      conversationTopic(publicId),
    ]);
    expect(results).toEqual([
      { topic: conversationTopic(missing), ok: false, code: "NOT_FOUND" },
      { topic: conversationTopic(privateId), ok: false, code: "NOT_FOUND" },
      { topic: conversationTopic(publicId), ok: false, code: "NOT_FOUND" },
    ]);
    client.close();
  });

  it("cross-tenant: another tenant's workspace and conversation topics are NOT_FOUND and silent", async () => {
    const client = await world.client(gateway, member);
    const results = await client.subscribe([
      workspaceTopic(other.workspaceId),
      conversationTopic(other.generalId),
      workspaceTopic(tenant.workspaceId),
    ]);
    expect(results).toEqual([
      { topic: workspaceTopic(other.workspaceId), ok: false, code: "NOT_FOUND" },
      { topic: conversationTopic(other.generalId), ok: false, code: "NOT_FOUND" },
      { topic: workspaceTopic(tenant.workspaceId), ok: true },
    ]);
    // Workspace and conversation events of the other tenant, then one of ours.
    await updateWorkspace(world.as(other.owner), other.workspaceId, { name: "Other renamed" });
    await world.say(other.owner, other.generalId);
    await updateWorkspace(world.as(tenant.owner), tenant.workspaceId, { name: "Ours renamed" });
    await client.waitFor((frame) => frame.t === "workspace.updated");
    const received = client.frames.filter((frame) => frame.topic !== undefined);
    expect(received.map((frame) => frame.topic)).toEqual([workspaceTopic(tenant.workspaceId)]);
    client.close();
  });

  it("the ack carries each conversation's head, and a head hint follows when it is past zero", async () => {
    const channelId = await world.newChannel(tenant);
    await world.say(tenant.owner, channelId, "one");
    await world.say(tenant.owner, channelId, "two");
    const last = await world.say(tenant.owner, channelId, "three");
    const emptyId = await world.newChannel(tenant);

    const client = await world.client(gateway, tenant.owner);
    const results = await client.subscribe([
      conversationTopic(channelId),
      conversationTopic(emptyId),
    ]);
    expect(results).toEqual([
      { topic: conversationTopic(channelId), ok: true, lastSequence: last.sequence },
      { topic: conversationTopic(emptyId), ok: true, lastSequence: 0 },
    ]);
    const hint = await client.waitFor((frame) => frame.t === "conversation.head");
    expect(hint).toMatchObject({
      topic: conversationTopic(channelId),
      d: { conversationId: channelId, lastSequence: last.sequence },
    });
    expect(hint.seq).toBeUndefined();
    // Live events continue from the head; no further hint for what was delivered.
    const next = await world.say(tenant.owner, channelId, "four");
    await client.waitFor((frame) => frame.seq === next.sequence);
    expect(next.sequence).toBe(last.sequence + 1);
    expect(client.frames.filter((frame) => frame.t === "conversation.head")).toHaveLength(1);
    client.close();
  });

  it("subscribing twice delivers each event once; unsubscribe stops delivery", async () => {
    const client = await world.client(gateway, tenant.owner);
    const topic = conversationTopic(tenant.generalId);
    await client.subscribe([topic, topic]);
    await client.subscribe([topic]);
    const first = await world.say(tenant.owner, tenant.generalId, "once");
    await client.waitFor((frame) => frame.seq === first.sequence);

    const ack = await client.request("unsubscribe", { topics: [topic, "not-a-topic"] });
    expect(ack).toMatchObject({ t: "ack", d: {} });
    const second = await world.say(tenant.owner, tenant.generalId, "after unsubscribe");
    // The user topic cannot be unsubscribed; use it to know delivery caught up.
    await client.request("unsubscribe", { topics: [userTopic(tenant.owner.userId)] });
    const added = await world.newChannel(tenant);
    await addChannelMembers(world.as(tenant.owner), added, [member.userId]);
    await client.request("ping");
    expect(messageEvents(client, tenant.generalId).map((frame) => frame.seq)).toEqual([
      first.sequence,
    ]);
    expect(second.sequence).toBe(first.sequence + 1);
    client.close();
  });
});

describe("topics", () => {
  it("the user topic is subscribed automatically and carries the user's own events", async () => {
    const client = await world.client(gateway, member);
    const channelId = await world.newChannel(tenant, "private");
    await addChannelMembers(world.as(tenant.owner), channelId, [member.userId]);
    const joined = await client.waitFor((frame) => frame.t === "conversation.joined");
    expect(joined.topic).toBe(userTopic(member.userId));
    // Now a member: the same topic that was refused before is granted.
    expect(await client.subscribe([conversationTopic(channelId)])).toEqual([
      { topic: conversationTopic(channelId), ok: true, lastSequence: 0 },
    ]);
    client.close();
  });

  it("a guest on the workspace topic gets the workspace and their own membership, not other people's", async () => {
    const asGuest = await world.client(gateway, guest, [workspaceTopic(tenant.workspaceId)]);
    const asMember = await world.client(gateway, member, [workspaceTopic(tenant.workspaceId)]);
    const newcomer = await world.newMember(tenant);
    await updateWorkspace(world.as(tenant.owner), tenant.workspaceId, { name: "Renamed again" });
    await asGuest.waitFor((frame) => frame.t === "workspace.updated");
    await asMember.waitFor((frame) => frame.t === "workspace.updated");

    const joinedFor = (frames: typeof asMember.frames) =>
      frames.filter(
        (frame) =>
          frame.t === "member.joined" &&
          (frame.d.member as { user: { id: string } }).user.id === newcomer.userId,
      );
    expect(joinedFor(asMember.frames)).toHaveLength(1);
    expect(asGuest.frames.filter((frame) => frame.t.startsWith("member."))).toEqual([]);
    asGuest.close();
    asMember.close();
  });

  it("holds one Redis channel per topic however many local connections subscribe", async () => {
    type Snapshot = { connections: number; redisChannels: number; subscriptions: number };
    const snapshot = async (): Promise<Snapshot> =>
      (await gateway.metrics()) as unknown as Snapshot;
    // Earlier tests' sockets have closed: only the control channel is held.
    await until(async () => (await snapshot()).connections === 0, 5000, "no connections");
    expect((await snapshot()).redisChannels).toBe(1);
    const channelId = await world.newChannel(tenant);
    const clients = await Promise.all(
      Array.from({ length: 4 }, () =>
        world.client(gateway, tenant.owner, [conversationTopic(channelId)]),
      ),
    );
    // Four connections, eight subscriptions, two channels: the user's and the conversation's.
    expect(await snapshot()).toMatchObject({ connections: 4, subscriptions: 8, redisChannels: 3 });
    const sent = await world.say(tenant.owner, channelId);
    for (const client of clients) {
      await client.waitFor((frame) => frame.seq === sent.sequence);
      expect(messageEvents(client, channelId)).toHaveLength(1);
      client.close();
    }
    await until(async () => (await snapshot()).redisChannels === 1, 5000, "channels released");
    expect(await snapshot()).toMatchObject({ connections: 0, subscriptions: 0 });
  });
});
