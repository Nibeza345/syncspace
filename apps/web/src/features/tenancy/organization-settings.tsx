"use client";

import {
  type OrganizationMember,
  organizationMembersResponseSchema,
  type OrganizationWorkspace,
  organizationWorkspacesResponseSchema,
} from "@syncspace/contracts";
import NextLink from "next/link";
import { useRouter } from "next/navigation";
import { type FormEvent, useCallback, useEffect, useState } from "react";
import { Avatar } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Skeleton } from "@/components/ui/feedback";
import { FormField, Input } from "@/components/ui/form";
import { Link } from "@/components/ui/link";
import { Surface } from "@/components/ui/surface";
import { useToast } from "@/components/ui/toast";
import { callApi, describeError } from "../api-client";
import { FormAlert } from "../form-alert";
import { useApiForm } from "../form-state";
import { AuditLog } from "./audit-log";
import { ChooseRoleDialog, ConfirmDialog, ROLE_LABELS } from "./dialogs";
import { suggestSlug } from "./onboarding-form";
import { RenameAndDelete } from "./settings";

interface OrganizationView {
  id: string;
  name: string;
  slug: string;
  permissions: string[];
}

function Section({
  id,
  title,
  children,
}: {
  id: string;
  title: string;
  children: React.ReactNode;
}) {
  return (
    <Surface as="section" aria-labelledby={id} className="flex flex-col gap-4">
      <h2 id={id} className="text-md font-semibold">
        {title}
      </h2>
      {children}
    </Surface>
  );
}

function Loading({ label }: { label: string }) {
  return (
    <div aria-busy="true" className="flex flex-col gap-3">
      <span className="sr-only" role="status">
        {label}
      </span>
      <Skeleton className="h-10" />
      <Skeleton className="h-10" />
    </div>
  );
}

function MembersSection({
  organization,
  currentUserId,
}: {
  organization: OrganizationView;
  currentUserId: string;
}) {
  const toast = useToast();
  const [members, setMembers] = useState<OrganizationMember[] | null>(null);
  const [error, setError] = useState<string | undefined>();
  const [roleTarget, setRoleTarget] = useState<OrganizationMember | null>(null);
  const [removeTarget, setRemoveTarget] = useState<OrganizationMember | null>(null);
  const base = `/api/v1/organizations/${organization.id}/members`;

  const load = useCallback(async () => {
    const result = await callApi(`${base}?limit=100`);
    if (!result.ok) {
      setError(describeError(result.error));
      return;
    }
    setMembers(organizationMembersResponseSchema.parse(result.data).data);
  }, [base]);

  useEffect(() => {
    void load();
  }, [load]);

  async function changeRole(member: OrganizationMember, role: string) {
    const result = await callApi(`${base}/${member.user.id}`, { method: "PATCH", body: { role } });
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
    return true;
  }

  async function remove(member: OrganizationMember) {
    const result = await callApi(`${base}/${member.user.id}`, { method: "DELETE" });
    if (!result.ok) {
      toast({
        title: "Could not remove",
        description: describeError(result.error),
        tone: "danger",
      });
      return false;
    }
    toast({ title: `${member.user.name} was removed from the organization` });
    await load();
    return true;
  }

  return (
    <Section id="org-members" title="Members">
      <p className="text-base text-ink-muted">
        Removing someone from the organization also removes them from all its workspaces.
      </p>
      {error !== undefined && <FormAlert message={error} />}
      {members === null && error === undefined && <Loading label="Loading members" />}
      {members !== null && (
        <ul
          aria-label="Organization members"
          className="divide-y divide-border border-y border-border"
        >
          {members.map((member) => (
            <li key={member.user.id} className="flex items-center gap-3 py-3">
              <Avatar name={member.user.name} src={member.user.image} decorative />
              <div className="flex min-w-0 flex-1 flex-col">
                <span className="truncate font-medium">
                  {member.user.name}
                  {member.user.id === currentUserId && (
                    <span className="font-normal text-ink-muted"> (you)</span>
                  )}
                </span>
                <span className="truncate text-sm text-ink-muted">{member.user.email}</span>
              </div>
              <Badge>{ROLE_LABELS[member.role] ?? member.role}</Badge>
              {member.actions.roles.length > 0 || member.actions.remove ? (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={`Actions for ${member.user.name}`}
                    >
                      <svg
                        viewBox="0 0 16 16"
                        className="size-4"
                        fill="currentColor"
                        aria-hidden="true"
                      >
                        <circle cx="3.5" cy="8" r="1.25" />
                        <circle cx="8" cy="8" r="1.25" />
                        <circle cx="12.5" cy="8" r="1.25" />
                      </svg>
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent>
                    {member.actions.roles.length > 0 && (
                      <DropdownMenuItem onSelect={() => setRoleTarget(member)}>
                        Change role…
                      </DropdownMenuItem>
                    )}
                    {member.actions.remove && (
                      <DropdownMenuItem tone="danger" onSelect={() => setRemoveTarget(member)}>
                        Remove from organization…
                      </DropdownMenuItem>
                    )}
                  </DropdownMenuContent>
                </DropdownMenu>
              ) : (
                <span className="size-7 shrink-0" aria-hidden="true" />
              )}
            </li>
          ))}
        </ul>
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
          title={`Remove ${removeTarget.user.name} from ${organization.name}?`}
          description="They also leave every workspace of this organization."
          confirmLabel="Remove"
          tone="danger"
          onConfirm={() => remove(removeTarget)}
        />
      )}
    </Section>
  );
}

function WorkspacesSection({ organization }: { organization: OrganizationView }) {
  const router = useRouter();
  const toast = useToast();
  const [workspaces, setWorkspaces] = useState<OrganizationWorkspace[] | null>(null);
  const [error, setError] = useState<string | undefined>();
  const [claimTarget, setClaimTarget] = useState<OrganizationWorkspace | null>(null);
  const canClaim = organization.permissions.includes("org.workspace.claim");
  const canCreate = organization.permissions.includes("org.workspace.create");
  const base = `/api/v1/organizations/${organization.id}/workspaces`;

  const load = useCallback(async () => {
    const result = await callApi(base);
    if (!result.ok) {
      setError(describeError(result.error));
      return;
    }
    setWorkspaces(organizationWorkspacesResponseSchema.parse(result.data).data);
  }, [base]);

  useEffect(() => {
    void load();
  }, [load]);

  async function claim(workspace: OrganizationWorkspace) {
    const result = await callApi(`/api/v1/workspaces/${workspace.id}/claim`, { method: "POST" });
    if (!result.ok) {
      toast({
        title: "Could not claim the workspace",
        description: describeError(result.error),
        tone: "danger",
      });
      return false;
    }
    toast({ title: `You are now an owner of ${workspace.name}` });
    await load();
    router.refresh();
    return true;
  }

  return (
    <Section id="org-workspaces" title="Workspaces">
      {error !== undefined && <FormAlert message={error} />}
      {workspaces === null && error === undefined && <Loading label="Loading workspaces" />}
      {workspaces !== null && (
        <ul aria-label="Workspaces" className="divide-y divide-border border-y border-border">
          {workspaces.map((workspace) => (
            <li key={workspace.id} className="flex flex-wrap items-center gap-3 py-3">
              <span className="min-w-0 flex-1 truncate font-medium">{workspace.name}</span>
              {workspace.role === null ? (
                <>
                  <Badge>Not joined</Badge>
                  {canClaim && (
                    <Button size="sm" onClick={() => setClaimTarget(workspace)}>
                      Claim ownership…
                    </Button>
                  )}
                </>
              ) : (
                <>
                  <Badge>{ROLE_LABELS[workspace.role] ?? workspace.role}</Badge>
                  <Link href={`/w/${workspace.id}`}>Open</Link>
                </>
              )}
            </li>
          ))}
        </ul>
      )}
      {canCreate && <CreateWorkspaceForm organizationId={organization.id} onCreated={load} />}
      {claimTarget !== null && (
        <ConfirmDialog
          open
          onOpenChange={(open) => {
            if (!open) setClaimTarget(null);
          }}
          title={`Claim ownership of ${claimTarget.name}?`}
          description="You become an owner of this workspace. The claim is recorded in the audit log."
          confirmLabel="Claim ownership"
          onConfirm={() => claim(claimTarget)}
        />
      )}
    </Section>
  );
}

function CreateWorkspaceForm({
  organizationId,
  onCreated,
}: {
  organizationId: string;
  onCreated: () => Promise<void>;
}) {
  const toast = useToast();
  const { ready, pending, errors, formRef, run } = useApiForm();
  const [name, setName] = useState("");

  async function submit(event: FormEvent) {
    event.preventDefault();
    const result = await run(
      () =>
        callApi(`/api/v1/organizations/${organizationId}/workspaces`, {
          method: "POST",
          body: { name, slug: suggestSlug(name) },
        }),
      (fields, code) =>
        code === "NAME_TAKEN"
          ? { fields: { name: "A workspace with this address exists. Choose another name." } }
          : Object.keys(fields).length > 0
            ? { fields: { name: Object.values(fields)[0] ?? "Choose another name." } }
            : null,
    );
    if (result === null) return;
    setName("");
    toast({ title: "Workspace created" });
    await onCreated();
  }

  return (
    <form ref={formRef} onSubmit={submit} noValidate className="flex max-w-md flex-col gap-3">
      <FormAlert message={errors.form} />
      <FormField label="New workspace name" error={errors.fields["name"]} required>
        {(control) => (
          <Input {...control} value={name} onChange={(event) => setName(event.target.value)} />
        )}
      </FormField>
      <div>
        <Button type="submit" loading={pending} disabled={!ready}>
          Create workspace
        </Button>
      </div>
    </form>
  );
}

export function OrganizationSettings({
  organization,
  currentUserId,
}: {
  organization: OrganizationView;
  currentUserId: string;
}) {
  const can = (permission: string) => organization.permissions.includes(permission);
  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-1">
        <h1 className="text-xl font-semibold tracking-tight">{organization.name}</h1>
        <p className="text-base text-ink-muted">Organization settings</p>
      </div>
      {can("org.update") ? (
        <RenameAndDelete
          kind="organization"
          url={`/api/v1/organizations/${organization.id}`}
          name={organization.name}
          slug={organization.slug}
          canDelete={can("org.delete")}
        />
      ) : (
        <p className="text-base text-ink-muted">
          Only organization owners can change these settings.{" "}
          <NextLink href="/home" className="underline">
            Back home
          </NextLink>
        </p>
      )}
      {can("org.member.list") && (
        <MembersSection organization={organization} currentUserId={currentUserId} />
      )}
      <WorkspacesSection organization={organization} />
      {can("org.audit.read") && (
        <Section id="org-audit" title="Audit log">
          <AuditLog
            url={`/api/v1/organizations/${organization.id}/audit-log`}
            names={{}}
            currentUserId={currentUserId}
          />
        </Section>
      )}
    </div>
  );
}
