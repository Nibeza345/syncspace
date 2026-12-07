"use client";

import { type ReactNode, useState } from "react";
import { Avatar } from "@/components/ui/avatar";
import { Badge, PresenceDot } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogActions,
  DialogClose,
  DialogContent,
  DialogTrigger,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { EmptyState, Skeleton, Spinner } from "@/components/ui/feedback";
import { FormField, Input, Label } from "@/components/ui/form";
import { Link } from "@/components/ui/link";
import { Surface } from "@/components/ui/surface";
import { ThemeToggle } from "@/components/ui/theme-toggle";
import { useToast } from "@/components/ui/toast";
import { Tooltip } from "@/components/ui/tooltip";
import { VisuallyHidden } from "@/components/ui/visually-hidden";
import { Brand } from "../shell/brand";

function Specimen({ title, children }: { title: string; children: ReactNode }) {
  const id = `specimen-${title.toLowerCase().replace(/[^a-z]+/g, "-")}`;
  return (
    <Surface as="section" aria-labelledby={id} className="flex flex-col gap-3">
      <h2 id={id} className="text-sm font-semibold tracking-wide text-ink-muted uppercase">
        {title}
      </h2>
      <div className="flex flex-wrap items-center gap-3">{children}</div>
    </Surface>
  );
}

const SWATCHES = [
  "canvas",
  "surface",
  "sunken",
  "border",
  "border-strong",
  "ink",
  "ink-muted",
  "ink-subtle",
  "live",
  "danger",
  "warning",
] as const;

const SWATCH_CLASS: Record<(typeof SWATCHES)[number], string> = {
  canvas: "bg-canvas",
  surface: "bg-surface",
  sunken: "bg-sunken",
  border: "bg-border",
  "border-strong": "bg-border-strong",
  ink: "bg-ink",
  "ink-muted": "bg-ink-muted",
  "ink-subtle": "bg-ink-subtle",
  live: "bg-live",
  danger: "bg-danger",
  warning: "bg-warning",
};

export function Showcase() {
  const toast = useToast();
  const [agreed, setAgreed] = useState(true);
  return (
    <div className="min-h-screen">
      <header className="sticky top-0 z-30 border-b border-border bg-canvas">
        <div className="mx-auto flex h-12 max-w-5xl items-center justify-between px-3 sm:px-6">
          <Brand />
          <ThemeToggle />
        </div>
      </header>
      <main className="mx-auto flex max-w-5xl flex-col gap-4 px-3 py-6 sm:px-6">
        <div className="flex flex-col gap-1">
          <h1 className="text-xl font-semibold tracking-tight">Design system</h1>
          <p className="text-base text-ink-muted">
            Core components in every state. See docs/design/DESIGN_SYSTEM.md.
          </p>
        </div>

        <Specimen title="Colour">
          <ul className="grid w-full grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-6">
            {SWATCHES.map((name) => (
              <li key={name} className="flex items-center gap-2 text-sm">
                <span
                  aria-hidden="true"
                  className={`size-6 rounded-sm border border-border ${SWATCH_CLASS[name]}`}
                />
                {name}
              </li>
            ))}
          </ul>
        </Specimen>

        <Specimen title="Type">
          <div className="flex w-full flex-col gap-2">
            <p className="text-2xl font-semibold tracking-tight">Interface heading, 28 px</p>
            <p className="text-md">Body text for reading, 16 px.</p>
            <p className="text-base">Interface text, 14 px: the default.</p>
            <p className="text-sm text-ink-muted">Secondary text, 13 px.</p>
            <p className="font-serif text-lg">
              Documents are set in Newsreader, a serif for long reading.
            </p>
            <p>
              <code className="rounded-sm bg-sunken px-1 font-mono text-sm">pnpm test:e2e</code> in
              JetBrains Mono.
            </p>
          </div>
        </Specimen>

        <Specimen title="Buttons">
          <Button variant="primary">Primary</Button>
          <Button>Secondary</Button>
          <Button variant="ghost">Ghost</Button>
          <Button variant="danger">Delete</Button>
          <Button variant="primary" loading>
            Saving
          </Button>
          <Button disabled>Disabled</Button>
          <Button size="sm">Small</Button>
          <Button size="lg" variant="primary">
            Large
          </Button>
        </Specimen>

        <Specimen title="Links">
          <p>
            Read the <Link href="/sign-in">sign-in page</Link> or{" "}
            <Link href="/sign-up">create an account</Link>.
          </p>
        </Specimen>

        <Specimen title="Form fields">
          <div className="grid w-full gap-4 sm:grid-cols-2">
            <FormField label="Display name" hint="Shown to your teammates.">
              {(control) => <Input {...control} defaultValue="Mei Tanaka" />}
            </FormField>
            <FormField label="Email" error="Enter a valid email address.">
              {(control) => <Input {...control} type="email" defaultValue="mei@" />}
            </FormField>
            <FormField label="Disabled">
              {(control) => <Input {...control} disabled defaultValue="Not editable" />}
            </FormField>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="showcase-plain">Plain label and input</Label>
              <Input id="showcase-plain" placeholder="Placeholder text" />
            </div>
          </div>
          <Checkbox
            label="Send me a summary of missed messages"
            checked={agreed}
            onCheckedChange={(value) => setAgreed(value === true)}
          />
          <Checkbox label="Disabled option" disabled />
        </Specimen>

        <Specimen title="Overlays">
          <Dialog>
            <DialogTrigger asChild>
              <Button>Open dialog</Button>
            </DialogTrigger>
            <DialogContent
              title="Leave the workspace?"
              description="You will lose access to its channels and documents."
            >
              <DialogActions>
                <DialogClose asChild>
                  <Button>Cancel</Button>
                </DialogClose>
                <DialogClose asChild>
                  <Button variant="danger">Leave</Button>
                </DialogClose>
              </DialogActions>
            </DialogContent>
          </Dialog>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button>Open menu</Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start">
              <DropdownMenuLabel>Message</DropdownMenuLabel>
              <DropdownMenuItem>Copy link</DropdownMenuItem>
              <DropdownMenuItem>Edit</DropdownMenuItem>
              <DropdownMenuItem disabled>Pin (unavailable)</DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem tone="danger">Delete</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <Tooltip content="Copies a link to this message">
            <Button variant="ghost">Hover or focus me</Button>
          </Tooltip>
          <Button onClick={() => toast({ title: "Profile saved" })}>Show toast</Button>
          <Button
            onClick={() =>
              toast({ title: "Could not save", description: "Try again.", tone: "danger" })
            }
          >
            Show error toast
          </Button>
        </Specimen>

        <Specimen title="People and status">
          <Avatar name="Mei Tanaka" presence="online" />
          <Avatar name="Ade Okafor" presence="away" size="lg" />
          <Avatar name="Lin" presence="offline" size="sm" />
          <span className="flex items-center gap-1.5 text-sm">
            <PresenceDot status="online" /> Online
          </span>
          <span className="flex items-center gap-1.5 text-sm">
            <PresenceDot status="away" /> Away
          </span>
          <span className="flex items-center gap-1.5 text-sm">
            <PresenceDot status="offline" /> Offline
          </span>
          <Badge>Guest</Badge>
          <Badge tone="live">Live</Badge>
          <Badge tone="warning">Archived</Badge>
          <Badge tone="danger">Removed</Badge>
        </Specimen>

        <Specimen title="Loading and empty">
          <Spinner label="Loading messages" />
          <div className="flex w-56 flex-col gap-2">
            <Skeleton className="h-4 w-3/4" />
            <Skeleton className="h-4" />
            <Skeleton className="h-4 w-1/2" />
          </div>
          <EmptyState
            className="w-full"
            headingLevel={3}
            title="No messages yet"
            description="Start the conversation."
            action={<Button variant="primary">Write a message</Button>}
          />
          <VisuallyHidden>This sentence is only for screen readers.</VisuallyHidden>
        </Specimen>
      </main>
    </div>
  );
}
