import { z } from "zod";

/**
 * Error codes of the REST API, with their HTTP status.
 * Source of truth: docs/api/API.md §1.3. Keep the two in step.
 */
export const ERROR_STATUS = {
  BAD_REQUEST: 400,
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  CSRF_REJECTED: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  NAME_TAKEN: 409,
  ALREADY_MEMBER: 409,
  LAST_OWNER: 409,
  LAST_MANAGER: 409,
  LAST_MEMBER: 409,
  CONVERSATION_ARCHIVED: 409,
  DEFAULT_CHANNEL: 409,
  SYNC_RESET_REQUIRED: 409,
  LIMIT_REACHED: 409,
  INVITATION_INVALID: 410,
  PAYLOAD_TOO_LARGE: 413,
  VALIDATION_FAILED: 422,
  RATE_LIMITED: 429,
  INTERNAL: 500,
  UNAVAILABLE: 503,
} as const;

export type ErrorCode = keyof typeof ERROR_STATUS;

export const ERROR_CODES = Object.keys(ERROR_STATUS) as [ErrorCode, ...ErrorCode[]];

export const errorCodeSchema = z.enum(ERROR_CODES);

export const errorBodySchema = z.strictObject({
  code: errorCodeSchema,
  message: z.string().min(1),
  requestId: z.string().min(1),
  details: z.record(z.string(), z.unknown()).optional(),
});

/** `{ "error": { code, message, requestId, details? } }` */
export const errorEnvelopeSchema = z.strictObject({ error: errorBodySchema });

export type ErrorBody = z.infer<typeof errorBodySchema>;
export type ErrorEnvelope = z.infer<typeof errorEnvelopeSchema>;

export function httpStatusForError(code: ErrorCode): number {
  return ERROR_STATUS[code];
}

export function makeErrorEnvelope(input: {
  code: ErrorCode;
  message: string;
  requestId: string;
  details?: Record<string, unknown>;
}): ErrorEnvelope {
  const body: ErrorBody = {
    code: input.code,
    message: input.message,
    requestId: input.requestId,
  };
  if (input.details !== undefined) {
    body.details = input.details;
  }
  return { error: body };
}
