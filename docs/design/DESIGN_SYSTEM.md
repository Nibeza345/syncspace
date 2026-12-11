# SyncSpace design system

| | |
|---|---|
| Status | Foundation (M1b) |
| Version | 1.2 (2026-12-11) — M2b: invitation screens; sidebar links do not prefetch |
| Related | [ADR 0015](../adr/0015-radix-ui-primitives.md) · [Architecture](../architecture/ARCHITECTURE.md) · [Roadmap M1](../ROADMAP.md) |
| Code | `apps/web/src/styles/tokens.css`, `apps/web/src/app/globals.css`, `apps/web/src/components/ui/` |
| Showcase | `/showcase` (development and test only; `404` when `APP_ENV=production`) |

## 1. Principles

1. **Colour means liveness.** One vivid colour, `live`, marks things that are
   happening now: someone online, a live indicator. It is never decoration,
   never a brand accent and never a button colour. Danger and warning colours
   appear only where something is destructive or needs attention. Everything
   else is warm neutrals and ink.
2. **Borders, not shadows.** Panels are separated by 1 px borders. The single
   shadow token is for floating layers (menus, dialogs, toasts), which must
   read as above the page.
3. **Compact and calm.** A 14 px interface base size, a 4 px grid, small
   radii and short motion. The interface is a tool used all day.
4. **Accessible by construction.** Every pair of text and background tokens
   is tested for WCAG 2.2 AA contrast in both themes; every component works
   from the keyboard and shows the same focus ring.

## 2. Tokens

Tokens are CSS custom properties defined once, in
`apps/web/src/styles/tokens.css`, the only file in `apps/web` that contains
colour values. `globals.css` maps them into Tailwind's theme (`@theme
inline`), so components use utilities such as `bg-surface` or
`text-ink-muted`. Tailwind's default palette is removed (`--color-*:
initial`): `bg-slate-900` does not compile to anything.

`apps/web/test/design-tokens.unit.test.ts` enforces both rules: it fails on
any hex value, colour function, default-palette or `white`/`black` utility, or
arbitrary colour value anywhere under `apps/web/src` except `tokens.css`, and
it checks every contrast pair below in both themes.

### 2.1 Colour

| Token | Utility | Light | Dark | Use |
|---|---|---|---|---|
| `--ss-canvas` | `bg-canvas` | `#faf9f6` | `#141311` | Page background |
| `--ss-surface` | `bg-surface` | `#ffffff` | `#1c1a17` | Panels, inputs, menus |
| `--ss-sunken` | `bg-sunken` | `#f3f1ec` | `#100f0d` | Read-only fields, skeletons, code |
| `--ss-hover` | `bg-hover` | `#eeebe4` | `#2a2723` | Hover and highlighted menu items |
| `--ss-border` | `border-border` | `#e4e0d8` | `#322f2a` | Decorative separation (panels, dividers) |
| `--ss-border-strong` | `border-border-strong` | `#8c8579` | `#7f786d` | Boundaries of interactive controls (≥ 3:1) |
| `--ss-ink` | `text-ink` | `#1c1a17` | `#f3f0e9` | Primary text and icons; primary button fill |
| `--ss-ink-muted` | `text-ink-muted` | `#57524a` | `#b5afa4` | Secondary text |
| `--ss-ink-subtle` | `text-ink-subtle` | `#6b655b` | `#a19b90` | Placeholders, tertiary text (still ≥ 4.5:1) |
| `--ss-ink-inverse` | `text-ink-inverse` | `#faf9f6` | `#141311` | Text on an ink fill |
| `--ss-live` | `bg-live`, `text-live` | `#087a50` | `#34d399` | **Live state only** |
| `--ss-live-soft` | `bg-live-soft` | `#e2f3ea` | `#10291f` | Background of a live badge; text selection |
| `--ss-danger` | `bg-danger`, `text-danger` | `#b42318` | `#f97066` | Destructive actions, errors |
| `--ss-danger-soft` | `bg-danger-soft` | `#fdecea` | `#2e1512` | Error summary background |
| `--ss-on-danger` | `text-on-danger` | `#ffffff` | `#141311` | Text on a danger fill |
| `--ss-warning` | `text-warning` | `#8a5300` | `#f2b544` | Something needs attention |
| `--ss-warning-soft` | `bg-warning-soft` | `#fbf0dc` | `#2b2110` | Background of a warning badge |
| `--ss-focus` | `outline-focus` | `#1c1a17` | `#f3f0e9` | Focus ring |
| `--ss-scrim` | `bg-scrim` | ink at 40 % | black at 60 % | Dialog backdrop |

Contrast requirements, all asserted by the unit test in both themes:

- **4.5:1** for `ink`, `ink-muted`, `ink-subtle`, `danger`, `warning` and
  `live` on `canvas`, `surface`, `sunken` and `hover`; `ink-inverse` on
  `ink`; `on-danger` on `danger`; each soft background with its text colour.
- **3:1** for `border-strong`, `focus`, `live` and `danger` against every
  background (WCAG 1.4.11, non-text contrast).

### 2.2 Typography

All three families are variable fonts under the SIL Open Font License 1.1,
installed from Fontsource and served by the app itself (`font-src 'self'`; no
third-party font host).

| Token | Family | Package | Use |
|---|---|---|---|
| `--font-sans` (`font-sans`) | Inter Variable | `@fontsource-variable/inter` 5.3.1 (OFL-1.1) | Interface |
| `--font-serif` (`font-serif`) | Newsreader Variable | `@fontsource-variable/newsreader` 5.3.1 (OFL-1.1) | Documents (M4), the landing headline |
| `--font-mono` (`font-mono`) | JetBrains Mono Variable | `@fontsource-variable/jetbrains-mono` 5.3.1 (OFL-1.1) | Code |

Type scale (size / line height). The default is `text-base`.

| Utility | Size | Line height | Use |
|---|---|---|---|
| `text-xs` | 12 px | 16 px | Badges, avatar initials |
| `text-sm` | 13 px | 20 px | Labels, hints, secondary lines |
| `text-base` | 14 px | 20 px | Interface default |
| `text-md` | 16 px | 24 px | Section headings, reading text |
| `text-lg` | 18 px | 28 px | Dialog titles |
| `text-xl` | 22 px | 28 px | Page titles |
| `text-2xl` | 28 px | 36 px | Display |

Weights: 400 for text, 500 for labels and buttons, 600 for headings.

### 2.3 Spacing, radius, elevation

- **Spacing**: Tailwind's `--spacing` of 4 px, so `p-1` is 4 px and `gap-3`
  is 12 px. Use whole steps; half steps (`p-0.5`, `px-2.5`) only inside
  small controls.
- **Radius**: `rounded-sm` 4 px (badges, checkboxes, menu items),
  `rounded-md` 6 px (buttons, inputs, menus), `rounded-lg` 8 px (panels,
  dialogs), `rounded-full` (presence dots). Other radius utilities are
  removed.
- **Elevation**: borders. `shadow-overlay` is the only shadow and is used by
  menus, dialogs and toasts. Other shadow utilities are removed.

### 2.4 Motion

| Token | Value | Use |
|---|---|---|
| default transition | 120 ms, `cubic-bezier(0.2, 0, 0, 1)` | Colour changes on hover and state |
| `animate-overlay-in` | 160 ms fade | Backdrops, tooltips |
| `animate-content-in` | 160 ms fade and 4 px rise | Dialogs, menus, toasts |
| `animate-spin` | 0.8 s per turn | Spinner (continuous by nature) |
| `animate-pulse` | 1.6 s | Skeleton |

Nothing state-changing takes longer than 200 ms. With
`prefers-reduced-motion: reduce`, every animation and transition is cut to
0.01 ms (`globals.css`); the spinner then shows as a static ring next to its
text label.

## 3. Focus and keyboard

- One focus indicator everywhere: `:focus-visible` draws a 2 px solid
  `--ss-focus` outline with a 2 px offset. It shows for keyboard focus, not
  for mouse clicks. The E2E suite asserts it on a button.
- Tab order follows the reading order. The app shell starts with a
  "Skip to content" link.
- Composite widgets use arrow keys (menus, the theme switch); dialogs trap
  focus and return it to the trigger; Escape closes every overlay.
- After a failed form submit, focus moves to the first invalid field, or to
  the error summary when the error is not about a field.

## 4. Components

All components live in `apps/web/src/components/ui/`. They are browser code:
they import only React, Radix UI, Next.js and `@syncspace/contracts`
(ESLint enforces it). Interactive primitives come from Radix UI
([ADR 0015](../adr/0015-radix-ui-primitives.md)); the styling is ours.

| Component | File | Behaviour and keyboard | States |
|---|---|---|---|
| Button | `button.tsx` | Native `<button>`, `type="button"` unless set; `asChild` renders a link with button styles (Radix Slot). Enter and Space activate. | `primary` (ink fill), `secondary` (bordered), `ghost`, `danger`; sizes `sm` 28 px, `md` 32 px, `lg` 40 px, `icon` 28 × 28 px (needs an `aria-label`); `disabled`; `loading` shows a spinner, disables the button and sets `aria-busy` |
| Link | `link.tsx` | Next.js link, always underlined so it does not rely on colour | Hover strengthens the underline |
| Input | `form.tsx` | Native input with a `border-strong` boundary | `aria-invalid` (danger border), `disabled`, `readOnly` (sunken) |
| Label | `form.tsx` | Radix Label; clicking focuses the control | — |
| Form field | `form.tsx` | `FormField` wires label, control, hint and error: the label targets the control, hint and error form its `aria-describedby`, an error sets `aria-invalid` | Hint; error with an icon and text (not colour alone) |
| Checkbox | `checkbox.tsx` | Radix Checkbox with its label; Space toggles | Checked (ink fill), unchecked, disabled |
| Surface | `surface.tsx` | Bordered panel; renders `section`, `article` or `aside` when given | Padded or flush |
| Dialog | `dialog.tsx` | Radix Dialog: modal, focus trapped, Escape and the close buttons dismiss, focus returns to the trigger; title and description are announced | Open with backdrop |
| Dropdown menu | `dropdown-menu.tsx` | Radix DropdownMenu, non-modal: Enter, Space or ArrowDown open; arrows move; typing jumps; Escape or Tab close and return focus | Items, `danger` items, disabled items, labels, separators |
| Tooltip | `tooltip.tsx` | Radix Tooltip on hover and keyboard focus (400 ms delay); Escape dismisses. A hint only, never the sole carrier of information | — |
| Toast | `toast.tsx` | Radix Toast through `useToast()`: a live region announces it (polite; assertive for `danger`), it closes after 5 s, by swipe, Escape or its close button; F8 focuses the toast region | `neutral`, `danger` |
| Avatar | `avatar.tsx` | Radix Avatar: the picture, else initials. The name is its accessible label, or it is hidden when the name is already next to it (`decorative`) | Sizes `sm` 24 px, `md` 32 px, `lg` 40 px; optional presence dot |
| Badge | `badge.tsx` | Short status text | `neutral`, `live` (live state only), `warning`, `danger` |
| Presence dot | `badge.tsx` | Online: filled `live` dot. Away: hollow `live` ring. Offline: filled `border-strong` dot. Shape differs as well as colour, and the status is given as text to assistive technology | `online`, `away`, `offline` |
| Spinner | `feedback.tsx` | `role="status"` with a text label; decorative inside a loading button | — |
| Skeleton | `feedback.tsx` | Pulsing placeholder, hidden from assistive technology; the region that loads announces "Loading …" itself | — |
| Empty state | `feedback.tsx` | Heading (level chosen by the page), description and an optional next step | — |
| Theme toggle | `theme-toggle.tsx` | Radix ToggleGroup with three labelled options (System, Light, Dark): one Tab stop, arrows move, Space or Enter select | Selected option filled |
| Visually hidden | `visually-hidden.tsx` | Text for assistive technology only (Radix VisuallyHidden; the `sr-only` utility does the same in markup) | — |

## 5. Themes

- **Default: the system preference.** `prefers-color-scheme` selects light
  or dark; `color-scheme` is set so form controls and scrollbars match.
- **Override**: the theme toggle stores `light` or `dark` in
  `localStorage` under `syncspace-theme` and sets `data-theme` on `<html>`.
  Choosing System removes both.
- **No flash**: a small inline script in `<head>`, carrying the request's CSP
  nonce, applies the stored choice before the first paint
  (`apps/web/src/lib/theme.ts`). The E2E test reloads with the application's
  JavaScript blocked and still gets the stored theme.

## 6. Layout and responsiveness

- Screens work from **360 px** wide without horizontal scrolling (asserted
  for sign-in, sign-up and the showcase). Content width is at most 1024 px
  (`max-w-5xl`); forms at most 448 px.
- Outside a workspace (home, onboarding, account and organization
  settings) the shell is a 48 px top bar (wordmark, theme toggle, account
  menu) over the page. On narrow screens the account button shows the avatar
  only; the name remains its accessible name.
- Inside a workspace (`/w/{workspaceId}/…`) a 256 px sidebar holds the
  workspace switcher (organization and workspace names; a menu of every
  workspace the user belongs to, grouped by organization), the page links,
  placeholders for channels and documents, the account menu and the theme
  toggle. Below the `md` breakpoint (768 px) the sidebar becomes a drawer
  (Radix Dialog) opened from a top bar; it closes on navigation. Asserted at
  360 px for the overview, members and settings pages.
- Controls appear only where the policy allows them: the API returns
  `permissions` and per-member `actions` (API.md §2), and the interface
  never compares roles (lint rule `syncspace/no-role-comparison`).
- Sidebar links do not prefetch (`prefetch={false}`): every page is rendered
  per request and never cached, so a prefetch is a full server render the
  user may never open.
- Role badges are neutral: the signal colour is for live state only, and
  nothing in M2a is live.

## 7. Screens (M1b, M2a)

| Route | Content | States |
|---|---|---|
| `/` | Landing: headline, sign-up and sign-in links; a signed-in visitor is redirected to `/home` | — |
| `/sign-up`, `/sign-in` | One form each | Submitting (button spinner), field errors next to fields, a form error summary (wrong credentials, rate limited, network), redirect to `/home` on success |
| `/home` | Redirects to the last workspace used (cookie `syncspace-last-workspace`, re-checked against the memberships), else the first; with none, the empty state "You are not in a workspace yet" with "Create an organization" | — |
| `/onboarding` | Organization name, address (slug) with live availability feedback (debounced, announced in a polite live region), first workspace name; lands in the new workspace | Checking, available, taken or reserved; field errors |
| `/w/{id}` | Workspace overview: empty states for channels and documents, link to members | — |
| `/w/{id}/members` | Members with role badges; "Change role…" (dialog listing the roles the policy offers) and "Remove…" (confirmation) per member where allowed; "Leave workspace" | Loading skeletons, error with retry, toasts, "Load more" |
| `/w/{id}/members` → Invite people | Dialog: expiry (1, 7 or 30 days) and maximum uses; on success the link, shown once, with "Copy link" and a note that it will not be shown again | Field errors, toast on copy; focus returns to the button |
| `/w/{id}/invitations` | Tabs "Members" and "Invitations" (owners and admins); invitations with status (Active, Expired, Revoked, Used up), uses, expiry and creator; revoke after confirmation | Loading, empty, error with retry, "Load more" |
| `/invite` | Takes the credential from the fragment into `sessionStorage` and strips it from the address bar. Signed out: sign-in and sign-up, which return here (`?next=/invite`). Signed in: the preview and "Join workspace"; already a member: a link to the workspace; invalid: one neutral message | Loading, invalid, already a member, error with retry |
| `/w/{id}/settings` | Owners: rename (name, address) and delete with typed confirmation; others see why they cannot | Field errors, toasts |
| `/w/{id}/audit` | Owners and admins: the audit log, newest first, people named from `users` (former members keep their names) | Loading, empty, "Load older entries" |
| `/o/{id}/settings` | Organization owners: rename and delete, members (role and removal), workspaces (open, claim ownership of one not joined, create), organization audit log. Members see the workspaces they belong to | Loading, toasts, confirmations |
| `/settings/account` | Profile (name; email read-only), change password, sessions with sign-out per session and "Sign out all other sessions" | Loading skeletons, error with retry, success toasts, a confirmation dialog before signing a session out |

Signed-out visitors are redirected from app routes to `/sign-in`. A
workspace or organization the caller cannot see renders the 404 page, the
same as an unknown ID.

## 8. Screenshots

Refreshed with `pnpm --filter @syncspace/web screenshots` (needs a build and
the Compose services), which writes fourteen images (the link in the dialog image belongs to a
throwaway test database that is dropped after the run):

| Screen | Light | Dark |
|---|---|---|
| Showcase | [showcase-light.png](screenshots/showcase-light.png) | [showcase-dark.png](screenshots/showcase-dark.png) |
| Sign in | [sign-in-light.png](screenshots/sign-in-light.png) | [sign-in-dark.png](screenshots/sign-in-dark.png) |
| Account settings | [account-light.png](screenshots/account-light.png) | [account-dark.png](screenshots/account-dark.png) |
| Workspace shell | [workspace-shell-light.png](screenshots/workspace-shell-light.png) | [workspace-shell-dark.png](screenshots/workspace-shell-dark.png) |
| Members | [members-light.png](screenshots/members-light.png) | [members-dark.png](screenshots/members-dark.png) |
| Invite dialog with a link | [invite-dialog-light.png](screenshots/invite-dialog-light.png) | [invite-dialog-dark.png](screenshots/invite-dialog-dark.png) |
| Invitation preview | [invite-preview-light.png](screenshots/invite-preview-light.png) | [invite-preview-dark.png](screenshots/invite-preview-dark.png) |

## 9. Verification

| Requirement | Test |
|---|---|
| Tokens defined once; no hard-coded colours (M1 criterion 13) | `design-tokens.unit.test.ts` › "uses colours only through the tokens", "detects a hard-coded colour" |
| Contrast 4.5:1 text, 3:1 boundaries, both themes (criterion 14) | `design-tokens.unit.test.ts` › "light: … is at least 4.5:1" and the other 95 pair cases |
| System preference, persistent override, no flash (criterion 14) | `ui.spec.ts` › "follows the system preference until overridden, and the override persists without a flash" |
| Keyboard operation and visible focus (criterion 15) | `ui.spec.ts` › "every showcase control is reachable, shows a focus ring and works from the keyboard", "sign up, open the account menu and sign out without a pointer" |
| axe, zero serious or critical violations, both themes (criterion 15) | `ui.spec.ts` › "sign-in, sign-up, account and showcase have no serious violations (light)" and "(dark)", including an open dialog and menu and `/home` |
| Invitation screens (M2b): axe in both themes, keyboard, 360 px | `invitations-ui.spec.ts` › "invite page signed out, preview, dialog with a link and the tab (light)" and "(dark)", "the invite dialog works from the keyboard", "works from 360 px" |
| Tenancy screens: axe in both themes, keyboard-only onboarding and switching, 360 px drawer (M2a) | `tenancy-ui.spec.ts` › "onboarding, shell, members, settings, audit and organization settings: no serious violations (light)" and "(dark)" (with the role dialog and the switcher open), "sign up, create an organization, land in the shell and switch workspaces, keyboard only", "works from 360 px: the sidebar becomes a drawer" |
| 360 px | `ui.spec.ts` › "works from 360 px wide without horizontal scrolling" |
