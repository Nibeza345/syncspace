/**
 * Key fragments whose values must never reach a log line. Matching is
 * case-insensitive and by substring, so `accessToken`, `set-cookie`,
 * `DB_PASSWORD` and `clientSecret` are all covered.
 */
export const REDACTED_KEY_FRAGMENTS = [
  "password",
  "token",
  "cookie",
  "authorization",
  "ticket",
  "secret",
  // Invitation credentials (API.md §4.4) and anything named like one. Also
  // catches invitationId: invitation fields are kept out of logs entirely.
  "invitation",
  "credential",
] as const;

export const REDACTED = "[REDACTED]";

const MAX_DEPTH = 10;

export function isSensitiveKey(key: string): boolean {
  const lower = key.toLowerCase();
  return REDACTED_KEY_FRAGMENTS.some((fragment) => lower.includes(fragment));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object") {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function walk(value: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (seen.has(value)) {
    return "[Circular]";
  }
  if (depth >= MAX_DEPTH) {
    return "[Truncated]";
  }
  if (Array.isArray(value)) {
    seen.add(value);
    return value.map((item) => walk(item, depth + 1, seen));
  }
  if (value instanceof Map) {
    seen.add(value);
    return walk(Object.fromEntries(value), depth + 1, seen);
  }
  if (value instanceof Headers) {
    seen.add(value);
    return walk(Object.fromEntries(value.entries()), depth + 1, seen);
  }
  if (!isPlainObject(value)) {
    // Errors, Dates, Buffers and class instances are left to pino's serializers.
    return value;
  }
  seen.add(value);
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    out[key] = isSensitiveKey(key) ? REDACTED : walk(item, depth + 1, seen);
  }
  return out;
}

/** Returns a copy of `value` with every sensitive key censored, at any depth. */
export function redactDeep<T>(value: T): T {
  return walk(value, 0, new WeakSet()) as T;
}
