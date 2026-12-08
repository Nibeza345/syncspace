/**
 * Drizzle table definitions (docs/database/SCHEMA.md).
 *
 * M1b: identity tables. M2a: tenancy (organizations, workspaces, members)
 * and the audit log.
 */
export * from "./identity.js";
export * from "./tenancy.js";
