import { syncQuerySchema, syncResponseSchema } from "@syncspace/contracts";
import { syncMessages } from "@syncspace/core";
import { apiRoute, readQuery } from "@/lib/server/api";

export const dynamic = "force-dynamic";

/**
 * `GET /conversations/{conversationId}/sync?after=N` (`conversation.read`):
 * every message with `updatedSequence > N`; `409 SYNC_RESET_REQUIRED` when
 * more than 2,000 changes behind.
 */
export const GET = apiRoute(
  { rateLimit: "read", params: ["conversationId"] as const },
  async ({ request, params, service }) => {
    const query = readQuery(request, syncQuerySchema);
    const data = await syncMessages(service, params.conversationId, query);
    return { body: syncResponseSchema.parse(data) };
  },
);
