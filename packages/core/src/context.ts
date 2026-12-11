import type { Database } from "@syncspace/db";
import type { EventPublisher } from "./events.js";

/**
 * What every service call receives: the database, the authenticated caller
 * and where to publish events after a commit. Without `events` nothing is
 * published (tests of services that do not look at events).
 */
export interface ServiceContext {
  db: Database;
  actor: { userId: string };
  events?: EventPublisher;
}

/** Opaque keyset cursors (API.md §1.2): base64url of the last key. */
export function encodeCursor(key: string): string {
  return Buffer.from(JSON.stringify({ k: key }), "utf8").toString("base64url");
}

/** The key inside a cursor, or `undefined` for a cursor this API did not issue. */
export function decodeCursor(cursor: string | undefined): string | undefined | null {
  if (cursor === undefined) return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as {
      k?: unknown;
    };
    return typeof parsed.k === "string" && /^[0-9a-f-]{36}$/.test(parsed.k) ? parsed.k : null;
  } catch {
    return null;
  }
}

/** Takes `limit + 1` rows: the extra row only says whether another page exists. */
export function pageOf<T>(rows: T[], limit: number, keyOf: (row: T) => string) {
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  return {
    items,
    nextCursor: rows.length > limit && last !== undefined ? encodeCursor(keyOf(last)) : null,
  };
}
