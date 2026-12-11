import {
  closeRedisClient,
  createRedisClient,
  type RedisClient,
  waitForRedis,
} from "@syncspace/bus";
import type { OutboundEvent, ServerEventEnvelope } from "@syncspace/contracts";
import {
  createChannel,
  createEventPublisher,
  createOrganization,
  deleteMessage,
  DomainError,
  editMessage,
  type EventPublisher,
  listMyConversations,
  republishConversationChanges,
  sendMessage,
  type ServiceContext,
  setChannelArchived,
  transactionWithEvents,
} from "@syncspace/core";
import {
  closePool,
  createDatabase,
  createPool,
  type Database,
  newId,
  type Pool,
} from "@syncspace/db";
import {
  createJobsClient,
  enqueueRepublish,
  type JobsClient,
  parseRepublishJob,
  QUEUES,
} from "@syncspace/jobs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase, getTestEnv, type TestDatabase } from "../src/index.js";

/**
 * Realtime events after commit (REALTIME_PROTOCOL §4, §6; ADR 0009) with a
 * real Redis and a real pg-boss: exactly one event per committed change,
 * nothing for a rollback, and a failed publish delivered by the
 * `realtime.republish` job.
 */

interface Received {
  channel: string;
  envelope: ServerEventEnvelope;
}

let database: TestDatabase;
let pool: Pool;
let db: Database;
let publisher: RedisClient;
let subscriber: RedisClient;
let jobs: JobsClient;
const received: Received[] = [];

beforeAll(async () => {
  database = await createTestDatabase();
  pool = createPool({ connectionString: database.appUrl, applicationName: "test-events", max: 10 });
  db = createDatabase(pool);
  const url = getTestEnv().redisUrl;
  publisher = createRedisClient({ url, connectionName: "events-test-pub" });
  subscriber = createRedisClient({ url, connectionName: "events-test-sub" });
  await Promise.all([waitForRedis(publisher), waitForRedis(subscriber)]);
  subscriber.on("pmessage", (_pattern: string, channel: string, message: string) => {
    received.push({ channel, envelope: JSON.parse(message) as ServerEventEnvelope });
  });
  await subscriber.psubscribe("rt:*");
  jobs = createJobsClient({ connectionString: database.appUrl, applicationName: "test-events" });
  await jobs.start();
});

afterAll(async () => {
  await jobs.stop({ graceful: false, close: true });
  await closeRedisClient(subscriber);
  await closeRedisClient(publisher);
  await closePool(pool);
  await database.drop();
});

/** The publisher `web` uses, with an optional failure injected per event. */
function publisherWith(fail: (channel: string, message: string) => boolean = () => false): {
  events: EventPublisher;
  errors: unknown[];
} {
  const errors: unknown[] = [];
  const events = createEventPublisher({
    publish: async (channel, message) => {
      if (fail(channel, message)) throw new Error("injected publish failure");
      await publisher.publish(channel, message);
    },
    enqueueRepublish: (job) => enqueueRepublish(jobs, job),
    onError: (error) => errors.push(error),
  });
  return { events, errors };
}

const { events: liveEvents } = publisherWith();
const as = (userId: string, events: EventPublisher = liveEvents): ServiceContext => ({
  db,
  actor: { userId },
  events,
});

async function newUser(): Promise<string> {
  const id = newId();
  await pool.query("INSERT INTO users (id, name, email) VALUES ($1, 'Events', $2)", [
    id,
    `events-${id}@example.test`,
  ]);
  return id;
}

async function newTenant() {
  const ownerId = await newUser();
  const created = await createOrganization(as(ownerId), {
    name: "Events",
    slug: `e-${newId().slice(-12)}`,
    workspaceName: "Events",
  });
  const general = (await listMyConversations(as(ownerId), created.workspace.id)).find(
    (summary) => summary.conversation.isDefault,
  );
  if (general === undefined) throw new Error("no default channel");
  return { ownerId, workspaceId: created.workspace.id, generalId: general.conversation.id };
}

/** Waits until the predicate holds over what has arrived, then returns the matches. */
async function eventsOn(
  channel: string,
  until: (events: Received[]) => boolean,
  timeoutMs = 10_000,
): Promise<Received[]> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const matching = received.filter((event) => event.channel === channel);
    if (until(matching)) return matching;
    if (Date.now() > deadline) {
      throw new Error(
        `timed out on ${channel}: ${JSON.stringify(matching.map((e) => e.envelope.t))}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** Gives stray publishes a moment to arrive before asserting that none did. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 300));

const conv = (id: string) => `rt:conv:${id}`;
const isMessageEvent = (event: Received) => event.envelope.t.startsWith("message.");

describe("events after commit", () => {
  it("publishes exactly one event per committed change, with its sequence", async () => {
    const tenant = await newTenant();
    const owner = as(tenant.ownerId);
    const sent = [];
    for (let i = 0; i < 5; i += 1) {
      sent.push(
        (await sendMessage(owner, tenant.generalId, { clientMessageId: newId(), body: `e${i}` }))
          .message,
      );
    }
    await editMessage(owner, tenant.generalId, sent[1]!.id, "edited");
    await deleteMessage(owner, tenant.generalId, sent[2]!.id);
    // A repeated clientMessageId is not a new change: no event.
    await sendMessage(owner, tenant.generalId, {
      clientMessageId: sent[0]!.clientMessageId,
      body: "again",
    });
    const events = await eventsOn(
      conv(tenant.generalId),
      (list) => list.filter(isMessageEvent).length >= 7,
    );
    await settle();
    // The owner's conversation.member_added (workspace creation) is not sequenced.
    const all = received
      .filter((event) => event.channel === conv(tenant.generalId))
      .filter(isMessageEvent);
    expect(all.map((event) => [event.envelope.t, event.envelope.seq])).toEqual([
      ["message.created", 1],
      ["message.created", 2],
      ["message.created", 3],
      ["message.created", 4],
      ["message.created", 5],
      ["message.updated", 6],
      ["message.deleted", 7],
    ]);
    for (const event of events.filter(isMessageEvent)) {
      expect(event.envelope).toMatchObject({ v: 1, topic: `conversation:${tenant.generalId}` });
      const message = (event.envelope.d as { message: { updatedSequence: number } }).message;
      expect(message.updatedSequence).toBe(event.envelope.seq);
    }
    // A tombstone carries no body.
    expect(all[6]?.envelope.d).toMatchObject({ message: { body: "", mentions: [] } });
    // The author's own read position moved: read.updated on their user topic.
    const reads = await eventsOn(`rt:user:${tenant.ownerId}`, (list) =>
      list.some((event) => event.envelope.t === "read.updated"),
    );
    expect(reads.some((event) => event.envelope.topic === `user:${tenant.ownerId}`)).toBe(true);
  });

  it("publishes nothing for a refused or rolled-back change", async () => {
    const tenant = await newTenant();
    const owner = as(tenant.ownerId);
    const channel = await createChannel(owner, tenant.workspaceId, {
      name: "quiet",
      visibility: "public",
    });
    await setChannelArchived(owner, channel.id, true);
    const before = received.length;
    await expect(
      sendMessage(owner, channel.id, { clientMessageId: newId(), body: "refused" }),
    ).rejects.toBeInstanceOf(DomainError);
    // A transaction that emitted and then failed.
    await expect(
      transactionWithEvents(owner, async (_tx, emit) => {
        emit({
          scope: "conversation",
          workspaceId: tenant.workspaceId,
          conversationId: tenant.generalId,
          t: "conversation.deleted",
          d: { conversationId: tenant.generalId },
        });
        throw new Error("rollback");
      }),
    ).rejects.toThrow("rollback");
    await settle();
    expect(
      received
        .slice(before)
        .filter((event) => [conv(channel.id), conv(tenant.generalId)].includes(event.channel)),
    ).toEqual([]);
  });

  it("does not announce a private channel on the workspace topic", async () => {
    const tenant = await newTenant();
    const owner = as(tenant.ownerId);
    const hidden = await createChannel(owner, tenant.workspaceId, {
      name: "hidden",
      visibility: "private",
    });
    const shown = await createChannel(owner, tenant.workspaceId, {
      name: "shown",
      visibility: "public",
    });
    const onWorkspace = await eventsOn(`rt:ws:${tenant.workspaceId}`, (list) =>
      list.some((event) => event.envelope.t === "channel.created"),
    );
    await settle();
    const created = received
      .filter((event) => event.channel === `rt:ws:${tenant.workspaceId}`)
      .filter((event) => event.envelope.t === "channel.created")
      .map((event) => (event.envelope.d as { conversation: { id: string } }).conversation.id);
    expect(created).toEqual([shown.id]);
    expect(JSON.stringify(onWorkspace)).not.toContain(hidden.id);
    // The creator learns of the private channel on their own user topic.
    await eventsOn(`rt:user:${tenant.ownerId}`, (list) =>
      list.some(
        (event) =>
          event.envelope.t === "conversation.joined" &&
          JSON.stringify(event.envelope.d).includes(hidden.id),
      ),
    );
  });

  it("delivers a failed publish through the realtime.republish job", async () => {
    const tenant = await newTenant();
    // Fail every publish to this conversation's channel, once.
    let failures = 0;
    const { events, errors } = publisherWith((channel) => {
      if (channel !== conv(tenant.generalId) || failures > 0) return false;
      failures += 1;
      return true;
    });
    const before = received.length;
    const { message } = await sendMessage(as(tenant.ownerId, events), tenant.generalId, {
      clientMessageId: newId(),
      body: "delivered later",
    });
    expect(errors).toHaveLength(1);
    await settle();
    expect(
      received
        .slice(before)
        .filter((event) => event.channel === conv(tenant.generalId))
        .filter(isMessageEvent),
    ).toEqual([]);

    // The worker's handler, as apps/worker registers it.
    const handled: number[] = [];
    await jobs.work(QUEUES.realtimeRepublish, { pollingIntervalSeconds: 0.5 }, async (batch) => {
      for (const job of batch) {
        const data = parseRepublishJob(job.data);
        if (data === null) continue;
        handled.push(
          await republishConversationChanges(
            db,
            (channel, text) => publisher.publish(channel, text),
            data,
          ),
        );
      }
    });
    const delivered = await eventsOn(conv(tenant.generalId), (list) =>
      list.some((event) => event.envelope.t === "message.created"),
    );
    await jobs.offWork(QUEUES.realtimeRepublish);
    expect(handled).toEqual([1]);
    const created = delivered.filter((event) => event.envelope.t === "message.created");
    expect(created).toHaveLength(1);
    const [event] = created;
    expect(event?.envelope.seq).toBe(message.updatedSequence);
    expect((event?.envelope.d as { message: { id: string } }).message.id).toBe(message.id);
  });

  it("never throws from publish, even when the queue is unavailable too", async () => {
    const errors: unknown[] = [];
    const broken = createEventPublisher({
      publish: async () => {
        throw new Error("redis down");
      },
      enqueueRepublish: async () => {
        throw new Error("queue down");
      },
      onError: (error) => errors.push(error),
    });
    const event: OutboundEvent = {
      scope: "conversation",
      workspaceId: newId(),
      conversationId: newId(),
      t: "conversation.deleted",
      d: { conversationId: newId() },
      seq: 3,
    };
    await expect(broken.publish([event])).resolves.toBeUndefined();
    expect(errors).toHaveLength(2);
  });
});
