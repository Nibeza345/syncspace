import { type ErrorCode, httpStatusForError, makeErrorEnvelope } from "@syncspace/contracts";
import { DomainError } from "@syncspace/core";
import { isPoolWaitTimeout } from "@syncspace/db";
import { createRequestId, runWithRequestId } from "@syncspace/observability";
import type { z } from "zod";
import { AdmissionRefusedError } from "./concurrency";
import { getServerResources } from "./resources";

/**
 * The cross-cutting HTTP layer for route handlers (API.md §1, ARCHITECTURE
 * §12). The custom server (`apps/web/server`) has already set the request ID,
 * the client IP and the security headers; this module adds the envelope,
 * the Origin check, body limits and the cache policy.
 */

export const REQUEST_ID_HEADER = "x-request-id";
/** Set by the custom server from the socket (or the trusted proxy). */
export const CLIENT_IP_HEADER = "x-syncspace-client-ip";
export const NO_STORE = "private, no-store";
export const MAX_BODY_BYTES = 64 * 1024;

const STATE_CHANGING = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/** Seconds a client should wait before retrying a `503` caused by load. */
export const BUSY_RETRY_AFTER_SECONDS = 1;

/**
 * `503 UNAVAILABLE` with `Retry-After`: the request was not processed
 * because the database was busy, and repeating it is safe (a send keeps its
 * `clientMessageId`).
 */
export function busyError(): HttpError {
  return new HttpError("UNAVAILABLE", "The server is busy. Try again in a moment.", {
    headers: { "Retry-After": String(BUSY_RETRY_AFTER_SECONDS) },
  });
}

/** Stable names for security-relevant refusals (ARCHITECTURE §11.1). */
export type SecurityEvent =
  "csrf_rejected" | "rate_limited" | "sign_in_failed" | "authorization_denied";

export interface HttpErrorOptions {
  details?: Record<string, unknown>;
  headers?: Record<string, string>;
  /** Logged at `warn` with a `securityEvent` field when set. */
  securityEvent?: SecurityEvent;
}

export class HttpError extends Error {
  readonly code: ErrorCode;
  readonly details: Record<string, unknown> | undefined;
  readonly headers: Record<string, string>;
  readonly securityEvent: SecurityEvent | undefined;

  constructor(code: ErrorCode, message: string, options: HttpErrorOptions = {}) {
    super(message);
    this.name = "HttpError";
    this.code = code;
    this.details = options.details;
    this.headers = options.headers ?? {};
    this.securityEvent = options.securityEvent;
  }
}

export function requestIdOf(request: Request): string {
  return request.headers.get(REQUEST_ID_HEADER) ?? createRequestId();
}

export function clientIpOf(request: Request): string {
  return request.headers.get(CLIENT_IP_HEADER) ?? "unknown";
}

/** Headers every `/api/*` response carries. */
export function baseHeaders(requestId: string): Record<string, string> {
  return { "Cache-Control": NO_STORE, "X-Request-Id": requestId };
}

export function jsonResponse(
  body: unknown,
  init: { status?: number; requestId: string; headers?: HeadersInit },
): Response {
  const headers = new Headers(init.headers);
  for (const [name, value] of Object.entries(baseHeaders(init.requestId))) {
    headers.set(name, value);
  }
  headers.set("Content-Type", "application/json; charset=utf-8");
  return new Response(JSON.stringify(body), { status: init.status ?? 200, headers });
}

export function errorResponse(requestId: string, error: HttpError): Response {
  const envelope = makeErrorEnvelope({
    code: error.code,
    message: error.message,
    requestId,
    ...(error.details === undefined ? {} : { details: error.details }),
  });
  return jsonResponse(envelope, {
    status: httpStatusForError(error.code),
    requestId,
    headers: error.headers,
  });
}

/**
 * Turns anything thrown into an envelope. Unknown errors are logged (the
 * logger strips query parameters and attached properties) and answered with
 * a generic `500 INTERNAL`: no stack, no internal message.
 */
export function toErrorResponse(requestId: string, error: unknown): Response {
  if (error instanceof HttpError) {
    if (error.securityEvent !== undefined) {
      getServerResources().logger.warn(
        { securityEvent: error.securityEvent, code: error.code },
        "security event",
      );
    }
    return errorResponse(requestId, error);
  }
  if (error instanceof DomainError) {
    // A policy refusal (404 or 403) is a security event worth counting.
    const denied = error.code === "NOT_FOUND" || error.code === "FORBIDDEN";
    return toErrorResponse(
      requestId,
      new HttpError(error.code, error.message, {
        ...(error.details === undefined ? {} : { details: error.details }),
        ...(denied ? { securityEvent: "authorization_denied" as const } : {}),
      }),
    );
  }
  if (error instanceof AdmissionRefusedError) {
    getServerResources().logger.warn({ reason: error.reason }, "request refused: api queue");
    return errorResponse(requestId, busyError());
  }
  if (isPoolWaitTimeout(error)) {
    // The backstop: something reached the pool outside the admission queue,
    // or used more than one connection at a time. Busy, not broken.
    getServerResources().logger.warn({}, "request refused: database pool wait timed out");
    return errorResponse(requestId, busyError());
  }
  getServerResources().logger.error({ err: error }, "unhandled error in route handler");
  return errorResponse(requestId, new HttpError("INTERNAL", "Something went wrong."));
}

/** CSRF defence (API.md §1): state-changing requests must come from the app. */
export function assertSameOrigin(request: Request, appOrigin: string): void {
  if (!STATE_CHANGING.has(request.method)) return;
  const origin = request.headers.get("origin");
  if (origin === null || origin !== appOrigin) {
    throw new HttpError("CSRF_REJECTED", "The request did not come from this application.", {
      securityEvent: "csrf_rejected",
    });
  }
}

async function readBodyBytes(request: Request): Promise<Uint8Array> {
  const declared = request.headers.get("content-length");
  if (declared !== null && Number(declared) > MAX_BODY_BYTES) {
    throw new HttpError("PAYLOAD_TOO_LARGE", "The request body is larger than 64 KiB.");
  }
  if (request.body === null) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel();
      throw new HttpError("PAYLOAD_TOO_LARGE", "The request body is larger than 64 KiB.");
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/** Maps Zod issues to `details.fields` (API.md §1.3). */
export function fieldErrors(error: z.ZodError): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const issue of error.issues) {
    if (issue.code === "unrecognized_keys") {
      for (const key of issue.keys) fields[key] ??= "Unknown property.";
      continue;
    }
    const path = issue.path.map(String).join(".") || "body";
    fields[path] ??= issue.message;
  }
  return fields;
}

/**
 * Whether any string or key in a JSON value contains U+0000. PostgreSQL
 * `text` and `jsonb` cannot hold that character and no field of this API has
 * a use for it, so a body with one is refused before it reaches a query
 * (where it would surface as a 500).
 */
export function containsNul(value: unknown): boolean {
  if (typeof value === "string") return value.includes("\u0000");
  if (Array.isArray(value)) return value.some(containsNul);
  if (typeof value === "object" && value !== null) {
    return Object.entries(value).some(([key, item]) => key.includes("\u0000") || containsNul(item));
  }
  return false;
}

/**
 * Reads a JSON body of at most 64 KiB and validates it with a contract
 * schema: `413`, `400` for a wrong content type or malformed JSON, `422`
 * with `details.fields` for a body that fails the schema.
 */
export async function readJson<S extends z.ZodType>(
  request: Request,
  schema: S,
): Promise<z.output<S>> {
  const contentType = request.headers.get("content-type") ?? "";
  if (!/^application\/json\s*(;|$)/i.test(contentType)) {
    throw new HttpError("BAD_REQUEST", "Send the request body as application/json.");
  }
  const bytes = await readBodyBytes(request);
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new HttpError("BAD_REQUEST", "The request body is not valid JSON.");
  }
  if (containsNul(parsed)) {
    throw new HttpError("BAD_REQUEST", "The request body contains a NUL character (U+0000).");
  }
  const result = schema.safeParse(parsed);
  if (!result.success) {
    throw new HttpError("VALIDATION_FAILED", "Request body is invalid.", {
      details: { fields: fieldErrors(result.error) },
    });
  }
  return result.data;
}

/** Runs a handler with the request ID bound to every log line it writes. */
export function withRequestContext(
  request: Request,
  handler: (requestId: string) => Promise<Response>,
): Promise<Response> {
  const requestId = requestIdOf(request);
  return runWithRequestId(requestId, async () => {
    try {
      return await handler(requestId);
    } catch (error) {
      return toErrorResponse(requestId, error);
    }
  });
}
