import { editMessageRequestSchema, messageResponseSchema } from "@syncspace/contracts";
import { deleteMessage, editMessage } from "@syncspace/core";
import { apiRoute } from "@/lib/server/api";
import { readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";

const params = ["conversationId", "messageId"] as const;

/** `PATCH /conversations/{conversationId}/messages/{messageId}` (`message.edit`). */
export const PATCH = apiRoute(
  { rateLimit: "message", params },
  async ({ request, params, service }) => {
    const { body } = await readJson(request, editMessageRequestSchema);
    const data = await editMessage(service, params.conversationId, params.messageId, body);
    return { body: messageResponseSchema.parse({ data }) };
  },
);

/**
 * `DELETE /conversations/{conversationId}/messages/{messageId}`
 * (`message.delete.own` or `message.delete.any`): `200` with the tombstone.
 */
export const DELETE = apiRoute({ rateLimit: "message", params }, async ({ params, service }) => {
  const data = await deleteMessage(service, params.conversationId, params.messageId);
  return { body: messageResponseSchema.parse({ data }) };
});
