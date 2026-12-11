import { eq, inArray } from "drizzle-orm";
import type { Database, Executor } from "./client.js";
import { sessions, users } from "./schema/identity.js";

/**
 * Identity lookups SyncSpace makes itself. Writes to the identity tables go
 * through Better Auth (SCHEMA.md §1); these are read-only helpers.
 */

/**
 * True when an account exists for the email. Emails are stored lowercased
 * (`users_email_lowercase`), so the lowercased input is compared directly
 * and the lookup uses `users_email_key`'s column.
 */
export async function userExistsByEmail(db: Database, email: string): Promise<boolean> {
  const rows = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.email, email.trim().toLowerCase()))
    .limit(1);
  return rows.length === 1;
}

/**
 * The owner and credential of the session with this ID, or `null`. Server
 * use only: the credential is passed to Better Auth to revoke the session
 * and never returned to a client.
 */
export async function findSessionById(
  db: Database,
  sessionId: string,
): Promise<{ userId: string; token: string } | null> {
  const rows = await db
    .select({ userId: sessions.userId, token: sessions.token })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1);
  return rows[0] ?? null;
}

/** Public profile fields (API.md §2 `User`) of several users, for event payloads. */
export async function getUserSummaries(
  db: Executor,
  userIds: readonly string[],
): Promise<Map<string, { id: string; name: string; image: string | null }>> {
  if (userIds.length === 0) return new Map();
  const rows = await db
    .select({ id: users.id, name: users.name, image: users.image })
    .from(users)
    .where(inArray(users.id, [...userIds]));
  return new Map(rows.map((row) => [row.id, row]));
}
