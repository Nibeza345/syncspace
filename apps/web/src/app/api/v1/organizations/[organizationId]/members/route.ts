import { organizationMembersResponseSchema, paginationQuerySchema } from "@syncspace/contracts";
import { listOrganizationMembersPage } from "@syncspace/core";
import { apiRoute, readQuery } from "@/lib/server/api";

export const dynamic = "force-dynamic";

/** `GET /organizations/{organizationId}/members` (`org.member.list`). */
export const GET = apiRoute(
  { rateLimit: "read", params: ["organizationId"] },
  async ({ request, params, service }) => {
    const query = readQuery(request, paginationQuerySchema);
    const page = await listOrganizationMembersPage(service, params.organizationId, query);
    return {
      body: organizationMembersResponseSchema.parse({
        data: page.data,
        page: { nextCursor: page.nextCursor },
      }),
    };
  },
);
