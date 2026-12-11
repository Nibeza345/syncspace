import type { RateLimitResult, RateLimitRule } from "@syncspace/bus";
import { HttpError } from "./http";
import { getServerResources } from "./resources";

/** Rate-limit classes of API.md §6 used so far. */
export const RATE_LIMITS = {
  "auth-signup": { name: "auth-signup", limit: 5, windowMs: 60 * 60_000 },
  "auth-signin-ip": { name: "auth-signin-ip", limit: 5, windowMs: 60_000 },
  "auth-signin-email": { name: "auth-signin-email", limit: 10, windowMs: 15 * 60_000 },
  write: { name: "write", limit: 120, windowMs: 60_000 },
  admin: { name: "admin", limit: 30, windowMs: 60_000 },
  invite: { name: "invite", limit: 10, windowMs: 60_000 },
  read: { name: "read", limit: 600, windowMs: 60_000 },
  message: { name: "message", limit: 20, windowMs: 10_000 },
  ticket: { name: "ticket", limit: 30, windowMs: 60_000 },
} as const satisfies Record<string, RateLimitRule>;

export type RateLimitName = keyof typeof RATE_LIMITS;

export interface RateLimitCheck {
  rule: RateLimitName;
  /** What the window counts: an IP, a lowercased email or a user ID. */
  key: string;
}

/** `RateLimit-*` headers describing the most constraining window. */
export function rateLimitHeaders(results: RateLimitResult[]): Record<string, string> {
  const tightest = results.reduce((a, b) => (b.remaining < a.remaining ? b : a));
  return {
    "RateLimit-Limit": String(tightest.limit),
    "RateLimit-Remaining": String(tightest.remaining),
    "RateLimit-Reset": String(tightest.resetSeconds),
  };
}

/**
 * Consumes each window in order and stops at the first that is exhausted,
 * which is thrown as `429 RATE_LIMITED` with `Retry-After`. Returns the
 * headers to put on the successful response.
 */
export async function enforceRateLimits(checks: RateLimitCheck[]): Promise<Record<string, string>> {
  const { rateLimiter } = getServerResources();
  const results: RateLimitResult[] = [];
  for (const check of checks) {
    const result = await rateLimiter.consume(RATE_LIMITS[check.rule], check.key);
    results.push(result);
    if (!result.allowed) {
      throw new HttpError("RATE_LIMITED", "Too many requests. Try again later.", {
        securityEvent: "rate_limited",
        headers: { ...rateLimitHeaders(results), "Retry-After": String(result.retryAfterSeconds) },
      });
    }
  }
  return results.length === 0 ? {} : rateLimitHeaders(results);
}
