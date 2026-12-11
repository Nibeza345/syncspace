"use client";

import {
  channelsResponseSchema,
  conversationSummaryResponseSchema,
  type PublicChannel,
} from "@syncspace/contracts";
import NextLink from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { EmptyState, Skeleton } from "@/components/ui/feedback";
import { FormField, Input } from "@/components/ui/form";
import { callApi, describeError } from "../api-client";
import { FormAlert } from "../form-alert";
import { CreateChannelDialog, explainChannelError } from "./dialogs";
import { conversationPath } from "./names";
import { useMessagingStore } from "./provider";

type State =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; channels: PublicChannel[]; nextCursor: string | null; loadingMore: boolean };

/** Every public channel of the workspace, with search, join and open. */
export function ChannelBrowser({
  workspaceId,
  canCreate,
}: {
  workspaceId: string;
  canCreate: boolean;
}) {
  const router = useRouter();
  const store = useMessagingStore();
  const [query, setQuery] = useState("");
  const [state, setState] = useState<State>({ status: "loading" });
  const [joining, setJoining] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | undefined>(undefined);

  const load = useCallback(
    async (term: string, cursor?: string) => {
      const params = new URLSearchParams({ limit: "50" });
      if (term !== "") params.set("query", term);
      if (cursor !== undefined) params.set("cursor", cursor);
      const result = await callApi(`/api/v1/workspaces/${workspaceId}/channels?${params}`);
      if (!result.ok) {
        setState({ status: "error", message: describeError(result.error) });
        return;
      }
      const page = channelsResponseSchema.safeParse(result.data);
      if (!page.success) {
        setState({ status: "error", message: "Could not read the channel list." });
        return;
      }
      setState((previous) => ({
        status: "ready",
        channels:
          cursor !== undefined && previous.status === "ready"
            ? [...previous.channels, ...page.data.data]
            : page.data.data,
        nextCursor: page.data.page.nextCursor,
        loadingMore: false,
      }));
    },
    [workspaceId],
  );

  useEffect(() => {
    // Typing waits a moment; the first load does not.
    const term = query.trim().toLowerCase();
    const timer = window.setTimeout(() => void load(term), term === "" ? 0 : 250);
    return () => window.clearTimeout(timer);
  }, [load, query]);

  async function join(channel: PublicChannel) {
    setJoining(channel.conversation.id);
    setFailure(undefined);
    const result = await callApi(`/api/v1/conversations/${channel.conversation.id}/join`, {
      method: "POST",
    });
    setJoining(null);
    if (!result.ok && result.error.code !== "ALREADY_MEMBER") {
      setFailure(explainChannelError(result.error));
      return;
    }
    if (result.ok) {
      const summary = conversationSummaryResponseSchema.safeParse(result.data);
      if (summary.success) store?.noteJoined(summary.data.data);
    }
    router.push(conversationPath(workspaceId, channel.conversation.id));
  }

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="flex flex-col gap-1">
          <h1 className="text-xl font-semibold tracking-tight">Channels</h1>
          <p className="text-base text-ink-muted">
            Public channels in this workspace. Private channels appear in your sidebar once someone
            adds you.
          </p>
        </div>
        {canCreate && (
          <CreateChannelDialog
            workspaceId={workspaceId}
            trigger={<Button variant="primary">Create channel</Button>}
          />
        )}
      </div>
      <FormField label="Search channels" className="max-w-sm">
        {(control) => (
          <Input
            {...control}
            type="search"
            autoComplete="off"
            placeholder="Name starts with…"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        )}
      </FormField>
      <FormAlert message={failure} />
      {state.status === "loading" && (
        <div className="flex flex-col gap-2" role="status">
          <span className="sr-only">Loading channels</span>
          <Skeleton className="h-14" />
          <Skeleton className="h-14" />
          <Skeleton className="h-14" />
        </div>
      )}
      {state.status === "error" && (
        <EmptyState
          title="Could not load channels"
          description={state.message}
          action={
            <Button
              onClick={() => {
                setState({ status: "loading" });
                void load(query.trim().toLowerCase());
              }}
            >
              Try again
            </Button>
          }
        />
      )}
      {state.status === "ready" && state.channels.length === 0 && (
        <EmptyState
          title={query.trim() === "" ? "No public channels yet" : "No channel matches"}
          description={
            query.trim() === ""
              ? "Create one to give a subject its own place."
              : "Check the spelling, or search for the start of the name."
          }
        />
      )}
      {state.status === "ready" && state.channels.length > 0 && (
        <>
          <ul aria-label="Public channels" className="flex flex-col divide-y divide-border">
            {state.channels.map((channel) => {
              const { conversation } = channel;
              const archived = conversation.archivedAt !== null;
              return (
                <li key={conversation.id} className="flex items-center gap-3 py-3">
                  <div className="flex min-w-0 flex-1 flex-col">
                    <span className="flex items-center gap-2">
                      <span className="truncate font-medium">#{conversation.name}</span>
                      {channel.isMember && <Badge>Joined</Badge>}
                      {archived && <Badge tone="warning">Archived</Badge>}
                    </span>
                    <span className="truncate text-sm text-ink-muted">
                      {channel.memberCount === 1 ? "1 member" : `${channel.memberCount} members`}
                      {conversation.topic !== null && conversation.topic !== ""
                        ? ` · ${conversation.topic}`
                        : ""}
                    </span>
                  </div>
                  {channel.isMember || archived ? (
                    <Button asChild>
                      <NextLink
                        href={conversationPath(workspaceId, conversation.id)}
                        prefetch={false}
                        aria-label={`Open #${conversation.name}`}
                      >
                        Open
                      </NextLink>
                    </Button>
                  ) : (
                    <Button
                      variant="primary"
                      loading={joining === conversation.id}
                      onClick={() => void join(channel)}
                      aria-label={`Join #${conversation.name}`}
                    >
                      Join
                    </Button>
                  )}
                </li>
              );
            })}
          </ul>
          {state.nextCursor !== null && (
            <div>
              <Button
                loading={state.loadingMore}
                onClick={() => {
                  const cursor = state.nextCursor;
                  if (cursor === null) return;
                  setState({ ...state, loadingMore: true });
                  void load(query.trim().toLowerCase(), cursor);
                }}
              >
                Load more
              </Button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
