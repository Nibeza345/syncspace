import { revokeInvitation } from "@syncspace/core";
import { apiRoute } from "@/lib/server/api";

export const dynamic = "force-dynamic";

/** `DELETE /workspaces/{workspaceId}/invitations/{invitationId}` (`invitation.revoke`): idempotent. */
export const DELETE = apiRoute(
  { rateLimit: "admin", params: ["workspaceId", "invitationId"] },
  async ({ params, service }) => {
    await revokeInvitation(service, params.workspaceId, params.invitationId);
    return { status: 204 };
  },
);
