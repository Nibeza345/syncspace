import { closeRedisClient, createRedisClient, pingRedis } from "@syncspace/bus";
import { loadDotEnvIfPresent, loadEnvOrExit, realtimeEnvSchema } from "@syncspace/config";
import { closePool, createPool, pingDatabase } from "@syncspace/db";
import {
  closeServer,
  createHealthServer,
  createLogger,
  installShutdownHandlers,
  listen,
} from "@syncspace/observability";

const SERVICE = "realtime";

loadDotEnvIfPresent();
const env = loadEnvOrExit(realtimeEnvSchema, { service: SERVICE });
const logger = createLogger({ service: SERVICE, level: env.LOG_LEVEL });

logger.info({ env: env.NODE_ENV, port: env.REALTIME_PORT }, "starting");

const pool = createPool({ connectionString: env.DATABASE_URL, applicationName: SERVICE }, (error) =>
  logger.warn({ err: error }, "postgres pool error"),
);
const redis = createRedisClient({ url: env.REDIS_URL, connectionName: SERVICE }, (error) =>
  logger.debug({ err: error }, "redis connection error"),
);

const lifecycle = installShutdownHandlers({
  logger,
  timeoutMs: env.SHUTDOWN_TIMEOUT_MS,
  shutdown: async () => {
    await closeServer(server);
    await closeRedisClient(redis);
    await closePool(pool);
  },
});

// The WebSocket gateway (M3) and the collaboration server (M4) attach to this
// process later. Until then it only reports health.
const server = createHealthServer({
  checks: { postgres: () => pingDatabase(pool), redis: () => pingRedis(redis) },
  isShuttingDown: lifecycle.isShuttingDown,
});

try {
  await listen(server, env.REALTIME_PORT, env.BIND_HOST);
  logger.info({ port: env.REALTIME_PORT }, "started");
} catch (error) {
  logger.fatal({ err: error }, "failed to start");
  process.exit(1);
}
