import { workspaceMembersQuerySchema, workspaceMembersResponseSchema } from "@syncspace/contracts";
import { listMembers } from "@syncspace/core";
import { apiRoute, readQuery } from "@/lib/server/api";

export const dynamic = "force-dynamic";

/** `GET /workspaces/{workspaceId}/members` (`member.list`). */
export const GET = apiRoute(
  { rateLimit: "read", params: ["workspaceId"] },
  async ({ request, params, service }) => {
    const query = readQuery(request, workspaceMembersQuerySchema);
    const page = await listMembers(service, params.workspaceId, query);
    return {
      body: workspaceMembersResponseSchema.parse({
        data: page.data,
        page: { nextCursor: page.nextCursor },
      }),
    };
  },
);
