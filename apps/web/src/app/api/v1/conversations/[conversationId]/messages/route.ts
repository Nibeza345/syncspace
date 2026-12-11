import {
  messageHistoryQuerySchema,
  messageResponseSchema,
  messagesResponseSchema,
  sendMessageRequestSchema,
} from "@syncspace/contracts";
import { listMessages, sendMessage } from "@syncspace/core";
import { apiRoute, readQuery } from "@/lib/server/api";
import { readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";

const params = ["conversationId"] as const;

/** `GET /conversations/{conversationId}/messages` (`conversation.read`): keyset by sequence. */
export const GET = apiRoute({ rateLimit: "read", params }, async ({ request, params, service }) => {
  const query = readQuery(request, messageHistoryQuerySchema);
  const result = await listMessages(service, params.conversationId, query);
  return {
    body: messagesResponseSchema.parse({
      data: result.data,
      page: { hasMore: result.hasMore },
      lastSequence: result.lastSequence,
    }),
  };
});

/**
 * `POST /conversations/{conversationId}/messages` (`message.send`): `201`
 * for a new message, `200` with the original for a repeated `clientMessageId`.
 */
export const POST = apiRoute(
  { rateLimit: "message", params },
  async ({ request, params, service }) => {
    const input = await readJson(request, sendMessageRequestSchema);
    const result = await sendMessage(service, params.conversationId, input);
    return {
      status: result.created ? 201 : 200,
      body: messageResponseSchema.parse({ data: result.message }),
    };
  },
);
