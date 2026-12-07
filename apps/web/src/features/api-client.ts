import { type ErrorBody, errorEnvelopeSchema } from "@syncspace/contracts";

/**
 * Browser-side calls to the SyncSpace API. Same-origin `fetch` sends the
 * session cookie and the Origin header the server checks.
 */

export type ApiResult<T> = { ok: true; data: T } | { ok: false; status: number; error: ErrorBody };

const NETWORK_ERROR: ErrorBody = {
  code: "INTERNAL",
  message: "Could not reach SyncSpace. Check your connection and try again.",
  requestId: "",
};

export async function callApi<T = unknown>(
  path: string,
  init: { method?: "GET" | "POST" | "PATCH" | "DELETE"; body?: unknown } = {},
): Promise<ApiResult<T>> {
  let response: Response;
  try {
    response = await fetch(path, {
      method: init.method ?? "GET",
      credentials: "same-origin",
      cache: "no-store",
      headers: init.body === undefined ? {} : { "Content-Type": "application/json" },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    });
  } catch {
    return { ok: false, status: 0, error: NETWORK_ERROR };
  }
  const payload: unknown = await response.json().catch(() => null);
  if (response.ok) return { ok: true, data: payload as T };
  const parsed = errorEnvelopeSchema.safeParse(payload);
  return {
    ok: false,
    status: response.status,
    error: parsed.success
      ? parsed.data.error
      : { ...NETWORK_ERROR, message: "Something went wrong. Try again." },
  };
}

/** Field messages from a 422 `VALIDATION_FAILED` error. */
export function fieldErrorsOf(error: ErrorBody): Record<string, string> {
  const fields = error.details?.["fields"];
  if (fields === null || typeof fields !== "object") return {};
  return Object.fromEntries(
    Object.entries(fields).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
}

/** A sentence for errors that are not about one field. */
export function describeError(error: ErrorBody): string {
  if (error.code === "RATE_LIMITED") return "Too many attempts. Wait a minute and try again.";
  return error.message;
}
