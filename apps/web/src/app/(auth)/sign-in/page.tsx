import type { Metadata } from "next";
import { Link } from "@/components/ui/link";
import { Surface } from "@/components/ui/surface";
import { SignInForm } from "@/features/auth/auth-forms";
import { redirectIfSignedIn } from "@/lib/server/page-session";

export const metadata: Metadata = { title: "Sign in" };

export default async function SignInPage({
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
        <h1 className="text-xl font-semibold tracking-tight">Sign in</h1>
        <p className="text-base text-ink-muted">Welcome back to SyncSpace.</p>
      </div>
      <Surface>
        <SignInForm />
      </Surface>
      <p className="text-base text-ink-muted">
        New to SyncSpace? <Link href={`/sign-up${suffix}`}>Create an account</Link>
      </p>
    </div>
  );
}
