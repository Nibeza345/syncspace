import { acceptInvitationResponseSchema, invitationTokenRequestSchema } from "@syncspace/contracts";
import { acceptInvitation } from "@syncspace/core";
import { apiRoute } from "@/lib/server/api";
import { readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";

/** `POST /invitations/accept` (`invitation.accept`): joins the workspace in one transaction. */
export const POST = apiRoute({ rateLimit: "invite", perIp: true }, async ({ request, service }) => {
  const { token } = await readJson(request, invitationTokenRequestSchema);
  const data = await acceptInvitation(service, token);
  return { body: acceptInvitationResponseSchema.parse({ data }) };
});
