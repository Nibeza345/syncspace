import { removeChannelMember } from "@syncspace/core";
import { apiRoute } from "@/lib/server/api";

export const dynamic = "force-dynamic";

/** `DELETE /conversations/{conversationId}/members/{userId}` (`channel.member.remove`). */
export const DELETE = apiRoute(
  { rateLimit: "write", params: ["conversationId", "userId"] as const },
  async ({ params, service }) => {
    await removeChannelMember(service, params.conversationId, params.userId);
    return { status: 204 };
  },
);
