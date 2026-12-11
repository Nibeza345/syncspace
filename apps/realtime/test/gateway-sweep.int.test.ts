import { closePool, createDatabase, createPool, type Pool } from "@syncspace/db";
import type { GatewayProcess } from "@syncspace/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { revalidate } from "../src/sweeps/revalidate.js";
import {
  conversationTopic,
  createWorld,
  percentile,
  type Tenant,
  until,
  workspaceTopic,
  type World,
} from "./support.js";

/**
 * The cost of the revalidation sweep (REALTIME_PROTOCOL §9; ROADMAP M3
 * criterion 18) and the per-connection subscription cap (§11).
 *
 * The statements are counted on the function the gateway's sweep calls
 * (`revalidate`), run here against the real database through a pool whose
 * clients' `query` is wrapped, and the pool must never have opened more than
 * one connection for it. The duration is recorded both here and from a real
 * gateway process sweeping a connection that holds 500 subscriptions.
 */

/** Test-only: the protocol's sweep interval is 60 s. */
const SWEEP_MS = 1000;
/** The default channel plus 499 more: the most one workspace can hold. */
const CONVERSATIONS = 500;

let world: World;
let tenant: Tenant;
let conversationIds: string[];
let counted: Pool;
const statements: string[] = [];

beforeAll(async () => {
  world = await createWorld();
  tenant = await world.newTenant();
  conversationIds = [tenant.generalId];
  while (conversationIds.length < CONVERSATIONS) {
    conversationIds.push(await world.newChannel(tenant, "private"));
  }
  await world.say(tenant.owner, tenant.generalId, "one message, so one head is past zero");

  counted = createPool({
    connectionString: world.database.appUrl,
    applicationName: "test-sweep-count",
    max: 5,
  });
  // `revalidate` checks one client out of the pool and runs every statement
  // on it; each client's `query` is wrapped the first time it is handed out.
  type Query = (...args: unknown[]) => unknown;
  type Client = { query: Query };
  const wrapped = new WeakSet<Client>();
  const record = (client: Client): Client => {
    if (wrapped.has(client)) return client;
    wrapped.add(client);
    const query = client.query.bind(client);
    client.query = (...args) => {
      const first = args[0];
      statements.push(typeof first === "string" ? first : (first as { text: string }).text);
      return query(...args);
    };
    return client;
  };
  const connect = counted.connect.bind(counted) as unknown as () => Promise<Client>;
  (counted as unknown as { connect: () => Promise<Client> }).connect = async () =>
    record(await connect());
}, 300_000);

afterAll(async () => {
  await closePool(counted);
  await world.close();
});

async function sweepOnce(count: number) {
  statements.length = 0;
  const started = performance.now();
  const result = await revalidate(createDatabase(counted), {
    userId: tenant.owner.userId,
    sessionId: tenant.owner.sessionId,
    workspaceIds: [tenant.workspaceId],
    conversationIds: conversationIds.slice(0, count),
  });
  return { result, ms: performance.now() - started, statements: [...statements] };
}

describe("criterion 18: revalidation sweep cost", () => {
  it("criterion 18: the sweep issues the same three statements for 1, 50 and 500 subscriptions", async () => {
    const shapes: string[][] = [];
    for (const count of [1, 50, 500]) {
      const { result, statements: issued } = await sweepOnce(count);
      expect(issued).toHaveLength(3);
      // The same statements; only the length of the ID list differs.
      shapes.push(issued.map((text) => text.replace(/\(\$\d+(, \$\d+)*\)/g, "($…)")).sort());
      expect(result.session).toMatchObject({ userId: tenant.owner.userId });
      expect(result.workspaces.get(tenant.workspaceId)?.decision.allowed).toBe(true);
      expect(result.conversations.size).toBe(count);
      expect([...result.conversations.values()].every((check) => check.decision.allowed)).toBe(
        true,
      );
      expect(result.conversations.get(tenant.generalId)?.lastSequence).toBe(1);
    }
    expect(shapes[1]).toEqual(shapes[0]);
    expect(shapes[2]).toEqual(shapes[0]);
    console.log(`SWEEP_STATEMENTS ${JSON.stringify(shapes[0])}`);

    // A connection with no workspace or conversation topic: the session row only.
    statements.length = 0;
    await revalidate(createDatabase(counted), {
      userId: tenant.owner.userId,
      sessionId: tenant.owner.sessionId,
      workspaceIds: [],
      conversationIds: [],
    });
    expect(statements).toHaveLength(1);
    // Every sweep so far ran on one connection: the pool never opened a second.
    expect(counted.totalCount).toBe(1);
  });

  it("criterion 18: every decision in a sweep is the policy's, for topics that pass and topics that do not", async () => {
    const stranger = await world.newUser("stranger");
    const result = await revalidate(createDatabase(counted), {
      userId: stranger.userId,
      sessionId: stranger.sessionId,
      workspaceIds: [tenant.workspaceId],
      conversationIds: conversationIds.slice(0, 50),
    });
    expect(result.workspaces.get(tenant.workspaceId)?.decision.allowed).toBe(false);
    expect(result.conversations.size).toBe(50);
    for (const check of result.conversations.values()) {
      expect(check).toMatchObject({ workspaceId: null, lastSequence: 0 });
      expect(check.decision.allowed).toBe(false);
    }
  });

  it("criterion 18: the measured cost of a sweep over 500 subscriptions is recorded", async () => {
    const durations: Record<number, number[]> = { 1: [], 50: [], 500: [] };
    for (let round = 0; round < 30; round += 1) {
      for (const count of [1, 50, 500]) durations[count]?.push((await sweepOnce(count)).ms);
    }
    const summary = Object.fromEntries(
      Object.entries(durations).map(([count, samples]) => {
        const sorted = [...samples].sort((a, b) => a - b);
        return [
          count,
          {
            p50: Number(percentile(sorted, 50).toFixed(2)),
            p95: Number(percentile(sorted, 95).toFixed(2)),
            max: Number((sorted.at(-1) ?? Number.NaN).toFixed(2)),
          },
        ];
      }),
    );
    console.log(`SWEEP_COST_MS ${JSON.stringify({ rounds: 30, bySubscriptions: summary })}`);
    // Generous: this is a record, and a guard against an accidental N+1.
    expect(summary["500"]?.p95).toBeLessThan(500);
    expect(counted.totalCount).toBe(1);
  });
});

describe("a connection with 500 subscriptions", () => {
  let gateway: GatewayProcess;

  beforeAll(async () => {
    gateway = await world.gateway({ REALTIME_SWEEP_INTERVAL_MS: String(SWEEP_MS) });
  });

  it("holds 500 topics, is refused the next one with LIMIT_REACHED, and is swept by a real gateway", async () => {
    type Snapshot = {
      subscriptions: number;
      sweeps: { count: number; lastMs: number; maxMs: number };
    };
    const snapshot = async (): Promise<Snapshot> =>
      (await gateway.metrics()) as unknown as Snapshot;
    const client = await world.client(gateway, tenant.owner);
    const topics = [
      workspaceTopic(tenant.workspaceId),
      ...conversationIds.slice(1).map(conversationTopic),
    ];
    expect(topics).toHaveLength(500);
    // Three frames: at most 200 topics each.
    for (const part of [topics.slice(0, 200), topics.slice(200, 400), topics.slice(400)]) {
      const results = await client.subscribe(part);
      expect(results.every((result) => result.ok)).toBe(true);
    }
    // 500 topics and the automatic user topic, which does not count.
    expect((await snapshot()).subscriptions).toBe(501);

    const refused = await client.request("subscribe", {
      topics: [conversationTopic(tenant.generalId)],
    });
    expect(refused).toMatchObject({
      t: "error",
      d: { code: "LIMIT_REACHED", retryable: false },
    });
    expect((await snapshot()).subscriptions).toBe(501);
    // Re-subscribing to a held topic is not a new subscription.
    expect(await client.subscribe([topics[0] ?? ""])).toEqual([{ topic: topics[0], ok: true }]);
    // Room is made by unsubscribing.
    await client.request("unsubscribe", { topics: [topics[1] ?? ""] });
    const results = await client.subscribe([conversationTopic(tenant.generalId)]);
    expect(results[0]).toMatchObject({ ok: true, lastSequence: 1 });

    const before = (await snapshot()).sweeps.count;
    await until(async () => (await snapshot()).sweeps.count >= before + 3, 15_000, "three sweeps");
    const { sweeps } = await snapshot();
    console.log(
      `SWEEP_GATEWAY_MS ${JSON.stringify({ subscriptions: 501, lastMs: Number(sweeps.lastMs.toFixed(2)), maxMs: Number(sweeps.maxMs.toFixed(2)) })}`,
    );
    expect(sweeps.maxMs).toBeLessThan(1000);
    // Swept, and still subscribed to everything.
    expect((await snapshot()).subscriptions).toBe(501);
    expect(client.frames.filter((frame) => frame.t === "subscription.revoked")).toEqual([]);
    client.close();
  });
});
