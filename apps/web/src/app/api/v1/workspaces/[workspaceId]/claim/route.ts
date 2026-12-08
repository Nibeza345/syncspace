import { workspaceResponseSchema } from "@syncspace/contracts";
import { claimWorkspace } from "@syncspace/core";
import { apiRoute } from "@/lib/server/api";

export const dynamic = "force-dynamic";

/** `POST /workspaces/{workspaceId}/claim` (`org.workspace.claim`): audited. */
export const POST = apiRoute(
  { rateLimit: "admin", params: ["workspaceId"] },
  async ({ params, service }) => {
    const data = await claimWorkspace(service, params.workspaceId);
    return { body: workspaceResponseSchema.parse({ data }) };
  },
);
