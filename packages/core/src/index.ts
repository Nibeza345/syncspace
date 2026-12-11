/**
 * Domain services, grouped by module (docs/architecture/ARCHITECTURE.md §5.3).
 *
 * M2a: tenancy (organizations, workspaces, members) and its audit entries.
 * Every decision is made by @syncspace/authz; every query lives in
 * @syncspace/db.
 */
export * from "./context.js";
export * from "./errors.js";
export * from "./tenancy/organizations.js";
export * from "./tenancy/workspaces.js";
export * from "./tenancy/invitations.js";
export { auditEntryView } from "./tenancy/audit.js";
