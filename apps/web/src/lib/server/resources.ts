import { createRedisClient, RateLimiter, type RedisClient } from "@syncspace/bus";
import { parseEnv, webEnvSchema, type WebEnv } from "@syncspace/config";
import { createEventPublisher, type EventPublisher } from "@syncspace/core";
import { createDatabase, createPool, type Database, type Pool } from "@syncspace/db";
import { createJobsClient, enqueueRepublish, type JobsClient } from "@syncspace/jobs";
import { createLogger, type Logger } from "@syncspace/observability";
import { AdmissionQueue } from "./concurrency";

/**
 * The database budget of one `web` process (ARCHITECTURE §9).
 *
 * The pool holds `DB_POOL_SIZE` connections and a query waits at most
 * `DB_POOL_WAIT_MS` for one. API handlers do not go to the pool directly:
 * `apiRoute` admits `API_DB_CONCURRENCY` of them at a time, each using one
 * connection at a time, so the pool keeps `DB_POOL_SIZE -
 * API_DB_CONCURRENCY` connections for page renders, `/api/auth` and health
 * checks. Up to `API_DB_QUEUE_SIZE` more requests wait in arrival order for
 * at most `API_DB_QUEUE_WAIT_MS`; beyond either bound the answer is
 * `503 UNAVAILABLE` with `Retry-After: 1`, before any work was done.
 */
export const DB_POOL_SIZE = 10;
export const DB_POOL_WAIT_MS = 2000;
export const API_DB_CONCURRENCY = 8;
export const API_DB_QUEUE_SIZE = 256;
export const API_DB_QUEUE_WAIT_MS = 2000;

export interface ServerResources {
  env: WebEnv;
  logger: Logger;
  pool: Pool;
  db: Database;
  redis: RedisClient;
  rateLimiter: RateLimiter;
  /** Publishes realtime events after commit (REALTIME_PROTOCOL §4, ADR 0009). */
  events: EventPublisher;
  /** The bounded queue in front of database-bound API handlers. */
  apiAdmission: AdmissionQueue;
}

/**
 * A send-only pg-boss client, started on first use: the web process only
 * enqueues `realtime.republish` when a publish to Redis fails.
 */
function lazyJobs(env: WebEnv): () => Promise<JobsClient> {
  let started: Promise<JobsClient> | undefined;
  return () => {
    started ??= (async () => {
      const jobs = createJobsClient({
        connectionString: env.DATABASE_URL,
        applicationName: "web",
        max: 2,
        sendOnly: true,
      });
      await jobs.start();
      return jobs;
    })().catch((error: unknown) => {
      started = undefined;
      throw error;
    });
    return started;
  };
}

// Kept on globalThis so that development hot reloads reuse one pool and one
// Redis connection instead of leaking a new pair per reload.
const globalStore = globalThis as typeof globalThis & { __syncspaceResources?: ServerResources };

/** Process-wide server resources, created on first use. Server code only. */
export function getServerResources(): ServerResources {
  if (globalStore.__syncspaceResources === undefined) {
    const env = parseEnv(webEnvSchema);
    const logger = createLogger({ service: "web", level: env.LOG_LEVEL });
    const pool = createPool(
      {
        connectionString: env.DATABASE_URL,
        applicationName: "web",
        max: DB_POOL_SIZE,
        connectionTimeoutMs: DB_POOL_WAIT_MS,
      },
      (error) => logger.warn({ err: error }, "postgres pool error"),
    );
    const redis = createRedisClient({ url: env.REDIS_URL, connectionName: "web" }, (error) =>
      logger.debug({ err: error }, "redis connection error"),
    );
    let lastFallbackLog = 0;
    const rateLimiter = new RateLimiter({
      redis,
      onFallback: (error) => {
        // At most one line a minute: during an outage every request falls back.
        const now = Date.now();
        if (now - lastFallbackLog < 60_000) return;
        lastFallbackLog = now;
        logger.warn({ err: error }, "rate limiter using in-memory fallback");
      },
    });
    const db = createDatabase(pool);
    const jobs = lazyJobs(env);
    const events = createEventPublisher({
      publish: async (channel, message) => {
        await redis.publish(channel, message);
      },
      enqueueRepublish: async (job) => enqueueRepublish(await jobs(), job),
      onError: (error, context) => logger.warn({ err: error, ...context }, "event publish failed"),
    });
    const apiAdmission = new AdmissionQueue({
      concurrency: API_DB_CONCURRENCY,
      queueSize: API_DB_QUEUE_SIZE,
      waitMs: API_DB_QUEUE_WAIT_MS,
    });
    globalStore.__syncspaceResources = {
      env,
      logger,
      pool,
      db,
      redis,
      rateLimiter,
      events,
      apiAdmission,
    };
  }
  return globalStore.__syncspaceResources;
}
