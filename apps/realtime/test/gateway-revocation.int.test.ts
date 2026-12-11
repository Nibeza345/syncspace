import { randomUUID } from "node:crypto";
import {
  addChannelMembers,
  createWorkspaceIn,
  deleteChannel,
  deleteWorkspace,
  leaveChannel,
  listMyConversations,
  removeChannelMember,
  removeMember,
  updateMemberRole,
  updateWorkspace,
} from "@syncspace/core";
import { CLOSE_CODES } from "@syncspace/contracts";
import {
  type GatewayProcess,
  type RealtimeTestClient,
  seedSession,
  type TestUser,
} from "@syncspace/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  conversationTopic,
  createWorld,
  messageEvents,
  percentile,
  sleep,
  type Tenant,
  userTopic,
  workspaceTopic,
  type World,
} from "./support.js";

/**
 * Revocation on live connections (REALTIME_PROTOCOL §9): the control events
 * `web` publishes, the revalidation sweep that catches a lost one, and
 * session revocation. ROADMAP M3 criteria 11 and 12.
 *
 * `first` and `second` run with the protocol's 60 s sweep, so within these
 * tests only a control event can revoke there. `fast` sweeps every second:
 * a test-only shortening, used where the control event is suppressed.
 */

const FAST_SWEEP_MS = 1000;
const RUNS = 50;

let world: World;
let first: GatewayProcess;
let second: GatewayProcess;
let fast: GatewayProcess;
let tenant: Tenant;

beforeAll(async () => {
  world = await createWorld();
  [first, second, fast] = await Promise.all([
    world.gateway(),
    world.gateway(),
    world.gateway({ REALTIME_SWEEP_INTERVAL_MS: String(FAST_SWEEP_MS) }),
  ]);
  tenant = await world.newTenant();
});

afterAll(async () => {
  await world.close();
});

const revokedFrames = (client: RealtimeTestClient) =>
  client.frames
    .filter((frame) => frame.t === "subscription.revoked")
    .map((frame) => ({ topic: frame.d.topic, reason: frame.d.reason }));

/** Resolves with the time at which `subscription.revoked` for the topic arrived. */
function revokedAt(client: RealtimeTestClient, topic: string, timeoutMs: number): Promise<number> {
  return client
    .waitFor(
      (frame) => frame.t === "subscription.revoked" && frame.d.topic === topic,
      timeoutMs,
      "subscription.revoked",
    )
    .then(() => performance.now());
}

function report(label: string, samples: number[]): { p50: number; p95: number; max: number } {
  const sorted = [...samples].sort((a, b) => a - b);
  const stats = {
    p50: Math.round(percentile(sorted, 50)),
    p95: Math.round(percentile(sorted, 95)),
    max: Math.round(sorted.at(-1) ?? Number.NaN),
  };
  console.log(`REVOCATION_TIMING ${JSON.stringify({ label, runs: sorted.length, ms: stats })}`);
  return stats;
}

describe("criterion 11: removing a user from a channel stops delivery to their open socket", () => {
  it("criterion 11: within 2 s (p95 over 50 runs) with the control event", async () => {
    const member = await world.newMember(tenant);
    const channelId = await world.newChannel(tenant);
    const topic = conversationTopic(channelId);
    const witness = await world.client(first, tenant.owner, [topic]);
    const samples: number[] = [];

    for (let run = 0; run < RUNS; run += 1) {
      await addChannelMembers(world.as(tenant.owner), channelId, [member.userId]);
      // Alternating instances: the event crosses Redis either way.
      const client = await world.client(run % 2 === 0 ? first : second, member, [topic]);
      const before = await world.say(tenant.owner, channelId, `before ${run}`);
      await client.waitFor((frame) => frame.seq === before.sequence);

      const arrived = revokedAt(client, topic, 5000);
      const started = performance.now();
      await removeChannelMember(world.as(tenant.owner), channelId, member.userId);
      samples.push((await arrived) - started);

      // Delivery has stopped: the witness gets the next message, the removed user does not.
      const after = await world.say(tenant.owner, channelId, `after ${run}`);
      await witness.waitFor((frame) => frame.seq === after.sequence);
      await client.request("ping");
      expect(messageEvents(client, channelId).map((frame) => frame.seq)).toEqual([before.sequence]);
      expect(revokedFrames(client)).toEqual([{ topic, reason: "membership_removed" }]);
      // And the topic is refused from now on.
      expect(await client.subscribe([topic])).toEqual([{ topic, ok: false, code: "NOT_FOUND" }]);
      client.close();
    }

    const stats = report("control event", samples);
    expect(samples).toHaveLength(RUNS);
    expect(stats.p95).toBeLessThan(2000);
  }, 180_000);

  it("criterion 11: within 60 s with the control event suppressed (sweep shortened to 1 s for the test)", async () => {
    const channelId = await world.newChannel(tenant);
    const topic = conversationTopic(channelId);
    const members: TestUser[] = [];
    for (let index = 0; index < 10; index += 1) members.push(await world.newMember(tenant));
    const witness = await world.client(fast, tenant.owner, [topic]);
    const samples: number[] = [];

    try {
      for (let round = 0; round < RUNS / members.length; round += 1) {
        world.fault = () => undefined;
        await addChannelMembers(
          world.as(tenant.owner),
          channelId,
          members.map((member) => member.userId),
        );
        const clients = await Promise.all(
          members.map((member) => world.client(fast, member, [topic])),
        );
        // `rt:control` is lost; everything else is published as usual.
        world.fault = (channel) => (channel === "rt:control" ? "drop" : undefined);
        await Promise.all(
          clients.map(async (client, index) => {
            const member = members[index];
            if (member === undefined) throw new Error("no member");
            const arrived = revokedAt(client, topic, 60_000);
            const started = performance.now();
            await removeChannelMember(world.as(tenant.owner), channelId, member.userId);
            samples.push((await arrived) - started);
          }),
        );
        const after = await world.say(tenant.owner, channelId, `after ${round}`);
        await witness.waitFor((frame) => frame.seq === after.sequence);
        for (const client of clients) {
          await client.request("ping");
          expect(messageEvents(client, channelId)).toEqual([]);
          expect(revokedFrames(client)).toEqual([{ topic, reason: "membership_removed" }]);
          client.close();
        }
      }
    } finally {
      world.fault = () => undefined;
    }

    const stats = report(`control event suppressed, sweep every ${FAST_SWEEP_MS} ms`, samples);
    expect(samples).toHaveLength(RUNS);
    expect(stats.max).toBeLessThan(60_000);
    // The mechanism is the sweep: a revocation takes about one interval plus
    // the queries (alone on the development machine: p50 0.6 s, max 1.7 s).
    // The bound leaves room for a machine that is also running every other
    // suite, where a sweep's three statements have been seen to take over a
    // second; it is still far from the 60 s of the criterion.
    expect(stats.max).toBeLessThan(10 * FAST_SWEEP_MS);
    const metrics = (await fast.metrics()) as { revocations: { push: number; sweep: number } };
    expect(metrics.revocations).toEqual({ push: 0, sweep: RUNS });
  }, 180_000);
});

describe("control events", () => {
  it("workspace.access_revoked: removing a member revokes the workspace and every conversation in it", async () => {
    const member = await world.newMember(tenant);
    const topics = [workspaceTopic(tenant.workspaceId), conversationTopic(tenant.generalId)];
    const onFirst = await world.client(first, member, topics);
    const onSecond = await world.client(second, member, topics);
    await removeMember(world.as(tenant.owner), tenant.workspaceId, member.userId);
    for (const client of [onFirst, onSecond]) {
      for (const topic of topics) await revokedAt(client, topic, 5000);
      expect(revokedFrames(client)).toEqual(
        expect.arrayContaining(
          topics.map((topic) => ({ topic, reason: "workspace_access_revoked" })),
        ),
      );
      expect(revokedFrames(client)).toHaveLength(2);
    }
    // Nothing of the workspace reaches them afterwards.
    const before = onFirst.frames.length;
    await world.say(tenant.owner, tenant.generalId, "after removal");
    await updateWorkspace(world.as(tenant.owner), tenant.workspaceId, { name: "After removal" });
    await sleep(300);
    await onFirst.request("ping");
    expect(
      onFirst.frames.slice(before).filter((frame) => frame.topic !== userTopic(member.userId)),
    ).toEqual([expect.objectContaining({ t: "pong" })]);
    expect(await onFirst.subscribe(topics)).toEqual(
      topics.map((topic) => ({ topic, ok: false, code: "NOT_FOUND" })),
    );
    onFirst.close();
    onSecond.close();
  });

  it("conversation.access_revoked: leaving a channel revokes it on every socket of that user only", async () => {
    const member = await world.newMember(tenant);
    const channelId = await world.newChannel(tenant);
    await addChannelMembers(world.as(tenant.owner), channelId, [member.userId]);
    const topic = conversationTopic(channelId);
    const mine = await Promise.all([
      world.client(first, member, [topic]),
      world.client(second, member, [topic]),
    ]);
    const owner = await world.client(first, tenant.owner, [topic]);
    await leaveChannel(world.as(member), channelId);
    for (const client of mine) {
      await revokedAt(client, topic, 5000);
      expect(revokedFrames(client)).toEqual([{ topic, reason: "membership_removed" }]);
      client.close();
    }
    const sent = await world.say(tenant.owner, channelId);
    await owner.waitFor((frame) => frame.seq === sent.sequence);
    expect(revokedFrames(owner)).toEqual([]);
    owner.close();
  });

  it("conversation.revoked_all: deleting a channel revokes it for everyone", async () => {
    const member = await world.newMember(tenant);
    const channelId = await world.newChannel(tenant);
    await addChannelMembers(world.as(tenant.owner), channelId, [member.userId]);
    const topic = conversationTopic(channelId);
    const clients = [
      await world.client(first, member, [topic, conversationTopic(tenant.generalId)]),
      await world.client(second, tenant.owner, [topic]),
    ];
    await deleteChannel(world.as(tenant.owner), channelId);
    for (const client of clients) {
      await revokedAt(client, topic, 5000);
      expect(revokedFrames(client)).toEqual([{ topic, reason: "conversation_deleted" }]);
      expect(await client.subscribe([topic])).toEqual([{ topic, ok: false, code: "NOT_FOUND" }]);
      client.close();
    }
  });

  it("workspace.revoked_all: deleting a workspace revokes its topics for everyone", async () => {
    const workspace = await createWorkspaceIn(world.as(tenant.owner), tenant.organizationId, {
      name: "Doomed",
      slug: `doomed-${randomUUID().slice(-12)}`,
    });
    const conversations = await listMyConversations(world.as(tenant.owner), workspace.id);
    const generalId = conversations[0]?.conversation.id;
    if (generalId === undefined) throw new Error("no default channel");
    const topics = [workspaceTopic(workspace.id), conversationTopic(generalId)];
    const kept = conversationTopic(tenant.generalId);
    const clients = [
      await world.client(first, tenant.owner, [...topics, kept]),
      await world.client(second, tenant.owner, topics),
    ];
    await deleteWorkspace(world.as(tenant.owner), workspace.id);
    for (const client of clients) {
      for (const topic of topics) await revokedAt(client, topic, 5000);
      expect(revokedFrames(client)).toEqual(
        expect.arrayContaining(topics.map((topic) => ({ topic, reason: "workspace_deleted" }))),
      );
      expect(revokedFrames(client)).toHaveLength(2);
    }
    // The other workspace's subscription is untouched.
    const sent = await world.say(tenant.owner, tenant.generalId);
    await clients[0]?.waitFor((frame) => frame.seq === sent.sequence);
    for (const client of clients) client.close();
  });

  it("workspace.role_changed: a member demoted to guest is re-authorized at once and loses other people's membership events", async () => {
    const member = await world.newMember(tenant);
    const topics = [workspaceTopic(tenant.workspaceId), conversationTopic(tenant.generalId)];
    const client = await world.client(first, member, topics);
    const sweepsBefore = ((await first.metrics()) as { sweeps: { count: number } }).sweeps.count;
    await updateMemberRole(world.as(tenant.owner), tenant.workspaceId, member.userId, "guest");
    const own = await client.waitFor((frame) => frame.t === "member.updated");
    expect(own.d).toMatchObject({ userId: member.userId, role: "guest" });
    // The control event started a sweep now, not at the next 60 s tick.
    const deadline = Date.now() + 5000;
    while (
      ((await first.metrics()) as { sweeps: { count: number } }).sweeps.count === sweepsBefore
    ) {
      if (Date.now() > deadline) throw new Error("no sweep followed the role change");
      await sleep(20);
    }

    const newcomer = await world.newMember(tenant);
    await updateWorkspace(world.as(tenant.owner), tenant.workspaceId, { name: "After demotion" });
    await client.waitFor((frame) => frame.t === "workspace.updated");
    expect(
      client.frames.filter(
        (frame) =>
          frame.t === "member.joined" &&
          (frame.d.member as { user: { id: string } }).user.id === newcomer.userId,
      ),
    ).toEqual([]);
    // A guest keeps the channels they are a member of.
    expect(revokedFrames(client)).toEqual([]);
    client.close();
  });
});

describe("without a control event or a sweep", () => {
  it("re-subscribing to a held topic re-authorizes it: NOT_FOUND and subscription.revoked once access is gone", async () => {
    const member = await world.newMember(tenant);
    const channelId = await world.newChannel(tenant);
    await addChannelMembers(world.as(tenant.owner), channelId, [member.userId]);
    const topic = conversationTopic(channelId);
    // `first` sweeps every 60 s and the control event is lost: only the
    // subscribe frame itself can notice.
    const client = await world.client(first, member, [topic]);
    world.fault = (channel) => (channel === "rt:control" ? "drop" : undefined);
    try {
      await removeChannelMember(world.as(tenant.owner), channelId, member.userId);
    } finally {
      world.fault = () => undefined;
    }
    expect(await client.subscribe([topic])).toEqual([{ topic, ok: false, code: "NOT_FOUND" }]);
    expect(revokedFrames(client)).toEqual([{ topic, reason: "membership_removed" }]);
    const witness = await world.client(first, tenant.owner, [topic]);
    const sent = await world.say(tenant.owner, channelId);
    await witness.waitFor((frame) => frame.seq === sent.sequence);
    await client.request("ping");
    expect(messageEvents(client, channelId)).toEqual([]);
    client.close();
    witness.close();
  });
});

describe("criterion 12: sessions", () => {
  const revoke = async (sessionId: string, reason: "revoked" | "password_changed") => {
    // What `web` does when Better Auth ends a session: the row is gone, then
    // `session.revoked` is published (the same publisher and contract).
    await world.pool.query("DELETE FROM sessions WHERE id = $1", [sessionId]);
    await world.events.publish([
      { scope: "control", t: "session.revoked", d: { sessionId, reason } },
    ]);
  };

  it("criterion 12: revoking a session closes its sockets with 4003, on every instance, and no other session's", async () => {
    const user = await world.newUser("sessions");
    const otherSession: TestUser = {
      userId: user.userId,
      sessionId: await seedSession(world.pool, user.userId),
    };
    const revoked = [await world.client(first, user), await world.client(second, user)];
    const kept = await world.client(first, otherSession);
    const started = performance.now();
    await revoke(user.sessionId, "revoked");
    for (const client of revoked) {
      const closed = await client.closed;
      expect(closed.code).toBe(CLOSE_CODES.sessionEnded);
      expect(performance.now() - started).toBeLessThan(2000);
      expect(client.frames.at(-1)).toMatchObject({
        t: "session.expired",
        topic: userTopic(user.userId),
        d: { reason: "revoked" },
      });
    }
    expect((await kept.request("ping")).t).toBe("pong");
    kept.close();
  });

  it("a password change is told to the socket as password_changed before 4003", async () => {
    const user = await world.newUser("password");
    const client = await world.client(first, user);
    await revoke(user.sessionId, "password_changed");
    expect((await client.closed).code).toBe(CLOSE_CODES.sessionEnded);
    expect(client.frames.at(-1)?.d).toEqual({ reason: "password_changed" });
  });

  it("criterion 12: with the control event lost, the sweep closes the socket with 4003 (sweep shortened to 1 s for the test)", async () => {
    const user = await world.newUser("swept");
    const client = await world.client(fast, user);
    const started = performance.now();
    await world.pool.query("DELETE FROM sessions WHERE id = $1", [user.sessionId]);
    expect((await client.closed).code).toBe(CLOSE_CODES.sessionEnded);
    expect(performance.now() - started).toBeLessThan(FAST_SWEEP_MS + 1500);
    expect(client.frames.at(-1)?.d).toEqual({ reason: "revoked" });
  });

  it("a session that expires closes its socket with 4003 at the expiry, whatever the sweep interval", async () => {
    const user = await world.newUser("expiring");
    const expiring: TestUser = {
      userId: user.userId,
      sessionId: await seedSession(world.pool, user.userId, 1500),
    };
    const started = performance.now();
    const client = await world.client(first, expiring);
    expect((await client.closed).code).toBe(CLOSE_CODES.sessionEnded);
    const elapsed = performance.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(1300);
    expect(elapsed).toBeLessThan(4000);
    expect(client.frames.at(-1)?.d).toEqual({ reason: "expired" });
  });
});
