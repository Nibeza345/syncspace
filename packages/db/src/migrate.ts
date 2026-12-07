import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";

/** Folder with the generated SQL migrations, relative to the built file. */
export const MIGRATIONS_FOLDER = fileURLToPath(new URL("../migrations", import.meta.url));

/** Role that application processes connect as (docs/database/SCHEMA.md §1). */
export const APP_ROLE = "syncspace_app";

export interface MigrationResult {
  applied: number;
  total: number;
}

async function countApplied(client: pg.Client): Promise<number> {
  const exists = await client.query<{ present: boolean }>(
    "SELECT to_regclass('drizzle.__drizzle_migrations') IS NOT NULL AS present",
  );
  if (exists.rows[0]?.present !== true) {
    return 0;
  }
  const count = await client.query<{ n: string }>(
    "SELECT count(*)::text AS n FROM drizzle.__drizzle_migrations",
  );
  return Number(count.rows[0]?.n ?? 0);
}

/**
 * Applies pending SQL migrations. Must run as the owner role: application
 * processes never call this (they cannot run DDL).
 */
export async function runMigrations(
  ownerConnectionString: string,
  migrationsFolder: string = MIGRATIONS_FOLDER,
): Promise<MigrationResult> {
  const client = new pg.Client({
    connectionString: ownerConnectionString,
    application_name: "syncspace-migrate",
  });
  await client.connect();
  try {
    const before = await countApplied(client);
    await migrate(drizzle(client), { migrationsFolder });
    const after = await countApplied(client);
    return { applied: after - before, total: after };
  } finally {
    await client.end();
  }
}
