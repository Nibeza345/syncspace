import type { Metadata } from "next";
import { Link } from "@/components/ui/link";
import { Surface } from "@/components/ui/surface";
import { SignUpForm } from "@/features/auth/auth-forms";
import { redirectIfSignedIn } from "@/lib/server/page-session";

export const metadata: Metadata = { title: "Create an account" };

export default async function SignUpPage({
  searchParams,
}: {
  searchParams: Promise<{ next?: string | string[] }>;
}) {
  const { next } = await searchParams;
  await redirectIfSignedIn(next);
  // Keep the way back to an invitation across the two pages.
  const suffix = next === "/invite" ? "?next=/invite" : "";
  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-col gap-1">
        <h1 className="text-xl font-semibold tracking-tight">Create an account</h1>
        <p className="text-base text-ink-muted">
          Messages and documents for your team, in one place.
        </p>
      </div>
      <Surface>
        <SignUpForm />
      </Surface>
      <p className="text-base text-ink-muted">
        Already have an account? <Link href={`/sign-in${suffix}`}>Sign in</Link>
      </p>
    </div>
  );
}
