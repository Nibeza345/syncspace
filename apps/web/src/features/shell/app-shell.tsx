"use client";

import NextLink from "next/link";
import { useRouter } from "next/navigation";
import type { ReactNode } from "react";
import { Avatar } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ThemeToggle } from "@/components/ui/theme-toggle";
import { useToast } from "@/components/ui/toast";
import { callApi, describeError } from "../api-client";
import { clearStoredInvitation } from "../invitations/storage";
import { Brand } from "./brand";
import { runSignOutHooks } from "./sign-out";

export interface ShellUser {
  name: string;
  email: string;
  image: string | null;
}

export function AccountMenu({ user }: { user: ShellUser }) {
  const router = useRouter();
  const toast = useToast();

  async function signOut() {
    const result = await callApi("/api/auth/sign-out", { method: "POST" });
    if (!result.ok) {
      toast({
        title: "Could not sign out",
        description: describeError(result.error),
        tone: "danger",
      });
      return;
    }
    // A pending invitation belongs to the person who opened it.
    clearStoredInvitation();
    // The realtime socket closes and every message held in this tab is dropped.
    runSignOutHooks();
    router.replace("/sign-in");
    router.refresh();
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="md" className="max-w-full min-w-0 gap-2 px-1.5">
          <Avatar name={user.name} src={user.image} size="sm" decorative />
          {/* The name is the button's accessible name; visible from the sm breakpoint. */}
          <span className="sr-only max-w-40 min-w-0 truncate sm:not-sr-only sm:whitespace-nowrap">
            {user.name}
          </span>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent>
        <DropdownMenuLabel>
          <span className="block truncate font-medium text-ink">{user.name}</span>
          <span className="block truncate">{user.email}</span>
        </DropdownMenuLabel>
        <DropdownMenuSeparator />
        <DropdownMenuItem asChild>
          <NextLink href="/settings/account">Account settings</NextLink>
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => void signOut()}>Sign out</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** The signed-in frame: top bar with the account menu and theme switch. */
export function AppShell({ user, children }: { user: ShellUser; children: ReactNode }) {
  return (
    <div className="flex min-h-screen flex-col">
      <a
        href="#main"
        className="sr-only rounded-md bg-surface px-3 py-2 focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-50"
      >
        Skip to content
      </a>
      <header className="sticky top-0 z-30 border-b border-border bg-canvas">
        <div className="mx-auto flex h-12 max-w-5xl items-center justify-between gap-3 px-3 sm:px-6">
          <Brand href="/home" />
          <div className="flex items-center gap-2">
            <ThemeToggle />
            <AccountMenu user={user} />
          </div>
        </div>
      </header>
      <main
        id="main"
        tabIndex={-1}
        className="mx-auto w-full max-w-5xl flex-1 px-3 py-6 outline-none sm:px-6 sm:py-8"
      >
        {children}
      </main>
    </div>
  );
}
