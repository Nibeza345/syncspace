"use client";

import {
  type ConversationDetail,
  conversationResponseSchema,
  MESSAGING_LIMITS,
  type User,
} from "@syncspace/contracts";
import { useRouter } from "next/navigation";
import { type FormEvent, type ReactElement, useState } from "react";
import { Avatar } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTrigger } from "@/components/ui/dialog";
import { FormField, Input } from "@/components/ui/form";
import { useToast } from "@/components/ui/toast";
import { callApi } from "../api-client";
import { FormAlert } from "../form-alert";
import { useApiForm } from "../form-state";
import { ConfirmDialog } from "../tenancy/dialogs";
import { explainChannelError, PeoplePicker } from "./dialogs";
import { useMessagingStore } from "./provider";

type Confirm = "leave" | "archive" | "unarchive" | "delete" | "private" | { remove: User } | null;

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="flex flex-col gap-3 border-t border-border pt-4 first:border-t-0 first:pt-0">
      <h3 className="text-sm font-semibold text-ink">{title}</h3>
      {children}
    </section>
  );
}

/**
 * Everything about one channel: name and topic, members, leaving, archiving
 * and deleting. Each control appears only when the API said the caller may
 * use it, and every refusal the API still gives is explained in plain words.
 */
export function ChannelSettingsDialog({
  trigger,
  detail,
  members,
  selfId,
  workspaceId,
}: {
  trigger: ReactElement;
  detail: ConversationDetail;
  members: readonly User[];
  selfId: string;
  workspaceId: string;
}) {
  const router = useRouter();
  const toast = useToast();
  const store = useMessagingStore();
  const { conversation, permissions } = detail;
  const can = (permission: (typeof permissions)[number]) => permissions.includes(permission);
  const base = `/api/v1/conversations/${conversation.id}`;

  const [open, setOpen] = useState(false);
  const [confirm, setConfirm] = useState<Confirm>(null);
  const [failure, setFailure] = useState<string | undefined>(undefined);
  const about = useApiForm();
  const [name, setName] = useState(conversation.name ?? "");
  const [topic, setTopic] = useState(conversation.topic ?? "");
  const [adding, setAdding] = useState<User[]>([]);
  const [addPending, setAddPending] = useState(false);

  function onOpenChange(next: boolean) {
    if (next) {
      setName(conversation.name ?? "");
      setTopic(conversation.topic ?? "");
      setAdding([]);
      setFailure(undefined);
      about.setErrors({ fields: {} });
    }
    setOpen(next);
  }

  async function saveAbout(event: FormEvent) {
    event.preventDefault();
    const changes: { name?: string; topic?: string | null } = {};
    const nextName = name.trim().toLowerCase();
    const nextTopic = topic.trim();
    if (nextName !== (conversation.name ?? "")) changes.name = nextName;
    if (nextTopic !== (conversation.topic ?? ""))
      changes.topic = nextTopic === "" ? null : nextTopic;
    if (Object.keys(changes).length === 0) {
      about.setErrors({ form: "Nothing has changed.", fields: {} });
      return;
    }
    const result = await about.run(
      () => callApi(base, { method: "PATCH", body: changes }),
      (fields, code) =>
        code === "NAME_TAKEN"
          ? { fields: { name: "A channel with this name already exists." } }
          : Object.keys(fields).length > 0
            ? null
            : { form: explainChannelError({ code, message: "" }), fields: {} },
    );
    if (result === null) return;
    conversationResponseSchema.parse(result);
    toast({ title: "Channel updated" });
  }

  async function addPeople() {
    if (adding.length === 0) return;
    setAddPending(true);
    setFailure(undefined);
    const result = await callApi(`${base}/members`, {
      method: "POST",
      body: { userIds: adding.map((person) => person.id) },
    });
    setAddPending(false);
    if (!result.ok) {
      setFailure(explainChannelError(result.error));
      return;
    }
    setAdding([]);
    store?.refreshMembers();
    toast({ title: adding.length === 1 ? "Member added" : "Members added" });
  }

  /** Runs one confirmed action; resolves true when the dialog may close. */
  async function runConfirmed(): Promise<boolean> {
    const action = confirm;
    if (action === null) return true;
    setFailure(undefined);
    const call =
      action === "leave"
        ? callApi(`${base}/leave`, { method: "POST" })
        : action === "archive"
          ? callApi(`${base}/archive`, { method: "POST" })
          : action === "unarchive"
            ? callApi(`${base}/unarchive`, { method: "POST" })
            : action === "delete"
              ? callApi(base, { method: "DELETE" })
              : action === "private"
                ? callApi(base, { method: "PATCH", body: { visibility: "private" } })
                : callApi(`${base}/members/${action.remove.id}`, { method: "DELETE" });
    const result = await call;
    if (!result.ok) {
      // The confirmation closes and the reason is shown in the settings.
      setFailure(explainChannelError(result.error));
      return true;
    }
    if (action === "leave" || action === "delete") {
      store?.noteLeft(conversation.id);
      setOpen(false);
      toast({ title: action === "leave" ? "You left the channel" : "Channel deleted" });
      router.push(`/w/${workspaceId}`);
      return true;
    }
    if (typeof action === "object") store?.refreshMembers();
    toast({
      title:
        action === "archive"
          ? "Channel archived"
          : action === "unarchive"
            ? "Channel unarchived"
            : action === "private"
              ? "Channel is now private"
              : "Member removed",
    });
    return true;
  }

  const archived = conversation.archivedAt !== null;
  const channelName = `#${conversation.name ?? "channel"}`;
  const confirmText: Record<string, { title: string; description: string; label: string }> = {
    leave: {
      title: `Leave ${channelName}?`,
      description:
        conversation.visibility === "private"
          ? "You will need to be added again to come back."
          : "You can join again from the channel browser.",
      label: "Leave channel",
    },
    archive: {
      title: `Archive ${channelName}?`,
      description: "Nobody can post in an archived channel. Its history stays readable.",
      label: "Archive",
    },
    unarchive: {
      title: `Unarchive ${channelName}?`,
      description: "Members will be able to post again.",
      label: "Unarchive",
    },
    delete: {
      title: `Delete ${channelName}?`,
      description: "The channel and its messages disappear for everyone. This cannot be undone.",
      label: "Delete channel",
    },
    private: {
      title: `Make ${channelName} private?`,
      description:
        "Only current members will see it. A private channel cannot be made public again.",
      label: "Make private",
    },
  };
  const confirming =
    confirm === null
      ? null
      : typeof confirm === "object"
        ? {
            title: `Remove ${confirm.remove.name}?`,
            description: `They will no longer see ${channelName}.`,
            label: "Remove",
          }
        : (confirmText[confirm] ?? null);

  const memberIds = members.map((member) => member.id);
  const dangerActions = can("channel.archive") || can("channel.delete");

  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogTrigger asChild>{trigger}</DialogTrigger>
        <DialogContent
          title={`${channelName} settings`}
          description={
            conversation.isDefault
              ? "The default channel: everyone in the workspace belongs to it."
              : conversation.visibility === "private"
                ? "A private channel."
                : "A public channel."
          }
          className="max-h-[85vh] max-w-lg overflow-y-auto"
        >
          <FormAlert message={failure} />

          {can("channel.update") && (
            <Section title="About">
              <form
                ref={about.formRef}
                onSubmit={saveAbout}
                noValidate
                className="flex flex-col gap-3"
              >
                <FormAlert message={about.errors.form} />
                <FormField
                  label="Name"
                  hint="Lowercase letters, digits and hyphens."
                  error={about.errors.fields["name"]}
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
                <FormField label="Topic" error={about.errors.fields["topic"]}>
                  {(control) => (
                    <Input
                      {...control}
                      value={topic}
                      onChange={(event) => setTopic(event.target.value)}
                      maxLength={MESSAGING_LIMITS.topicMax}
                    />
                  )}
                </FormField>
                <div className="flex flex-wrap gap-2">
                  <Button
                    type="submit"
                    variant="primary"
                    loading={about.pending}
                    disabled={!about.ready}
                  >
                    Save
                  </Button>
                  {conversation.visibility === "public" && (
                    <Button onClick={() => setConfirm("private")}>Make private…</Button>
                  )}
                </div>
              </form>
            </Section>
          )}

          <Section title={`Members (${detail.memberCount})`}>
            <ul className="flex max-h-56 flex-col overflow-y-auto">
              {members.map((member) => (
                <li key={member.id} className="flex items-center gap-2 py-1.5">
                  <Avatar name={member.name} src={member.image} size="sm" decorative />
                  <span className="min-w-0 flex-1 truncate">
                    {member.name}
                    {member.id === selfId && <span className="text-ink-muted"> (you)</span>}
                  </span>
                  {can("channel.member.remove") && member.id !== selfId && (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => setConfirm({ remove: member })}
                      aria-label={`Remove ${member.name}`}
                    >
                      Remove
                    </Button>
                  )}
                </li>
              ))}
            </ul>
            {can("channel.member.add") && (
              <div className="flex flex-col gap-2">
                <PeoplePicker
                  workspaceId={workspaceId}
                  label="Add people"
                  selected={adding}
                  onChange={setAdding}
                  max={MESSAGING_LIMITS.membersPerAddRequest}
                  excludeIds={memberIds}
                />
                <div>
                  <Button
                    variant="primary"
                    loading={addPending}
                    disabled={adding.length === 0}
                    onClick={() => void addPeople()}
                  >
                    Add to channel
                  </Button>
                </div>
              </div>
            )}
          </Section>

          {detail.isMember && (
            <Section title="Leave">
              <p className="text-sm text-ink-muted">
                {conversation.isDefault
                  ? "Everyone belongs to the default channel, so it cannot be left."
                  : "Stop receiving this channel's messages."}
              </p>
              <div>
                <Button onClick={() => setConfirm("leave")}>Leave channel…</Button>
              </div>
            </Section>
          )}

          {dangerActions && (
            <Section title="Archive or delete">
              <div className="flex flex-wrap gap-2">
                {can("channel.archive") && (
                  <Button onClick={() => setConfirm(archived ? "unarchive" : "archive")}>
                    {archived ? "Unarchive…" : "Archive…"}
                  </Button>
                )}
                {can("channel.delete") && (
                  <Button variant="danger" onClick={() => setConfirm("delete")}>
                    Delete channel…
                  </Button>
                )}
              </div>
            </Section>
          )}
        </DialogContent>
      </Dialog>
      {confirming !== null && (
        <ConfirmDialog
          open
          onOpenChange={(next) => {
            if (!next) setConfirm(null);
          }}
          title={confirming.title}
          description={confirming.description}
          confirmLabel={confirming.label}
          tone={confirm === "delete" || typeof confirm === "object" ? "danger" : "primary"}
          onConfirm={runConfirmed}
        />
      )}
    </>
  );
}
