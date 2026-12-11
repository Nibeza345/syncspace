import { createRedisClient, RateLimiter, type RedisClient } from "@syncspace/bus";
import { parseEnv, webEnvSchema, type WebEnv } from "@syncspace/config";
import { createEventPublisher, type EventPublisher } from "@syncspace/core";
import { createDatabase, createPool, type Database, type Pool } from "@syncspace/db";
import { createJobsClient, enqueueRepublish, type JobsClient } from "@syncspace/jobs";
import { createLogger, type Logger } from "@syncspace/observability";

export interface ServerResources {
  env: WebEnv;
  logger: Logger;
  pool: Pool;
  db: Database;
  redis: RedisClient;
  rateLimiter: RateLimiter;
  /** Publishes realtime events after commit (REALTIME_PROTOCOL §4, ADR 0009). */
  events: EventPublisher;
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
      { connectionString: env.DATABASE_URL, applicationName: "web" },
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
    globalStore.__syncspaceResources = { env, logger, pool, db, redis, rateLimiter, events };
  }
  return globalStore.__syncspaceResources;
}
