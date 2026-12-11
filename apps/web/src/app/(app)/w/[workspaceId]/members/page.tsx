import type { Metadata } from "next";
import { MembersPage } from "@/features/tenancy/members";
import { loadWorkspaceShell } from "@/lib/server/tenancy-pages";

export const metadata: Metadata = { title: "Members" };

export default async function WorkspaceMembersPage({
  params,
}: {
  params: Promise<{ workspaceId: string }>;
}) {
  const { workspaceId } = await params;
  const { workspace, current } = await loadWorkspaceShell(workspaceId);
  return (
    <MembersPage
      workspaceId={workspace.id}
      workspaceName={workspace.name}
      currentUserId={current.user.id}
      canLeave={workspace.permissions.includes("workspace.leave")}
      canInvite={workspace.permissions.includes("invitation.create")}
      canListInvitations={workspace.permissions.includes("invitation.list")}
    />
  );
}
