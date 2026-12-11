import type { Metadata } from "next";
import { EmptyState } from "@/components/ui/feedback";
import { InvitationsPage } from "@/features/invitations/invitations-page";
import { loadWorkspaceShell } from "@/lib/server/tenancy-pages";

export const metadata: Metadata = { title: "Invitations" };

export default async function WorkspaceInvitationsPage({
  params,
}: {
  params: Promise<{ workspaceId: string }>;
}) {
  const { workspaceId } = await params;
  const { workspace } = await loadWorkspaceShell(workspaceId);
  if (!workspace.permissions.includes("invitation.list")) {
    return (
      <div className="flex flex-col gap-6">
        <h1 className="text-xl font-semibold tracking-tight">Invitations</h1>
        <EmptyState
          title="Only owners and admins manage invitations"
          description="Ask an owner or admin of this workspace to invite someone."
        />
      </div>
    );
  }
  return (
    <InvitationsPage
      workspaceId={workspace.id}
      workspaceName={workspace.name}
      canCreate={workspace.permissions.includes("invitation.create")}
      canRevoke={workspace.permissions.includes("invitation.revoke")}
    />
  );
}
