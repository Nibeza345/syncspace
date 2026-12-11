/**
 * Drizzle table definitions (docs/database/SCHEMA.md).
 *
 * M1b: identity tables. M2a: tenancy (organizations, workspaces, members)
 * and the audit log. M2b: invitations. M3a: messaging (conversations,
 * members, messages, mentions) and the invitation channel grants.
 */
export * from "./identity.js";
export * from "./tenancy.js";
export * from "./messaging.js";
