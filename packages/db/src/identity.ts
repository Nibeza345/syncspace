import { eq } from "drizzle-orm";
import type { Database } from "./client.js";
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

/** The user who owns the session with this token, or `null` if none does. */
export async function findSessionOwner(db: Database, token: string): Promise<string | null> {
  const rows = await db
    .select({ userId: sessions.userId })
    .from(sessions)
    .where(eq(sessions.token, token))
    .limit(1);
  return rows[0]?.userId ?? null;
}
