import { auditLogResponseSchema, paginationQuerySchema } from "@syncspace/contracts";
import { listOrganizationAudit } from "@syncspace/core";
import { apiRoute, readQuery } from "@/lib/server/api";

export const dynamic = "force-dynamic";

/** `GET /organizations/{organizationId}/audit-log` (`org.audit.read`): organization-level entries. */
export const GET = apiRoute(
  { rateLimit: "read", params: ["organizationId"] },
  async ({ request, params, service }) => {
    const query = readQuery(request, paginationQuerySchema);
    const page = await listOrganizationAudit(service, params.organizationId, query);
    return {
      body: auditLogResponseSchema.parse({
        data: page.data,
        page: { nextCursor: page.nextCursor },
      }),
    };
  },
);
