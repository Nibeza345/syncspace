import {
  createWorkspaceRequestSchema,
  organizationWorkspacesResponseSchema,
  workspaceResponseSchema,
} from "@syncspace/contracts";
import { createWorkspaceIn, listOrganizationWorkspacesFor } from "@syncspace/core";
import { apiRoute } from "@/lib/server/api";
import { readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";

const params = ["organizationId"] as const;

/** `GET /organizations/{organizationId}/workspaces` (`org.workspace.list`). */
export const GET = apiRoute({ rateLimit: "read", params }, async ({ params, service }) => {
  const data = await listOrganizationWorkspacesFor(service, params.organizationId);
  return { body: organizationWorkspacesResponseSchema.parse({ data }) };
});

/** `POST /organizations/{organizationId}/workspaces` (`org.workspace.create`). */
export const POST = apiRoute(
  { rateLimit: "admin", params },
  async ({ request, params, service }) => {
    const input = await readJson(request, createWorkspaceRequestSchema);
    const data = await createWorkspaceIn(service, params.organizationId, input);
    return { status: 201, body: workspaceResponseSchema.parse({ data }) };
  },
);
