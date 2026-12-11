import { z } from "zod";
import { dataEnvelope, pageEnvelope, paginationQuerySchema } from "./envelope.js";
import { workspaceRoleSchema } from "./identity.js";
import { workspaceDetailSchema } from "./tenancy.js";

/**
 * Invitation contracts (API.md §4.4). The credential is 32 random bytes,
 * base64url (43 characters); clients send it in a request body only.
 */

export const INVITATION_LIMITS = {
  expiresInHoursMin: 1,
  expiresInHoursMax: 720,
  expiresInHoursDefault: 168,
  maxUsesMin: 1,
  maxUsesMax: 100,
  maxUsesDefault: 1,
} as const;

/** Guest invitations need channels, which arrive in M3. */
export const GUEST_INVITATIONS_UNAVAILABLE =
  "Guest invitations arrive with channels. Invite as a member for now.";

const ROLE_REJECTIONS: Record<string, string> = { guest: GUEST_INVITATIONS_UNAVAILABLE };

export const createInvitationRequestSchema = z.strictObject({
  // Only "member" is accepted; the message explains why for "guest".
  role: z.literal("member", {
    error: (issue) => ROLE_REJECTIONS[String(issue.input)] ?? "Invitations grant the member role.",
  }),
  expiresInHours: z
    .number()
    .int()
    .min(INVITATION_LIMITS.expiresInHoursMin, "At least 1 hour.")
    .max(INVITATION_LIMITS.expiresInHoursMax, "At most 30 days (720 hours).")
    .default(INVITATION_LIMITS.expiresInHoursDefault),
  maxUses: z
    .number()
    .int()
    .min(INVITATION_LIMITS.maxUsesMin, "At least 1 use.")
    .max(INVITATION_LIMITS.maxUsesMax, "At most 100 uses.")
    .default(INVITATION_LIMITS.maxUsesDefault),
});

/**
 * Preview and accept. Any string is accepted here: a credential of the wrong
 * shape is answered with the same 410 as an unknown one, never a 422 that
 * would distinguish it.
 */
export const invitationTokenRequestSchema = z.strictObject({
  token: z.string().min(1).max(512),
});

export const invitationStatusSchema = z.enum(["active", "expired", "revoked", "exhausted"]);

export const invitationListQuerySchema = paginationQuerySchema.extend({
  status: invitationStatusSchema.optional(),
});

export const invitationSchema = z.object({
  id: z.uuid(),
  role: workspaceRoleSchema,
  /** Guest channel grants; always empty until M3. */
  channelIds: z.array(z.uuid()),
  status: invitationStatusSchema,
  expiresAt: z.iso.datetime(),
  maxUses: z.number().int(),
  useCount: z.number().int(),
  revokedAt: z.iso.datetime().nullable(),
  createdBy: z.uuid(),
  createdByName: z.string(),
  createdAt: z.iso.datetime(),
});

export const createInvitationResponseSchema = dataEnvelope(
  z.object({
    invitation: invitationSchema,
    /** `<APP_ORIGIN>/invite#<credential>`: returned here and never again. */
    url: z.url(),
  }),
);

export const invitationsResponseSchema = pageEnvelope(invitationSchema);

export const invitationPreviewResponseSchema = dataEnvelope(
  z.object({
    workspace: z.object({ id: z.uuid(), name: z.string() }),
    organization: z.object({ name: z.string() }),
    role: workspaceRoleSchema,
    alreadyMember: z.boolean(),
  }),
);

export const acceptInvitationResponseSchema = dataEnvelope(workspaceDetailSchema);

export type CreateInvitationRequest = z.infer<typeof createInvitationRequestSchema>;
export type Invitation = z.infer<typeof invitationSchema>;
export type InvitationStatus = z.infer<typeof invitationStatusSchema>;
export type InvitationPreview = z.infer<typeof invitationPreviewResponseSchema>["data"];
