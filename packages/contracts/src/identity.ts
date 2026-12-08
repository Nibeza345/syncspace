import { z } from "zod";
import { dataEnvelope } from "./envelope.js";

/**
 * Identity contracts: the bodies SyncSpace accepts in front of Better Auth
 * (`/api/auth`, API.md §3) and the account endpoints (`/api/v1/me`, §4.1).
 */

export const PASSWORD_MIN_LENGTH = 10;
export const PASSWORD_MAX_LENGTH = 128;
export const NAME_MAX_LENGTH = 80;
export const EMAIL_MAX_LENGTH = 254;

export const displayNameSchema = z
  .string()
  .trim()
  .min(1, "Enter your name.")
  .max(NAME_MAX_LENGTH, `Use at most ${NAME_MAX_LENGTH} characters.`);

export const emailSchema = z
  .string()
  .trim()
  .max(EMAIL_MAX_LENGTH, `Use at most ${EMAIL_MAX_LENGTH} characters.`)
  .pipe(z.email("Enter a valid email address."));

/** New passwords: 10 to 128 characters, no composition rules (NIST SP 800-63B). */
export const newPasswordSchema = z
  .string()
  .min(PASSWORD_MIN_LENGTH, `Use at least ${PASSWORD_MIN_LENGTH} characters.`)
  .max(PASSWORD_MAX_LENGTH, `Use at most ${PASSWORD_MAX_LENGTH} characters.`);

/** Existing passwords are checked, not judged: only an upper bound applies. */
const existingPasswordSchema = z
  .string()
  .min(1, "Enter your password.")
  .max(PASSWORD_MAX_LENGTH, `Use at most ${PASSWORD_MAX_LENGTH} characters.`);

export const signUpRequestSchema = z.strictObject({
  name: displayNameSchema,
  email: emailSchema,
  password: newPasswordSchema,
});

export const signInRequestSchema = z.strictObject({
  email: emailSchema,
  password: existingPasswordSchema,
});

/**
 * Changing the password always signs out every other session (FR-004), so
 * `revokeOtherSessions` may only be `true`; it is forced on the server.
 */
export const changePasswordRequestSchema = z.strictObject({
  currentPassword: existingPasswordSchema,
  newPassword: newPasswordSchema,
  revokeOtherSessions: z.literal(true).optional(),
});

/**
 * `POST /api/auth/revoke-session`. Sessions are identified to clients by ID
 * only; the server looks up the session credential itself after checking
 * that the caller owns the session.
 */
export const revokeSessionRequestSchema = z.strictObject({
  sessionId: z.uuid(),
});

export const userSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  image: z.string().nullable(),
});

export const accountUserSchema = userSchema.extend({ email: z.string() });

export const organizationRoleSchema = z.enum(["owner", "member"]);
export const workspaceRoleSchema = z.enum(["owner", "admin", "member", "guest"]);

export const organizationSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  slug: z.string(),
  role: organizationRoleSchema,
  createdAt: z.iso.datetime(),
});

export const workspaceSchema = z.object({
  id: z.uuid(),
  organizationId: z.uuid(),
  name: z.string(),
  slug: z.string(),
  role: workspaceRoleSchema,
  createdAt: z.iso.datetime(),
});

/** `GET /api/v1/me` */
export const meResponseSchema = dataEnvelope(
  z.object({
    user: accountUserSchema,
    organizations: z.array(organizationSchema),
    workspaces: z.array(workspaceSchema),
  }),
);

/** `PATCH /api/v1/me` */
export const updateMeRequestSchema = z.strictObject({ name: displayNameSchema });
export const updateMeResponseSchema = dataEnvelope(userSchema);

/**
 * One item of `GET /api/auth/list-sessions`, as the account page uses it.
 * No session credential: the front door removes every `token` property.
 */
export const authSessionSchema = z.object({
  id: z.string(),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
  expiresAt: z.coerce.date(),
  ipAddress: z.string().nullable().optional(),
  userAgent: z.string().nullable().optional(),
});

/** `GET /api/auth/get-session` */
export const authSessionResponseSchema = z
  .object({
    session: authSessionSchema,
    user: accountUserSchema.extend({ emailVerified: z.boolean() }),
  })
  .nullable();

export type SignUpRequest = z.infer<typeof signUpRequestSchema>;
export type SignInRequest = z.infer<typeof signInRequestSchema>;
export type ChangePasswordRequest = z.infer<typeof changePasswordRequestSchema>;
export type User = z.infer<typeof userSchema>;
export type AccountUser = z.infer<typeof accountUserSchema>;
export type MeResponse = z.infer<typeof meResponseSchema>;
export type UpdateMeRequest = z.infer<typeof updateMeRequestSchema>;
export type AuthSession = z.infer<typeof authSessionSchema>;
