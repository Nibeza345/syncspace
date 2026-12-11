import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  closeRedisClient,
  createRedisClient,
  type RedisClient,
  waitForRedis,
} from "@syncspace/bus";
import type { Message } from "@syncspace/contracts";
import {
  acceptInvitation,
  createChannel,
  createEventPublisher,
  createInvitation,
  createOrganization,
  type EventPublisher,
  listMyConversations,
  sendMessage,
  type ServiceContext,
} from "@syncspace/core";
import { closePool, createDatabase, createPool, type Database, type Pool } from "@syncspace/db";
import type { RepublishJob } from "@syncspace/jobs";
import {
  connectUser,
  createTestDatabase,
  type GatewayProcess,
  getTestEnv,
  type RealtimeTestClient,
  type ReceivedFrame,
  seedUserWithSession,
  startGateway,
  type TestDatabase,
  type TestUser,
} from "@syncspace/testing";

/**
 * Shared fixtures of the gateway integration tests: a migrated PostgreSQL
 * database of its own, the real Redis, real gateway processes (the built
 * entry point) and the real services of `@syncspace/core`, which publish
 * exactly as `web` does. Nothing is mocked.
 */

export const GATEWAY_ENTRY = fileURLToPath(new URL("../dist/index.js", import.meta.url));

export interface Tenant {
  owner: TestUser;
  organizationId: string;
  workspaceId: string;
  /** The default channel (`#general`). */
  generalId: string;
}

export interface World {
  database: TestDatabase;
  pool: Pool;
  db: Database;
  redis: RedisClient;
  /**
   * What happens to a publish, per Redis channel: `"drop"` loses it
   * silently (as a crash between COMMIT and PUBLISH would), `"fail"` makes
   * Redis refuse it (the publisher then enqueues the republish job).
   */
  fault: (channel: string) => "drop" | "fail" | undefined;
  /** Where a failed publish is handed to; set by tests that run the job. */
  enqueueRepublish: (job: RepublishJob) => Promise<void>;
  /** The publisher `web` uses, with the faults above applied. */
  events: EventPublisher;
  /** A service context whose events are published after commit, like `web`. */
  as: (user: TestUser | string) => ServiceContext;
  gateway: (env?: Record<string, string>, redisUrl?: string) => Promise<GatewayProcess>;
  newUser: (label?: string) => Promise<TestUser>;
  newTenant: () => Promise<Tenant>;
  /** Joins through an invitation, exactly as a person would. */
  newMember: (
    tenant: Tenant,
    role?: "member" | "guest",
    channelIds?: string[],
  ) => Promise<TestUser>;
  newChannel: (tenant: Tenant, visibility?: "public" | "private") => Promise<string>;
  /** Connects, authenticates and (optionally) subscribes. */
  client: (
    gateway: GatewayProcess,
    user: TestUser,
    topics?: string[],
  ) => Promise<RealtimeTestClient>;
  say: (user: TestUser, conversationId: string, body?: string) => Promise<Message>;
  close: () => Promise<void>;
}

export async function createWorld(): Promise<World> {
  const database = await createTestDatabase();
  const pool = createPool({
    connectionString: database.appUrl,
    applicationName: "test-gateway",
    // Small on purpose: every test file runs in parallel against one
    // PostgreSQL (100 connections), next to the gateways' own pools.
    max: 5,
    connectionTimeoutMs: 60_000,
  });
  const db = createDatabase(pool);
  const redis = createRedisClient({ url: getTestEnv().redisUrl, connectionName: "gateway-test" });
  await waitForRedis(redis);
  const gateways: GatewayProcess[] = [];
  const clients: RealtimeTestClient[] = [];

  const events = createEventPublisher({
    publish: async (channel, message) => {
      const fault = world.fault(channel);
      if (fault === "drop") return 0;
      if (fault === "fail") throw new Error("publish refused (injected)");
      return redis.publish(channel, message);
    },
    enqueueRepublish: (job) => world.enqueueRepublish(job),
  });

  const world: World = {
    database,
    events,
    pool,
    db,
    redis,
    fault: () => undefined,
    enqueueRepublish: () => Promise.resolve(),
    as: (user) => ({
      db,
      actor: { userId: typeof user === "string" ? user : user.userId },
      events,
    }),
    async gateway(env = {}, redisUrl) {
      const gateway = await startGateway({
        entry: GATEWAY_ENTRY,
        databaseUrl: database.appUrl,
        ...(redisUrl === undefined ? {} : { redisUrl }),
        env,
      });
      gateways.push(gateway);
      return gateway;
    },
    newUser: (label) => seedUserWithSession(pool, label === undefined ? {} : { label }),
    async newTenant() {
      const owner = await world.newUser("owner");
      const created = await createOrganization(world.as(owner), {
        name: "Tenant",
        slug: `rt-${randomUUID().slice(-12)}`,
        workspaceName: "General",
      });
      const workspaceId = created.workspace.id;
      const conversations = await listMyConversations(world.as(owner), workspaceId);
      const general = conversations.find((summary) => summary.conversation.isDefault);
      if (general === undefined) throw new Error("no default channel");
      return {
        owner,
        organizationId: created.organization.id,
        workspaceId,
        generalId: general.conversation.id,
      };
    },
    async newMember(tenant, role = "member", channelIds) {
      const user = await world.newUser(role);
      const { url } = await createInvitation(
        world.as(tenant.owner),
        tenant.workspaceId,
        {
          role,
          expiresInHours: 24,
          maxUses: 1,
          ...(channelIds === undefined ? {} : { channelIds }),
        },
        "https://app.example.test",
      );
      await acceptInvitation(world.as(user), url.slice(url.indexOf("#") + 1));
      return user;
    },
    async newChannel(tenant, visibility = "public") {
      const channel = await createChannel(world.as(tenant.owner), tenant.workspaceId, {
        name: `c-${randomUUID().slice(-12)}`,
        visibility,
      });
      return channel.id;
    },
    async client(gateway, user, topics) {
      const client = await connectUser(gateway, redis, user);
      clients.push(client);
      if (topics !== undefined && topics.length > 0) {
        const results = await client.subscribe(topics);
        const refused = results.filter((result) => !result.ok);
        if (refused.length > 0) throw new Error(`subscribe refused: ${JSON.stringify(refused)}`);
      }
      return client;
    },
    async say(user, conversationId, body = "hello") {
      const sent = await sendMessage(world.as(user), conversationId, {
        clientMessageId: randomUUID(),
        body,
      });
      return sent.message;
    },
    async close() {
      for (const client of clients) client.terminate();
      await Promise.all(gateways.map((gateway) => gateway.stop()));
      await closeRedisClient(redis);
      await closePool(pool);
      await database.drop();
    },
  };

  return world;
}

export const conversationTopic = (id: string): string => `conversation:${id}`;
export const workspaceTopic = (id: string): string => `workspace:${id}`;
export const userTopic = (id: string): string => `user:${id}`;

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Polls until `probe` returns something other than `undefined` or `false`. */
export async function until<T>(
  probe: () => T | undefined | false | Promise<T | undefined | false>,
  timeoutMs = 10_000,
  what = "the condition",
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== undefined && value !== false) return value;
    if (Date.now() > deadline)
      throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
    await sleep(20);
  }
}

/** The message events of a conversation topic, as `[seq, messageId]` pairs. */
export function messageEvents(client: RealtimeTestClient, conversationId: string): ReceivedFrame[] {
  return client
    .onTopic(conversationTopic(conversationId))
    .filter((frame) => frame.t.startsWith("message."));
}

export function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return Number.NaN;
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1] ?? Number.NaN;
}
