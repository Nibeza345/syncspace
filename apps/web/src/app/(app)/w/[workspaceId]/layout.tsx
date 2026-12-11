import type { ReactNode } from "react";
import { type SwitcherOrganization, WorkspaceShell } from "@/features/tenancy/workspace-shell";
import { loadWorkspaceShell } from "@/lib/server/tenancy-pages";

/** Every page under /w/{workspaceId}: the policy decides visibility (404 otherwise). */
export default async function WorkspaceLayout({
  children,
  params,
}: {
  children: ReactNode;
  params: Promise<{ workspaceId: string }>;
}) {
  const { workspaceId } = await params;
  const { current, workspace, organization, tenancy } = await loadWorkspaceShell(workspaceId);

  const names = new Map(tenancy.organizations.map((org) => [org.id, org.name]));
  const grouped = new Map<string, SwitcherOrganization>();
  for (const item of tenancy.workspaces) {
    const group = grouped.get(item.organizationId) ?? {
      id: item.organizationId,
      name: names.get(item.organizationId) ?? "Organization",
      workspaces: [],
    };
    group.workspaces.push({ id: item.id, name: item.name });
    grouped.set(item.organizationId, group);
  }

  return (
    <WorkspaceShell
      user={{ name: current.user.name, email: current.user.email, image: current.user.image }}
      selfId={current.user.id}
      workspace={{
        id: workspace.id,
        name: workspace.name,
        organizationId: workspace.organizationId,
        organizationName: workspace.organizationName,
        permissions: workspace.permissions,
      }}
      organizations={[...grouped.values()]}
      canManageOrganization={organization?.permissions.includes("org.update") ?? false}
    >
      {children}
    </WorkspaceShell>
  );
}
