import {
  invitationPreviewResponseSchema,
  invitationTokenRequestSchema,
} from "@syncspace/contracts";
import { previewInvitation } from "@syncspace/core";
import { apiRoute } from "@/lib/server/api";
import { readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";

/**
 * `POST /invitations/preview` (`invitation.preview`). The credential comes in
 * the body only, never in the URL; every invalid one is the same 410.
 */
export const POST = apiRoute({ rateLimit: "invite", perIp: true }, async ({ request, service }) => {
  const { token } = await readJson(request, invitationTokenRequestSchema);
  const data = await previewInvitation(service, token);
  return { body: invitationPreviewResponseSchema.parse({ data }) };
});
