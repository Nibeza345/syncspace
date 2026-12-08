"use client";

import { slugSchema } from "@syncspace/contracts";
import { useRouter } from "next/navigation";
import { type FormEvent, useEffect, useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { FormField, Input } from "@/components/ui/form";
import { callApi } from "../api-client";
import { FormAlert } from "../form-alert";
import { useApiForm } from "../form-state";

/** A URL slug suggestion from a name (the server validates the result). */
export function suggestSlug(name: string): string {
  return name
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/g, "");
}

type Availability =
  | { state: "idle" }
  | { state: "checking" }
  | { state: "available" }
  | { state: "unavailable"; reason: string };

/** Debounced availability of an organization slug, from the server. */
function useSlugAvailability(slug: string): Availability {
  const [availability, setAvailability] = useState<Availability>({ state: "idle" });
  useEffect(() => {
    if (slug === "") {
      setAvailability({ state: "idle" });
      return;
    }
    const local = slugSchema.safeParse(slug);
    if (!local.success) {
      setAvailability({
        state: "unavailable",
        reason: local.error.issues[0]?.message ?? "Not valid.",
      });
      return;
    }
    setAvailability({ state: "checking" });
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      const result = await callApi<{
        data: { available: boolean; reason?: string };
      }>(`/api/v1/organizations/slug-availability?slug=${encodeURIComponent(slug)}`);
      if (controller.signal.aborted) return;
      if (!result.ok) {
        setAvailability({ state: "idle" });
        return;
      }
      setAvailability(
        result.data.data.available
          ? { state: "available" }
          : { state: "unavailable", reason: result.data.data.reason ?? "Not available." },
      );
    }, 300);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [slug]);
  return availability;
}

export function OnboardingForm() {
  const router = useRouter();
  const { ready, pending, errors, formRef, run } = useApiForm();
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [slugEdited, setSlugEdited] = useState(false);
  const [workspaceName, setWorkspaceName] = useState("General");
  const statusId = useId();
  const effectiveSlug = slugEdited ? slug : suggestSlug(name);
  const availability = useSlugAvailability(effectiveSlug);

  async function submit(event: FormEvent) {
    event.preventDefault();
    const result = await run(
      () =>
        callApi<{ data: { workspace: { id: string } } }>("/api/v1/organizations", {
          method: "POST",
          body: { name, slug: effectiveSlug, workspaceName },
        }),
      (fields, code) =>
        code === "NAME_TAKEN"
          ? { fields: { slug: "This address is already in use." } }
          : Object.keys(fields).length > 0
            ? { fields }
            : null,
    );
    if (result === null) return;
    router.push(`/w/${result.data.workspace.id}`);
    router.refresh();
  }

  const slugStatus =
    availability.state === "checking"
      ? "Checking…"
      : availability.state === "available"
        ? "Available."
        : availability.state === "unavailable"
          ? availability.reason
          : undefined;

  return (
    <form ref={formRef} onSubmit={submit} noValidate className="flex flex-col gap-4">
      <FormAlert message={errors.form} />
      <FormField label="Organization name" error={errors.fields["name"]} required>
        {(control) => (
          <Input
            {...control}
            name="organization"
            autoComplete="organization"
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
        )}
      </FormField>
      <FormField
        label="Organization address"
        hint="Lowercase letters, digits and hyphens. Used in links."
        error={errors.fields["slug"]}
        required
      >
        {(control) => (
          <div className="flex flex-col gap-1">
            <Input
              {...control}
              name="slug"
              autoCapitalize="off"
              spellCheck={false}
              value={effectiveSlug}
              aria-describedby={[control["aria-describedby"], statusId].filter(Boolean).join(" ")}
              onChange={(event) => {
                setSlugEdited(true);
                setSlug(event.target.value);
              }}
            />
            <p
              id={statusId}
              role="status"
              aria-live="polite"
              className={
                availability.state === "unavailable"
                  ? "text-sm text-danger"
                  : "text-sm text-ink-muted"
              }
            >
              {slugStatus}
            </p>
          </div>
        )}
      </FormField>
      <FormField
        label="First workspace"
        hint="You can add more workspaces later."
        error={errors.fields["workspaceName"]}
        required
      >
        {(control) => (
          <Input
            {...control}
            name="workspace"
            value={workspaceName}
            onChange={(event) => setWorkspaceName(event.target.value)}
          />
        )}
      </FormField>
      <div>
        <Button type="submit" variant="primary" size="lg" loading={pending} disabled={!ready}>
          Create organization
        </Button>
      </div>
    </form>
  );
}
