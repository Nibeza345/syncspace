"use client";

import { PASSWORD_MIN_LENGTH } from "@syncspace/contracts";
import { useRouter, useSearchParams } from "next/navigation";
import { type FormEvent, useState } from "react";
import { Button } from "@/components/ui/button";
import { FormField, Input } from "@/components/ui/form";
import { callApi } from "../api-client";
import { safeNextPath } from "../invitations/storage";
import { FormAlert } from "../form-alert";
import { useApiForm } from "../form-state";

/** Where a signed-in user lands. */
export const HOME_PATH = "/home";

/** After signing in: back to an allowed `next` page (the invitation), else home. */
function useSignedInRedirect() {
  const router = useRouter();
  const next = safeNextPath(useSearchParams().get("next"));
  return () => {
    router.replace(next ?? HOME_PATH);
    router.refresh();
  };
}

export function SignInForm() {
  const { ready, pending, errors, formRef, run } = useApiForm();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const done = useSignedInRedirect();

  async function submit(event: FormEvent) {
    event.preventDefault();
    const result = await run(() =>
      callApi("/api/auth/sign-in/email", { method: "POST", body: { email, password } }),
    );
    if (result !== null) done();
  }

  return (
    <form ref={formRef} onSubmit={submit} noValidate className="flex flex-col gap-4">
      <FormAlert message={errors.form} />
      <FormField label="Email" error={errors.fields["email"]} required>
        {(control) => (
          <Input
            {...control}
            type="email"
            name="email"
            autoComplete="email"
            value={email}
            onChange={(event) => setEmail(event.target.value)}
          />
        )}
      </FormField>
      <FormField label="Password" error={errors.fields["password"]} required>
        {(control) => (
          <Input
            {...control}
            type="password"
            name="password"
            autoComplete="current-password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
          />
        )}
      </FormField>
      <Button type="submit" variant="primary" size="lg" loading={pending} disabled={!ready}>
        Sign in
      </Button>
    </form>
  );
}

export function SignUpForm() {
  const { ready, pending, errors, formRef, run } = useApiForm();
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const done = useSignedInRedirect();

  async function submit(event: FormEvent) {
    event.preventDefault();
    const result = await run(
      () => callApi("/api/auth/sign-up/email", { method: "POST", body: { name, email, password } }),
      (fields, code) =>
        code === "CONFLICT"
          ? { fields: { email: "An account with this email address already exists." } }
          : Object.keys(fields).length > 0
            ? { fields }
            : null,
    );
    if (result !== null) done();
  }

  return (
    <form ref={formRef} onSubmit={submit} noValidate className="flex flex-col gap-4">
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
      <FormField label="Email" error={errors.fields["email"]} required>
        {(control) => (
          <Input
            {...control}
            type="email"
            name="email"
            autoComplete="email"
            value={email}
            onChange={(event) => setEmail(event.target.value)}
          />
        )}
      </FormField>
      <FormField
        label="Password"
        hint={`At least ${PASSWORD_MIN_LENGTH} characters. A long phrase is easiest to remember.`}
        error={errors.fields["password"]}
        required
      >
        {(control) => (
          <Input
            {...control}
            type="password"
            name="password"
            autoComplete="new-password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
          />
        )}
      </FormField>
      <Button type="submit" variant="primary" size="lg" loading={pending} disabled={!ready}>
        Create account
      </Button>
    </form>
  );
}
