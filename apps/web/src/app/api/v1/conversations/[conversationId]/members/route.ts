import {
  addConversationMembersRequestSchema,
  addConversationMembersResponseSchema,
  conversationMembersQuerySchema,
  conversationMembersResponseSchema,
} from "@syncspace/contracts";
import { addChannelMembers, listConversationMembers } from "@syncspace/core";
import { apiRoute, readQuery } from "@/lib/server/api";
import { readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";

const params = ["conversationId"] as const;

/** `GET /conversations/{conversationId}/members` (`conversation.read`). */
export const GET = apiRoute({ rateLimit: "read", params }, async ({ request, params, service }) => {
  const query = readQuery(request, conversationMembersQuerySchema);
  const page = await listConversationMembers(service, params.conversationId, query);
  return {
    body: conversationMembersResponseSchema.parse({
      data: page.data,
      page: { nextCursor: page.nextCursor },
    }),
  };
});

/** `POST /conversations/{conversationId}/members` (`channel.member.add`). */
export const POST = apiRoute(
  { rateLimit: "write", params },
  async ({ request, params, service }) => {
    const { userIds } = await readJson(request, addConversationMembersRequestSchema);
    const data = await addChannelMembers(service, params.conversationId, userIds);
    return { body: addConversationMembersResponseSchema.parse({ data }) };
  },
);
