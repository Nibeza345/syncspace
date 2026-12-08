import type { Metadata } from "next";
import { Surface } from "@/components/ui/surface";
import { OnboardingForm } from "@/features/tenancy/onboarding-form";

export const metadata: Metadata = { title: "Create an organization" };

export default function OnboardingPage() {
  return (
    <div className="mx-auto flex max-w-md flex-col gap-5">
      <div className="flex flex-col gap-1">
        <h1 className="text-xl font-semibold tracking-tight">Create an organization</h1>
        <p className="text-base text-ink-muted">
          An organization holds your team&apos;s workspaces. You will be its owner, and the owner of
          its first workspace.
        </p>
      </div>
      <Surface>
        <OnboardingForm />
      </Surface>
    </div>
  );
}
