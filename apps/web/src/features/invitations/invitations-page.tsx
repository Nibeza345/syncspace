"use client";

import { type Invitation, invitationsResponseSchema } from "@syncspace/contracts";
import { useCallback, useEffect, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { EmptyState, Skeleton } from "@/components/ui/feedback";
import { useToast } from "@/components/ui/toast";
import { callApi, describeError } from "../api-client";
import { FormAlert } from "../form-alert";
import { ConfirmDialog } from "../tenancy/dialogs";
import { InviteDialog } from "./invite-dialog";
import { PeopleTabs } from "./people-tabs";

const STATUS_LABELS: Record<Invitation["status"], string> = {
  active: "Active",
  expired: "Expired",
  revoked: "Revoked",
  exhausted: "Used up",
};

const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

type State =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; invitations: Invitation[]; nextCursor: string | null; loadingMore: boolean };

/** Invitation links of a workspace: status, uses, expiry, creator; revoke with confirmation. */
export function InvitationsPage({
  workspaceId,
  workspaceName,
  canCreate,
  canRevoke,
}: {
  workspaceId: string;
  workspaceName: string;
  canCreate: boolean;
  canRevoke: boolean;
}) {
  const toast = useToast();
  const [state, setState] = useState<State>({ status: "loading" });
  const [revokeTarget, setRevokeTarget] = useState<Invitation | null>(null);
  const base = `/api/v1/workspaces/${workspaceId}/invitations`;

  const load = useCallback(
    async (cursor?: string) => {
      const result = await callApi(`${base}?limit=50${cursor ? `&cursor=${cursor}` : ""}`);
      if (!result.ok) {
        setState({ status: "error", message: describeError(result.error) });
        return;
      }
      const page = invitationsResponseSchema.parse(result.data);
      setState((previous) => ({
        status: "ready",
        invitations:
          cursor !== undefined && previous.status === "ready"
            ? [...previous.invitations, ...page.data]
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

  async function revoke(invitation: Invitation): Promise<boolean> {
    const result = await callApi(`${base}/${invitation.id}`, { method: "DELETE" });
    if (!result.ok) {
      toast({
        title: "Could not revoke",
        description: describeError(result.error),
        tone: "danger",
      });
      return false;
    }
    toast({ title: "Invitation revoked" });
    await load();
    return true;
  }

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="flex flex-col gap-1">
          <h1 className="text-xl font-semibold tracking-tight">Invitations</h1>
          <p className="text-base text-ink-muted">Links that let people join {workspaceName}.</p>
        </div>
        {canCreate && (
          <InviteDialog
            workspaceId={workspaceId}
            workspaceName={workspaceName}
            onCreated={() => void load()}
            trigger={<Button variant="primary">Invite people</Button>}
          />
        )}
      </div>
      <PeopleTabs workspaceId={workspaceId} showInvitations />

      {state.status === "loading" && (
        <div aria-busy="true" className="flex flex-col gap-3">
          <span className="sr-only" role="status">
            Loading invitations
          </span>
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
      {state.status === "ready" && state.invitations.length === 0 && (
        <EmptyState
          title="No invitations yet"
          description="Create a link and send it to the people you want in this workspace."
        />
      )}
      {state.status === "ready" && state.invitations.length > 0 && (
        <>
          <ul aria-label="Invitations" className="divide-y divide-border border-y border-border">
            {state.invitations.map((invitation) => (
              <li key={invitation.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 py-3">
                <div className="flex min-w-0 flex-1 flex-col">
                  <span className="font-medium">
                    {invitation.useCount} of {invitation.maxUses}{" "}
                    {invitation.maxUses === 1 ? "use" : "uses"}
                  </span>
                  <span className="text-sm text-ink-muted">
                    Created by {invitation.createdByName} ·{" "}
                    {invitation.revokedAt === null ? "expires" : "was valid until"}{" "}
                    <time dateTime={invitation.expiresAt}>
                      {dateFormat.format(new Date(invitation.expiresAt))}
                    </time>
                  </span>
                </div>
                <Badge>{STATUS_LABELS[invitation.status]}</Badge>
                {canRevoke && invitation.revokedAt === null ? (
                  <Button
                    size="sm"
                    onClick={() => setRevokeTarget(invitation)}
                    aria-label={`Revoke the invitation created by ${invitation.createdByName}, ${invitation.useCount} of ${invitation.maxUses} uses`}
                  >
                    Revoke
                  </Button>
                ) : (
                  <span className="w-16" aria-hidden="true" />
                )}
              </li>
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
      {revokeTarget !== null && (
        <ConfirmDialog
          open
          onOpenChange={(open) => {
            if (!open) setRevokeTarget(null);
          }}
          title="Revoke this invitation?"
          description="The link stops working immediately. People who already joined stay in the workspace."
          confirmLabel="Revoke"
          tone="danger"
          onConfirm={() => revoke(revokeTarget)}
        />
      )}
    </div>
  );
}
