import { leaveChannel } from "@syncspace/core";
import { apiRoute } from "@/lib/server/api";

export const dynamic = "force-dynamic";

/** `POST /conversations/{conversationId}/leave` (`channel.leave`). */
export const POST = apiRoute(
  { rateLimit: "write", params: ["conversationId"] as const },
  async ({ params, service }) => {
    await leaveChannel(service, params.conversationId);
    return { status: 204 };
  },
);
