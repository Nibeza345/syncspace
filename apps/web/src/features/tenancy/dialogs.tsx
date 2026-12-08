"use client";

import { type ReactNode, useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogActions, DialogClose, DialogContent } from "@/components/ui/dialog";
import { FormField, Input } from "@/components/ui/form";

export const ROLE_LABELS: Record<string, string> = {
  owner: "Owner",
  admin: "Admin",
  member: "Member",
  guest: "Guest",
};

const ROLE_HINTS: Record<string, string> = {
  owner: "Full control, including settings and deletion.",
  admin: "Manages members and guests; cannot change owners or admins.",
  member: "Takes part fully: channels, conversations and documents.",
  guest: "Sees only what they are explicitly added to.",
};

/** A controlled confirmation dialog; `onConfirm` resolves true when done. */
export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmLabel,
  tone = "primary",
  onConfirm,
  children,
  confirmDisabled = false,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: ReactNode;
  confirmLabel: string;
  tone?: "primary" | "danger";
  onConfirm: () => Promise<boolean>;
  children?: ReactNode;
  confirmDisabled?: boolean;
}) {
  const [pending, setPending] = useState(false);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent title={title} description={description}>
        {children}
        <DialogActions>
          <DialogClose asChild>
            <Button>Cancel</Button>
          </DialogClose>
          <Button
            variant={tone}
            loading={pending}
            disabled={confirmDisabled}
            onClick={async () => {
              setPending(true);
              const done = await onConfirm();
              setPending(false);
              if (done) onOpenChange(false);
            }}
          >
            {confirmLabel}
          </Button>
        </DialogActions>
      </DialogContent>
    </Dialog>
  );
}

/** Choose one of the roles the policy offers for this member. */
export function ChooseRoleDialog({
  open,
  onOpenChange,
  personName,
  currentRole,
  roles,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  personName: string;
  currentRole: string;
  roles: string[];
  onConfirm: (role: string) => Promise<boolean>;
}) {
  const [choice, setChoice] = useState<string | null>(null);
  const name = useId();
  const selected = choice ?? roles[0] ?? null;
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={(next) => {
        if (!next) setChoice(null);
        onOpenChange(next);
      }}
      title={`Change ${personName}'s role`}
      description={`Currently ${ROLE_LABELS[currentRole] ?? currentRole}.`}
      confirmLabel="Change role"
      confirmDisabled={selected === null}
      onConfirm={async () => (selected === null ? false : onConfirm(selected))}
    >
      <fieldset className="flex flex-col gap-2">
        <legend className="sr-only">New role</legend>
        {roles.map((role) => {
          const id = `${name}-${role}`;
          return (
            <label
              key={role}
              htmlFor={id}
              className="flex cursor-pointer items-start gap-3 rounded-md border border-border p-3 has-[:checked]:border-ink"
            >
              <input
                id={id}
                type="radio"
                name={name}
                value={role}
                checked={selected === role}
                onChange={() => setChoice(role)}
                className="mt-0.5 size-4 accent-current"
              />
              <span className="flex flex-col gap-0.5">
                <span className="font-medium">{ROLE_LABELS[role] ?? role}</span>
                <span className="text-sm text-ink-muted">{ROLE_HINTS[role]}</span>
              </span>
            </label>
          );
        })}
      </fieldset>
    </ConfirmDialog>
  );
}

/** Deletion guarded by typing the exact name. */
export function TypedDeleteDialog({
  open,
  onOpenChange,
  title,
  description,
  name,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: ReactNode;
  name: string;
  onConfirm: () => Promise<boolean>;
}) {
  const [typed, setTyped] = useState("");
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={(next) => {
        if (!next) setTyped("");
        onOpenChange(next);
      }}
      title={title}
      description={description}
      confirmLabel="Delete"
      tone="danger"
      confirmDisabled={typed !== name}
      onConfirm={onConfirm}
    >
      <FormField label={`Type “${name}” to confirm`}>
        {(control) => (
          <Input
            {...control}
            value={typed}
            autoComplete="off"
            onChange={(event) => setTyped(event.target.value)}
          />
        )}
      </FormField>
    </ConfirmDialog>
  );
}
