import { Redis } from "ioredis";

export type RedisClient = Redis;

export interface RedisClientOptions {
  url: string;
  /** Shown in `CLIENT LIST`; use the process name. */
  connectionName: string;
  /** Prefix added to every key. Integration tests use it for isolation. */
  keyPrefix?: string;
  connectTimeoutMs?: number;
}

/**
 * Creates a Redis client that connects in the background and keeps
 * reconnecting. Commands issued while disconnected fail immediately instead
 * of queueing, so a Redis outage surfaces as an error (and as a failed
 * readiness probe) rather than as a hang.
 */
export function createRedisClient(
  options: RedisClientOptions,
  onError?: (error: Error) => void,
): RedisClient {
  const client = new Redis(options.url, {
    connectionName: options.connectionName,
    connectTimeout: options.connectTimeoutMs ?? 2000,
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1,
    retryStrategy: (attempt) => Math.min(attempt * 200, 2000),
    ...(options.keyPrefix !== undefined ? { keyPrefix: options.keyPrefix } : {}),
  });
  // Without a listener ioredis prints connection errors to stderr itself.
  client.on("error", (error: Error) => onError?.(error));
  return client;
}

/**
 * Health probe: true when PING answers PONG. Never throws.
 *
 * A client that is still connecting (first probe after start, or a reconnect
 * in progress) gets up to `waitMs` to become ready, so that a healthy server
 * is not reported as down because the probe won the race with the handshake.
 */
export async function pingRedis(client: RedisClient, waitMs = 1000): Promise<boolean> {
  try {
    if (client.status === "end") {
      return false;
    }
    if (client.status !== "ready") {
      await waitForRedis(client, waitMs);
    }
    return (await client.ping()) === "PONG";
  } catch {
    return false;
  }
}

/** Resolves once the client is ready, or rejects after `timeoutMs`. */
export function waitForRedis(client: RedisClient, timeoutMs = 5000): Promise<void> {
  if (client.status === "ready") {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      client.off("ready", onReady);
      reject(new Error("Redis did not become ready in time"));
    }, timeoutMs);
    const onReady = (): void => {
      clearTimeout(timer);
      resolve();
    };
    client.once("ready", onReady);
  });
}

/**
 * Closes the client cleanly: QUIT when connected, otherwise an immediate
 * disconnect so that a shutdown never waits on an unreachable server.
 */
export async function closeRedisClient(client: RedisClient, timeoutMs = 2000): Promise<void> {
  if (client.status === "end") {
    return;
  }
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs);
  });
  // Resolves once the socket is released and no reconnect will follow.
  const ended = new Promise<void>((resolve) => {
    client.once("end", resolve);
  });
  try {
    if (client.status === "ready") {
      await Promise.race([client.quit().then(() => undefined), timeout]);
    } else {
      client.disconnect();
    }
  } catch {
    // Already closing; nothing left to release.
  }
  // `status` changes while we await, which the type checker cannot see.
  if ((client.status as string) !== "end") {
    await Promise.race([ended, timeout]);
  }
  if ((client.status as string) !== "end") {
    client.disconnect();
  }
  clearTimeout(timer);
}

export * from "./rate-limit.js";
export * from "./subscriber.js";
export * from "./tickets.js";
