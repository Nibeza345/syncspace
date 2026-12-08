import {
  updateWorkspaceMemberRequestSchema,
  workspaceMemberResponseSchema,
} from "@syncspace/contracts";
import { removeMember, updateMemberRole } from "@syncspace/core";
import { apiRoute } from "@/lib/server/api";
import { readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";

const params = ["workspaceId", "userId"] as const;

/** `PATCH /workspaces/{workspaceId}/members/{userId}` (`member.role.update`, PERMISSIONS §5). */
export const PATCH = apiRoute(
  { rateLimit: "admin", params },
  async ({ request, params, service }) => {
    const { role } = await readJson(request, updateWorkspaceMemberRequestSchema);
    const data = await updateMemberRole(service, params.workspaceId, params.userId, role);
    return { body: workspaceMemberResponseSchema.parse({ data }) };
  },
);

/** `DELETE /workspaces/{workspaceId}/members/{userId}` (`member.remove`). */
export const DELETE = apiRoute({ rateLimit: "admin", params }, async ({ params, service }) => {
  await removeMember(service, params.workspaceId, params.userId);
  return { status: 204 };
});
