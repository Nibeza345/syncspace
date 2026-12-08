import type { Metadata } from "next";
import NextLink from "next/link";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/feedback";
import { loadWorkspaceShell } from "@/lib/server/tenancy-pages";

export const metadata: Metadata = { title: "Workspace" };

export default async function WorkspaceOverviewPage({
  params,
}: {
  params: Promise<{ workspaceId: string }>;
}) {
  const { workspaceId } = await params;
  const { workspace } = await loadWorkspaceShell(workspaceId);
  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-1">
        <p className="text-sm text-ink-muted">{workspace.organizationName}</p>
        <h1 className="text-xl font-semibold tracking-tight">{workspace.name}</h1>
      </div>
      <div className="grid gap-4 lg:grid-cols-2">
        <EmptyState
          headingLevel={2}
          title="No channels yet"
          description="Conversations for your team will live here once messaging arrives."
        />
        <EmptyState
          headingLevel={2}
          title="No documents yet"
          description="Documents your team writes together will be listed here."
        />
      </div>
      <EmptyState
        headingLevel={2}
        title="See who is here"
        description="Review the people in this workspace and their roles."
        action={
          <Button asChild variant="secondary">
            <NextLink href={`/w/${workspace.id}/members`}>View members</NextLink>
          </Button>
        }
      />
    </div>
  );
}
