import {
  organizationMemberResponseSchema,
  updateOrganizationMemberRequestSchema,
} from "@syncspace/contracts";
import { removeOrganizationMember, updateOrganizationMemberRole } from "@syncspace/core";
import { apiRoute } from "@/lib/server/api";
import { readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";

const params = ["organizationId", "userId"] as const;

/** `PATCH /organizations/{organizationId}/members/{userId}` (`org.member.update`). */
export const PATCH = apiRoute(
  { rateLimit: "admin", params },
  async ({ request, params, service }) => {
    const { role } = await readJson(request, updateOrganizationMemberRequestSchema);
    const data = await updateOrganizationMemberRole(
      service,
      params.organizationId,
      params.userId,
      role,
    );
    return { body: organizationMemberResponseSchema.parse({ data }) };
  },
);

/**
 * `DELETE /organizations/{organizationId}/members/{userId}` (`org.member.remove`):
 * also removes every workspace membership in the organization.
 */
export const DELETE = apiRoute({ rateLimit: "admin", params }, async ({ params, service }) => {
  await removeOrganizationMember(service, params.organizationId, params.userId);
  return { status: 204 };
});
