import {
  createInvitationRequestSchema,
  createInvitationResponseSchema,
  invitationListQuerySchema,
  invitationsResponseSchema,
} from "@syncspace/contracts";
import { createInvitation, listInvitations } from "@syncspace/core";
import { apiRoute, readQuery } from "@/lib/server/api";
import { readJson } from "@/lib/server/http";
import { getServerResources } from "@/lib/server/resources";

export const dynamic = "force-dynamic";

const params = ["workspaceId"] as const;

/**
 * `POST /workspaces/{workspaceId}/invitations` (`invitation.create`). The
 * response is the only place the link (with its credential) ever appears.
 */
export const POST = apiRoute(
  { rateLimit: "admin", params },
  async ({ request, params, service }) => {
    const input = await readJson(request, createInvitationRequestSchema);
    const data = await createInvitation(
      service,
      params.workspaceId,
      input,
      getServerResources().env.APP_ORIGIN,
    );
    return { status: 201, body: createInvitationResponseSchema.parse({ data }) };
  },
);

/** `GET /workspaces/{workspaceId}/invitations` (`invitation.list`). */
export const GET = apiRoute({ rateLimit: "read", params }, async ({ request, params, service }) => {
  const query = readQuery(request, invitationListQuerySchema);
  const page = await listInvitations(service, params.workspaceId, query);
  return {
    body: invitationsResponseSchema.parse({
      data: page.data,
      page: { nextCursor: page.nextCursor },
    }),
  };
});
