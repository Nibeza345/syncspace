import type { DenyReason } from "@syncspace/authz";
import type { ErrorCode } from "@syncspace/contracts";

/**
 * A refusal the caller can act on, with an API error code (API.md §1.3).
 * Route handlers turn it into the error envelope; anything else is a 500.
 */
export class DomainError extends Error {
  readonly code: ErrorCode;
  readonly details: Record<string, unknown> | undefined;

  constructor(code: ErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "DomainError";
    this.code = code;
    this.details = details;
  }
}

export const notFound = () => new DomainError("NOT_FOUND", "Not found.");

/** Maps a policy denial to the outcome of PERMISSIONS.md §1. */
export function denial(
  reason: DenyReason,
  scope: "workspace" | "organization" | "conversation",
): DomainError {
  switch (reason) {
    case "not_found":
      return notFound();
    case "forbidden":
      return new DomainError("FORBIDDEN", "This action is not allowed.");
    case "last_owner":
      return new DomainError(
        "LAST_OWNER",
        scope === "workspace"
          ? "A workspace needs at least one owner. Make someone else an owner first."
          : "An organization needs at least one owner. Make someone else an owner first.",
      );
    case "last_member":
      return new DomainError(
        "LAST_MEMBER",
        "You are the last member of this private channel. Archive or delete it instead.",
      );
    case "default_channel":
      return new DomainError(
        "DEFAULT_CHANNEL",
        "The default channel cannot be archived, deleted, made private or left.",
      );
    case "conversation_archived":
      return new DomainError(
        "CONVERSATION_ARCHIVED",
        "This conversation is archived. Unarchive it to make changes.",
      );
    case "unknown_permission":
      // A programming error, never a user's fault.
      throw new Error("unknown permission");
  }
}

/** True when PostgreSQL rejected a write on a unique index (SQLSTATE 23505). */
export function isUniqueViolation(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current !== null && typeof current === "object"; depth += 1) {
    if ((current as { code?: unknown }).code === "23505") return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/** True when PostgreSQL rejected a write on a foreign key (SQLSTATE 23503). */
export function isForeignKeyViolation(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current !== null && typeof current === "object"; depth += 1) {
    if ((current as { code?: unknown }).code === "23503") return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}
