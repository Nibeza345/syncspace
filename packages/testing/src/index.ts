import { randomBytes } from "node:crypto";
import {
  loadDotEnvIfPresent,
  parseEnv,
  postgresUrlSchema,
  redisUrlSchema,
} from "@syncspace/config";
import { APP_ROLE, runMigrations } from "@syncspace/db/migrate";
import { installJobsSchema } from "@syncspace/jobs";
import pg from "pg";
import { z } from "zod";

const testEnvSchema = z.object({
  DATABASE_URL: postgresUrlSchema,
  DATABASE_OWNER_URL: postgresUrlSchema,
  REDIS_URL: redisUrlSchema,
});

export interface TestEnv {
  /** Application-role URL of the development database. */
  appUrl: string;
  /** Owner-role URL of the development database; the owner may create databases. */
  ownerUrl: string;
  redisUrl: string;
}

/**
 * Reads the connection settings integration tests need: from the real
 * environment (CI) or from the nearest `.env` file (local development).
 */
export function getTestEnv(): TestEnv {
  loadDotEnvIfPresent();
  const env = parseEnv(testEnvSchema);
  return { appUrl: env.DATABASE_URL, ownerUrl: env.DATABASE_OWNER_URL, redisUrl: env.REDIS_URL };
}

function withDatabase(url: string, database: string): string {
  const parsed = new URL(url);
  parsed.pathname = `/${database}`;
  return parsed.toString();
}

async function ownerQuery(ownerUrl: string, sql: string): Promise<void> {
  const client = new pg.Client({ connectionString: ownerUrl, application_name: "syncspace-test" });
  await client.connect();
  try {
    await client.query(sql);
  } finally {
    await client.end();
  }
}

/**
 * Drops a test database. A closed pool's backends exit a moment after its
 * sockets close; until then `DROP … WITH (FORCE)` would try to terminate
 * them, which the owner role may not do for `syncspace_app` sessions
 * (42501). So wait, up to 5 seconds, until no other session is connected.
 */
async function dropDatabase(ownerUrl: string, name: string): Promise<void> {
  const client = new pg.Client({ connectionString: ownerUrl, application_name: "syncspace-test" });
  await client.connect();
  try {
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const { rows } = await client.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()",
        [name],
      );
      if ((rows[0]?.n ?? 0) === 0) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    await client.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  } finally {
    await client.end();
  }
}

export interface TestDatabase {
  name: string;
  /** Connect as `syncspace_app`: DML only. */
  appUrl: string;
  /** Connect as `syncspace_owner`: for assertions that need DDL. */
  ownerUrl: string;
  drop: () => Promise<void>;
}

export interface TestDatabaseOptions {
  /** Apply all migrations (default). Pass false for a truly empty database. */
  migrate?: boolean;
}

/**
 * Creates a database that only the calling test file uses, owned by
 * `syncspace_owner`, and (by default) migrates it exactly as the migration
 * command does. Call `drop()` in `afterAll`.
 */
export async function createTestDatabase(options: TestDatabaseOptions = {}): Promise<TestDatabase> {
  const env = getTestEnv();
  const name = `syncspace_test_${randomBytes(6).toString("hex")}`;
  await ownerQuery(env.ownerUrl, `CREATE DATABASE "${name}"`);
  const database: TestDatabase = {
    name,
    appUrl: withDatabase(env.appUrl, name),
    ownerUrl: withDatabase(env.ownerUrl, name),
    drop: () => dropDatabase(env.ownerUrl, name),
  };
  if (options.migrate !== false) {
    try {
      await migrateTestDatabase(database);
    } catch (error) {
      await database.drop();
      throw error;
    }
  }
  return database;
}

/** Runs the same two steps as `pnpm db:migrate`. */
export async function migrateTestDatabase(database: TestDatabase): Promise<void> {
  await runMigrations(database.ownerUrl);
  await installJobsSchema(database.ownerUrl, APP_ROLE);
}

/** A key prefix unique to the calling test file, so files can share one Redis. */
export function createRedisTestPrefix(): string {
  return `test:${randomBytes(6).toString("hex")}:`;
}

/**
 * URLs that point at a port nothing listens on, for "dependency is down"
 * tests. Port 9 (discard) on loopback is closed on developer machines and CI.
 */
export const UNREACHABLE = {
  postgresUrl: "postgres://syncspace_app:not-a-real-password@127.0.0.1:9/unreachable",
  redisUrl: "redis://127.0.0.1:9",
} as const;
export * from "./process.js";
export * from "./realtime-client.js";
export * from "./realtime.js";
