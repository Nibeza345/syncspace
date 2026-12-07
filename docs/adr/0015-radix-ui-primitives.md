# ADR 0015: Radix UI primitives for interactive components

- Status: Accepted
- Date: 2026-12-07

## Context

M1b introduces the design system foundation
([DESIGN_SYSTEM.md](../design/DESIGN_SYSTEM.md)). Its dialog, menu, tooltip,
toast, checkbox and toggle group must meet WCAG 2.2 AA: focus trapping and
restoration, roving focus with arrow keys, typeahead, Escape handling,
correct ARIA roles and states, live-region announcements and collision-aware
positioning. Writing and maintaining these behaviours by hand is a large and
error-prone job for a solo developer, and accessibility defects in them are
hard to notice without assistive technology.

ADR 0002 fixed the web stack (Next.js, React, Tailwind) but left the choice of
interactive primitives open.

## Decision

Use **Radix UI primitives** through the single `radix-ui` package, pinned
exactly (**1.8.2**, MIT, published 2026-12-04; checked with `npm view` on
2026-12-07). The newer 1.8.3 and 1.8.4 were published within the last day and
are refused by pnpm's release-age policy, as with Better Auth (ADR 0004).

- Radix provides behaviour and accessibility only; it ships no styles. Every
  component in `apps/web/src/components/ui/` styles the primitive with the
  design tokens through Tailwind.
- Only `apps/web` depends on it, and only browser components import it.
- Used today: Avatar, Checkbox, Dialog, DropdownMenu, Label, Slot, Toast,
  ToggleGroup, Tooltip, VisuallyHidden. Each is imported by name from the
  package, so unused primitives are left out of the client bundle.
- Dropdown menus are rendered non-modal by default: Radix's modal menu sets
  `aria-hidden` on the rest of the page while focusable elements remain there,
  which axe reports as `aria-hidden-focus`. Focus still moves into the menu
  and Escape or Tab closes it.

## Alternatives considered

- **Hand-written components.** Full control and no dependency, but every
  keyboard and screen-reader behaviour above would need to be built and
  tested by one person. Rejected on cost and risk.
- **React Aria Components (Adobe).** Excellent accessibility and
  internationalisation, but a larger API surface and its own styling and
  state conventions (render props, data attributes) that fit less directly
  with Tailwind utilities. A reasonable alternative; Radix is smaller for the
  components needed now.
- **Headless UI (Tailwind Labs).** Covers fewer of the needed primitives
  (no toast), so some would still be hand-written.
- **A styled kit (MUI, Mantine, Chakra).** Brings its own design language
  and runtime styling, against the token system and the "no hard-coded
  colours" rule.
- **shadcn/ui.** Generates copies of Radix-based components into the
  repository. The components here follow the same idea (Radix underneath,
  our styles on top) without a generator or its default visual language.

## Consequences

- Accessible behaviour comes from a widely used, maintained library; the E2E
  suite still verifies it (keyboard tests and axe in both themes).
- One more runtime dependency of `apps/web` with a large transitive set of
  `@radix-ui/*` packages, all MIT and from the same maintainers; the
  lockfile and `pnpm audit` cover them.
- Upgrades are deliberate: the version is pinned exactly and bumped with the
  E2E suite as the check.
- Radix sets inline `style` attributes for positioning, which is one reason
  the CSP allows `'unsafe-inline'` for styles (never for scripts).
