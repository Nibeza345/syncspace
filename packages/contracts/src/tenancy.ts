import { z } from "zod";
import { dataEnvelope, pageEnvelope, paginationQuerySchema } from "./envelope.js";
import {
  accountUserSchema,
  NAME_MAX_LENGTH,
  organizationRoleSchema,
  organizationSchema,
  userSchema,
  workspaceRoleSchema,
  workspaceSchema,
} from "./identity.js";

/**
 * Tenancy contracts: organizations, workspaces, members and the audit log
 * (API.md §2, §4.1–§4.3). Permission names are the vocabulary of
 * PERMISSIONS.md; `@syncspace/authz` implements them.
 */

/** PERMISSIONS.md §3. */
export const ORGANIZATION_PERMISSIONS = [
  "org.read",
  "org.update",
  "org.delete",
  "org.member.list",
  "org.member.update",
  "org.member.remove",
  "org.workspace.list",
  "org.workspace.create",
  "org.workspace.claim",
  "org.audit.read",
] as const;

/**
 * PERMISSIONS.md §4.1, and the §4.2 permissions decided against the
 * workspace (no conversation yet): creating channels and DMs, browsing
 * public channels, subscribing to the workspace topic.
 */
export const WORKSPACE_PERMISSIONS = [
  "workspace.read",
  "workspace.update",
  "workspace.delete",
  "workspace.leave",
  "member.list",
  "member.role.update",
  "member.remove",
  "invitation.create",
  "invitation.list",
  "invitation.revoke",
  "audit.read",
  "presence.read",
  "channel.create",
  "channel.browse",
  "dm.create",
  "realtime.subscribe.workspace",
] as const;

export type OrganizationPermission = (typeof ORGANIZATION_PERMISSIONS)[number];
export type WorkspacePermission = (typeof WORKSPACE_PERMISSIONS)[number];

export const organizationPermissionSchema = z.enum(ORGANIZATION_PERMISSIONS);
export const workspacePermissionSchema = z.enum(WORKSPACE_PERMISSIONS);

/** Slugs that would collide with routes or read as official (SCHEMA §4.5). */
export const RESERVED_SLUGS = [
  "api",
  "w",
  "settings",
  "admin",
  "auth",
  "sign-in",
  "sign-up",
] as const;

export const SLUG_PATTERN = /^[a-z0-9](-?[a-z0-9])*$/;

export const slugSchema = z
  .string()
  .trim()
  .min(3, "Use at least 3 characters.")
  .max(40, "Use at most 40 characters.")
  .regex(SLUG_PATTERN, "Use lowercase letters, digits and single hyphens between them.")
  .refine((slug) => !(RESERVED_SLUGS as readonly string[]).includes(slug), {
    message: "This address is reserved. Choose another.",
  });

export const tenantNameSchema = z
  .string()
  .trim()
  .min(1, "Enter a name.")
  .max(NAME_MAX_LENGTH, `Use at most ${NAME_MAX_LENGTH} characters.`);

const atLeastOne = (value: Record<string, unknown>) =>
  Object.values(value).some((field) => field !== undefined);

// ---- requests ---------------------------------------------------------------

/** `POST /organizations`: the organization and its first workspace. */
export const createOrganizationRequestSchema = z.strictObject({
  name: tenantNameSchema,
  slug: slugSchema,
  workspaceName: tenantNameSchema,
});

export const updateOrganizationRequestSchema = z
  .strictObject({ name: tenantNameSchema.optional(), slug: slugSchema.optional() })
  .refine(atLeastOne, { message: "Change at least one field." });

export const createWorkspaceRequestSchema = z.strictObject({
  name: tenantNameSchema,
  slug: slugSchema,
});

export const updateWorkspaceRequestSchema = z
  .strictObject({ name: tenantNameSchema.optional(), slug: slugSchema.optional() })
  .refine(atLeastOne, { message: "Change at least one field." });

export const updateOrganizationMemberRequestSchema = z.strictObject({
  role: organizationRoleSchema,
});

export const updateWorkspaceMemberRequestSchema = z.strictObject({
  role: workspaceRoleSchema,
});

/** `transferDocumentsTo` takes effect from M4, when documents exist. */
export const leaveWorkspaceRequestSchema = z.strictObject({
  transferDocumentsTo: z.uuid().optional(),
});

export const slugAvailabilityQuerySchema = z.strictObject({ slug: z.string().max(100) });

export const workspaceMembersQuerySchema = paginationQuerySchema.extend({
  role: workspaceRoleSchema.optional(),
  query: z.string().trim().min(1).max(80).optional(),
});

export const auditLogQuerySchema = paginationQuerySchema.extend({
  action: z.string().min(1).max(100).optional(),
  actorId: z.uuid().optional(),
});

// ---- resources --------------------------------------------------------------

/** An organization with the caller's role and what the caller may do there. */
export const organizationDetailSchema = organizationSchema.extend({
  permissions: z.array(organizationPermissionSchema),
});

/** A workspace with the caller's role and what the caller may do there. */
export const workspaceDetailSchema = workspaceSchema.extend({
  organizationName: z.string(),
  permissions: z.array(workspacePermissionSchema),
});

/** In an organization's workspace list, `role` is null where the caller has not joined. */
export const organizationWorkspaceSchema = workspaceSchema.extend({
  role: workspaceRoleSchema.nullable(),
});

/** What the caller may do to this member; computed by the policy module. */
export const memberActionsSchema = z.strictObject({
  /** Roles the caller may set for this member (empty: none). */
  roles: z.array(workspaceRoleSchema),
  remove: z.boolean(),
});

export const workspaceMemberSchema = z.object({
  /** `email` is returned to owners and admins only. */
  user: userSchema.extend({ email: z.string().optional() }),
  role: workspaceRoleSchema,
  joinedAt: z.iso.datetime(),
  actions: memberActionsSchema,
});

export const organizationMemberSchema = z.object({
  user: accountUserSchema,
  role: organizationRoleSchema,
  createdAt: z.iso.datetime(),
  actions: z.strictObject({ roles: z.array(organizationRoleSchema), remove: z.boolean() }),
});

export const auditEntrySchema = z.object({
  id: z.uuid(),
  actorId: z.uuid().nullable(),
  /** The actor's current name from `users` (null for system actions). */
  actorName: z.string().nullable(),
  action: z.string(),
  targetType: z.string(),
  targetId: z.uuid().nullable(),
  /** The target's current name when the target is a user, else null. */
  targetName: z.string().nullable(),
  metadata: z.record(z.string(), z.unknown()),
  createdAt: z.iso.datetime(),
});

// ---- responses --------------------------------------------------------------

export const createOrganizationResponseSchema = dataEnvelope(
  z.object({ organization: organizationDetailSchema, workspace: workspaceDetailSchema }),
);
export const organizationResponseSchema = dataEnvelope(organizationDetailSchema);
export const workspaceResponseSchema = dataEnvelope(workspaceDetailSchema);
export const organizationWorkspacesResponseSchema = dataEnvelope(
  z.array(organizationWorkspaceSchema),
);
export const workspaceMembersResponseSchema = pageEnvelope(workspaceMemberSchema);
export const workspaceMemberResponseSchema = dataEnvelope(workspaceMemberSchema);
export const organizationMembersResponseSchema = pageEnvelope(organizationMemberSchema);
export const organizationMemberResponseSchema = dataEnvelope(organizationMemberSchema);
export const auditLogResponseSchema = pageEnvelope(auditEntrySchema);
export const slugAvailabilityResponseSchema = dataEnvelope(
  z.object({ slug: z.string(), available: z.boolean(), reason: z.string().optional() }),
);

export type CreateOrganizationRequest = z.infer<typeof createOrganizationRequestSchema>;
export type UpdateOrganizationRequest = z.infer<typeof updateOrganizationRequestSchema>;
export type CreateWorkspaceRequest = z.infer<typeof createWorkspaceRequestSchema>;
export type UpdateWorkspaceRequest = z.infer<typeof updateWorkspaceRequestSchema>;
export type OrganizationRole = z.infer<typeof organizationRoleSchema>;
export type WorkspaceRole = z.infer<typeof workspaceRoleSchema>;
export type OrganizationDetail = z.infer<typeof organizationDetailSchema>;
export type WorkspaceDetail = z.infer<typeof workspaceDetailSchema>;
export type OrganizationWorkspace = z.infer<typeof organizationWorkspaceSchema>;
export type WorkspaceMember = z.infer<typeof workspaceMemberSchema>;
export type OrganizationMember = z.infer<typeof organizationMemberSchema>;
export type AuditEntry = z.infer<typeof auditEntrySchema>;
export type MemberActions = z.infer<typeof memberActionsSchema>;
