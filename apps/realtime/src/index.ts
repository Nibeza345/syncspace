import { closeRedisClient, createRedisClient, pingRedis, RateLimiter } from "@syncspace/bus";
import { loadDotEnvIfPresent, loadEnvOrExit, realtimeEnvSchema } from "@syncspace/config";
import { closePool, createDatabase, createPool, pingDatabase } from "@syncspace/db";
import {
  closeServer,
  createHealthServer,
  createLogger,
  installShutdownHandlers,
  listen,
} from "@syncspace/observability";
import { createGateway } from "./gateway/gateway.js";
import { createPublicServer } from "./gateway/upgrade.js";
import { createMetrics } from "./metrics.js";

const SERVICE = "realtime";

loadDotEnvIfPresent();
const env = loadEnvOrExit(realtimeEnvSchema, { service: SERVICE });
const logger = createLogger({ service: SERVICE, level: env.LOG_LEVEL });

logger.info(
  { env: env.NODE_ENV, port: env.REALTIME_PORT, publicPort: env.REALTIME_PUBLIC_PORT },
  "starting",
);

const pool = createPool({ connectionString: env.DATABASE_URL, applicationName: SERVICE }, (error) =>
  logger.warn({ err: error }, "postgres pool error"),
);
const redis = createRedisClient({ url: env.REDIS_URL, connectionName: SERVICE }, (error) =>
  logger.debug({ err: error }, "redis connection error"),
);
const metrics = createMetrics();

// The collaboration server (M4) attaches to this process later.
const gateway = createGateway({
  db: createDatabase(pool),
  redis,
  redisUrl: env.REDIS_URL,
  logger,
  metrics,
  sweepIntervalMs: env.REALTIME_SWEEP_INTERVAL_MS,
  idleTimeoutMs: env.REALTIME_IDLE_TIMEOUT_MS,
  pingIntervalMs: env.REALTIME_PING_INTERVAL_MS,
  // The drain must end inside the process's own shutdown budget.
  drainWaitMs: Math.max(0, Math.min(env.REALTIME_DRAIN_WAIT_MS, env.SHUTDOWN_TIMEOUT_MS - 2000)),
});

let lastFallbackLog = 0;
const publicServer = createPublicServer({
  gateway,
  appOrigin: env.APP_ORIGIN,
  trustProxy: env.TRUST_PROXY,
  logger,
  rateLimiter: new RateLimiter({
    redis,
    onFallback: (error) => {
      const now = Date.now();
      if (now - lastFallbackLog < 60_000) return;
      lastFallbackLog = now;
      logger.warn({ err: error }, "rate limiter using in-memory fallback");
    },
  }),
});

const lifecycle = installShutdownHandlers({
  logger,
  timeoutMs: env.SHUTDOWN_TIMEOUT_MS,
  shutdown: async () => {
    // Readiness already reports unavailable; new upgrades get 503.
    await gateway.drain();
    await closeServer(publicServer);
    await closeServer(healthServer);
    await closeRedisClient(redis);
    await closePool(pool);
  },
});

const healthServer = createHealthServer({
  checks: {
    postgres: () => pingDatabase(pool),
    redis: () => pingRedis(redis),
    subscriber: async () => gateway.subscriberReady(),
  },
  isShuttingDown: lifecycle.isShuttingDown,
  routes: { "/metrics": () => metrics.snapshot(gateway.redisChannels()) },
});

try {
  await listen(healthServer, env.REALTIME_PORT, env.BIND_HOST);
  await listen(publicServer, env.REALTIME_PUBLIC_PORT, env.BIND_HOST);
  logger.info({ port: env.REALTIME_PORT, publicPort: env.REALTIME_PUBLIC_PORT }, "started");
} catch (error) {
  logger.fatal({ err: error }, "failed to start");
  process.exit(1);
}
