import type { Metadata } from "next";
import { EmptyState } from "@/components/ui/feedback";
import { RenameAndDelete } from "@/features/tenancy/settings";
import { loadWorkspaceShell } from "@/lib/server/tenancy-pages";

export const metadata: Metadata = { title: "Workspace settings" };

export default async function WorkspaceSettingsPage({
  params,
}: {
  params: Promise<{ workspaceId: string }>;
}) {
  const { workspaceId } = await params;
  const { workspace } = await loadWorkspaceShell(workspaceId);
  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-xl font-semibold tracking-tight">Workspace settings</h1>
      {workspace.permissions.includes("workspace.update") ? (
        <RenameAndDelete
          kind="workspace"
          url={`/api/v1/workspaces/${workspace.id}`}
          name={workspace.name}
          slug={workspace.slug}
          canDelete={workspace.permissions.includes("workspace.delete")}
        />
      ) : (
        <EmptyState
          title="Only workspace owners can change settings"
          description="Ask an owner of this workspace if something needs to change."
        />
      )}
    </div>
  );
}
