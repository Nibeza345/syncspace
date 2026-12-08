import { updateWorkspaceRequestSchema, workspaceResponseSchema } from "@syncspace/contracts";
import { deleteWorkspace, getWorkspace, updateWorkspace } from "@syncspace/core";
import { apiRoute } from "@/lib/server/api";
import { readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";

const params = ["workspaceId"] as const;

/** `GET /workspaces/{workspaceId}` (`workspace.read`). */
export const GET = apiRoute({ rateLimit: "read", params }, async ({ params, service }) => {
  const data = await getWorkspace(service, params.workspaceId);
  return { body: workspaceResponseSchema.parse({ data }) };
});

/** `PATCH /workspaces/{workspaceId}` (`workspace.update`). */
export const PATCH = apiRoute(
  { rateLimit: "admin", params },
  async ({ request, params, service }) => {
    const changes = await readJson(request, updateWorkspaceRequestSchema);
    const data = await updateWorkspace(service, params.workspaceId, changes);
    return { body: workspaceResponseSchema.parse({ data }) };
  },
);

/** `DELETE /workspaces/{workspaceId}` (`workspace.delete`): soft delete. */
export const DELETE = apiRoute({ rateLimit: "admin", params }, async ({ params, service }) => {
  await deleteWorkspace(service, params.workspaceId);
  return { status: 204 };
});
