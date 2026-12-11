import { listMyConversations } from "@syncspace/core";
import type { Metadata } from "next";
import { cookies } from "next/headers";
import NextLink from "next/link";
import { redirect } from "next/navigation";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/feedback";
import {
  conversationPath,
  LAST_CONVERSATION_COOKIE,
  parseLastConversations,
} from "@/features/messaging/names";
import { loadWorkspaceShell } from "@/lib/server/tenancy-pages";

export const metadata: Metadata = { title: "Workspace" };

/**
 * Landing in a workspace opens the conversation the reader was in last, or
 * else the default channel. The remembered ID is only a hint: it is used
 * when it names a conversation the caller is a member of right now.
 */
export default async function WorkspaceLandingPage({
  params,
}: {
  params: Promise<{ workspaceId: string }>;
}) {
  const { workspaceId } = await params;
  const { workspace, service } = await loadWorkspaceShell(workspaceId);
  const conversations = await listMyConversations(service, workspace.id);

  const remembered = parseLastConversations(
    (await cookies()).get(LAST_CONVERSATION_COOKIE)?.value,
  ).find(([id]) => id === workspace.id)?.[1];
  const target =
    conversations.find((summary) => summary.conversation.id === remembered) ??
    conversations.find((summary) => summary.conversation.isDefault) ??
    conversations.find((summary) => summary.conversation.kind === "channel") ??
    conversations[0];
  if (target !== undefined) redirect(conversationPath(workspace.id, target.conversation.id));

  const canBrowse = workspace.permissions.includes("channel.browse");
  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-1">
        <p className="text-sm text-ink-muted">{workspace.organizationName}</p>
        <h1 className="text-xl font-semibold tracking-tight">{workspace.name}</h1>
      </div>
      <EmptyState
        headingLevel={2}
        title="You are not in any conversation yet"
        description={
          canBrowse
            ? "Join a channel to start reading and writing."
            : "Someone in this workspace needs to add you to a channel or send you a message."
        }
        {...(canBrowse
          ? {
              action: (
                <Button asChild variant="secondary">
                  <NextLink href={`/w/${workspace.id}/channels`} prefetch={false}>
                    Browse channels
                  </NextLink>
                </Button>
              ),
            }
          : {})}
      />
    </div>
  );
}
