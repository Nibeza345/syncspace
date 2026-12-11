import { conversationsResponseSchema } from "@syncspace/contracts";
import { listMyConversations } from "@syncspace/core";
import { apiRoute } from "@/lib/server/api";

export const dynamic = "force-dynamic";

/**
 * `GET /workspaces/{workspaceId}/conversations` (`workspace.read`): every
 * conversation the caller belongs to, with exact unread and mention counts.
 */
export const GET = apiRoute(
  { rateLimit: "read", params: ["workspaceId"] as const },
  async ({ params, service }) => {
    const data = await listMyConversations(service, params.workspaceId);
    return { body: conversationsResponseSchema.parse({ data }) };
  },
);
