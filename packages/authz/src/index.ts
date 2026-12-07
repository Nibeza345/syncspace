/**
 * Authorization policy module (ADR 0005, docs/security/PERMISSIONS.md).
 *
 * M1b holds the self-service permissions of PERMISSIONS.md §4.4 that the
 * identity endpoints need. The organization and workspace matrices, their
 * fact loaders and the exhaustive matrix test arrive in M2. The default is
 * deny: a permission this module does not know is never allowed.
 */

/** The authenticated caller. Authentication alone grants nothing. */
export interface Actor {
  userId: string;
}

/** Self-service permissions (PERMISSIONS.md §4.4) implemented so far. */
export const SELF_SERVICE_PERMISSIONS = [
  "account.read",
  "account.update",
  "session.list",
  "session.revoke",
] as const;

export type SelfServicePermission = (typeof SELF_SERVICE_PERMISSIONS)[number];

/** The account or session owner the action targets. */
export interface OwnedResource {
  ownerId: string;
}

export type Decision = { allowed: true } | { allowed: false; reason: DenyReason };

/** `not_owner` maps to `404 NOT_FOUND` (PERMISSIONS.md §1, outcome mapping). */
export type DenyReason = "unknown_permission" | "not_owner";

const ALLOW: Decision = { allowed: true };

/**
 * `can(actor, permission, resource)`. Self-service rule: own account and own
 * sessions only. Pure and synchronous: the facts (who owns the resource) come
 * from the caller's own session, so no lookup is needed.
 */
export function can(actor: Actor, permission: string, resource: OwnedResource): Decision {
  if (!(SELF_SERVICE_PERMISSIONS as readonly string[]).includes(permission)) {
    return { allowed: false, reason: "unknown_permission" };
  }
  return actor.userId === resource.ownerId ? ALLOW : { allowed: false, reason: "not_owner" };
}
