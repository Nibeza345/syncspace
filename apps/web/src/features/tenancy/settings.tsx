"use client";

import { useRouter } from "next/navigation";
import { type FormEvent, useState } from "react";
import { Button } from "@/components/ui/button";
import { FormField, Input } from "@/components/ui/form";
import { Surface } from "@/components/ui/surface";
import { useToast } from "@/components/ui/toast";
import { callApi, describeError } from "../api-client";
import { FormAlert } from "../form-alert";
import { useApiForm } from "../form-state";
import { TypedDeleteDialog } from "./dialogs";

/**
 * Rename and delete, for a workspace or an organization (same shape:
 * `PATCH { name?, slug? }` and `DELETE` on one URL).
 */
export function RenameAndDelete({
  kind,
  url,
  name: initialName,
  slug: initialSlug,
  canDelete,
}: {
  kind: "workspace" | "organization";
  url: string;
  name: string;
  slug: string;
  canDelete: boolean;
}) {
  const router = useRouter();
  const toast = useToast();
  const { ready, pending, errors, formRef, run } = useApiForm();
  const [name, setName] = useState(initialName);
  const [slug, setSlug] = useState(initialSlug);
  const [savedName, setSavedName] = useState(initialName);
  const [deleting, setDeleting] = useState(false);

  async function save(event: FormEvent) {
    event.preventDefault();
    const changes: Record<string, string> = {};
    if (name !== savedName) changes["name"] = name;
    if (slug !== initialSlug) changes["slug"] = slug;
    if (Object.keys(changes).length === 0) {
      toast({ title: "Nothing to save" });
      return;
    }
    const result = await run(
      () => callApi(url, { method: "PATCH", body: changes }),
      (fields, code) =>
        code === "NAME_TAKEN"
          ? { fields: { slug: "This address is already in use." } }
          : Object.keys(fields).length > 0
            ? { fields }
            : null,
    );
    if (result === null) return;
    setSavedName(name);
    toast({ title: "Settings saved" });
    router.refresh();
  }

  async function remove(): Promise<boolean> {
    const result = await callApi(url, { method: "DELETE" });
    if (!result.ok) {
      toast({
        title: `Could not delete the ${kind}`,
        description: describeError(result.error),
        tone: "danger",
      });
      return false;
    }
    router.replace("/home");
    router.refresh();
    return true;
  }

  const label = kind === "workspace" ? "Workspace" : "Organization";
  return (
    <div className="flex flex-col gap-6">
      <Surface as="section" aria-labelledby={`${kind}-general`} className="flex flex-col gap-4">
        <h2 id={`${kind}-general`} className="text-md font-semibold">
          General
        </h2>
        <form ref={formRef} onSubmit={save} noValidate className="flex max-w-md flex-col gap-4">
          <FormAlert message={errors.form} />
          <FormField label={`${label} name`} error={errors.fields["name"]} required>
            {(control) => (
              <Input {...control} value={name} onChange={(event) => setName(event.target.value)} />
            )}
          </FormField>
          <FormField
            label={`${label} address`}
            hint="Lowercase letters, digits and hyphens."
            error={errors.fields["slug"]}
            required
          >
            {(control) => (
              <Input
                {...control}
                value={slug}
                autoCapitalize="off"
                spellCheck={false}
                onChange={(event) => setSlug(event.target.value)}
              />
            )}
          </FormField>
          <div>
            <Button type="submit" variant="primary" loading={pending} disabled={!ready}>
              Save changes
            </Button>
          </div>
        </form>
      </Surface>
      {canDelete && (
        <Surface as="section" aria-labelledby={`${kind}-danger`} className="flex flex-col gap-3">
          <h2 id={`${kind}-danger`} className="text-md font-semibold">
            Delete {kind}
          </h2>
          <p className="text-base text-ink-muted">
            {kind === "workspace"
              ? "Everyone loses access to this workspace immediately. An operator can restore it within 30 days."
              : "Every workspace in this organization becomes inaccessible immediately. An operator can restore it within 30 days."}
          </p>
          <div>
            <Button variant="danger" onClick={() => setDeleting(true)}>
              Delete {kind}…
            </Button>
          </div>
          <TypedDeleteDialog
            open={deleting}
            onOpenChange={setDeleting}
            title={`Delete ${savedName}?`}
            description={`This deletes the ${kind} for everyone.`}
            name={savedName}
            onConfirm={remove}
          />
        </Surface>
      )}
    </div>
  );
}
