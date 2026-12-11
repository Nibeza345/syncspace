"use client";

import { createInvitationResponseSchema, INVITATION_LIMITS } from "@syncspace/contracts";
import { type FormEvent, type ReactElement, useId, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogActions,
  DialogClose,
  DialogContent,
  DialogTrigger,
} from "@/components/ui/dialog";
import { FormField, Input } from "@/components/ui/form";
import { useToast } from "@/components/ui/toast";
import { callApi } from "../api-client";
import { FormAlert } from "../form-alert";
import { useApiForm } from "../form-state";

const EXPIRY_OPTIONS = [
  { hours: 24, label: "1 day" },
  { hours: 168, label: "7 days" },
  { hours: 720, label: "30 days" },
] as const;

/**
 * Creates an invitation link and shows it once. The link holds the
 * credential; it is never shown again, so the dialog says so and offers a
 * copy button.
 */
export function InviteDialog({
  trigger,
  workspaceId,
  workspaceName,
  onCreated,
}: {
  /** The button that opens the dialog; focus returns to it on close. */
  trigger: ReactElement;
  workspaceId: string;
  workspaceName: string;
  onCreated?: () => void;
}) {
  const toast = useToast();
  const { ready, pending, errors, formRef, run } = useApiForm();
  const [hours, setHours] = useState<number>(INVITATION_LIMITS.expiresInHoursDefault);
  const [maxUses, setMaxUses] = useState("1");
  const [link, setLink] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const groupName = useId();

  function reset() {
    setLink(null);
    setHours(INVITATION_LIMITS.expiresInHoursDefault);
    setMaxUses("1");
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    const result = await run(() =>
      callApi(`/api/v1/workspaces/${workspaceId}/invitations`, {
        method: "POST",
        body: { role: "member", expiresInHours: hours, maxUses: Number(maxUses) },
      }),
    );
    if (result === null) return;
    setLink(createInvitationResponseSchema.parse(result).data.url);
    onCreated?.();
  }

  async function copy() {
    if (link === null) return;
    try {
      await navigator.clipboard.writeText(link);
      toast({ title: "Link copied" });
    } catch {
      toast({
        title: "Could not copy",
        description: "Select the link and copy it.",
        tone: "danger",
      });
    }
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
        title={link === null ? `Invite people to ${workspaceName}` : "Share this link"}
        description={
          link === null
            ? "Anyone with the link can join as a member until it expires or runs out of uses."
            : "This is the only time the link is shown. Copy it now and send it to the people you are inviting."
        }
      >
        {link === null ? (
          <form ref={formRef} onSubmit={submit} noValidate className="flex flex-col gap-4">
            <FormAlert message={errors.form} />
            <fieldset className="flex flex-col gap-2">
              <legend className="mb-1.5 text-sm font-medium text-ink">Expires after</legend>
              <div className="flex flex-wrap gap-2">
                {EXPIRY_OPTIONS.map((option) => (
                  <label
                    key={option.hours}
                    className="flex cursor-pointer items-center gap-2 rounded-md border border-border px-3 py-1.5 has-[:checked]:border-ink"
                  >
                    <input
                      type="radio"
                      name={groupName}
                      value={option.hours}
                      checked={hours === option.hours}
                      onChange={() => setHours(option.hours)}
                      className="size-4 accent-current"
                    />
                    {option.label}
                  </label>
                ))}
              </div>
            </fieldset>
            <FormField
              label="Maximum uses"
              hint={`Between ${INVITATION_LIMITS.maxUsesMin} and ${INVITATION_LIMITS.maxUsesMax}.`}
              error={errors.fields["maxUses"]}
            >
              {(control) => (
                <Input
                  {...control}
                  type="number"
                  inputMode="numeric"
                  min={INVITATION_LIMITS.maxUsesMin}
                  max={INVITATION_LIMITS.maxUsesMax}
                  value={maxUses}
                  onChange={(event) => setMaxUses(event.target.value)}
                  className="w-28"
                />
              )}
            </FormField>
            <DialogActions>
              <DialogClose asChild>
                <Button>Cancel</Button>
              </DialogClose>
              <Button type="submit" variant="primary" loading={pending} disabled={!ready}>
                Create link
              </Button>
            </DialogActions>
          </form>
        ) : (
          <div className="flex flex-col gap-4">
            <FormField label="Invitation link" hint="It will not be shown again.">
              {(control) => (
                <Input
                  {...control}
                  readOnly
                  value={link}
                  onFocus={(event) => event.currentTarget.select()}
                  className="font-mono text-sm"
                />
              )}
            </FormField>
            <DialogActions>
              <DialogClose asChild>
                <Button>Done</Button>
              </DialogClose>
              <Button variant="primary" onClick={() => void copy()}>
                Copy link
              </Button>
            </DialogActions>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
