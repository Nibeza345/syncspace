import { conversationSummaryResponseSchema } from "@syncspace/contracts";
import { joinChannel } from "@syncspace/core";
import { apiRoute } from "@/lib/server/api";

export const dynamic = "force-dynamic";

/** `POST /conversations/{conversationId}/join` (`channel.join`). */
export const POST = apiRoute(
  { rateLimit: "write", params: ["conversationId"] as const },
  async ({ params, service }) => {
    const data = await joinChannel(service, params.conversationId);
    return { body: conversationSummaryResponseSchema.parse({ data }) };
  },
);
