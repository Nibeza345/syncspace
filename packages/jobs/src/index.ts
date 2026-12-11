import { closePool, createPool } from "@syncspace/db";
import { PgBoss } from "pg-boss";

export type JobsClient = PgBoss;

/** PostgreSQL schema owned by pg-boss. */
export const JOBS_SCHEMA = "pgboss";

/**
 * Every queue the system uses. Queues are created in the migration step, so
 * application processes never need to create one at runtime.
 */
export const QUEUES = {
  /** No-op job that proves the worker wiring end to end. */
  heartbeat: "system.heartbeat",
  /** Deletes invitations more than 90 days past expiry or revocation (SCHEMA §4.9). */
  invitationsPurge: "invitations.purge",
} as const;

export type QueueName = (typeof QUEUES)[keyof typeof QUEUES];

/**
 * Recurring jobs (ADR 0012): pg-boss schedules, which fire once per tick
 * however many worker instances run. Times are UTC.
 */
export const SCHEDULES: readonly { queue: QueueName; cron: string; tz: string }[] = [
  { queue: QUEUES.invitationsPurge, cron: "17 3 * * *", tz: "UTC" },
];

/**
 * Registers every schedule (an upsert, so safe on each start). Runs in the
 * worker as the application role: it writes rows in `pgboss.schedule`,
 * which is DML.
 */
export async function registerSchedules(jobs: JobsClient): Promise<void> {
  for (const { queue, cron, tz } of SCHEDULES) {
    await jobs.schedule(queue, cron, null, { tz });
  }
}

export interface JobsClientOptions {
  connectionString: string;
  applicationName: string;
  max?: number;
}

/**
 * pg-boss client for application processes. Runtime migration and schema
 * creation are switched off: the schema is installed by `installJobsSchema`
 * in the migration step, because application roles cannot run DDL.
 */
export function createJobsClient(options: JobsClientOptions): JobsClient {
  return new PgBoss({
    connectionString: options.connectionString,
    application_name: options.applicationName,
    max: options.max ?? 4,
    schema: JOBS_SCHEMA,
    migrate: false,
    createSchema: false,
    // Index rebuilds (REINDEX INDEX CONCURRENTLY) need index ownership, which
    // the DML-only application role does not have. They are an owner task
    // (`getReindexCommands()` lists them); the rest of maintenance is DML.
    reindex: false,
  });
}

function quoteIdent(identifier: string): string {
  if (!/^[a-z_][a-z0-9_]*$/.test(identifier)) {
    throw new Error("Refusing to use an unexpected role or schema name");
  }
  return `"${identifier}"`;
}

/**
 * Installs or upgrades the pg-boss schema, creates the queues and grants the
 * application role DML on it. Runs as the owner role in the migration step.
 */
export async function installJobsSchema(
  ownerConnectionString: string,
  appRole: string,
): Promise<{ schemaVersion: number | null; queues: string[] }> {
  const boss = new PgBoss({
    connectionString: ownerConnectionString,
    application_name: "syncspace-migrate-jobs",
    max: 2,
    schema: JOBS_SCHEMA,
    migrate: true,
    createSchema: true,
    supervise: false,
    schedule: false,
  });
  boss.on("error", () => undefined);
  await boss.start();
  let schemaVersion: number | null;
  const queues = Object.values(QUEUES);
  try {
    for (const name of queues) {
      if ((await boss.getQueue(name)) === null) {
        await boss.createQueue(name);
      }
    }
    schemaVersion = await boss.schemaVersion();
  } finally {
    await boss.stop({ graceful: false, close: true });
  }

  const schema = quoteIdent(JOBS_SCHEMA);
  const role = quoteIdent(appRole);
  const pool = createPool({
    connectionString: ownerConnectionString,
    applicationName: "syncspace-migrate-jobs",
    max: 1,
  });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(`GRANT USAGE ON SCHEMA ${schema} TO ${role}`);
    await client.query(
      `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ${schema} TO ${role}`,
    );
    await client.query(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA ${schema} TO ${role}`);
    await client.query(`GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA ${schema} TO ${role}`);
    await client.query(
      `ALTER DEFAULT PRIVILEGES IN SCHEMA ${schema} GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${role}`,
    );
    await client.query(
      `ALTER DEFAULT PRIVILEGES IN SCHEMA ${schema} GRANT USAGE, SELECT ON SEQUENCES TO ${role}`,
    );
    await client.query(
      `ALTER DEFAULT PRIVILEGES IN SCHEMA ${schema} GRANT EXECUTE ON FUNCTIONS TO ${role}`,
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
    await closePool(pool);
  }
  return { schemaVersion, queues };
}
