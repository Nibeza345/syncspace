import { parseArgs } from "node:util";
import { closeRedisClient, createRedisClient, waitForRedis } from "@syncspace/bus";
import pg from "pg";
import { RealtimeTestClient, UpgradeRejectedError } from "./realtime-client.js";
import { mintTicket, seedUserWithSession, type TestUser, uniqueTestIp } from "./realtime.js";

/**
 * Probe of a RUNNING realtime gateway (ROADMAP M3 criterion 15, NFR-006):
 * opens N authenticated, idle connections, keeps them alive with the
 * protocol heartbeat for a while, and reads the gateway's own RSS from its
 * private `/metrics` port.
 *
 *   node packages/testing/dist/realtime-probe.js \
 *     --url ws://127.0.0.1:4000/ws --private http://127.0.0.1:4001 \
 *     --origin http://127.0.0.1:3000 --connections 2000 --hold-ms 70000 \
 *     --max-rss-mb 1536
 *
 * Reads DATABASE_URL and REDIS_URL (the gateway's own stores): users,
 * sessions and tickets are created exactly as the ticket endpoint would.
 * With a handful of connections it is the container smoke test; with 2,000
 * it is the load probe, which runs in CI only.
 *
 * Prints one `REALTIME_PROBE {json}` line and exits 0 only if every
 * connection was welcomed, all were still open at the end and the RSS
 * stayed under the limit.
 */

const { values } = parseArgs({
  options: {
    url: { type: "string", default: "ws://127.0.0.1:4000/ws" },
    private: { type: "string", default: "http://127.0.0.1:4001" },
    origin: { type: "string", default: "http://127.0.0.1:3000" },
    connections: { type: "string", default: "10" },
    "per-user": { type: "string", default: "10" },
    "hold-ms": { type: "string", default: "5000" },
    "max-rss-mb": { type: "string", default: "1536" },
    /** Send each connection from its own client IP (gateway with TRUST_PROXY=true). */
    "spread-ips": { type: "boolean", default: false },
  },
});

const CONNECTIONS = Number(values.connections);
const PER_USER = Number(values["per-user"]);
const HOLD_MS = Number(values["hold-ms"]);
const MAX_RSS_BYTES = Number(values["max-rss-mb"]) * 1024 * 1024;
const OPEN_CONCURRENCY = 50;
const HEARTBEAT_MS = 25_000;

function fail(message: string): never {
  console.error(`realtime-probe: FAIL ${message}`);
  process.exit(1);
}

function env(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === "") fail(`${name} is not set`);
  return value;
}

interface Snapshot {
  connections: number;
  subscriptions: number;
  rssBytes: number;
  closesByCode: Record<string, number>;
}

async function metrics(): Promise<Snapshot> {
  const response = await fetch(`${values.private}/metrics`);
  if (response.status !== 200) fail(`/metrics answered ${response.status}`);
  return (await response.json()) as Snapshot;
}

const mb = (bytes: number): number => Math.round((bytes / 1024 / 1024) * 10) / 10;

const pool = new pg.Pool({ connectionString: env("DATABASE_URL"), max: 4 });
const redis = createRedisClient({ url: env("REDIS_URL"), connectionName: "realtime-probe" });
const clients: RealtimeTestClient[] = [];
const users: TestUser[] = [];

try {
  await waitForRedis(redis);
  const ready = await fetch(`${values.private}/readyz`);
  if (ready.status !== 200) fail(`/readyz answered ${ready.status}`);

  // The Origin check, on the real upgrade path.
  const foreign = await RealtimeTestClient.connect(values.url, {
    origin: "https://evil.example.test",
  }).then(
    (client) => {
      client.terminate();
      return undefined;
    },
    (error: unknown) => error,
  );
  if (!(foreign instanceof UpgradeRejectedError) || foreign.status !== 403) {
    fail("an upgrade from a foreign Origin was not refused with 403");
  }
  console.log("realtime-probe: ok   a foreign Origin is refused with 403");

  const baseline = await metrics();
  for (let index = 0; index < Math.ceil(CONNECTIONS / PER_USER); index += 1) {
    users.push(await seedUserWithSession(pool, { label: "probe" }));
  }

  const started = performance.now();
  let next = 0;
  const open = async (): Promise<void> => {
    for (let index = next++; index < CONNECTIONS; index = next++) {
      const user = users[Math.floor(index / PER_USER)];
      if (user === undefined) fail("no user for a connection");
      const client = await RealtimeTestClient.connect(values.url, {
        origin: values.origin,
        ...(values["spread-ips"] ? { ip: uniqueTestIp() } : {}),
      });
      const welcome = await client.hello(await mintTicket(redis, user));
      if (welcome.d.userId !== user.userId) fail("welcome names another user");
      clients.push(client);
    }
  };
  await Promise.all(Array.from({ length: OPEN_CONCURRENCY }, open));
  const openedInMs = Math.round(performance.now() - started);
  console.log(`realtime-probe: ok   ${clients.length} connections welcomed in ${openedInMs} ms`);

  // Idle, but alive: only the heartbeat, as an idle browser tab.
  const heartbeat = setInterval(() => {
    for (const client of clients) if (client.isOpen) client.send("ping");
  }, HEARTBEAT_MS);
  let peak = await metrics();
  const samples: number[] = [mb(peak.rssBytes)];
  const until = Date.now() + HOLD_MS;
  while (Date.now() < until) {
    await new Promise((resolve) => setTimeout(resolve, Math.min(5000, HOLD_MS)));
    const snapshot = await metrics();
    samples.push(mb(snapshot.rssBytes));
    if (snapshot.rssBytes > peak.rssBytes) peak = snapshot;
  }
  clearInterval(heartbeat);

  const final = await metrics();
  if (final.rssBytes > peak.rssBytes) peak = final;
  const stillOpen = clients.filter((client) => client.isOpen).length;
  const summary = {
    connections: CONNECTIONS,
    users: users.length,
    welcomed: clients.length,
    stillOpen,
    gatewayConnections: final.connections,
    gatewaySubscriptions: final.subscriptions,
    heldMs: HOLD_MS,
    openedInMs,
    rssMb: { baseline: mb(baseline.rssBytes), final: mb(final.rssBytes), peak: mb(peak.rssBytes) },
    perConnectionKb: Math.round((peak.rssBytes - baseline.rssBytes) / 1024 / CONNECTIONS),
    limitMb: mb(MAX_RSS_BYTES),
    closesByCode: final.closesByCode,
  };
  console.log(`REALTIME_PROBE ${JSON.stringify(summary)}`);
  console.log(`realtime-probe: RSS samples (MiB): ${samples.join(", ")}`);

  if (clients.length !== CONNECTIONS) fail(`${clients.length} of ${CONNECTIONS} were welcomed`);
  if (stillOpen !== CONNECTIONS) fail(`${stillOpen} of ${CONNECTIONS} were still open`);
  if (final.connections - baseline.connections !== CONNECTIONS) {
    fail(`the gateway counts ${final.connections} connections`);
  }
  if (peak.rssBytes >= MAX_RSS_BYTES) {
    fail(`RSS peaked at ${mb(peak.rssBytes)} MiB, limit ${mb(MAX_RSS_BYTES)} MiB`);
  }
  console.log(
    `realtime-probe: ok   ${CONNECTIONS} idle authenticated connections, peak RSS ${mb(peak.rssBytes)} MiB (limit ${mb(MAX_RSS_BYTES)} MiB)`,
  );
} finally {
  for (const client of clients) client.close();
  if (users.length > 0) {
    // Sessions go with their users (ON DELETE CASCADE).
    await pool
      .query("DELETE FROM users WHERE id = ANY($1::uuid[])", [users.map((user) => user.userId)])
      .catch(() => undefined);
  }
  await closeRedisClient(redis);
  await pool.end();
}
