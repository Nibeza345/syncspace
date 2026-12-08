"use client";

import {
  type AuthSession,
  authSessionResponseSchema,
  authSessionSchema,
  PASSWORD_MIN_LENGTH,
} from "@syncspace/contracts";
import { useRouter } from "next/navigation";
import { type FormEvent, type ReactNode, useCallback, useEffect, useState } from "react";
import { z } from "zod";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogActions,
  DialogClose,
  DialogContent,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/feedback";
import { FormField, Input } from "@/components/ui/form";
import { Surface } from "@/components/ui/surface";
import { useToast } from "@/components/ui/toast";
import { callApi, describeError } from "../api-client";
import { FormAlert } from "../form-alert";
import { useApiForm } from "../form-state";

export interface AccountUserView {
  name: string;
  email: string;
}

function Section({
  title,
  description,
  id,
  children,
}: {
  title: string;
  description: string;
  id: string;
  children: ReactNode;
}) {
  return (
    <Surface as="section" aria-labelledby={id} className="flex flex-col gap-4">
      <div className="flex flex-col gap-1">
        <h2 id={id} className="text-md font-semibold">
          {title}
        </h2>
        <p className="text-base text-ink-muted">{description}</p>
      </div>
      {children}
    </Surface>
  );
}

function ProfileSection({ user }: { user: AccountUserView }) {
  const { ready, pending, errors, formRef, run } = useApiForm();
  const [name, setName] = useState(user.name);
  const toast = useToast();
  const router = useRouter();

  async function submit(event: FormEvent) {
    event.preventDefault();
    const result = await run(() => callApi("/api/v1/me", { method: "PATCH", body: { name } }));
    if (result === null) return;
    toast({ title: "Profile saved" });
    router.refresh();
  }

  return (
    <Section
      id="profile-heading"
      title="Profile"
      description="How other people see you in SyncSpace."
    >
      <form ref={formRef} onSubmit={submit} noValidate className="flex max-w-md flex-col gap-4">
        <FormAlert message={errors.form} />
        <FormField label="Name" error={errors.fields["name"]} required>
          {(control) => (
            <Input
              {...control}
              name="name"
              autoComplete="name"
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
          )}
        </FormField>
        <FormField label="Email" hint="Changing your email address is not available yet.">
          {(control) => <Input {...control} type="email" value={user.email} readOnly />}
        </FormField>
        <div>
          <Button type="submit" variant="primary" loading={pending} disabled={!ready}>
            Save profile
          </Button>
        </div>
      </form>
    </Section>
  );
}

function PasswordSection({ onChanged }: { onChanged: () => void }) {
  const { ready, pending, errors, formRef, run, setErrors } = useApiForm();
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const toast = useToast();

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (newPassword !== confirmation) {
      setErrors({ fields: { confirmation: "The two new passwords do not match." } });
      return;
    }
    const result = await run(() =>
      callApi("/api/auth/change-password", {
        method: "POST",
        body: { currentPassword, newPassword },
      }),
    );
    if (result === null) return;
    setCurrentPassword("");
    setNewPassword("");
    setConfirmation("");
    toast({ title: "Password changed", description: "Every other session has been signed out." });
    onChanged();
  }

  return (
    <Section
      id="password-heading"
      title="Password"
      description="Changing your password signs out every other session."
    >
      <form ref={formRef} onSubmit={submit} noValidate className="flex max-w-md flex-col gap-4">
        <FormAlert message={errors.form} />
        <FormField label="Current password" error={errors.fields["currentPassword"]} required>
          {(control) => (
            <Input
              {...control}
              type="password"
              autoComplete="current-password"
              value={currentPassword}
              onChange={(event) => setCurrentPassword(event.target.value)}
            />
          )}
        </FormField>
        <FormField
          label="New password"
          hint={`At least ${PASSWORD_MIN_LENGTH} characters.`}
          error={errors.fields["newPassword"]}
          required
        >
          {(control) => (
            <Input
              {...control}
              type="password"
              autoComplete="new-password"
              value={newPassword}
              onChange={(event) => setNewPassword(event.target.value)}
            />
          )}
        </FormField>
        <FormField label="Confirm new password" error={errors.fields["confirmation"]} required>
          {(control) => (
            <Input
              {...control}
              type="password"
              autoComplete="new-password"
              value={confirmation}
              onChange={(event) => setConfirmation(event.target.value)}
            />
          )}
        </FormField>
        <div>
          <Button type="submit" variant="primary" loading={pending} disabled={!ready}>
            Change password
          </Button>
        </div>
      </form>
    </Section>
  );
}

/** "Firefox on Windows" from a user-agent string; good enough to tell devices apart. */
export function describeDevice(userAgent: string | null | undefined): string {
  if (!userAgent) return "Unknown device";
  const browser = /Edg\//.test(userAgent)
    ? "Edge"
    : /Firefox\//.test(userAgent)
      ? "Firefox"
      : /Chrome\//.test(userAgent)
        ? "Chrome"
        : /Safari\//.test(userAgent)
          ? "Safari"
          : null;
  const os = /Windows/.test(userAgent)
    ? "Windows"
    : /Android/.test(userAgent)
      ? "Android"
      : /iPhone|iPad/.test(userAgent)
        ? "iOS"
        : /Mac OS X/.test(userAgent)
          ? "macOS"
          : /Linux/.test(userAgent)
            ? "Linux"
            : null;
  if (browser && os) return `${browser} on ${os}`;
  return browser ?? os ?? "Unknown device";
}

const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

type SessionsState =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; sessions: AuthSession[]; currentId: string };

const sessionListSchema = z.array(authSessionSchema);

function SessionRow({
  session,
  current,
  onRevoke,
}: {
  session: AuthSession;
  current: boolean;
  onRevoke: (sessionId: string) => Promise<boolean>;
}) {
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const device = describeDevice(session.userAgent);
  return (
    <li className="flex flex-col gap-2 py-3 sm:flex-row sm:items-center sm:justify-between">
      <div className="flex min-w-0 flex-col gap-0.5">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium">{device}</span>
          {current && <Badge>This device</Badge>}
        </div>
        <span className="text-sm text-ink-muted">
          {session.ipAddress ? `${session.ipAddress} · ` : ""}
          Last active {dateFormat.format(session.updatedAt)}
        </span>
      </div>
      {!current && (
        <Dialog open={open} onOpenChange={setOpen}>
          <DialogTrigger asChild>
            <Button
              size="sm"
              aria-label={`Sign out ${device}, last active ${dateFormat.format(session.updatedAt)}`}
            >
              Sign out
            </Button>
          </DialogTrigger>
          <DialogContent
            title="Sign out this session?"
            description={`${device} will be signed out on its next request.`}
          >
            <DialogActions>
              <DialogClose asChild>
                <Button>Cancel</Button>
              </DialogClose>
              <Button
                variant="danger"
                loading={pending}
                onClick={async () => {
                  setPending(true);
                  const ok = await onRevoke(session.id);
                  setPending(false);
                  if (ok) setOpen(false);
                }}
              >
                Sign out session
              </Button>
            </DialogActions>
          </DialogContent>
        </Dialog>
      )}
    </li>
  );
}

function SessionsSection({ version }: { version: number }) {
  const [state, setState] = useState<SessionsState>({ status: "loading" });
  const [revokingOthers, setRevokingOthers] = useState(false);
  const toast = useToast();

  const load = useCallback(async () => {
    setState({ status: "loading" });
    const [own, list] = await Promise.all([
      callApi("/api/auth/get-session"),
      callApi("/api/auth/list-sessions"),
    ]);
    if (!own.ok || !list.ok) {
      const error = !own.ok ? own.error : !list.ok ? list.error : null;
      setState({
        status: "error",
        message: error ? describeError(error) : "Could not load sessions.",
      });
      return;
    }
    const current = authSessionResponseSchema.safeParse(own.data);
    const sessions = sessionListSchema.safeParse(list.data);
    if (!current.success || current.data === null || !sessions.success) {
      setState({ status: "error", message: "Could not load sessions." });
      return;
    }
    const ordered = [...sessions.data].sort(
      (a, b) => b.updatedAt.getTime() - a.updatedAt.getTime(),
    );
    setState({ status: "ready", sessions: ordered, currentId: current.data.session.id });
  }, []);

  useEffect(() => {
    void load();
  }, [load, version]);

  async function revoke(sessionId: string): Promise<boolean> {
    const result = await callApi("/api/auth/revoke-session", {
      method: "POST",
      body: { sessionId },
    });
    if (!result.ok) {
      toast({
        title: "Could not sign out the session",
        description: describeError(result.error),
        tone: "danger",
      });
      return false;
    }
    toast({ title: "Session signed out" });
    void load();
    return true;
  }

  async function revokeOthers() {
    setRevokingOthers(true);
    const result = await callApi("/api/auth/revoke-other-sessions", { method: "POST" });
    setRevokingOthers(false);
    if (!result.ok) {
      toast({
        title: "Could not sign out other sessions",
        description: describeError(result.error),
        tone: "danger",
      });
      return;
    }
    toast({ title: "Other sessions signed out" });
    void load();
  }

  return (
    <Section
      id="sessions-heading"
      title="Sessions"
      description="Devices where you are signed in. Signing out a session takes effect on its next request."
    >
      {state.status === "loading" && (
        <div aria-busy="true" className="flex flex-col gap-3">
          <span className="sr-only" role="status">
            Loading sessions
          </span>
          <Skeleton className="h-10" />
          <Skeleton className="h-10" />
        </div>
      )}
      {state.status === "error" && (
        <div className="flex flex-col items-start gap-3">
          <FormAlert message={state.message} />
          <Button onClick={() => void load()}>Try again</Button>
        </div>
      )}
      {state.status === "ready" && (
        <>
          <ul
            className="divide-y divide-border border-y border-border"
            aria-label="Signed-in sessions"
          >
            {state.sessions.map((session) => (
              <SessionRow
                key={session.id}
                session={session}
                current={session.id === state.currentId}
                onRevoke={revoke}
              />
            ))}
          </ul>
          {state.sessions.length > 1 && (
            <div>
              <Button loading={revokingOthers} onClick={() => void revokeOthers()}>
                Sign out all other sessions
              </Button>
            </div>
          )}
        </>
      )}
    </Section>
  );
}

export function AccountSettings({ user }: { user: AccountUserView }) {
  const [sessionsVersion, setSessionsVersion] = useState(0);
  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-xl font-semibold tracking-tight">Account settings</h1>
      <ProfileSection user={user} />
      <PasswordSection onChanged={() => setSessionsVersion((n) => n + 1)} />
      <SessionsSection version={sessionsVersion} />
    </div>
  );
}
