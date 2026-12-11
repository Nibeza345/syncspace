import {
  changePasswordRequestSchema,
  type ErrorCode,
  revokeSessionRequestSchema,
  signInRequestSchema,
  signUpRequestSchema,
} from "@syncspace/contracts";
import { findSessionById, listSessionIdsOfUser, userExistsByEmail } from "@syncspace/db";
import type { z } from "zod";
import { authorize } from "./api";
import { getAuth } from "./auth";
import { Semaphore } from "./concurrency";
import {
  assertSameOrigin,
  clientIpOf,
  HttpError,
  jsonResponse,
  readJson,
  toErrorResponse,
  withRequestContext,
} from "./http";
import { enforceRateLimits, type RateLimitCheck } from "./rate-limits";
import { getServerResources } from "./resources";
import { getSession, requireSession, type CurrentSession } from "./session";

/**
 * The `/api/auth` front door (API.md §3). Better Auth implements the
 * endpoints; this layer decides which of them exist and applies the same
 * rules as `/api/v1`: Origin check, 64 KiB JSON bodies validated by the
 * contracts, rate limits, the error envelope and `no-store`.
 */

type AuthPath =
  | "sign-up/email"
  | "sign-in/email"
  | "sign-out"
  | "get-session"
  | "change-password"
  | "list-sessions"
  | "revoke-session"
  | "revoke-other-sessions";

interface Prepared {
  /** The JSON body to forward, or `undefined` for none. */
  body?: unknown;
  limits: RateLimitCheck[];
}

interface RouteSpec {
  method: "GET" | "POST";
  prepare: (request: Request, current: CurrentSession | null) => Promise<Prepared>;
  session: "none" | "optional" | "required";
}

function ipKey(request: Request): string {
  return `ip:${clientIpOf(request)}`;
}

function userKey(current: CurrentSession | null, request: Request): string {
  return current === null ? ipKey(request) : `user:${current.user.id}`;
}

function needs(current: CurrentSession | null): CurrentSession {
  if (current === null) throw new HttpError("UNAUTHENTICATED", "Sign in to continue.");
  return current;
}

async function body<S extends z.ZodType>(request: Request, schema: S): Promise<z.output<S>> {
  return readJson(request, schema);
}

const ROUTES: Record<AuthPath, RouteSpec> = {
  "sign-up/email": {
    method: "POST",
    session: "none",
    prepare: async (request) => ({
      body: await body(request, signUpRequestSchema),
      limits: [{ rule: "auth-signup", key: ipKey(request) }],
    }),
  },
  "sign-in/email": {
    method: "POST",
    session: "none",
    prepare: async (request) => {
      const parsed = await body(request, signInRequestSchema);
      return {
        body: parsed,
        limits: [
          { rule: "auth-signin-ip", key: ipKey(request) },
          { rule: "auth-signin-email", key: `email:${parsed.email.toLowerCase()}` },
        ],
      };
    },
  },
  "sign-out": {
    method: "POST",
    session: "required",
    prepare: async (request, current) => ({
      limits: [{ rule: "write", key: userKey(current, request) }],
    }),
  },
  "get-session": {
    method: "GET",
    session: "optional",
    prepare: async (request, current) => ({
      limits: [{ rule: "read", key: userKey(current, request) }],
    }),
  },
  "change-password": {
    method: "POST",
    session: "required",
    prepare: async (request, current) => {
      const parsed = await body(request, changePasswordRequestSchema);
      return {
        // FR-004: a password change always signs out every other session.
        body: { ...parsed, revokeOtherSessions: true },
        limits: [
          { rule: "auth-signin-ip", key: ipKey(request) },
          { rule: "auth-signin-email", key: `email:${needs(current).user.email}` },
        ],
      };
    },
  },
  "list-sessions": {
    method: "GET",
    session: "required",
    prepare: async (request, current) => {
      authorize(needs(current), "session.list", needs(current).user.id);
      return { limits: [{ rule: "read", key: userKey(current, request) }] };
    },
  },
  "revoke-session": {
    method: "POST",
    session: "required",
    prepare: async (request, current) => {
      const { sessionId } = await body(request, revokeSessionRequestSchema);
      const target = await findSessionById(getServerResources().db, sessionId);
      // Unknown ID and another user's session look the same: 404.
      authorize(needs(current), "session.revoke", target?.userId ?? "");
      // Better Auth revokes by credential, which only the server ever sees.
      return {
        body: { token: target?.token ?? "" },
        limits: [{ rule: "write", key: userKey(current, request) }],
      };
    },
  },
  "revoke-other-sessions": {
    method: "POST",
    session: "required",
    prepare: async (request, current) => {
      authorize(needs(current), "session.revoke", needs(current).user.id);
      return { body: {}, limits: [{ rule: "write", key: userKey(current, request) }] };
    },
  },
};

/**
 * Better Auth 1.7.29 runs the whole sign-up, password hashing included, in
 * one database transaction. Node hashes at most four passwords at a time
 * (the libuv thread pool), so a burst of sign-ups would hold every pooled
 * connection while queued for the CPU and starve other requests. At most
 * four sign-ups per process run at once; the rest wait here, holding nothing.
 */
const signUpGate = new Semaphore(4);

/** Top-level properties removed from success bodies (redirect hints for browsers). */
const STRIPPED_TOP_LEVEL = ["url", "redirect"];

/**
 * Removes every `token` property at any depth. Session credentials live only
 * in the HttpOnly cookie; clients identify sessions by `id` (API.md §3).
 */
export function withoutTokens(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutTokens);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => key !== "token")
      .map(([key, inner]) => [key, withoutTokens(inner)]),
  );
}

/**
 * The endpoints that end sessions, and what the gateway tells their sockets
 * (REALTIME_PROTOCOL §9, `session.expired`). A password change ends every
 * session of the user, the caller's included: Better Auth then issues the
 * caller a new one.
 */
const ENDS_SESSIONS: Record<"revoked" | "password_changed", readonly AuthPath[]> = {
  revoked: ["sign-out", "revoke-session", "revoke-other-sessions"],
  password_changed: ["change-password"],
};

function sessionEndReason(path: AuthPath): "revoked" | "password_changed" | undefined {
  if (ENDS_SESSIONS.revoked.includes(path)) return "revoked";
  if (ENDS_SESSIONS.password_changed.includes(path)) return "password_changed";
  return undefined;
}

/**
 * Publishes `session.revoked` for every session the request ended: the
 * user's sessions that existed before it and are gone after it. Reading
 * the rows, instead of assuming what Better Auth deleted, keeps this true
 * whatever the endpoint did. Publishing never fails the request; a lost
 * event is caught by the gateway's 60 s sweep.
 */
async function publishEndedSessions(
  userId: string,
  before: readonly string[],
  reason: "revoked" | "password_changed",
): Promise<void> {
  const { db, events, logger } = getServerResources();
  try {
    const remaining = new Set(await listSessionIdsOfUser(db, userId));
    const ended = before.filter((sessionId) => !remaining.has(sessionId));
    await events.publish(
      ended.map((sessionId) => ({
        scope: "control" as const,
        t: "session.revoked" as const,
        d: { sessionId, reason },
      })),
    );
  } catch (error) {
    logger.warn({ err: error }, "session.revoked not published");
  }
}

function pathOf(request: Request): string {
  return new URL(request.url).pathname.replace(/^\/api\/auth\/?/, "");
}

function isKnownPath(path: string): path is AuthPath {
  return Object.hasOwn(ROUTES, path);
}

async function readBetterAuthError(response: Response): Promise<{ code: string }> {
  try {
    const parsed = (await response.json()) as { code?: unknown };
    return { code: typeof parsed.code === "string" ? parsed.code : "" };
  } catch {
    return { code: "" };
  }
}

/** Maps a Better Auth error response to a SyncSpace error (API.md §3). */
async function mapError(
  path: AuthPath,
  response: Response,
  forwarded: unknown,
): Promise<HttpError> {
  const { code } = await readBetterAuthError(response);
  const status = response.status;
  const fail = (errorCode: ErrorCode, message: string, details?: Record<string, unknown>) =>
    new HttpError(errorCode, message, details === undefined ? {} : { details });

  if (path === "sign-in/email" && status === 401) {
    // Unknown email and wrong password: same status, same body (FR-002).
    return new HttpError("UNAUTHENTICATED", "Email or password is incorrect.", {
      securityEvent: "sign_in_failed",
    });
  }
  if (path === "sign-up/email" && status === 422) {
    const email = (forwarded as { email: string }).email;
    // FAILED_TO_CREATE_USER is how Better Auth reports losing a concurrent
    // sign-up race on the unique index; it is a duplicate like any other.
    if (
      code === "USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL" ||
      (code === "FAILED_TO_CREATE_USER" &&
        (await userExistsByEmail(getServerResources().db, email)))
    ) {
      return fail("CONFLICT", "An account with this email address already exists.");
    }
  }
  if (path === "change-password" && code === "INVALID_PASSWORD") {
    return fail("VALIDATION_FAILED", "Request body is invalid.", {
      fields: { currentPassword: "The current password is incorrect." },
    });
  }
  if (status === 401) return fail("UNAUTHENTICATED", "Sign in to continue.");
  if (status === 403) return fail("FORBIDDEN", "This action is not allowed.");
  if (status === 404) return fail("NOT_FOUND", "Not found.");
  if (status >= 500) {
    getServerResources().logger.error(
      { status, code, path },
      "better auth returned a server error",
    );
    return fail("INTERNAL", "Something went wrong.");
  }
  getServerResources().logger.warn({ status, code, path }, "better auth rejected a request");
  return fail("BAD_REQUEST", "The request could not be completed.", { reason: code || "unknown" });
}

function forwardRequest(request: Request, forwarded: unknown): Request {
  if (forwarded === undefined) {
    return new Request(request.url, { method: request.method, headers: request.headers });
  }
  const headers = new Headers(request.headers);
  headers.set("content-type", "application/json");
  headers.delete("content-length");
  return new Request(request.url, {
    method: request.method,
    headers,
    body: JSON.stringify(forwarded),
  });
}

async function handle(request: Request, requestId: string): Promise<Response> {
  const path = pathOf(request);
  if (!isKnownPath(path) || ROUTES[path].method !== request.method) {
    throw new HttpError("NOT_FOUND", "Not found.");
  }
  const spec = ROUTES[path];
  assertSameOrigin(request, getServerResources().env.APP_ORIGIN);

  let current: CurrentSession | null = null;
  if (spec.session === "required") current = await requireSession(request);
  if (spec.session === "optional") current = await getSession(request.headers);

  const prepared = await spec.prepare(request, current);
  const rateHeaders = await enforceRateLimits(prepared.limits);

  const endReason = sessionEndReason(path);
  const sessionsBefore =
    endReason === undefined || current === null
      ? []
      : await listSessionIdsOfUser(getServerResources().db, current.user.id);

  const forwarded = forwardRequest(request, prepared.body);
  const response =
    path === "sign-up/email"
      ? await signUpGate.run(() => getAuth().handler(forwarded))
      : await getAuth().handler(forwarded);
  const headers = new Headers(rateHeaders);
  for (const cookie of response.headers.getSetCookie()) headers.append("Set-Cookie", cookie);

  if (!response.ok) {
    const error = await mapError(path, response, prepared.body);
    for (const [name, value] of Object.entries(error.headers)) headers.set(name, value);
    const mapped = toErrorResponse(requestId, error);
    for (const cookie of headers.getSetCookie()) mapped.headers.append("Set-Cookie", cookie);
    for (const [name, value] of Object.entries(rateHeaders)) mapped.headers.set(name, value);
    return mapped;
  }

  if (endReason !== undefined && current !== null) {
    await publishEndedSessions(current.user.id, sessionsBefore, endReason);
  }

  const text = await response.text();
  let payload = withoutTokens(text === "" ? null : (JSON.parse(text) as unknown));
  if (payload !== null && typeof payload === "object" && !Array.isArray(payload)) {
    payload = Object.fromEntries(
      Object.entries(payload).filter(([key]) => !STRIPPED_TOP_LEVEL.includes(key)),
    );
  }
  return jsonResponse(payload, { status: response.status, requestId, headers });
}

export function authRouteHandler(request: Request): Promise<Response> {
  return withRequestContext(request, (requestId) => handle(request, requestId));
}
