/**
 * The `/api/v1` endpoint catalogue (API.md §4). One entry per endpoint, with
 * the permission it checks, its rate-limit class, the resource scope its path
 * names and a valid example body. Tests are generated from it: the
 * cross-tenant suite sends every tenant-scoped endpoint, with a valid body,
 * as a user from another tenant and expects the same 404 as for an unknown
 * ID; `scripts/check-docs.mjs` checks that API.md lists exactly these.
 */

export type HttpMethod = "GET" | "POST" | "PATCH" | "DELETE";
export type RateLimitClass = "read" | "write" | "admin" | "invite" | "message" | "ticket";

/**
 * Which path parameter names the tenant that authorizes the request. A
 * `conversation` path is resolved to its workspace on the server.
 */
export type EndpointScope = "account" | "organization" | "workspace" | "conversation";

export interface EndpointSpec {
  method: HttpMethod;
  /**
   * Path under `/api/v1`, with `{organizationId}`, `{workspaceId}`, `{userId}`,
   * `{invitationId}`, `{conversationId}`, `{messageId}`.
   */
  path: string;
  permission: string;
  rateLimit: RateLimitClass;
  scope: EndpointScope;
  /** A body the contract accepts, for generated tests. */
  exampleBody?: Record<string, unknown>;
  /** Query string for generated tests. */
  exampleQuery?: string;
}

/** A well-formed ID that names nothing, for example bodies. */
const EXAMPLE_ID = "0193a5b2-7c1e-7a10-9f6b-0000000e0001";

export const ENDPOINTS: readonly EndpointSpec[] = [
  // §4.1 Account
  { method: "GET", path: "/me", permission: "account.read", rateLimit: "read", scope: "account" },
  {
    method: "PATCH",
    path: "/me",
    permission: "account.update",
    rateLimit: "write",
    scope: "account",
    exampleBody: { name: "Example Name" },
  },
  // §4.2 Organizations
  {
    method: "POST",
    path: "/organizations",
    permission: "org.create",
    rateLimit: "admin",
    scope: "account",
    exampleBody: { name: "Example", slug: "example-org", workspaceName: "General" },
  },
  {
    method: "GET",
    path: "/organizations/slug-availability",
    permission: "org.create",
    rateLimit: "read",
    scope: "account",
    exampleQuery: "slug=example-org",
  },
  {
    method: "GET",
    path: "/organizations/{organizationId}",
    permission: "org.read",
    rateLimit: "read",
    scope: "organization",
  },
  {
    method: "PATCH",
    path: "/organizations/{organizationId}",
    permission: "org.update",
    rateLimit: "admin",
    scope: "organization",
    exampleBody: { name: "Renamed" },
  },
  {
    method: "DELETE",
    path: "/organizations/{organizationId}",
    permission: "org.delete",
    rateLimit: "admin",
    scope: "organization",
  },
  {
    method: "GET",
    path: "/organizations/{organizationId}/members",
    permission: "org.member.list",
    rateLimit: "read",
    scope: "organization",
  },
  {
    method: "PATCH",
    path: "/organizations/{organizationId}/members/{userId}",
    permission: "org.member.update",
    rateLimit: "admin",
    scope: "organization",
    exampleBody: { role: "owner" },
  },
  {
    method: "DELETE",
    path: "/organizations/{organizationId}/members/{userId}",
    permission: "org.member.remove",
    rateLimit: "admin",
    scope: "organization",
  },
  {
    method: "GET",
    path: "/organizations/{organizationId}/workspaces",
    permission: "org.workspace.list",
    rateLimit: "read",
    scope: "organization",
  },
  {
    method: "POST",
    path: "/organizations/{organizationId}/workspaces",
    permission: "org.workspace.create",
    rateLimit: "admin",
    scope: "organization",
    exampleBody: { name: "Design", slug: "design" },
  },
  {
    method: "GET",
    path: "/organizations/{organizationId}/audit-log",
    permission: "org.audit.read",
    rateLimit: "read",
    scope: "organization",
  },
  // §4.3 Workspaces and members
  {
    method: "GET",
    path: "/workspaces/{workspaceId}",
    permission: "workspace.read",
    rateLimit: "read",
    scope: "workspace",
  },
  {
    method: "PATCH",
    path: "/workspaces/{workspaceId}",
    permission: "workspace.update",
    rateLimit: "admin",
    scope: "workspace",
    exampleBody: { name: "Renamed" },
  },
  {
    method: "DELETE",
    path: "/workspaces/{workspaceId}",
    permission: "workspace.delete",
    rateLimit: "admin",
    scope: "workspace",
  },
  {
    method: "POST",
    path: "/workspaces/{workspaceId}/claim",
    permission: "org.workspace.claim",
    rateLimit: "admin",
    scope: "workspace",
  },
  {
    method: "GET",
    path: "/workspaces/{workspaceId}/members",
    permission: "member.list",
    rateLimit: "read",
    scope: "workspace",
  },
  {
    method: "PATCH",
    path: "/workspaces/{workspaceId}/members/{userId}",
    permission: "member.role.update",
    rateLimit: "admin",
    scope: "workspace",
    exampleBody: { role: "admin" },
  },
  {
    method: "DELETE",
    path: "/workspaces/{workspaceId}/members/{userId}",
    permission: "member.remove",
    rateLimit: "admin",
    scope: "workspace",
  },
  {
    method: "POST",
    path: "/workspaces/{workspaceId}/leave",
    permission: "workspace.leave",
    rateLimit: "admin",
    scope: "workspace",
    exampleBody: {},
  },
  {
    method: "GET",
    path: "/workspaces/{workspaceId}/audit-log",
    permission: "audit.read",
    rateLimit: "read",
    scope: "workspace",
  },
  // §4.4 Invitations
  {
    method: "POST",
    path: "/workspaces/{workspaceId}/invitations",
    permission: "invitation.create",
    rateLimit: "admin",
    scope: "workspace",
    exampleBody: { role: "member" },
  },
  {
    method: "GET",
    path: "/workspaces/{workspaceId}/invitations",
    permission: "invitation.list",
    rateLimit: "read",
    scope: "workspace",
  },
  {
    method: "DELETE",
    path: "/workspaces/{workspaceId}/invitations/{invitationId}",
    permission: "invitation.revoke",
    rateLimit: "admin",
    scope: "workspace",
  },
  {
    method: "POST",
    path: "/invitations/preview",
    permission: "invitation.preview",
    rateLimit: "invite",
    scope: "account",
    exampleBody: { token: "fake-invitation-credential" },
  },
  {
    method: "POST",
    path: "/invitations/accept",
    permission: "invitation.accept",
    rateLimit: "invite",
    scope: "account",
    exampleBody: { token: "fake-invitation-credential" },
  },
  // §4.5 Conversations
  {
    method: "GET",
    path: "/workspaces/{workspaceId}/conversations",
    permission: "workspace.read",
    rateLimit: "read",
    scope: "workspace",
  },
  {
    method: "GET",
    path: "/workspaces/{workspaceId}/channels",
    permission: "channel.browse",
    rateLimit: "read",
    scope: "workspace",
  },
  {
    method: "POST",
    path: "/workspaces/{workspaceId}/channels",
    permission: "channel.create",
    rateLimit: "write",
    scope: "workspace",
    exampleBody: { name: "example-channel", visibility: "public" },
  },
  {
    method: "POST",
    path: "/workspaces/{workspaceId}/dms",
    permission: "dm.create",
    rateLimit: "write",
    scope: "workspace",
    exampleBody: { userIds: [EXAMPLE_ID] },
  },
  {
    method: "GET",
    path: "/conversations/{conversationId}",
    permission: "conversation.read",
    rateLimit: "read",
    scope: "conversation",
  },
  {
    method: "PATCH",
    path: "/conversations/{conversationId}",
    permission: "channel.update",
    rateLimit: "write",
    scope: "conversation",
    exampleBody: { topic: "Example topic" },
  },
  {
    method: "POST",
    path: "/conversations/{conversationId}/archive",
    permission: "channel.archive",
    rateLimit: "write",
    scope: "conversation",
  },
  {
    method: "POST",
    path: "/conversations/{conversationId}/unarchive",
    permission: "channel.archive",
    rateLimit: "write",
    scope: "conversation",
  },
  {
    method: "DELETE",
    path: "/conversations/{conversationId}",
    permission: "channel.delete",
    rateLimit: "admin",
    scope: "conversation",
  },
  {
    method: "POST",
    path: "/conversations/{conversationId}/join",
    permission: "channel.join",
    rateLimit: "write",
    scope: "conversation",
  },
  {
    method: "POST",
    path: "/conversations/{conversationId}/leave",
    permission: "channel.leave",
    rateLimit: "write",
    scope: "conversation",
  },
  {
    method: "GET",
    path: "/conversations/{conversationId}/members",
    permission: "conversation.read",
    rateLimit: "read",
    scope: "conversation",
  },
  {
    method: "POST",
    path: "/conversations/{conversationId}/members",
    permission: "channel.member.add",
    rateLimit: "write",
    scope: "conversation",
    exampleBody: { userIds: [EXAMPLE_ID] },
  },
  {
    method: "DELETE",
    path: "/conversations/{conversationId}/members/{userId}",
    permission: "channel.member.remove",
    rateLimit: "write",
    scope: "conversation",
  },
  // §4.6 Messages
  {
    method: "GET",
    path: "/conversations/{conversationId}/messages",
    permission: "conversation.read",
    rateLimit: "read",
    scope: "conversation",
  },
  {
    method: "GET",
    path: "/conversations/{conversationId}/sync",
    permission: "conversation.read",
    rateLimit: "read",
    scope: "conversation",
    exampleQuery: "after=0",
  },
  {
    method: "POST",
    path: "/conversations/{conversationId}/messages",
    permission: "message.send",
    rateLimit: "message",
    scope: "conversation",
    exampleBody: { clientMessageId: EXAMPLE_ID, body: "Example message" },
  },
  {
    method: "PATCH",
    path: "/conversations/{conversationId}/messages/{messageId}",
    permission: "message.edit",
    rateLimit: "message",
    scope: "conversation",
    exampleBody: { body: "Edited example" },
  },
  {
    method: "DELETE",
    path: "/conversations/{conversationId}/messages/{messageId}",
    permission: "message.delete.own",
    rateLimit: "message",
    scope: "conversation",
  },
  {
    method: "POST",
    path: "/conversations/{conversationId}/read",
    permission: "conversation.mark_read",
    rateLimit: "write",
    scope: "conversation",
    exampleBody: { sequence: 0 },
  },
  // §4.9 Realtime tickets
  {
    method: "POST",
    path: "/realtime/tickets",
    permission: "realtime.connect",
    rateLimit: "ticket",
    scope: "account",
    exampleBody: { audience: "gateway" },
  },
];
