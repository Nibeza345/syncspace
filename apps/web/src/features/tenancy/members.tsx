"use client";

import { type WorkspaceMember, workspaceMembersResponseSchema } from "@syncspace/contracts";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { Avatar } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { EmptyState, Skeleton } from "@/components/ui/feedback";
import { useToast } from "@/components/ui/toast";
import { callApi, describeError } from "../api-client";
import { FormAlert } from "../form-alert";
import { InviteDialog } from "../invitations/invite-dialog";
import { PeopleTabs } from "../invitations/people-tabs";
import { ChooseRoleDialog, ConfirmDialog, ROLE_LABELS } from "./dialogs";

type State =
  | { status: "loading" }
  | { status: "error"; message: string }
  | {
      status: "ready";
      members: WorkspaceMember[];
      nextCursor: string | null;
      loadingMore: boolean;
    };

function MemberRow({
  member,
  isMe,
  onChangeRole,
  onRemove,
}: {
  member: WorkspaceMember;
  isMe: boolean;
  onChangeRole: (member: WorkspaceMember) => void;
  onRemove: (member: WorkspaceMember) => void;
}) {
  const hasActions = member.actions.roles.length > 0 || member.actions.remove;
  return (
    <li className="flex items-center gap-3 py-3">
      <Avatar name={member.user.name} src={member.user.image} decorative />
      <div className="flex min-w-0 flex-1 flex-col">
        <span className="truncate font-medium">
          {member.user.name}
          {isMe && <span className="font-normal text-ink-muted"> (you)</span>}
        </span>
        {member.user.email !== undefined && (
          <span className="truncate text-sm text-ink-muted">{member.user.email}</span>
        )}
      </div>
      <Badge>{ROLE_LABELS[member.role] ?? member.role}</Badge>
      {hasActions ? (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon" aria-label={`Actions for ${member.user.name}`}>
              <svg viewBox="0 0 16 16" className="size-4" fill="currentColor" aria-hidden="true">
                <circle cx="3.5" cy="8" r="1.25" />
                <circle cx="8" cy="8" r="1.25" />
                <circle cx="12.5" cy="8" r="1.25" />
              </svg>
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent>
            {member.actions.roles.length > 0 && (
              <DropdownMenuItem onSelect={() => onChangeRole(member)}>
                Change role…
              </DropdownMenuItem>
            )}
            {member.actions.remove && (
              <DropdownMenuItem tone="danger" onSelect={() => onRemove(member)}>
                Remove from workspace…
              </DropdownMenuItem>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : (
        // Keeps the columns aligned when there is nothing to offer.
        <span className="size-7 shrink-0" aria-hidden="true" />
      )}
    </li>
  );
}

/**
 * The member list. Controls appear only where the policy (`actions`) allows
 * them; the server checks every change again.
 */
export function MembersPage({
  workspaceId,
  workspaceName,
  currentUserId,
  canLeave,
  canInvite,
  canListInvitations,
}: {
  workspaceId: string;
  workspaceName: string;
  currentUserId: string;
  canLeave: boolean;
  canInvite: boolean;
  canListInvitations: boolean;
}) {
  const router = useRouter();
  const toast = useToast();
  const [state, setState] = useState<State>({ status: "loading" });
  const [roleTarget, setRoleTarget] = useState<WorkspaceMember | null>(null);
  const [removeTarget, setRemoveTarget] = useState<WorkspaceMember | null>(null);
  const [leaving, setLeaving] = useState(false);
  const base = `/api/v1/workspaces/${workspaceId}`;

  const load = useCallback(
    async (cursor?: string) => {
      const result = await callApi(`${base}/members?limit=50${cursor ? `&cursor=${cursor}` : ""}`);
      if (!result.ok) {
        setState({ status: "error", message: describeError(result.error) });
        return;
      }
      const page = workspaceMembersResponseSchema.parse(result.data);
      setState((previous) => ({
        status: "ready",
        members:
          cursor !== undefined && previous.status === "ready"
            ? [...previous.members, ...page.data]
            : page.data,
        nextCursor: page.page.nextCursor,
        loadingMore: false,
      }));
    },
    [base],
  );

  useEffect(() => {
    void load();
  }, [load]);

  async function changeRole(member: WorkspaceMember, role: string): Promise<boolean> {
    const result = await callApi(`${base}/members/${member.user.id}`, {
      method: "PATCH",
      body: { role },
    });
    if (!result.ok) {
      toast({
        title: "Could not change the role",
        description: describeError(result.error),
        tone: "danger",
      });
      return false;
    }
    toast({ title: `${member.user.name} is now ${ROLE_LABELS[role]?.toLowerCase() ?? role}` });
    await load();
    router.refresh();
    return true;
  }

  async function remove(member: WorkspaceMember): Promise<boolean> {
    const result = await callApi(`${base}/members/${member.user.id}`, { method: "DELETE" });
    if (!result.ok) {
      toast({
        title: "Could not remove",
        description: describeError(result.error),
        tone: "danger",
      });
      return false;
    }
    toast({ title: `${member.user.name} was removed` });
    await load();
    return true;
  }

  async function leave(): Promise<boolean> {
    const result = await callApi(`${base}/leave`, { method: "POST" });
    if (!result.ok) {
      toast({ title: "Could not leave", description: describeError(result.error), tone: "danger" });
      return false;
    }
    router.replace("/home");
    router.refresh();
    return true;
  }

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="flex flex-col gap-1">
          <h1 className="text-xl font-semibold tracking-tight">Members</h1>
          <p className="text-base text-ink-muted">People in {workspaceName}.</p>
        </div>
        <div className="flex flex-wrap gap-2">
          {canLeave && <Button onClick={() => setLeaving(true)}>Leave workspace</Button>}
          {canInvite && (
            <InviteDialog
              workspaceId={workspaceId}
              workspaceName={workspaceName}
              trigger={<Button variant="primary">Invite people</Button>}
            />
          )}
        </div>
      </div>
      <PeopleTabs workspaceId={workspaceId} showInvitations={canListInvitations} />

      {state.status === "loading" && (
        <div aria-busy="true" className="flex flex-col gap-3">
          <span className="sr-only" role="status">
            Loading members
          </span>
          <Skeleton className="h-12" />
          <Skeleton className="h-12" />
          <Skeleton className="h-12" />
        </div>
      )}
      {state.status === "error" && (
        <div className="flex flex-col items-start gap-3">
          <FormAlert message={state.message} />
          <Button onClick={() => void load()}>Try again</Button>
        </div>
      )}
      {state.status === "ready" && state.members.length === 0 && (
        <EmptyState title="No members to show" description="Invite people with a link." />
      )}
      {state.status === "ready" && state.members.length > 0 && (
        <>
          <ul aria-label="Members" className="divide-y divide-border border-y border-border">
            {state.members.map((member) => (
              <MemberRow
                key={member.user.id}
                member={member}
                isMe={member.user.id === currentUserId}
                onChangeRole={setRoleTarget}
                onRemove={setRemoveTarget}
              />
            ))}
          </ul>
          {state.nextCursor !== null && (
            <div>
              <Button
                loading={state.loadingMore}
                onClick={() => {
                  setState({ ...state, loadingMore: true });
                  void load(state.nextCursor ?? undefined);
                }}
              >
                Load more
              </Button>
            </div>
          )}
        </>
      )}

      {roleTarget !== null && (
        <ChooseRoleDialog
          open
          onOpenChange={(open) => {
            if (!open) setRoleTarget(null);
          }}
          personName={roleTarget.user.name}
          currentRole={roleTarget.role}
          roles={roleTarget.actions.roles}
          onConfirm={(role) => changeRole(roleTarget, role)}
        />
      )}
      {removeTarget !== null && (
        <ConfirmDialog
          open
          onOpenChange={(open) => {
            if (!open) setRemoveTarget(null);
          }}
          title={`Remove ${removeTarget.user.name}?`}
          description="They lose access to this workspace immediately."
          confirmLabel="Remove"
          tone="danger"
          onConfirm={() => remove(removeTarget)}
        />
      )}
      <ConfirmDialog
        open={leaving}
        onOpenChange={setLeaving}
        title={`Leave ${workspaceName}?`}
        description="You lose access until someone invites you again."
        confirmLabel="Leave workspace"
        tone="danger"
        onConfirm={leave}
      />
    </div>
  );
}
