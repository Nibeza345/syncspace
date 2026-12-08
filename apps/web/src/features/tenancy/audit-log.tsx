"use client";

import { type AuditEntry, auditLogResponseSchema } from "@syncspace/contracts";
import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { EmptyState, Skeleton } from "@/components/ui/feedback";
import { callApi, describeError } from "../api-client";
import { FormAlert } from "../form-alert";

const ACTIONS: Record<string, string> = {
  "organization.created": "created the organization",
  "organization.updated": "changed the organization's settings",
  "organization.deleted": "deleted the organization",
  "organization.member.role_changed": "changed an organization role",
  "organization.member.removed": "removed someone from the organization",
  "workspace.created": "created the workspace",
  "workspace.updated": "changed the workspace's settings",
  "workspace.deleted": "deleted the workspace",
  "workspace.claimed": "claimed ownership of the workspace",
  "workspace.member.role_changed": "changed a role",
  "workspace.member.removed": "removed a member",
  "workspace.member.left": "left the workspace",
};

const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

/** People are identified by ID in the audit log; names come from a lookup the page passes in. */
function who(id: string | null, names: Record<string, string>, me: string): string {
  if (id === null) return "System";
  if (id === me) return "You";
  return names[id] ?? `User ${id.slice(-6)}`;
}

function describe(entry: AuditEntry, names: Record<string, string>, me: string): string {
  const actor = who(entry.actorId, names, me);
  const action = ACTIONS[entry.action] ?? entry.action;
  const target =
    entry.targetType === "user" && entry.targetId !== null && entry.targetId !== entry.actorId
      ? ` (${who(entry.targetId, names, me)})`
      : "";
  const change =
    typeof entry.metadata["from"] === "string" && typeof entry.metadata["to"] === "string"
      ? `: ${entry.metadata["from"]} → ${entry.metadata["to"]}`
      : "";
  return `${actor} ${action}${target}${change}`;
}

type State =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; entries: AuditEntry[]; nextCursor: string | null; loadingMore: boolean };

export function AuditLog({
  url,
  names,
  currentUserId,
}: {
  url: string;
  names: Record<string, string>;
  currentUserId: string;
}) {
  const [state, setState] = useState<State>({ status: "loading" });

  const load = useCallback(
    async (cursor?: string) => {
      const result = await callApi(`${url}?limit=50${cursor ? `&cursor=${cursor}` : ""}`);
      if (!result.ok) {
        setState({ status: "error", message: describeError(result.error) });
        return;
      }
      const page = auditLogResponseSchema.parse(result.data);
      setState((previous) => ({
        status: "ready",
        entries:
          cursor !== undefined && previous.status === "ready"
            ? [...previous.entries, ...page.data]
            : page.data,
        nextCursor: page.page.nextCursor,
        loadingMore: false,
      }));
    },
    [url],
  );

  useEffect(() => {
    void load();
  }, [load]);

  if (state.status === "loading") {
    return (
      <div aria-busy="true" className="flex flex-col gap-3">
        <span className="sr-only" role="status">
          Loading the audit log
        </span>
        <Skeleton className="h-10" />
        <Skeleton className="h-10" />
      </div>
    );
  }
  if (state.status === "error") {
    return (
      <div className="flex flex-col items-start gap-3">
        <FormAlert message={state.message} />
        <Button onClick={() => void load()}>Try again</Button>
      </div>
    );
  }
  if (state.entries.length === 0) {
    return (
      <EmptyState
        title="Nothing recorded yet"
        description="Changes to roles, members and settings appear here."
      />
    );
  }
  return (
    <div className="flex flex-col gap-4">
      <ol aria-label="Audit entries" className="divide-y divide-border border-y border-border">
        {state.entries.map((entry) => (
          <li
            key={entry.id}
            className="flex flex-col gap-0.5 py-3 sm:flex-row sm:justify-between sm:gap-4"
          >
            <span>{describe(entry, names, currentUserId)}</span>
            <time dateTime={entry.createdAt} className="shrink-0 text-sm text-ink-muted">
              {dateFormat.format(new Date(entry.createdAt))}
            </time>
          </li>
        ))}
      </ol>
      {state.nextCursor !== null && (
        <div>
          <Button
            loading={state.loadingMore}
            onClick={() => {
              setState({ ...state, loadingMore: true });
              void load(state.nextCursor ?? undefined);
            }}
          >
            Load older entries
          </Button>
        </div>
      )}
    </div>
  );
}
