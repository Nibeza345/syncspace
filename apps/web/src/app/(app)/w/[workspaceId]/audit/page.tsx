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
  const { workspace, current } = await loadWorkspaceShell(workspaceId);
  const allowed = workspace.permissions.includes("audit.read");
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
