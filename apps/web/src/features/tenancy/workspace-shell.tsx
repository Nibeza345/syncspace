"use client";

import { Dialog as DialogPrimitive } from "radix-ui";
import NextLink from "next/link";
import { usePathname } from "next/navigation";
import { type ReactNode, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ThemeToggle } from "@/components/ui/theme-toggle";
import { AccountMenu, type ShellUser } from "../shell/app-shell";

export const LAST_WORKSPACE_COOKIE = "syncspace-last-workspace";

export interface SwitcherOrganization {
  id: string;
  name: string;
  workspaces: { id: string; name: string }[];
}

export interface ShellWorkspace {
  id: string;
  name: string;
  organizationId: string;
  organizationName: string;
  permissions: string[];
}

export interface WorkspaceShellProps {
  user: ShellUser;
  workspace: ShellWorkspace;
  organizations: SwitcherOrganization[];
  /** Organization settings link, when the caller may manage the organization. */
  canManageOrganization: boolean;
  children: ReactNode;
}

function Chevron() {
  return (
    <svg
      viewBox="0 0 16 16"
      className="size-4 shrink-0 text-ink-muted"
      fill="none"
      aria-hidden="true"
    >
      <path d="M5 6.5 8 9.5l3-3" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

/**
 * Lists every workspace the user belongs to, grouped by organization. A
 * Radix menu: Enter or ArrowDown opens it, arrows move, Enter switches.
 */
function WorkspaceSwitcher({
  workspace,
  organizations,
}: {
  workspace: ShellWorkspace;
  organizations: SwitcherOrganization[];
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-hover"
        >
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="truncate text-sm text-ink-muted">{workspace.organizationName}</span>
            <span className="truncate font-semibold text-ink">{workspace.name}</span>
            {/* The visible names lead the accessible name (WCAG 2.5.3). */}
            <span className="sr-only">Switch workspace</span>
          </span>
          <Chevron />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-64">
        {organizations.map((organization, index) => (
          <DropdownMenuGroup key={organization.id}>
            {index > 0 && <DropdownMenuSeparator />}
            <DropdownMenuLabel>{organization.name}</DropdownMenuLabel>
            {organization.workspaces.map((item) => {
              const current = item.id === workspace.id;
              return (
                <DropdownMenuItem key={item.id} asChild>
                  <NextLink
                    href={`/w/${item.id}`}
                    prefetch={false}
                    aria-current={current ? "page" : undefined}
                  >
                    <span className="flex-1 truncate">{item.name}</span>
                    {current && (
                      <svg viewBox="0 0 16 16" className="size-4" fill="none" aria-hidden="true">
                        <path
                          d="M3.5 8.5 6.5 11.5 12.5 4.5"
                          stroke="currentColor"
                          strokeWidth="1.5"
                          strokeLinecap="round"
                        />
                      </svg>
                    )}
                    {current && <span className="sr-only">(current)</span>}
                  </NextLink>
                </DropdownMenuItem>
              );
            })}
          </DropdownMenuGroup>
        ))}
        <DropdownMenuSeparator />
        <DropdownMenuItem asChild>
          <NextLink href="/onboarding" prefetch={false}>
            Create an organization
          </NextLink>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function NavLink({ href, children }: { href: string; children: ReactNode }) {
  const pathname = usePathname();
  const active = pathname === href;
  return (
    <NextLink
      href={href}
      // Every page here is rendered per request and never cached, so a
      // prefetch is a full server render the user may never use.
      prefetch={false}
      aria-current={active ? "page" : undefined}
      className={cn(
        "flex h-8 items-center rounded-md px-2 text-base",
        active ? "bg-hover font-medium text-ink" : "text-ink-muted hover:bg-hover hover:text-ink",
      )}
    >
      {children}
    </NextLink>
  );
}

function SectionPlaceholder({ title, text }: { title: string; text: string }) {
  return (
    <section aria-label={title} className="flex flex-col gap-1 px-2">
      <h2 className="text-xs font-semibold tracking-wide text-ink-muted uppercase">{title}</h2>
      <p className="text-sm text-ink-subtle">{text}</p>
    </section>
  );
}

function SidebarContent(props: Omit<WorkspaceShellProps, "children">) {
  const { workspace, organizations, user, canManageOrganization } = props;
  const base = `/w/${workspace.id}`;
  const can = (permission: string) => workspace.permissions.includes(permission);
  return (
    <div className="flex h-full flex-col gap-4 p-3">
      <WorkspaceSwitcher workspace={workspace} organizations={organizations} />
      <nav aria-label="Workspace" className="flex flex-col gap-0.5">
        <NavLink href={base}>Overview</NavLink>
        <NavLink href={`${base}/members`}>Members</NavLink>
        {can("audit.read") && <NavLink href={`${base}/audit`}>Audit log</NavLink>}
        {can("workspace.update") && <NavLink href={`${base}/settings`}>Workspace settings</NavLink>}
        {canManageOrganization && (
          <NavLink href={`/o/${workspace.organizationId}/settings`}>Organization settings</NavLink>
        )}
      </nav>
      <SectionPlaceholder title="Channels" text="Channels arrive with messaging." />
      <SectionPlaceholder title="Documents" text="Shared documents arrive later." />
      <div className="mt-auto flex items-center justify-between gap-2 border-t border-border pt-3">
        <AccountMenu user={user} />
        <ThemeToggle />
      </div>
    </div>
  );
}

/** The signed-in frame inside a workspace: sidebar on wide screens, a drawer on narrow ones. */
export function WorkspaceShell(props: WorkspaceShellProps) {
  const { workspace, children } = props;
  const [drawerOpen, setDrawerOpen] = useState(false);
  const pathname = usePathname();

  // Remember the last workspace for the next visit to /home.
  useEffect(() => {
    document.cookie = `${LAST_WORKSPACE_COOKIE}=${workspace.id}; Path=/; Max-Age=31536000; SameSite=Lax`;
  }, [workspace.id]);

  // Close the drawer after navigating.
  useEffect(() => setDrawerOpen(false), [pathname]);

  return (
    <div className="flex min-h-screen">
      <a
        href="#main"
        className="sr-only rounded-md bg-surface px-3 py-2 focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-50"
      >
        Skip to content
      </a>
      <aside
        aria-label="Workspace navigation"
        className="sticky top-0 hidden h-screen w-64 shrink-0 border-r border-border bg-canvas md:block"
      >
        <SidebarContent {...props} />
      </aside>
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-30 flex h-12 items-center gap-2 border-b border-border bg-canvas px-3 md:hidden">
          <DialogPrimitive.Root open={drawerOpen} onOpenChange={setDrawerOpen}>
            <DialogPrimitive.Trigger asChild>
              <Button variant="ghost" size="md" aria-label="Open navigation" className="px-2">
                <svg viewBox="0 0 16 16" className="size-4" fill="none" aria-hidden="true">
                  <path d="M2.5 4h11M2.5 8h11M2.5 12h11" stroke="currentColor" strokeWidth="1.5" />
                </svg>
              </Button>
            </DialogPrimitive.Trigger>
            <DialogPrimitive.Portal>
              <DialogPrimitive.Overlay className="fixed inset-0 z-40 bg-scrim data-[state=open]:animate-overlay-in" />
              <DialogPrimitive.Content className="fixed inset-y-0 left-0 z-50 w-72 max-w-[85vw] border-r border-border bg-canvas shadow-overlay data-[state=open]:animate-content-in">
                <DialogPrimitive.Title className="sr-only">Navigation</DialogPrimitive.Title>
                <DialogPrimitive.Description className="sr-only">
                  Switch workspace and move between pages.
                </DialogPrimitive.Description>
                <SidebarContent {...props} />
              </DialogPrimitive.Content>
            </DialogPrimitive.Portal>
          </DialogPrimitive.Root>
          <span className="truncate font-semibold">{workspace.name}</span>
        </header>
        <main
          id="main"
          tabIndex={-1}
          className="mx-auto w-full max-w-4xl flex-1 px-3 py-6 outline-none sm:px-6 sm:py-8"
        >
          {children}
        </main>
      </div>
    </div>
  );
}
