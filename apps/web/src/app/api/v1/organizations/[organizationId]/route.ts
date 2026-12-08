import { organizationResponseSchema, updateOrganizationRequestSchema } from "@syncspace/contracts";
import { deleteOrganization, getOrganization, updateOrganization } from "@syncspace/core";
import { apiRoute } from "@/lib/server/api";
import { readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";

const params = ["organizationId"] as const;

/** `GET /organizations/{organizationId}` (`org.read`). */
export const GET = apiRoute({ rateLimit: "read", params }, async ({ params, service }) => {
  const data = await getOrganization(service, params.organizationId);
  return { body: organizationResponseSchema.parse({ data }) };
});

/** `PATCH /organizations/{organizationId}` (`org.update`). */
export const PATCH = apiRoute(
  { rateLimit: "admin", params },
  async ({ request, params, service }) => {
    const changes = await readJson(request, updateOrganizationRequestSchema);
    const data = await updateOrganization(service, params.organizationId, changes);
    return { body: organizationResponseSchema.parse({ data }) };
  },
);

/** `DELETE /organizations/{organizationId}` (`org.delete`): soft delete. */
export const DELETE = apiRoute({ rateLimit: "admin", params }, async ({ params, service }) => {
  await deleteOrganization(service, params.organizationId);
  return { status: 204 };
});
