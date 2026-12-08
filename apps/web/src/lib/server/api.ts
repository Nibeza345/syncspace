import { canSelf, type SelfServicePermission } from "@syncspace/authz";
import { assertSameOrigin, HttpError, jsonResponse, withRequestContext } from "./http";
import { enforceRateLimits, type RateLimitName } from "./rate-limits";
import { getServerResources } from "./resources";
import { requireSession, type CurrentSession } from "./session";

export interface ApiContext {
  request: Request;
  requestId: string;
  current: CurrentSession;
}

export interface ApiResult {
  status?: number;
  body: unknown;
}

export interface ApiRouteOptions {
  rateLimit: Extract<RateLimitName, "read" | "write">;
}

/**
 * Wraps an authenticated `/api/v1` handler. The order is fixed:
 * Origin check → session (401) → rate limit (per user) → handler. Every
 * response, error or not, carries the envelope, `X-Request-Id` and
 * `Cache-Control: private, no-store`.
 */
export function apiRoute(
  options: ApiRouteOptions,
  handler: (context: ApiContext) => Promise<ApiResult>,
): (request: Request) => Promise<Response> {
  return (request) =>
    withRequestContext(request, async (requestId) => {
      assertSameOrigin(request, getServerResources().env.APP_ORIGIN);
      const current = await requireSession(request);
      const rateHeaders = await enforceRateLimits([
        { rule: options.rateLimit, key: `user:${current.user.id}` },
      ]);
      const result = await handler({ request, requestId, current });
      const headers = new Headers(rateHeaders);
      for (const cookie of current.setCookies) headers.append("Set-Cookie", cookie);
      return jsonResponse(result.body, {
        status: result.status ?? 200,
        requestId,
        headers,
      });
    });
}

/**
 * Self-service authorization (PERMISSIONS.md §4.4) through `@syncspace/authz`.
 * A denial is reported as `404 NOT_FOUND` so that IDs cannot be probed.
 */
export function authorize(
  current: CurrentSession,
  permission: SelfServicePermission,
  ownerId: string,
): void {
  const decision = canSelf({ userId: current.user.id }, permission, { ownerId });
  if (!decision.allowed) {
    throw new HttpError("NOT_FOUND", "Not found.", { securityEvent: "authorization_denied" });
  }
}
