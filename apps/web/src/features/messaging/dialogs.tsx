"use client";

import {
  type Conversation,
  conversationResponseSchema,
  MESSAGING_LIMITS,
  type User,
  workspaceMembersResponseSchema,
} from "@syncspace/contracts";
import { useRouter } from "next/navigation";
import { type FormEvent, type ReactElement, useEffect, useId, useState } from "react";
import { Avatar } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogActions,
  DialogClose,
  DialogContent,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/feedback";
import { FormField, Input } from "@/components/ui/form";
import { callApi, describeError } from "../api-client";
import { FormAlert } from "../form-alert";
import { useApiForm } from "../form-state";
import { conversationPath } from "./names";
import { useMessagingStore } from "./provider";

/**
 * What a refusal about a channel means, in plain words. The server decides;
 * this only explains its answer.
 */
export function explainChannelError(error: { code: string; message: string }): string {
  switch (error.code) {
    case "LAST_MEMBER":
      return "A private channel must keep at least one member. Add someone else first, or delete the channel.";
    case "DEFAULT_CHANNEL":
      return "This is the workspace's default channel. Everyone belongs to it, so it cannot be left, archived, deleted, made private or have members removed.";
    case "NAME_TAKEN":
      return "A channel with this name already exists. Choose another name.";
    case "CONVERSATION_ARCHIVED":
      return "This channel is archived. Unarchive it to make changes.";
    case "LIMIT_REACHED":
      return "This workspace has reached its limit. Remove something before adding more.";
    case "FORBIDDEN":
      return "You do not have permission to do that here.";
    case "NOT_FOUND":
      return "This is no longer available. It may have been deleted, or your access changed.";
    case "RATE_LIMITED":
      return "Too many attempts. Wait a minute and try again.";
    default:
      return error.message === "" ? "Something went wrong. Try again." : error.message;
  }
}

/**
 * Finds workspace members by name and collects a selection. Typing filters
 * on the server (name prefix); every result is a checkbox, so the whole
 * picker works from the keyboard.
 */
export function PeoplePicker({
  workspaceId,
  label,
  selected,
  onChange,
  max,
  excludeIds = [],
  autoFocus = false,
}: {
  workspaceId: string;
  label: string;
  selected: readonly User[];
  onChange: (next: User[]) => void;
  max: number;
  excludeIds?: readonly string[];
  autoFocus?: boolean;
}) {
  const [query, setQuery] = useState("");
  const [state, setState] = useState<
    | { status: "loading" }
    | { status: "error"; message: string }
    | { status: "ready"; people: User[] }
  >({ status: "loading" });
  const statusId = useId();

  useEffect(() => {
    let current = true;
    const timer = window.setTimeout(
      async () => {
        const term = query.trim();
        const result = await callApi(
          `/api/v1/workspaces/${workspaceId}/members?limit=20${
            term === "" ? "" : `&query=${encodeURIComponent(term)}`
          }`,
        );
        if (!current) return;
        if (!result.ok) {
          setState({ status: "error", message: describeError(result.error) });
          return;
        }
        const page = workspaceMembersResponseSchema.safeParse(result.data);
        setState(
          page.success
            ? { status: "ready", people: page.data.data.map((member) => member.user) }
            : { status: "error", message: "Could not read the member list." },
        );
      },
      query === "" ? 0 : 200,
    );
    return () => {
      current = false;
      window.clearTimeout(timer);
    };
  }, [query, workspaceId]);

  const selectedIds = new Set(selected.map((person) => person.id));
  const excluded = new Set(excludeIds);
  const full = selected.length >= max;
  const results =
    state.status === "ready" ? state.people.filter((person) => !excluded.has(person.id)) : [];

  return (
    <div className="flex flex-col gap-2">
      <FormField label={label} hint={`Up to ${max}. ${selected.length} selected.`}>
        {(control) => (
          <Input
            {...control}
            type="search"
            autoComplete="off"
            autoFocus={autoFocus}
            placeholder="Search by name"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        )}
      </FormField>
      {selected.length > 0 && (
        <ul aria-label="Selected people" className="flex flex-wrap gap-1.5">
          {selected.map((person) => (
            <li key={person.id}>
              <Button
                size="sm"
                onClick={() => onChange(selected.filter((item) => item.id !== person.id))}
                aria-label={`Remove ${person.name}`}
              >
                {person.name}
                <svg viewBox="0 0 16 16" className="size-3" fill="none" aria-hidden="true">
                  <path d="m4 4 8 8M12 4l-8 8" stroke="currentColor" strokeWidth="1.5" />
                </svg>
              </Button>
            </li>
          ))}
        </ul>
      )}
      <div
        className="max-h-48 min-h-16 overflow-y-auto rounded-md border border-border p-2"
        role="group"
        aria-label="People"
        aria-describedby={statusId}
      >
        {state.status === "loading" && <Spinner label="Loading people" />}
        {state.status === "error" && <p className="text-sm text-danger">{state.message}</p>}
        {state.status === "ready" && results.length === 0 && (
          <p className="text-sm text-ink-muted">No one matches.</p>
        )}
        {state.status === "ready" && results.length > 0 && (
          <ul className="flex flex-col gap-2">
            {results.map((person) => {
              const checked = selectedIds.has(person.id);
              return (
                <li key={person.id} className="flex items-center gap-2">
                  <Avatar name={person.name} src={person.image} size="sm" decorative />
                  <Checkbox
                    label={person.name}
                    checked={checked}
                    disabled={!checked && full}
                    onCheckedChange={(next) =>
                      onChange(
                        next === true
                          ? [...selected, person]
                          : selected.filter((item) => item.id !== person.id),
                      )
                    }
                  />
                </li>
              );
            })}
          </ul>
        )}
      </div>
      <p id={statusId} role="status" className="sr-only">
        {state.status === "ready" ? `${results.length} people listed.` : ""}
      </p>
    </div>
  );
}

/** Creates a public or private channel and opens it. */
export function CreateChannelDialog({
  trigger,
  workspaceId,
}: {
  trigger: ReactElement;
  workspaceId: string;
}) {
  const router = useRouter();
  const store = useMessagingStore();
  const { ready, pending, errors, formRef, run, setErrors } = useApiForm();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [topic, setTopic] = useState("");
  const [visibility, setVisibility] = useState<"public" | "private">("public");
  const groupName = useId();

  function reset() {
    setName("");
    setTopic("");
    setVisibility("public");
    setErrors({ fields: {} });
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    const result = await run(
      () =>
        callApi(`/api/v1/workspaces/${workspaceId}/channels`, {
          method: "POST",
          body: {
            name: name.trim().toLowerCase(),
            visibility,
            ...(topic.trim() === "" ? {} : { topic: topic.trim() }),
          },
        }),
      (fields, code) =>
        code === "NAME_TAKEN"
          ? { fields: { name: "A channel with this name already exists." } }
          : code === "LIMIT_REACHED" || code === "FORBIDDEN"
            ? { form: explainChannelError({ code, message: "" }), fields }
            : null,
    );
    if (result === null) return;
    const conversation: Conversation = conversationResponseSchema.parse(result).data;
    store?.noteJoined({
      conversation,
      lastReadSequence: conversation.lastSequence,
      unreadCount: 0,
      mentionCount: 0,
    });
    setOpen(false);
    reset();
    router.push(conversationPath(workspaceId, conversation.id));
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) reset();
        setOpen(next);
      }}
    >
      <DialogTrigger asChild>{trigger}</DialogTrigger>
      <DialogContent
        title="Create a channel"
        description="Channels are where a team talks about one subject."
      >
        <form ref={formRef} onSubmit={submit} noValidate className="flex flex-col gap-4">
          <FormAlert message={errors.form} />
          <FormField
            label="Name"
            hint="Lowercase letters, digits and hyphens, for example design-review."
            error={errors.fields["name"]}
            required
          >
            {(control) => (
              <Input
                {...control}
                value={name}
                onChange={(event) => setName(event.target.value)}
                maxLength={MESSAGING_LIMITS.channelNameMax}
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
              />
            )}
          </FormField>
          <FormField label="Topic (optional)" error={errors.fields["topic"]}>
            {(control) => (
              <Input
                {...control}
                value={topic}
                onChange={(event) => setTopic(event.target.value)}
                maxLength={MESSAGING_LIMITS.topicMax}
              />
            )}
          </FormField>
          <fieldset className="flex flex-col gap-2">
            <legend className="mb-1.5 text-sm font-medium text-ink">Who can find it</legend>
            {(
              [
                ["public", "Public", "Anyone in the workspace can find and join it."],
                ["private", "Private", "Only people who are added can see it."],
              ] as const
            ).map(([value, label, hint]) => (
              <label
                key={value}
                className="flex cursor-pointer items-start gap-2 rounded-md border border-border px-3 py-2 has-[:checked]:border-ink"
              >
                <input
                  type="radio"
                  name={groupName}
                  value={value}
                  checked={visibility === value}
                  onChange={() => setVisibility(value)}
                  className="mt-0.5 size-4 accent-current"
                />
                <span className="flex flex-col">
                  <span className="font-medium">{label}</span>
                  <span className="text-sm text-ink-muted">{hint}</span>
                </span>
              </label>
            ))}
          </fieldset>
          <DialogActions>
            <DialogClose asChild>
              <Button>Cancel</Button>
            </DialogClose>
            <Button type="submit" variant="primary" loading={pending} disabled={!ready}>
              Create channel
            </Button>
          </DialogActions>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** Starts (or reopens) a direct message with 1 to 8 other people. */
export function NewDmDialog({
  trigger,
  workspaceId,
  selfId,
}: {
  trigger: ReactElement;
  workspaceId: string;
  selfId: string;
}) {
  const router = useRouter();
  const store = useMessagingStore();
  const { ready, pending, errors, formRef, run, setErrors } = useApiForm();
  const [open, setOpen] = useState(false);
  const [people, setPeople] = useState<User[]>([]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (people.length === 0) {
      setErrors({ form: "Choose at least one person.", fields: {} });
      return;
    }
    const result = await run(
      () =>
        callApi(`/api/v1/workspaces/${workspaceId}/dms`, {
          method: "POST",
          body: { userIds: people.map((person) => person.id) },
        }),
      (fields, code) =>
        code === "NOT_FOUND"
          ? { form: "Someone you chose is no longer in this workspace.", fields }
          : null,
    );
    if (result === null) return;
    const conversation: Conversation = conversationResponseSchema.parse(result).data;
    store?.noteJoined({
      conversation,
      lastReadSequence: conversation.lastSequence,
      unreadCount: 0,
      mentionCount: 0,
    });
    setOpen(false);
    setPeople([]);
    router.push(conversationPath(workspaceId, conversation.id));
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) {
          setPeople([]);
          setErrors({ fields: {} });
        }
        setOpen(next);
      }}
    >
      <DialogTrigger asChild>{trigger}</DialogTrigger>
      <DialogContent
        title="New message"
        description="Choose one person for a direct message, or up to eight for a group."
      >
        <form ref={formRef} onSubmit={submit} noValidate className="flex flex-col gap-4">
          <FormAlert message={errors.form} />
          <PeoplePicker
            workspaceId={workspaceId}
            label="To"
            selected={people}
            onChange={setPeople}
            max={MESSAGING_LIMITS.groupDmOthersMax}
            excludeIds={[selfId]}
            autoFocus
          />
          <DialogActions>
            <DialogClose asChild>
              <Button>Cancel</Button>
            </DialogClose>
            <Button type="submit" variant="primary" loading={pending} disabled={!ready}>
              Start conversation
            </Button>
          </DialogActions>
        </form>
      </DialogContent>
    </Dialog>
  );
}
