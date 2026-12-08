import { leaveWorkspaceRequestSchema } from "@syncspace/contracts";
import { leaveWorkspace } from "@syncspace/core";
import { apiRoute } from "@/lib/server/api";
import { readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";

/** `POST /workspaces/{workspaceId}/leave` (`workspace.leave`). */
export const POST = apiRoute(
  { rateLimit: "admin", params: ["workspaceId"] },
  async ({ request, params, service }) => {
    // The body is optional; when one is sent it must match the contract.
    if (request.headers.get("content-type") !== null) {
      await readJson(request, leaveWorkspaceRequestSchema);
    }
    await leaveWorkspace(service, params.workspaceId);
    return { status: 204 };
  },
);
