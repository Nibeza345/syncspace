import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { ChannelBrowser } from "@/features/messaging/channel-browser";
import { loadWorkspaceShell } from "@/lib/server/tenancy-pages";

export const metadata: Metadata = { title: "Channels" };

export default async function ChannelsPage({
  params,
}: {
  params: Promise<{ workspaceId: string }>;
}) {
  const { workspaceId } = await params;
  const { workspace } = await loadWorkspaceShell(workspaceId);
  // Guests cannot browse (PERMISSIONS §4.1): for them the page does not exist.
  if (!workspace.permissions.includes("channel.browse")) notFound();
  return (
    <ChannelBrowser
      workspaceId={workspace.id}
      canCreate={workspace.permissions.includes("channel.create")}
    />
  );
}
