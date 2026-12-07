import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

export const REQUEST_ID_HEADER = "x-request-id";

const ACCEPTABLE = /^[A-Za-z0-9._-]{8,128}$/;

export function createRequestId(): string {
  return randomUUID();
}

/**
 * Returns the incoming request ID when it is well formed, otherwise a new
 * one. Incoming values are attacker-controlled, so anything that is not a
 * short plain identifier is discarded rather than logged.
 */
export function resolveRequestId(incoming: string | null | undefined): string {
  if (typeof incoming === "string" && ACCEPTABLE.test(incoming)) {
    return incoming;
  }
  return createRequestId();
}

interface RequestContext {
  requestId: string;
}

// One store per process, kept on globalThis: the Next.js server bundle and
// the custom HTTP server can load this module twice, and both copies must see
// the same request context.
const STORE_KEY = Symbol.for("syncspace.observability.requestContext");
const globalStore = globalThis as typeof globalThis & {
  [STORE_KEY]?: AsyncLocalStorage<RequestContext>;
};
const storage = (globalStore[STORE_KEY] ??= new AsyncLocalStorage<RequestContext>());

/** Runs `fn` with a request ID available to everything it calls. */
export function runWithRequestId<T>(requestId: string, fn: () => T): T {
  return storage.run({ requestId }, fn);
}

export function currentRequestId(): string | undefined {
  return storage.getStore()?.requestId;
}
