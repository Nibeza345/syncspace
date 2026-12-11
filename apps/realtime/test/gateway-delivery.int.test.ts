import { fileURLToPath } from "node:url";
import { addChannelMembers, deleteMessage, editMessage, syncMessages } from "@syncspace/core";
import { createJobsClient, enqueueRepublish, type JobsClient } from "@syncspace/jobs";
import {
  type GatewayProcess,
  getFreePort,
  getTestEnv,
  type RealtimeTestClient,
  spawnProcess,
  type SpawnedProcess,
  startTcpProxy,
  type TcpProxy,
  type TestUser,
} from "@syncspace/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  conversationTopic,
  createWorld,
  messageEvents,
  sleep,
  type Tenant,
  until,
  userTopic,
  type World,
} from "./support.js";

/**
 * Delivery (REALTIME_PROTOCOL §4, §6, §9, §14; ADR 0009, ADR 0011): order,
 * two instances behind one Redis, a lost publish, a Redis outage and a slow
 * consumer. Real gateway processes, PostgreSQL, Redis and worker.
 */

const WORKER_ENTRY = fileURLToPath(new URL("../../worker/dist/index.js", import.meta.url));
/** Test-only: the protocol's sweep interval is 60 s. */
const SWEEP_MS = 1000;

let world: World;
let first: GatewayProcess;
let second: GatewayProcess;
let tenant: Tenant;
let member: TestUser;

beforeAll(async () => {
  world = await createWorld();
  [first, second] = await Promise.all([
    world.gateway({ REALTIME_SWEEP_INTERVAL_MS: String(SWEEP_MS) }),
    world.gateway({ REALTIME_SWEEP_INTERVAL_MS: String(SWEEP_MS) }),
  ]);
  tenant = await world.newTenant();
  member = await world.newMember(tenant);
});

afterAll(async () => {
  await world.close();
});

const sequences = (client: RealtimeTestClient, conversationId: string): (number | undefined)[] =>
  messageEvents(client, conversationId).map((frame) => frame.seq);

describe("delivery", () => {
  it("delivery: two clients receive 200 interleaved messages in the same sequence order", async () => {
    const channelId = await world.newChannel(tenant);
    await world.say(tenant.owner, channelId, "warm-up");
    // The member joins by being added; both then subscribe on one instance.
    await addChannelMembers(world.as(tenant.owner), channelId, [member.userId]);
    const topic = conversationTopic(channelId);
    const a = await world.client(first, tenant.owner, [topic]);
    const b = await world.client(first, member, [topic]);

    // 100 from each side, all in flight together.
    const sends: Promise<unknown>[] = [];
    for (let index = 0; index < 100; index += 1) {
      sends.push(world.say(tenant.owner, channelId, `owner ${index}`));
      sends.push(world.say(member, channelId, `member ${index}`));
    }
    await Promise.all(sends);
    const expected = Array.from({ length: 200 }, (_, index) => index + 2);
    await until(() => sequences(a, channelId).length >= 200, 20_000, "200 events for a");
    await until(() => sequences(b, channelId).length >= 200, 20_000, "200 events for b");
    expect(sequences(a, channelId)).toEqual(expected);
    expect(sequences(b, channelId)).toEqual(expected);
    // Same events, not only same numbers.
    const ids = (client: RealtimeTestClient): unknown[] =>
      messageEvents(client, channelId).map((frame) => (frame.d.message as { id: string }).id);
    expect(ids(a)).toEqual(ids(b));
    expect(new Set(ids(a)).size).toBe(200);
    a.close();
    b.close();
  });

  it("two gateway instances: clients on different instances receive the same events in the same order", async () => {
    const channelId = await world.newChannel(tenant);
    const topic = conversationTopic(channelId);
    const onFirst = await world.client(first, tenant.owner, [topic]);
    const onSecond = await world.client(second, tenant.owner, [topic]);
    const alsoSecond = await world.client(second, tenant.owner, [topic]);

    const sends: Promise<unknown>[] = [];
    for (let index = 0; index < 60; index += 1) {
      sends.push(world.say(tenant.owner, channelId, `m ${index}`));
    }
    const sent = (await Promise.all(sends)) as { id: string; sequence: number }[];
    const edited = sent[0];
    if (edited === undefined) throw new Error("nothing sent");
    await editMessage(world.as(tenant.owner), channelId, edited.id, "edited");
    await deleteMessage(world.as(tenant.owner), channelId, edited.id);

    const clients = [onFirst, onSecond, alsoSecond];
    for (const client of clients) {
      await until(() => sequences(client, channelId).length >= 62, 20_000, "62 events");
    }
    const shape = (client: RealtimeTestClient): string[] =>
      messageEvents(client, channelId).map(
        (frame) => `${frame.seq}:${frame.t}:${(frame.d.message as { id: string }).id}`,
      );
    expect(shape(onFirst)).toHaveLength(62);
    expect(sequences(onFirst, channelId)).toEqual(Array.from({ length: 62 }, (_, i) => i + 1));
    expect(shape(onSecond)).toEqual(shape(onFirst));
    expect(shape(alsoSecond)).toEqual(shape(onFirst));
    expect(
      shape(onFirst)
        .slice(-2)
        .map((entry) => entry.split(":")[1]),
    ).toEqual(["message.updated", "message.deleted"]);
    for (const client of clients) client.close();
  });

  it("a user event reaches every connection of the user on both instances", async () => {
    const onFirst = await world.client(first, member);
    const onSecond = await world.client(second, member);
    const channelId = await world.newChannel(tenant, "private");
    await addChannelMembers(world.as(tenant.owner), channelId, [member.userId]);
    for (const client of [onFirst, onSecond]) {
      const joined = await client.waitFor((frame) => frame.t === "conversation.joined");
      expect(joined.topic).toBe(userTopic(member.userId));
      client.close();
    }
  });
});

describe("lost publishes", () => {
  let jobs: JobsClient;
  let worker: SpawnedProcess;

  beforeAll(async () => {
    jobs = createJobsClient({
      connectionString: world.database.appUrl,
      applicationName: "test-gateway-jobs",
    });
    await jobs.start();
    worker = spawnProcess(WORKER_ENTRY, {
      NODE_ENV: "test",
      LOG_LEVEL: "info",
      DATABASE_URL: world.database.appUrl,
      REDIS_URL: getTestEnv().redisUrl,
      WORKER_PORT: String(await getFreePort()),
      SHUTDOWN_TIMEOUT_MS: "5000",
    });
    await worker.waitForLog("job queue started", 30_000);
  });

  afterAll(async () => {
    world.fault = () => undefined;
    await worker.shutdown().catch(() => worker.kill());
    await jobs.stop({ graceful: false, close: true });
  });

  it("criterion 6: with the Redis publish failed for one message, recipients still receive it through the republish job, exactly once", async () => {
    const channelId = await world.newChannel(tenant);
    const topic = conversationTopic(channelId);
    const onFirst = await world.client(first, tenant.owner, [topic]);
    const onSecond = await world.client(second, tenant.owner, [topic]);
    world.enqueueRepublish = (job) => enqueueRepublish(jobs, job);

    const before = await world.say(tenant.owner, channelId, "published");
    world.fault = (channel) => (channel === `rt:conv:${channelId}` ? "fail" : undefined);
    const lost = await world.say(tenant.owner, channelId, "publish refused");
    world.fault = () => undefined;
    const after = await world.say(tenant.owner, channelId, "published again");
    expect([before.sequence, lost.sequence, after.sequence]).toEqual([1, 2, 3]);

    for (const client of [onFirst, onSecond]) {
      // The worker process republishes from sequence 2.
      await client.waitFor((frame) => frame.seq === lost.sequence, 30_000, "the republished event");
      const frame = messageEvents(client, channelId).find((event) => event.seq === lost.sequence);
      expect(frame).toMatchObject({ t: "message.created", topic });
      expect((frame?.d.message as { id: string }).id).toBe(lost.id);
    }
    await worker.waitForLog("changes republished", 5000);
    // The job republishes everything changed from sequence 2 on, so 3 comes
    // twice (live, then republished) and 2 once. The M3c client applies an
    // event only when its `seq` is the next one, so it renders no duplicate
    // (§14); what the server owes it is that 2 arrives, and arrives once.
    await sleep(300);
    for (const client of [onFirst, onSecond]) {
      const all = sequences(client, channelId);
      expect(new Set(all)).toEqual(new Set([1, 2, 3]));
      expect(all.filter((seq) => seq === lost.sequence)).toHaveLength(1);
      client.close();
    }
  });

  it("lost publish, skipped entirely: a conversation.head arrives within one sweep and the sync read returns the change", async () => {
    const channelId = await world.newChannel(tenant);
    const topic = conversationTopic(channelId);
    const onFirst = await world.client(first, tenant.owner, [topic]);
    const onSecond = await world.client(second, tenant.owner, [topic]);
    const live = await world.say(tenant.owner, channelId, "live");
    for (const client of [onFirst, onSecond]) {
      await client.waitFor((frame) => frame.seq === live.sequence);
    }

    // As a crash between COMMIT and PUBLISH: nothing is published, no job is queued.
    world.fault = () => "drop";
    const started = Date.now();
    const lost = await world.say(tenant.owner, channelId, "never published");
    world.fault = () => undefined;

    for (const client of [onFirst, onSecond]) {
      const hint = await client.waitFor(
        (frame) => frame.t === "conversation.head",
        SWEEP_MS + 1500,
        "the head hint",
      );
      expect(hint).toMatchObject({
        topic,
        d: { conversationId: channelId, lastSequence: lost.sequence },
      });
      expect(Date.now() - started).toBeLessThan(SWEEP_MS + 1500);
      expect(sequences(client, channelId)).toEqual([live.sequence]);
    }
    // What the client does next: the sync read behind
    // GET /conversations/{id}/messages/sync, from the last sequence it applied.
    const sync = await syncMessages(world.as(tenant.owner), channelId, {
      after: live.sequence,
      limit: 200,
    });
    expect(sync.lastSequence).toBe(lost.sequence);
    expect(sync.data.map((message) => message.id)).toEqual([lost.id]);

    // One hint per missed head, not one per sweep.
    await sleep(2 * SWEEP_MS + 300);
    for (const client of [onFirst, onSecond]) {
      expect(client.frames.filter((frame) => frame.t === "conversation.head")).toHaveLength(1);
      client.close();
    }
  });
});

describe("Redis outage", () => {
  let proxy: TcpProxy;

  afterAll(async () => {
    await proxy.close();
  });

  it("Redis restart mid-stream: clients stay connected, then receive head hints, then live events again", async () => {
    // The gateway reaches Redis through a proxy that this test cuts and
    // restores: the outage one instance sees when Redis restarts, without
    // stopping the Redis the other test files are using.
    proxy = await startTcpProxy(getTestEnv().redisUrl);
    const gateway = await world.gateway({ REALTIME_SWEEP_INTERVAL_MS: "60000" }, proxy.url);
    const channelId = await world.newChannel(tenant);
    const topic = conversationTopic(channelId);
    const clients = await Promise.all([
      world.client(gateway, tenant.owner, [topic]),
      world.client(gateway, tenant.owner, [topic]),
    ]);
    const live = await world.say(tenant.owner, channelId, "before the outage");
    for (const client of clients) await client.waitFor((frame) => frame.seq === live.sequence);
    const ready = async (): Promise<number> => (await fetch(`${gateway.privateUrl}/readyz`)).status;
    expect(await ready()).toBe(200);

    proxy.sever();
    await until(async () => (await ready()) === 503, 10_000, "readiness to fail");
    // Published to Redis while this instance is cut off: lost for it.
    const missed = await world.say(tenant.owner, channelId, "during the outage");
    await sleep(500);
    for (const client of clients) {
      expect(client.isOpen).toBe(true);
      expect((await client.request("ping")).t).toBe("pong");
      expect(sequences(client, channelId)).toEqual([live.sequence]);
    }

    proxy.restore();
    await until(
      () =>
        gateway.process
          .logs()
          .some((line) => line.msg === "redis subscriber ready" && line.reconnected === true),
      15_000,
      "the subscriber to reconnect",
    );
    for (const client of clients) {
      // The sweep interval here is 60 s: this hint comes from the immediate
      // sweep that follows the reconnect.
      const hint = await client.waitFor((frame) => frame.t === "conversation.head", 5000);
      expect(hint.d).toEqual({ conversationId: channelId, lastSequence: missed.sequence });
    }
    await until(async () => (await ready()) === 200, 10_000, "readiness to return");
    const after = await world.say(tenant.owner, channelId, "after the outage");
    for (const client of clients) {
      await client.waitFor((frame) => frame.seq === after.sequence);
      expect(sequences(client, channelId)).toEqual([live.sequence, after.sequence]);
      client.close();
    }
  });
});

describe("slow consumer", () => {
  it("a client that stops reading is cut off at the send buffer limit; others are unaffected", async () => {
    const gateway = await world.gateway();
    const stalled = await world.client(gateway, member);
    const healthy = await world.client(gateway, member);
    stalled.pause();
    const topic = userTopic(member.userId);
    const filler = "x".repeat(60_000);
    let index = 0;
    const slow = async (): Promise<number> =>
      ((await gateway.metrics()) as { slowConsumerDisconnects: number }).slowConsumerDisconnects;
    // Until the kernel buffers and then the gateway's 1 MiB are full.
    while ((await slow()) === 0) {
      if (index > 4000) throw new Error("the stalled client was never cut off");
      const batch: Promise<number>[] = [];
      for (let sent = 0; sent < 50; sent += 1, index += 1) {
        batch.push(
          world.redis.publish(
            `rt:user:${member.userId}`,
            JSON.stringify({
              v: 1,
              t: "probe",
              ts: new Date().toISOString(),
              topic,
              d: { index, filler },
            }),
          ),
        );
      }
      await Promise.all(batch);
      await sleep(20);
    }
    expect(await slow()).toBe(1);
    const snapshot = (await gateway.metrics()) as { connections: number; rssBytes: number };
    expect(snapshot.connections).toBe(1);
    // The healthy connection got every event, in order.
    await until(
      () => healthy.frames.filter((frame) => frame.t === "probe").length === index,
      20_000,
      "every probe for the healthy client",
    );
    expect(
      healthy.frames.filter((frame) => frame.t === "probe").map((frame) => frame.d.index),
    ).toEqual(Array.from({ length: index }, (_, position) => position));
    expect((await healthy.request("ping")).t).toBe("pong");
    healthy.close();
    stalled.terminate();
  });
});
