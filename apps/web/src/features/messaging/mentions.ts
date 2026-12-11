import type { User } from "@syncspace/contracts";

/**
 * Mentions as people type them and as they are sent.
 *
 * In the message box a mention reads `@Ada Lovelace`. On the wire it is the
 * token `<@userId>` (API.md §4.6), which the server validates and stores.
 * The composer keeps the pairs it inserted (name → user ID) and converts
 * when sending; editing a message converts the other way first.
 */

export type MentionPairs = readonly (readonly [name: string, userId: string])[];

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** `@Name` → `<@userId>` for every pair, in one pass, longest name first so prefixes do not win. */
export function toWire(text: string, pairs: MentionPairs): string {
  const ids = new Map<string, string>();
  for (const [name, userId] of pairs) {
    if (name !== "" && !ids.has(name)) ids.set(name, userId);
  }
  if (ids.size === 0) return text;
  const names = [...ids.keys()].sort((a, b) => b.length - a.length).map(escapeRegExp);
  const pattern = new RegExp(`@(${names.join("|")})(?![\\p{L}\\p{N}])`, "gu");
  return text.replace(pattern, (match, name: string) => {
    const userId = ids.get(name);
    return userId === undefined ? match : `<@${userId}>`;
  });
}

/**
 * `<@userId>` → `@Name` for the mentions the server stored, with the pairs
 * needed to convert back. A token whose user cannot be named, or whose name
 * is shared by two mentioned people, stays a token: it still round-trips.
 */
export function toDisplay(
  body: string,
  mentions: readonly string[],
  people: ReadonlyMap<string, User>,
): { text: string; pairs: [string, string][] } {
  const names = new Map<string, string>();
  const seen = new Map<string, number>();
  for (const id of mentions) {
    const name = people.get(id)?.name;
    if (name === undefined || name.trim() === "") continue;
    names.set(id, name);
    seen.set(name, (seen.get(name) ?? 0) + 1);
  }
  const pairs: [string, string][] = [];
  const text = body.replace(
    /<@([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})>/gi,
    (token, rawId: string) => {
      const id = rawId.toLowerCase();
      const name = names.get(id);
      if (name === undefined || (seen.get(name) ?? 0) > 1) return token;
      if (!pairs.some((pair) => pair[1] === id)) pairs.push([name, id]);
      return `@${name}`;
    },
  );
  return { text, pairs };
}

export interface MentionQuery {
  /** Index of the `@` in the text. */
  start: number;
  /** What was typed after it, up to the caret. */
  query: string;
}

/** The mention being typed at the caret, if any: `@` at the start of a word, no space yet. */
export function mentionQueryAt(text: string, caret: number): MentionQuery | null {
  const before = text.slice(0, caret);
  // A name can have several words: up to two single spaces belong to the query.
  const match = /(^|\s)@((?:[^\s@]{1,40} ){0,2}[^\s@]{0,40})$/u.exec(before);
  if (match === null) return null;
  const query = match[2] ?? "";
  return { start: before.length - query.length - 1, query };
}

/** Members whose name, or any word of it, starts with the query. At most `limit`. */
export function suggestMentions(members: readonly User[], query: string, limit = 8): User[] {
  const needle = query.toLocaleLowerCase();
  const matches = members.filter((member) => {
    const name = member.name.toLocaleLowerCase();
    return name.startsWith(needle) || name.split(/\s+/).some((word) => word.startsWith(needle));
  });
  return matches.sort((a, b) => a.name.localeCompare(b.name)).slice(0, limit);
}
