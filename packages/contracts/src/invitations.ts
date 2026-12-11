import { z } from "zod";
import { dataEnvelope, pageEnvelope, paginationQuerySchema } from "./envelope.js";
import { workspaceRoleSchema } from "./identity.js";
import { MESSAGING_LIMITS } from "./messaging.js";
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

/**
 * `channelIds` is required, and non-empty, for guests (the channels the
 * guest joins on acceptance) and not accepted for members, who join the
 * default channel.
 */
/** Whether an invitation of this role must name channels (guests) or must not (members). */
const CHANNELS_REQUIRED: Record<"member" | "guest", boolean> = { member: false, guest: true };

export const createInvitationRequestSchema = z
  .strictObject({
    role: z.enum(["member", "guest"], { error: "Invitations grant the member or guest role." }),
    channelIds: z
      .array(z.uuid())
      .max(MESSAGING_LIMITS.invitationChannelsMax, "Choose at most 50 channels.")
      .refine((ids) => new Set(ids).size === ids.length, { message: "List each channel once." })
      .optional(),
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
  })
  .superRefine((value, ctx) => {
    if (CHANNELS_REQUIRED[value.role] && (value.channelIds ?? []).length === 0) {
      ctx.addIssue({
        code: "custom",
        path: ["channelIds"],
        message: "Choose at least one channel for a guest.",
      });
    }
    if (!CHANNELS_REQUIRED[value.role] && value.channelIds !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["channelIds"],
        message: "Members join the default channel; channels are for guest invitations.",
      });
    }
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
  /** Guest channel grants (empty for member invitations). */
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
