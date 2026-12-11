import {
  conversationDetailResponseSchema,
  conversationResponseSchema,
  updateChannelRequestSchema,
} from "@syncspace/contracts";
import { deleteChannel, getConversation, updateChannel } from "@syncspace/core";
import { apiRoute } from "@/lib/server/api";
import { readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";

const params = ["conversationId"] as const;

/** `GET /conversations/{conversationId}` (`conversation.read`). */
export const GET = apiRoute({ rateLimit: "read", params }, async ({ params, service }) => {
  const data = await getConversation(service, params.conversationId);
  return { body: conversationDetailResponseSchema.parse({ data }) };
});

/** `PATCH /conversations/{conversationId}` (`channel.update`). */
export const PATCH = apiRoute(
  { rateLimit: "write", params },
  async ({ request, params, service }) => {
    const changes = await readJson(request, updateChannelRequestSchema);
    const data = await updateChannel(service, params.conversationId, changes);
    return { body: conversationResponseSchema.parse({ data }) };
  },
);

/** `DELETE /conversations/{conversationId}` (`channel.delete`): soft delete. */
export const DELETE = apiRoute({ rateLimit: "admin", params }, async ({ params, service }) => {
  await deleteChannel(service, params.conversationId);
  return { status: 204 };
});
