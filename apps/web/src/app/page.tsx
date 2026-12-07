import NextLink from "next/link";
import { redirect } from "next/navigation";
import { Button } from "@/components/ui/button";
import { ThemeToggle } from "@/components/ui/theme-toggle";
import { Brand } from "@/features/shell/brand";
import { pageSession } from "@/lib/server/page-session";

export default async function LandingPage() {
  if ((await pageSession()) !== null) redirect("/home");
  return (
    <div className="flex min-h-screen flex-col">
      <header className="flex h-14 items-center justify-between px-4 sm:px-6">
        <Brand />
        <ThemeToggle />
      </header>
      <main className="mx-auto flex w-full max-w-2xl flex-1 flex-col justify-center gap-5 px-4 pb-16 sm:px-6">
        <h1 className="font-serif text-2xl font-medium tracking-tight sm:text-[2.5rem] sm:leading-[3rem]">
          Messages and documents for your team, live in one place.
        </h1>
        <p className="text-md text-ink-muted">
          SyncSpace keeps conversations and shared documents side by side, so the whole team sees
          the same thing at the same time.
        </p>
        <div className="flex flex-wrap gap-2">
          <Button asChild variant="primary" size="lg">
            <NextLink href="/sign-up">Create an account</NextLink>
          </Button>
          <Button asChild variant="secondary" size="lg">
            <NextLink href="/sign-in">Sign in</NextLink>
          </Button>
        </div>
      </main>
    </div>
  );
}
