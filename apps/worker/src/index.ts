import { closeRedisClient, createRedisClient, pingRedis } from "@syncspace/bus";
import { loadDotEnvIfPresent, loadEnvOrExit, workerEnvSchema } from "@syncspace/config";
import { purgeOldInvitations, republishConversationChanges } from "@syncspace/core";
import { closePool, createDatabase, createPool, pingDatabase } from "@syncspace/db";
import { createJobsClient, parseRepublishJob, QUEUES, registerSchedules } from "@syncspace/jobs";
import {
  closeServer,
  createHealthServer,
  createLogger,
  installShutdownHandlers,
  listen,
} from "@syncspace/observability";

const SERVICE = "worker";

loadDotEnvIfPresent();
const env = loadEnvOrExit(workerEnvSchema, { service: SERVICE });
const logger = createLogger({ service: SERVICE, level: env.LOG_LEVEL });

logger.info({ env: env.NODE_ENV, port: env.WORKER_PORT }, "starting");

const pool = createPool(
  { connectionString: env.DATABASE_URL, applicationName: SERVICE, max: 2 },
  (error) => logger.warn({ err: error }, "postgres pool error"),
);
const db = createDatabase(pool);
const redis = createRedisClient({ url: env.REDIS_URL, connectionName: SERVICE }, (error) =>
  logger.debug({ err: error }, "redis connection error"),
);
const jobs = createJobsClient({ connectionString: env.DATABASE_URL, applicationName: SERVICE });
jobs.on("error", (error) => logger.warn({ err: error }, "job queue error"));

let jobsStarted = false;

const lifecycle = installShutdownHandlers({
  logger,
  timeoutMs: env.SHUTDOWN_TIMEOUT_MS,
  shutdown: async () => {
    await closeServer(server);
    if (jobsStarted) {
      // Let running handlers finish, within the overall shutdown budget.
      await jobs.stop({
        graceful: true,
        close: true,
        timeout: Math.floor(env.SHUTDOWN_TIMEOUT_MS / 2),
      });
    }
    await closeRedisClient(redis);
    await closePool(pool);
  },
});

const server = createHealthServer({
  checks: { postgres: () => pingDatabase(pool), redis: () => pingRedis(redis) },
  isShuttingDown: lifecycle.isShuttingDown,
});

async function startJobs(): Promise<void> {
  await jobs.start();
  jobsStarted = true;
  await jobs.work(QUEUES.heartbeat, async (batch) => {
    for (const job of batch) {
      logger.info({ queue: QUEUES.heartbeat, jobId: job.id }, "heartbeat job processed");
    }
  });
  const jobId = await jobs.send(QUEUES.heartbeat, { at: new Date().toISOString() });
  logger.info({ queue: QUEUES.heartbeat, jobId }, "heartbeat job enqueued");
  // Idempotent: deleting rows already past the retention window.
  await jobs.work(QUEUES.invitationsPurge, async () => {
    const deleted = await purgeOldInvitations(db);
    logger.info({ queue: QUEUES.invitationsPurge, deleted }, "old invitations purged");
  });
  // Re-publishes, from current database state, the changes whose publish to
  // Redis failed after commit. A failure throws, so pg-boss retries with the
  // queue's backoff. Subscribers deduplicate by sequence.
  await jobs.work(QUEUES.realtimeRepublish, async (batch) => {
    for (const job of batch) {
      const data = parseRepublishJob(job.data);
      if (data === null) {
        logger.warn({ queue: QUEUES.realtimeRepublish, jobId: job.id }, "malformed job dropped");
        continue;
      }
      const published = await republishConversationChanges(
        db,
        (channel, message) => redis.publish(channel, message),
        data,
      );
      logger.info(
        {
          queue: QUEUES.realtimeRepublish,
          jobId: job.id,
          conversationId: data.conversationId,
          published,
        },
        "changes republished",
      );
    }
  });
  await registerSchedules(jobs);
  logger.info({ queue: QUEUES.invitationsPurge }, "schedules registered");
}

try {
  await listen(server, env.WORKER_PORT, env.BIND_HOST);
  logger.info({ port: env.WORKER_PORT }, "started");
} catch (error) {
  logger.fatal({ err: error }, "failed to start");
  process.exit(1);
}

// The job queue needs PostgreSQL. If it is down at start-up the process stays
// alive, reports not-ready and retries, so an orchestrator can see the state
// instead of a crash loop.
for (let attempt = 1; !jobsStarted && !lifecycle.isShuttingDown(); attempt += 1) {
  try {
    await startJobs();
    logger.info("job queue started");
  } catch (error) {
    logger.warn({ err: error, attempt }, "job queue not started, retrying");
    await new Promise((resolve) => setTimeout(resolve, Math.min(attempt * 500, 5000)).unref());
  }
}
