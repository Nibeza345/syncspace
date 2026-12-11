import { markReadRequestSchema, readStateResponseSchema } from "@syncspace/contracts";
import { markRead } from "@syncspace/core";
import { apiRoute } from "@/lib/server/api";
import { readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";

/** `POST /conversations/{conversationId}/read` (`conversation.mark_read`); never moves backwards. */
export const POST = apiRoute(
  { rateLimit: "write", params: ["conversationId"] as const },
  async ({ request, params, service }) => {
    const { sequence } = await readJson(request, markReadRequestSchema);
    const data = await markRead(service, params.conversationId, sequence);
    return { body: readStateResponseSchema.parse({ data }) };
  },
);
