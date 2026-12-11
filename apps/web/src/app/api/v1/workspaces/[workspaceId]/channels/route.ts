import {
  channelsQuerySchema,
  channelsResponseSchema,
  conversationResponseSchema,
  createChannelRequestSchema,
} from "@syncspace/contracts";
import { browseChannels, createChannel } from "@syncspace/core";
import { apiRoute, readQuery } from "@/lib/server/api";
import { readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";

const params = ["workspaceId"] as const;

/** `GET /workspaces/{workspaceId}/channels` (`channel.browse`): public channels. */
export const GET = apiRoute({ rateLimit: "read", params }, async ({ request, params, service }) => {
  const query = readQuery(request, channelsQuerySchema);
  const page = await browseChannels(service, params.workspaceId, query);
  return {
    body: channelsResponseSchema.parse({ data: page.data, page: { nextCursor: page.nextCursor } }),
  };
});

/** `POST /workspaces/{workspaceId}/channels` (`channel.create`). */
export const POST = apiRoute(
  { rateLimit: "write", params },
  async ({ request, params, service }) => {
    const input = await readJson(request, createChannelRequestSchema);
    const data = await createChannel(service, params.workspaceId, input);
    return { status: 201, body: conversationResponseSchema.parse({ data }) };
  },
);
