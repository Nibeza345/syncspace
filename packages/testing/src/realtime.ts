import { randomBytes, randomInt, randomUUID } from "node:crypto";
import { connect, createServer, type Socket } from "node:net";
import { issueTicket, type IssueTicketOptions, type RedisClient } from "@syncspace/bus";
import type { TicketAudience } from "@syncspace/contracts";
import type pg from "pg";
import { getTestEnv } from "./index.js";
import { getFreePort, spawnProcess, type SpawnedProcess } from "./process.js";
import { type ConnectOptions, RealtimeTestClient } from "./realtime-client.js";

/**
 * Harness for realtime tests: a gateway process, users with sessions, and
 * tickets written straight to Redis (the ticket endpoint itself is tested
 * through `web`).
 */

/** The Origin test gateways allow. */
export const TEST_APP_ORIGIN = "http://app.example.test";

/** A client IP of its own (198.18.0.0/15, reserved for benchmarking). */
export function uniqueTestIp(): string {
  return `198.${18 + randomInt(2)}.${randomInt(256)}.${1 + randomInt(254)}`;
}

export interface GatewayProcessOptions {
  /** Absolute path of the built realtime entry point. */
  entry: string;
  databaseUrl: string;
  redisUrl?: string;
  appOrigin?: string;
  /** Extra environment, for example shortened timings. */
  env?: Record<string, string>;
  /** Fixed ports, to start a gateway again where one was stopped. Default: free ports. */
  ports?: { private: number; public: number };
}

export interface GatewayProcess {
  /** `ws://…/ws` on the public port. */
  wsUrl: string;
  /** `http://…` on the private port (`/healthz`, `/readyz`, `/metrics`). */
  privateUrl: string;
  ports: { private: number; public: number };
  appOrigin: string;
  process: SpawnedProcess;
  metrics: () => Promise<Record<string, unknown>>;
  /** Opens a socket with the allowed Origin and a client IP of its own. */
  connect: (options?: Partial<ConnectOptions>) => Promise<RealtimeTestClient>;
  stop: () => Promise<void>;
}

/** Starts a gateway behind a "trusted proxy", so each client can have its own IP. */
export async function startGateway(options: GatewayProcessOptions): Promise<GatewayProcess> {
  const privatePort = options.ports?.private ?? (await getFreePort());
  const publicPort = options.ports?.public ?? (await getFreePort());
  const appOrigin = options.appOrigin ?? TEST_APP_ORIGIN;
  const child = spawnProcess(options.entry, {
    NODE_ENV: "test",
    LOG_LEVEL: "info",
    DATABASE_URL: options.databaseUrl,
    REDIS_URL: options.redisUrl ?? getTestEnv().redisUrl,
    APP_ORIGIN: appOrigin,
    TRUST_PROXY: "true",
    REALTIME_PORT: String(privatePort),
    REALTIME_PUBLIC_PORT: String(publicPort),
    SHUTDOWN_TIMEOUT_MS: "8000",
    REALTIME_DRAIN_WAIT_MS: "300",
    ...options.env,
  });
  try {
    await child.waitForLog("started");
    await child.waitForLog("redis subscriber ready");
  } catch (error) {
    child.kill();
    throw error;
  }
  const wsUrl = `ws://127.0.0.1:${publicPort}/ws`;
  const privateUrl = `http://127.0.0.1:${privatePort}`;
  return {
    wsUrl,
    privateUrl,
    ports: { private: privatePort, public: publicPort },
    appOrigin,
    process: child,
    metrics: async () =>
      (await (await fetch(`${privateUrl}/metrics`)).json()) as Record<string, unknown>,
    connect: (connectOptions = {}) =>
      RealtimeTestClient.connect(wsUrl, {
        origin: appOrigin,
        ip: uniqueTestIp(),
        ...connectOptions,
      }),
    stop: async () => {
      await child.shutdown().catch(() => child.kill());
    },
  };
}

export interface TestUser {
  userId: string;
  sessionId: string;
}

/**
 * Inserts a user and one session, as Better Auth would (SCHEMA §4.1, §4.2).
 * The session credential is random and never used: gateway tests
 * authenticate with tickets.
 */
export async function seedUserWithSession(
  pool: pg.Pool,
  options: { label?: string; expiresInMs?: number } = {},
): Promise<TestUser> {
  const userId = randomUUID();
  const label = options.label ?? "rt";
  await pool.query("INSERT INTO users (id, name, email) VALUES ($1, $2, $3)", [
    userId,
    `Test ${label}`,
    `${label}-${userId}@example.test`,
  ]);
  const sessionId = await seedSession(pool, userId, options.expiresInMs);
  return { userId, sessionId };
}

export async function seedSession(
  pool: pg.Pool,
  userId: string,
  expiresInMs = 7 * 24 * 60 * 60 * 1000,
): Promise<string> {
  const sessionId = randomUUID();
  await pool.query(
    "INSERT INTO sessions (id, user_id, token, expires_at) VALUES ($1, $2, $3, $4)",
    [sessionId, userId, randomBytes(24).toString("base64url"), new Date(Date.now() + expiresInMs)],
  );
  return sessionId;
}

/** Writes a ticket to Redis exactly as `POST /realtime/tickets` does. */
export async function mintTicket(
  redis: RedisClient,
  user: TestUser,
  options: IssueTicketOptions & { audience?: TicketAudience; documentId?: string } = {},
): Promise<string> {
  const { audience = "gateway", documentId, ...issueOptions } = options;
  const issued = await issueTicket(
    redis,
    {
      userId: user.userId,
      sessionId: user.sessionId,
      audience,
      ...(documentId === undefined ? {} : { documentId }),
    },
    issueOptions,
  );
  return issued.ticket;
}

/** Connects, sends `hello` with a fresh ticket and waits for `welcome`. */
export async function connectUser(
  gateway: GatewayProcess,
  redis: RedisClient,
  user: TestUser,
): Promise<RealtimeTestClient> {
  const client = await gateway.connect();
  await client.hello(await mintTicket(redis, user));
  return client;
}

export interface TcpProxy {
  /** The target's URL with this proxy's host and port. */
  url: string;
  /** Cuts every connection and refuses new ones, as an outage of the target. */
  sever: () => void;
  /** Accepts connections again. */
  restore: () => void;
  close: () => Promise<void>;
}

/**
 * A loopback TCP proxy in front of one service (Redis in practice), so a
 * test can take that service away from ONE process and give it back,
 * without stopping the container every other test file is using.
 */
export async function startTcpProxy(targetUrl: string): Promise<TcpProxy> {
  const target = new URL(targetUrl);
  const targetPort = Number(target.port || "6379");
  const sockets = new Set<Socket>();
  let severed = false;
  const server = createServer((inbound) => {
    if (severed) {
      inbound.destroy();
      return;
    }
    const outbound = connect(targetPort, target.hostname);
    for (const socket of [inbound, outbound]) {
      sockets.add(socket);
      socket.on("error", () => undefined);
      socket.on("close", () => {
        sockets.delete(socket);
        inbound.destroy();
        outbound.destroy();
      });
    }
    inbound.pipe(outbound);
    outbound.pipe(inbound);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address !== "object") throw new Error("proxy has no port");
  const url = new URL(targetUrl);
  url.hostname = "127.0.0.1";
  url.port = String(address.port);
  const cut = (): void => {
    for (const socket of [...sockets]) socket.destroy();
  };
  return {
    url: url.toString().replace(/\/$/, ""),
    sever: () => {
      severed = true;
      cut();
    },
    restore: () => {
      severed = false;
    },
    close: () =>
      new Promise((resolve) => {
        cut();
        server.close(() => resolve());
      }),
  };
}
