/**
 * The `/api/v1` endpoint catalogue (API.md §4). One entry per endpoint, with
 * the permission it checks, its rate-limit class, the resource scope its path
 * names and a valid example body. Tests are generated from it: the
 * cross-tenant suite sends every tenant-scoped endpoint, with a valid body,
 * as a user from another tenant and expects the same 404 as for an unknown
 * ID; `scripts/check-docs.mjs` checks that API.md lists exactly these.
 */

export type HttpMethod = "GET" | "POST" | "PATCH" | "DELETE";
export type RateLimitClass = "read" | "write" | "admin" | "invite";

/** Which path parameter names the tenant that authorizes the request. */
export type EndpointScope = "account" | "organization" | "workspace";

export interface EndpointSpec {
  method: HttpMethod;
  /** Path under `/api/v1`, with `{organizationId}`, `{workspaceId}`, `{userId}`, `{invitationId}`. */
  path: string;
  permission: string;
  rateLimit: RateLimitClass;
  scope: EndpointScope;
  /** A body the contract accepts, for generated tests. */
  exampleBody?: Record<string, unknown>;
  /** Query string for generated tests. */
  exampleQuery?: string;
}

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
];
