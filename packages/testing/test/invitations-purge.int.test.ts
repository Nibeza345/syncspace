import { randomBytes } from "node:crypto";
import { createOrganization, purgeOldInvitations } from "@syncspace/core";
import {
  closePool,
  createDatabase,
  createPool,
  type Database,
  newId,
  type Pool,
} from "@syncspace/db";
import { createJobsClient, type JobsClient, QUEUES, registerSchedules } from "@syncspace/jobs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase, type TestDatabase } from "../src/index.js";

/**
 * The `invitations.purge` job (SCHEMA §4.9, ADR 0012), run by pg-boss as the
 * DML-only application role, the way the worker runs it. Also settles the
 * M1a question whether pg-boss maintenance and schedules work under that role.
 */

let database: TestDatabase;
let pool: Pool;
let db: Database;
let jobs: JobsClient;
const errors: unknown[] = [];

beforeAll(async () => {
  database = await createTestDatabase();
  pool = createPool({ connectionString: database.appUrl, applicationName: "test-purge", max: 4 });
  db = createDatabase(pool);
  jobs = createJobsClient({
    connectionString: database.appUrl,
    applicationName: "test-purge-jobs",
  });
  jobs.on("error", (error) => errors.push(error));
  await jobs.start();
});

afterAll(async () => {
  await jobs.stop({ graceful: false, close: true });
  await closePool(pool);
  await database.drop();
});

async function seed() {
  const owner = newId();
  await pool.query("INSERT INTO users (id, name, email) VALUES ($1, 'Owner', $2)", [
    owner,
    `purge-${owner}@example.test`,
  ]);
  const created = await createOrganization(
    { db, actor: { userId: owner } },
    { name: "Purge", slug: `purge-${newId().slice(-10)}`, workspaceName: "General" },
  );
  const workspaceId = created.workspace.id;
  const insert = async (label: string, expiresAt: string, revokedAt: string | null) => {
    const id = newId();
    await pool.query(
      `INSERT INTO invitations (id, workspace_id, role, token_hash, created_by, expires_at, revoked_at, revoked_by)
       VALUES ($1, $2, 'member', $3, $4, now() + $5::interval, now() + $6::interval, CASE WHEN $6 IS NULL THEN NULL ELSE $4::uuid END)`,
      [id, workspaceId, randomBytes(32), owner, expiresAt, revokedAt],
    );
    return [label, id] as const;
  };
  return Object.fromEntries([
    await insert("expired100DaysAgo", "-100 days", null),
    await insert("revoked91DaysAgo", "+5 days", "-91 days"),
    await insert("expired89DaysAgo", "-89 days", null),
    await insert("revoked10DaysAgo", "+5 days", "-10 days"),
    await insert("active", "+7 days", null),
  ]) as Record<string, string>;
}

describe("invitations.purge under the application role", () => {
  it("registers a daily UTC schedule", async () => {
    await registerSchedules(jobs);
    await registerSchedules(jobs); // idempotent on every worker start
    const schedules = await jobs.getSchedules(QUEUES.invitationsPurge);
    expect(schedules).toHaveLength(1);
    expect(schedules[0]).toMatchObject({
      name: QUEUES.invitationsPurge,
      cron: "17 3 * * *",
      timezone: "UTC",
    });
  });

  it("runs pg-boss maintenance without DDL rights", async () => {
    await jobs.supervise();
    expect(errors).toEqual([]);
  });

  it("deletes only invitations more than 90 days past expiry or revocation", async () => {
    const ids = await seed();
    let deleted = -1;
    const done = new Promise<void>((resolve) => {
      void jobs.work(QUEUES.invitationsPurge, async () => {
        deleted = await purgeOldInvitations(db);
        resolve();
      });
    });
    await jobs.send(QUEUES.invitationsPurge, {});
    await done;
    expect(deleted).toBe(2);
    const { rows } = await pool.query<{ id: string }>(
      "SELECT id FROM invitations WHERE id = ANY($1)",
      [Object.values(ids)],
    );
    const left = new Set(rows.map((row) => row.id));
    expect(left.has(ids["expired100DaysAgo"]!)).toBe(false);
    expect(left.has(ids["revoked91DaysAgo"]!)).toBe(false);
    expect(left.has(ids["expired89DaysAgo"]!)).toBe(true);
    expect(left.has(ids["revoked10DaysAgo"]!)).toBe(true);
    expect(left.has(ids["active"]!)).toBe(true);
    expect(errors).toEqual([]);
  });
});
