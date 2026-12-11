/**
 * Domain services, grouped by module (docs/architecture/ARCHITECTURE.md §5.3).
 *
 * M2: tenancy (organizations, workspaces, members, invitations) and its
 * audit entries. M3a: messaging (conversations, members, messages, read
 * state) and post-commit event publishing. Every decision is made by
 * @syncspace/authz; every query lives in @syncspace/db.
 */
export * from "./context.js";
export * from "./errors.js";
export * from "./events.js";
export * from "./tenancy/organizations.js";
export * from "./tenancy/workspaces.js";
export * from "./tenancy/invitations.js";
export { auditEntryView } from "./tenancy/audit.js";
export * from "./messaging/conversations.js";
export * from "./messaging/messages.js";
export { messageView, parseMentions } from "./messaging/views.js";
