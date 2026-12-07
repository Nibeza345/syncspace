import { createRedisClient, RateLimiter, type RedisClient } from "@syncspace/bus";
import { parseEnv, webEnvSchema, type WebEnv } from "@syncspace/config";
import { createDatabase, createPool, type Database, type Pool } from "@syncspace/db";
import { createLogger, type Logger } from "@syncspace/observability";

export interface ServerResources {
  env: WebEnv;
  logger: Logger;
  pool: Pool;
  db: Database;
  redis: RedisClient;
  rateLimiter: RateLimiter;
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
    globalStore.__syncspaceResources = { env, logger, pool, db, redis, rateLimiter };
  }
  return globalStore.__syncspaceResources;
}
