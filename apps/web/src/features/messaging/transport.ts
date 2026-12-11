import { type ErrorBody, errorEnvelopeSchema } from "@syncspace/contracts";

/**
 * One HTTP call to the SyncSpace API as the messaging store sees it. Unlike
 * `callApi` it reports `Retry-After`, which the send and sync retries honour.
 * Nothing here logs or stores a request or a response.
 */
export interface ApiReply {
  /** 0 when no response arrived at all. */
  status: number;
  /** The parsed JSON body, or `null` (204, or not JSON). */
  body: unknown;
  /** Set for every reply that is not 2xx. */
  error: ErrorBody | null;
  retryAfterMs?: number;
}

export type Transport = (
  method: "GET" | "POST" | "PATCH" | "DELETE",
  path: string,
  body?: unknown,
) => Promise<ApiReply>;

const NETWORK_ERROR: ErrorBody = {
  code: "INTERNAL",
  message: "Could not reach SyncSpace. Check your connection and try again.",
  requestId: "",
};

export const browserTransport: Transport = async (method, path, body) => {
  let response: Response;
  try {
    response = await fetch(path, {
      method,
      credentials: "same-origin",
      cache: "no-store",
      headers: body === undefined ? {} : { "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch {
    return { status: 0, body: null, error: NETWORK_ERROR };
  }
  const payload: unknown = response.status === 204 ? null : await response.json().catch(() => null);
  if (response.ok) return { status: response.status, body: payload, error: null };
  const parsed = errorEnvelopeSchema.safeParse(payload);
  const seconds = Number(response.headers.get("retry-after"));
  return {
    status: response.status,
    body: null,
    error: parsed.success
      ? parsed.data.error
      : { ...NETWORK_ERROR, message: "Something went wrong. Try again." },
    ...(Number.isFinite(seconds) && seconds > 0 ? { retryAfterMs: seconds * 1000 } : {}),
  };
};

/** Nothing arrived, or the server asked to come back later: worth trying again unchanged. */
export function isTransient(reply: ApiReply): boolean {
  return reply.status === 0 || reply.status === 503 || reply.status === 502 || reply.status === 504;
}
