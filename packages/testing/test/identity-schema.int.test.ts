import {
  closePool,
  createDatabase,
  createPool,
  findSessionById,
  newId,
  type Pool,
  userExistsByEmail,
} from "@syncspace/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase, type TestDatabase } from "../src/index.js";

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

async function insertUser(pool: Pool, email: string, name = "Test User"): Promise<void> {
  await pool.query("INSERT INTO users (id, name, email) VALUES ($1, $2, $3)", [
    newId(),
    name,
    email,
  ]);
}

beforeAll(async () => {
  database = await createTestDatabase();
  owner = createPool({
    connectionString: database.ownerUrl,
    applicationName: "test-owner",
    max: 2,
  });
  app = createPool({ connectionString: database.appUrl, applicationName: "test-app", max: 25 });
});

afterAll(async () => {
  await closePool(owner);
  await closePool(app);
  await database.drop();
});

describe("identity tables (SCHEMA §4.1–§4.4)", () => {
  it("exist with the documented indexes and constraints", async () => {
    const indexes = await owner.query<{ indexname: string; indexdef: string }>(
      "SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'public' ORDER BY indexname",
    );
    const byName = new Map(indexes.rows.map((row) => [row.indexname, row.indexdef]));
    expect(byName.get("users_email_key")).toMatch(/UNIQUE INDEX .* \(lower\(email\)\)/);
    expect(byName.get("sessions_token_key")).toMatch(/UNIQUE INDEX .* \(token\)/);
    expect(byName.get("accounts_provider_account_key")).toMatch(
      /UNIQUE INDEX .* \(provider_id, account_id\)/,
    );
    for (const name of [
      "sessions_user_id_idx",
      "sessions_expires_at_idx",
      "accounts_user_id_idx",
      "verifications_identifier_idx",
    ]) {
      expect(byName.has(name), name).toBe(true);
    }
    const checks = await owner.query<{ conname: string }>(
      "SELECT conname FROM pg_constraint WHERE contype = 'c' AND conrelid = 'users'::regclass",
    );
    expect(checks.rows.map((row) => row.conname).sort()).toEqual([
      "users_email_length",
      "users_email_lowercase",
      "users_name_length",
    ]);
  });

  it("are reachable by syncspace_app through default privileges only (DML, no DDL)", async () => {
    const privileges = await owner.query<{ table_name: string; privilege_type: string }>(
      `SELECT table_name, privilege_type FROM information_schema.role_table_grants
        WHERE grantee = 'syncspace_app' AND table_schema = 'public'
        ORDER BY table_name, privilege_type`,
    );
    const grouped: Record<string, string[]> = {};
    for (const row of privileges.rows) (grouped[row.table_name] ??= []).push(row.privilege_type);
    for (const table of ["accounts", "sessions", "users", "verifications"]) {
      expect(grouped[table], table).toEqual(["DELETE", "INSERT", "SELECT", "UPDATE"]);
    }
    expect(await sqlState(() => app.query("ALTER TABLE users ADD COLUMN x int"))).toBe("42501");
    expect(await sqlState(() => app.query("TRUNCATE sessions"))).toBe("42501");
  });

  it("rejects names outside 1 to 80 characters and emails that are not lowercase", async () => {
    expect(await sqlState(() => insertUser(app, "a@example.test", ""))).toBe("23514");
    expect(await sqlState(() => insertUser(app, "b@example.test", "n".repeat(81)))).toBe("23514");
    expect(await sqlState(() => insertUser(app, "Mixed@Example.test"))).toBe("23514");
  });

  it("allows exactly one of many concurrent inserts of one email", async () => {
    const email = `race-${newId()}@example.test`;
    const states = await Promise.all(
      Array.from({ length: 20 }, () => sqlState(() => insertUser(app, email))),
    );
    expect(states.filter((state) => state === undefined)).toHaveLength(1);
    expect(states.filter((state) => state === "23505")).toHaveLength(19);
    const count = await app.query("SELECT count(*)::int AS n FROM users WHERE lower(email) = $1", [
      email,
    ]);
    expect(count.rows[0]?.n).toBe(1);
  });

  it("deletes sessions and accounts with their user", async () => {
    const userId = newId();
    await app.query("INSERT INTO users (id, name, email) VALUES ($1, 'Cascade', $2)", [
      userId,
      `cascade-${userId}@example.test`,
    ]);
    await app.query(
      "INSERT INTO sessions (id, user_id, token, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')",
      [newId(), userId, `fake-token-${userId}`],
    );
    await app.query(
      "INSERT INTO accounts (id, user_id, provider_id, account_id) VALUES ($1, $2::uuid, 'credential', $2::text)",
      [newId(), userId],
    );
    await app.query("DELETE FROM users WHERE id = $1", [userId]);
    const left = await app.query(
      "SELECT (SELECT count(*) FROM sessions WHERE user_id = $1) + (SELECT count(*) FROM accounts WHERE user_id = $1) AS n",
      [userId],
    );
    expect(Number(left.rows[0]?.n)).toBe(0);
  });

  it("looks up users by email and sessions by ID for the front door", async () => {
    const db = createDatabase(app);
    const userId = newId();
    const email = `lookup-${userId}@example.test`;
    await app.query("INSERT INTO users (id, name, email) VALUES ($1, 'Lookup', $2)", [
      userId,
      email,
    ]);
    const token = `fake-token-${newId()}`;
    const sessionId = newId();
    await app.query(
      "INSERT INTO sessions (id, user_id, token, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')",
      [sessionId, userId, token],
    );
    expect(await userExistsByEmail(db, email.toUpperCase())).toBe(true);
    expect(await userExistsByEmail(db, `missing-${email}`)).toBe(false);
    expect(await findSessionById(db, sessionId)).toEqual({ userId, token });
    expect(await findSessionById(db, newId())).toBeNull();
  });
});
