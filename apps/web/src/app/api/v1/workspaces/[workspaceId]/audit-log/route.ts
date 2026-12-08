import { auditLogQuerySchema, auditLogResponseSchema } from "@syncspace/contracts";
import { listWorkspaceAudit } from "@syncspace/core";
import { apiRoute, readQuery } from "@/lib/server/api";

export const dynamic = "force-dynamic";

/** `GET /workspaces/{workspaceId}/audit-log` (`audit.read`). */
export const GET = apiRoute(
  { rateLimit: "read", params: ["workspaceId"] },
  async ({ request, params, service }) => {
    const query = readQuery(request, auditLogQuerySchema);
    const page = await listWorkspaceAudit(service, params.workspaceId, query);
    return {
      body: auditLogResponseSchema.parse({
        data: page.data,
        page: { nextCursor: page.nextCursor },
      }),
    };
  },
);
