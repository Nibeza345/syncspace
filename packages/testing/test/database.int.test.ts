import { readFileSync } from "node:fs";
import { join } from "node:path";
import { closePool, createPool, type Pool } from "@syncspace/db";
import { MIGRATIONS_FOLDER, runMigrations } from "@syncspace/db/migrate";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase, migrateTestDatabase, type TestDatabase } from "../src/index.js";

const INSUFFICIENT_PRIVILEGE = "42501";

let database: TestDatabase;
let owner: Pool;
let app: Pool;

async function sqlState(run: () => Promise<unknown>): Promise<string | undefined> {
  try {
    await run();
    return undefined;
  } catch (error) {
    return (error as { code?: string }).code;
  }
}

beforeAll(async () => {
  // A truly empty database: migrations are applied by the first test.
  database = await createTestDatabase({ migrate: false });
  owner = createPool({
    connectionString: database.ownerUrl,
    applicationName: "test-owner",
    max: 2,
  });
  app = createPool({ connectionString: database.appUrl, applicationName: "test-app", max: 2 });
});

afterAll(async () => {
  await closePool(owner);
  await closePool(app);
  await database.drop();
});

describe("migrations", () => {
  it("apply to an empty database", async () => {
    const before = await owner.query(
      "SELECT count(*)::int AS n FROM information_schema.schemata WHERE schema_name IN ('drizzle', 'pgboss')",
    );
    expect(before.rows[0]?.n).toBe(0);

    await migrateTestDatabase(database);

    const journal = JSON.parse(
      readFileSync(join(MIGRATIONS_FOLDER, "meta", "_journal.json"), "utf8"),
    ) as { entries: unknown[] };
    const applied = await owner.query(
      "SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations",
    );
    expect(applied.rows[0]?.n).toBe(journal.entries.length);
    expect(journal.entries.length).toBeGreaterThan(0);

    const queue = await owner.query(
      "SELECT name FROM pgboss.queue WHERE name = 'system.heartbeat'",
    );
    expect(queue.rowCount).toBe(1);
  });

  it("are idempotent: a second run applies nothing", async () => {
    const result = await runMigrations(database.ownerUrl);
    expect(result.applied).toBe(0);
    await expect(migrateTestDatabase(database)).resolves.toBeUndefined();
  });
});

describe("application role (syncspace_app)", () => {
  it("connects as the expected non-privileged role", async () => {
    const result = await app.query(
      "SELECT current_user, rolsuper, rolcreatedb, rolcreaterole, rolbypassrls FROM pg_roles WHERE rolname = current_user",
    );
    expect(result.rows[0]).toEqual({
      current_user: "syncspace_app",
      rolsuper: false,
      rolcreatedb: false,
      rolcreaterole: false,
      rolbypassrls: false,
    });
  });

  it("is denied CREATE TABLE", async () => {
    expect(await sqlState(() => app.query("CREATE TABLE app_made (id int)"))).toBe(
      INSUFFICIENT_PRIVILEGE,
    );
    expect(await sqlState(() => app.query("CREATE TABLE public.app_made (id int)"))).toBe(
      INSUFFICIENT_PRIVILEGE,
    );
  });

  it("is denied DROP TABLE, ALTER TABLE and TRUNCATE on an existing table", async () => {
    await owner.query("CREATE TABLE ddl_probe (id int PRIMARY KEY)");
    expect(await sqlState(() => app.query("DROP TABLE ddl_probe"))).toBe(INSUFFICIENT_PRIVILEGE);
    expect(await sqlState(() => app.query("ALTER TABLE ddl_probe ADD COLUMN x int"))).toBe(
      INSUFFICIENT_PRIVILEGE,
    );
    expect(await sqlState(() => app.query("TRUNCATE ddl_probe"))).toBe(INSUFFICIENT_PRIVILEGE);
    const still = await owner.query(
      "SELECT to_regclass('public.ddl_probe') IS NOT NULL AS present",
    );
    expect(still.rows[0]?.present).toBe(true);
  });

  it("is denied other DDL: schemas, temporary tables, indexes, pg-boss tables", async () => {
    expect(await sqlState(() => app.query("CREATE SCHEMA app_schema"))).toBe(
      INSUFFICIENT_PRIVILEGE,
    );
    expect(await sqlState(() => app.query("CREATE TEMPORARY TABLE app_temp (id int)"))).toBe(
      INSUFFICIENT_PRIVILEGE,
    );
    expect(await sqlState(() => app.query("CREATE INDEX ON ddl_probe (id)"))).toBe(
      INSUFFICIENT_PRIVILEGE,
    );
    expect(await sqlState(() => app.query("CREATE TABLE pgboss.app_made (id int)"))).toBe(
      INSUFFICIENT_PRIVILEGE,
    );
    expect(await sqlState(() => app.query("DROP TABLE pgboss.queue"))).toBe(INSUFFICIENT_PRIVILEGE);
  });

  it("cannot read the migration bookkeeping schema", async () => {
    expect(await sqlState(() => app.query("SELECT * FROM drizzle.__drizzle_migrations"))).toBe(
      INSUFFICIENT_PRIVILEGE,
    );
  });

  it("can read and write a table created by a later migration (default privileges)", async () => {
    // Stands in for a future migration: created by the owner, with no GRANT.
    await owner.query(
      "CREATE TABLE later_items (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, name text NOT NULL)",
    );
    const inserted = await app.query(
      "INSERT INTO later_items (name) VALUES ('a'), ('b') RETURNING id",
    );
    expect(inserted.rowCount).toBe(2);
    expect((await app.query("UPDATE later_items SET name = 'c' WHERE name = 'a'")).rowCount).toBe(
      1,
    );
    expect((await app.query("DELETE FROM later_items WHERE name = 'b'")).rowCount).toBe(1);
    expect((await app.query("SELECT name FROM later_items")).rows).toEqual([{ name: "c" }]);
    // Still no DDL on it.
    expect(await sqlState(() => app.query("DROP TABLE later_items"))).toBe(INSUFFICIENT_PRIVILEGE);
  });
});
