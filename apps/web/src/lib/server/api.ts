import { canSelf, type SelfServicePermission } from "@syncspace/authz";
import type { ServiceContext } from "@syncspace/core";
import type { z } from "zod";
import {
  assertSameOrigin,
  baseHeaders,
  clientIpOf,
  containsNul,
  fieldErrors,
  HttpError,
  jsonResponse,
  withRequestContext,
} from "./http";
import { enforceRateLimits, type RateLimitName } from "./rate-limits";
import { getServerResources } from "./resources";
import { requireSession, type CurrentSession } from "./session";

export interface ApiContext<P extends string = never> {
  request: Request;
  requestId: string;
  current: CurrentSession;
  /** Validated path parameters (UUIDs). */
  params: Record<P, string>;
  /** The domain service context for the caller. */
  service: ServiceContext;
}

export interface ApiResult {
  /** 204 sends no body. */
  status?: number;
  body?: unknown;
}

export interface ApiRouteOptions<P extends string> {
  rateLimit: Extract<RateLimitName, "read" | "write" | "admin" | "invite" | "message" | "ticket">;
  /** Also count the class per client IP (API §6: `invite` is per IP and per user). */
  perIp?: boolean;
  /** Path parameters; each must be a UUID, or the answer is 404 like any unknown ID. */
  params?: readonly P[];
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type RouteContext = { params: Promise<Record<string, string | string[] | undefined>> };

/**
 * Wraps an authenticated `/api/v1` handler. The order is fixed:
 * Origin check → admission queue (503 when the database is busy) → session
 * (401) → path IDs (404) → rate limit (per user) → handler. Every response,
 * error or not, carries the envelope, `X-Request-Id` and
 * `Cache-Control: private, no-store`. Authorization happens in the
 * handler's service call, through `@syncspace/authz`.
 */
export function apiRoute<P extends string = never>(
  options: ApiRouteOptions<P>,
  handler: (context: ApiContext<P>) => Promise<ApiResult>,
): (request: Request, route: RouteContext) => Promise<Response> {
  return (request, route) =>
    withRequestContext(request, async (requestId) => {
      assertSameOrigin(request, getServerResources().env.APP_ORIGIN);
      // Everything from here reads the database (the session first), so it
      // runs inside the bounded queue: a refusal is `503` + `Retry-After`,
      // decided before any work was done and before a rate-limit token was
      // spent.
      return getServerResources().apiAdmission.run(async () => {
        const current = await requireSession(request);
        const raw = (await route?.params) ?? {};
        const params = {} as Record<P, string>;
        for (const name of options.params ?? []) {
          const value = raw[name];
          if (typeof value !== "string" || !UUID.test(value)) {
            throw new HttpError("NOT_FOUND", "Not found.");
          }
          params[name] = value.toLowerCase();
        }
        const rateHeaders = await enforceRateLimits([
          { rule: options.rateLimit, key: `user:${current.user.id}` },
          ...(options.perIp === true
            ? [{ rule: options.rateLimit, key: `ip:${clientIpOf(request)}` }]
            : []),
        ]);
        const service: ServiceContext = {
          db: getServerResources().db,
          actor: { userId: current.user.id },
          events: getServerResources().events,
        };
        const result = await handler({ request, requestId, current, params, service });
        const headers = new Headers(rateHeaders);
        for (const cookie of current.setCookies) headers.append("Set-Cookie", cookie);
        if (result.status === 204) {
          for (const [name, value] of Object.entries(baseHeaders(requestId))) {
            headers.set(name, value);
          }
          return new Response(null, { status: 204, headers });
        }
        return jsonResponse(result.body, { status: result.status ?? 200, requestId, headers });
      });
    });
}

/** Parses the query string with a contract schema: `422` with `details.fields`. */
export function readQuery<S extends z.ZodType>(request: Request, schema: S): z.output<S> {
  const query = Object.fromEntries(new URL(request.url).searchParams);
  if (containsNul(query)) {
    throw new HttpError("BAD_REQUEST", "The query string contains a NUL character (U+0000).");
  }
  const result = schema.safeParse(query);
  if (!result.success) {
    throw new HttpError("VALIDATION_FAILED", "Query parameters are invalid.", {
      details: { fields: fieldErrors(result.error) },
    });
  }
  return result.data;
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
