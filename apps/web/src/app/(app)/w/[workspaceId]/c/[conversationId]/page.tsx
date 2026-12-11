import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { ConversationView } from "@/features/messaging/conversation-view";
import { loadWorkspaceShell } from "@/lib/server/tenancy-pages";

export const metadata: Metadata = { title: "Conversation" };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The conversation view. The page itself reads nothing about the
 * conversation: the client asks the API, which decides what this user may
 * see, and shows the neutral "no longer available" state for anything it
 * refuses (an unknown ID, another workspace's conversation, lost access).
 */
export default async function ConversationPage({
  params,
}: {
  params: Promise<{ workspaceId: string; conversationId: string }>;
}) {
  const { workspaceId, conversationId } = await params;
  if (!UUID.test(conversationId)) notFound();
  const { workspace } = await loadWorkspaceShell(workspaceId);
  return (
    <ConversationView workspaceId={workspace.id} conversationId={conversationId.toLowerCase()} />
  );
}
