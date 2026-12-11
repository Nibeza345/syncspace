import { conversationResponseSchema, createDmRequestSchema } from "@syncspace/contracts";
import { createDm } from "@syncspace/core";
import { apiRoute } from "@/lib/server/api";
import { readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";

/**
 * `POST /workspaces/{workspaceId}/dms` (`dm.create`): `201` for a new DM or
 * group DM, `200` with the existing one for the same participant set.
 */
export const POST = apiRoute(
  { rateLimit: "write", params: ["workspaceId"] as const },
  async ({ request, params, service }) => {
    const { userIds } = await readJson(request, createDmRequestSchema);
    const result = await createDm(service, params.workspaceId, userIds);
    return {
      status: result.created ? 201 : 200,
      body: conversationResponseSchema.parse({ data: result.conversation }),
    };
  },
);
