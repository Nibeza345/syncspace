import { listMembers } from "@syncspace/core";
import type { Metadata } from "next";
import { EmptyState } from "@/components/ui/feedback";
import { AuditLog } from "@/features/tenancy/audit-log";
import { loadWorkspaceShell } from "@/lib/server/tenancy-pages";

export const metadata: Metadata = { title: "Audit log" };

export default async function WorkspaceAuditPage({
  params,
}: {
  params: Promise<{ workspaceId: string }>;
}) {
  const { workspaceId } = await params;
  const { workspace, service, current } = await loadWorkspaceShell(workspaceId);
  const allowed = workspace.permissions.includes("audit.read");
  // Names for the IDs in the log: current members only (the log keeps IDs).
  const names: Record<string, string> = {};
  if (allowed) {
    const { data } = await listMembers(service, workspace.id, { limit: 100 });
    for (const member of data) names[member.user.id] = member.user.name;
  }
  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-1">
        <h1 className="text-xl font-semibold tracking-tight">Audit log</h1>
        <p className="text-base text-ink-muted">
          Role changes, removals and settings, newest first.
        </p>
      </div>
      {allowed ? (
        <AuditLog
          url={`/api/v1/workspaces/${workspace.id}/audit-log`}
          names={names}
          currentUserId={current.user.id}
        />
      ) : (
        <EmptyState
          title="Only owners and admins can read the audit log"
          description="Ask an owner or admin of this workspace."
        />
      )}
    </div>
  );
}
