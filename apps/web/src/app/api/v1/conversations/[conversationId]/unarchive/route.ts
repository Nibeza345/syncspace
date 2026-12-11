import { conversationResponseSchema } from "@syncspace/contracts";
import { setChannelArchived } from "@syncspace/core";
import { apiRoute } from "@/lib/server/api";

export const dynamic = "force-dynamic";

/** `POST /conversations/{conversationId}/unarchive` (`channel.archive`); idempotent. */
export const POST = apiRoute(
  { rateLimit: "write", params: ["conversationId"] as const },
  async ({ params, service }) => {
    const data = await setChannelArchived(service, params.conversationId, false);
    return { body: conversationResponseSchema.parse({ data }) };
  },
);
