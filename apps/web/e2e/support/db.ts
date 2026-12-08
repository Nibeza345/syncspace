import { createPool, type Pool } from "@syncspace/db";

/**
 * Direct access to the E2E test database for seeding what has no endpoint
 * yet: memberships (invitations arrive in M2b). Uses the application role,
 * like the server.
 */
let pool: Pool | undefined;

function db(): Pool {
  const url = process.env.E2E_DATABASE_URL;
  if (url === undefined) throw new Error("E2E_DATABASE_URL is not set (global setup)");
  pool ??= createPool({ connectionString: url, applicationName: "e2e-seed", max: 2 });
  return pool;
}

export async function userIdByEmail(email: string): Promise<string> {
  const { rows } = await db().query<{ id: string }>("SELECT id FROM users WHERE email = $1", [
    email.toLowerCase(),
  ]);
  const id = rows[0]?.id;
  if (id === undefined) throw new Error(`no user ${email}`);
  return id;
}

/** Adds the user to the organization (if needed) and the workspace with a role. */
export async function seedMember(
  organizationId: string,
  workspaceId: string,
  userId: string,
  role: "owner" | "admin" | "member" | "guest",
): Promise<void> {
  await db().query(
    "INSERT INTO organization_members (organization_id, user_id, role) VALUES ($1, $2, 'member') ON CONFLICT DO NOTHING",
    [organizationId, userId],
  );
  await db().query(
    "INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1, $2, $3)",
    [workspaceId, userId, role],
  );
}

export async function seedOrganizationMember(
  organizationId: string,
  userId: string,
  role: "owner" | "member",
): Promise<void> {
  await db().query(
    "INSERT INTO organization_members (organization_id, user_id, role) VALUES ($1, $2, $3)",
    [organizationId, userId, role],
  );
}
