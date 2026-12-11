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
- Inside a workspace (`/w/{workspaceId}/…`) a 256 px sidebar holds, from the
  top: the workspace switcher (organization and workspace names; its menu
  lists Members, Invitations, Audit log, Workspace settings and Organization
  settings, each only when the policy allows it, then every workspace the
  user belongs to, grouped by organization); **Channels** with the browse
  and create actions; **Direct messages** with the new-message action; and,
  at the bottom, the account menu and the theme toggle. Below the `md`
  breakpoint (768 px) the sidebar becomes a drawer (Radix Dialog) opened
  from a top bar; it closes on navigation. Asserted at 360 px for the
  conversation view, the channel browser, members and settings.
- A conversation fills the viewport (`100dvh`): the header and the composer
  stay in place and only the message list scrolls, so the page itself never
  scrolls and the composer is always reachable.
- Controls appear only where the policy allows them: the API returns
  `permissions` and per-member `actions` (API.md §2), and the interface
  never compares roles (lint rule `syncspace/no-role-comparison`).
- Sidebar links do not prefetch (`prefetch={false}`): every page is rendered
  per request and never cached, so a prefetch is a full server render the
  user may never open.
- Role badges are neutral: the signal colour is for live state only (§7.1
  lists every use).

## 7. Screens (M1b, M2, M3c)

| Route | Content | States |
|---|---|---|
| `/` | Landing: headline, sign-up and sign-in links; a signed-in visitor is redirected to `/home` | — |
| `/sign-up`, `/sign-in` | One form each | Submitting (button spinner), field errors next to fields, a form error summary (wrong credentials, rate limited, network), redirect to `/home` on success |
| `/home` | Redirects to the last workspace used (cookie `syncspace-last-workspace`, re-checked against the memberships), else the first; with none, the empty state "You are not in a workspace yet" with "Create an organization" | — |
| `/onboarding` | Organization name, address (slug) with live availability feedback (debounced, announced in a polite live region), first workspace name; lands in the new workspace | Checking, available, taken or reserved; field errors |
| `/w/{id}` | Redirects to the conversation last opened in this workspace (cookie `syncspace-last-conversations`: IDs only, re-checked against the memberships), else the default channel, else the first conversation | With no conversation at all: the empty state "You are not in any conversation yet" with a link to the channel browser |
| `/w/{id}/c/{conversationId}` | The conversation: header (name, topic, member count, which opens the channel settings), message list, composer. See §7.1 | Loading, "No messages yet", error with "Try again", the neutral "This conversation is no longer available" when access is lost or it never existed; a public channel the reader has not joined shows its history with "Join channel" in place of the composer |
| `/w/{id}/channels` | Channel browser: the workspace's public channels with topic, member count and "Joined" or "Archived"; name-prefix search; "Join" or "Open"; "Create channel". Not found for roles without `channel.browse` (guests) | Loading, empty ("No public channels yet", "No channel matches"), error with retry, "Load more" |
| Create channel (dialog) | Name (lowercase letters, digits, hyphens), optional topic, public or private | Field errors; `NAME_TAKEN` explained next to the form |
| Channel settings (dialog) | About (rename, topic, make private), members (add through the people picker, remove with confirmation), leave, archive or unarchive, delete with confirmation; each section only when the policy allows it | Refusals in plain words: `LAST_MEMBER` ("A private channel must keep at least one member…"), `DEFAULT_CHANNEL` ("This is the workspace's default channel…"); toasts on success |
| New message (dialog) | People picker for one to eight people: one opens the direct message (the existing one if there is one), more a group | "Choose at least one person."; the ninth checkbox is disabled |
| `/w/{id}/members` | Members with role badges; "Change role…" (dialog listing the roles the policy offers) and "Remove…" (confirmation) per member where allowed; "Leave workspace" | Loading skeletons, error with retry, toasts, "Load more" |
| `/w/{id}/members` → Invite people | Dialog: expiry (1, 7 or 30 days) and maximum uses; on success the link, shown once, with "Copy link" and a note that it will not be shown again | Field errors, toast on copy; focus returns to the button |
| `/w/{id}/invitations` | Tabs "Members" and "Invitations" (owners and admins); invitations with status (Active, Expired, Revoked, Used up), uses, expiry and creator; revoke after confirmation | Loading, empty, error with retry, "Load more" |
| `/invite` | Takes the credential from the fragment into `sessionStorage` and strips it from the address bar. Signed out: sign-in and sign-up, which return here (`?next=/invite`). Signed in: the preview and "Join workspace"; already a member: a link to the workspace; invalid: one neutral message | Loading, invalid, already a member, error with retry |
| `/w/{id}/settings` | Owners: rename (name, address) and delete with typed confirmation; others see why they cannot | Field errors, toasts |
| `/w/{id}/audit` | Owners and admins: the audit log, newest first, people named from `users` (former members keep their names) | Loading, empty, "Load older entries" |
| `/o/{id}/settings` | Organization owners: rename and delete, members (role and removal), workspaces (open, claim ownership of one not joined, create), organization audit log. Members see the workspaces they belong to | Loading, toasts, confirmations |
| `/settings/account` | Profile (name; email read-only), change password, sessions with sign-out per session and "Sign out all other sessions" | Loading skeletons, error with retry, success toasts, a confirmation dialog before signing a session out |

### 7.1 Messaging

Files in `apps/web/src/features/messaging/`. Everything is built from the
tokens and components above; nothing here adds a colour.

**The signal colour.** Messaging is the first place the interface is live,
so it is the first use of `live`. It marks exactly these things, each of
which says "something happened here that you have not seen", and nothing
else in the product may use it:

| Use | Appearance | Not colour alone |
|---|---|---|
| Unread count in the sidebar | `text-live` on `bg-live-soft`, squared corners, the exact count up to 99, then "99+" | The conversation's name is also set in semibold `ink`, and the link's accessible name ends with "3 unread messages" |
| Mention count in the sidebar | `text-live` with a `border-live` outline, fully rounded, "@" before the count | Different shape and the "@"; the accessible name adds "1 mention" |
| "New messages" divider in the list | `text-live` label between two `bg-live` rules | The words "New messages" |

A mention of the reader inside a message is not live state and stays
neutral (`bg-hover`, semibold). The connection status line is a warning,
not live state: `text-warning` on `bg-warning-soft`.

**Sidebar entries.** 32 px rows: `#` (or the initial for a direct message),
the name truncated with an ellipsis, then the badges. Read: `ink-muted`,
regular. Unread: `ink`, semibold, badges. Current: `bg-hover` and
`aria-current="page"`. The badges are `aria-hidden`; the counts are in the
link's name.

**Message list** (`message-list.tsx`). A `role="log"` region named
"Messages" with `aria-live="polite"`: new messages are announced when the
screen reader is idle and focus never moves. It is one Tab stop and scrolls
with the arrow keys.

- Messages by one author within five minutes form a group: avatar (32 px),
  name and time once, then the bodies. A new day starts with a centred day
  label ("Today", "Yesterday", or the date) between two rules. Times are in
  the reader's time zone, with the full date and time as the title.
- An edited message ends with "(edited)" in `ink-subtle`. A deleted one is
  a tombstone in the same place: "This message was deleted." in italic
  `ink-subtle`, with no actions.
- A message being sent is in `ink-muted` with "Sending…"; a failed one is in
  `ink` with "Not sent." and the reason in `danger`, and the buttons Retry
  and Discard.
- Actions (Edit message, Delete message…) are a menu behind a 28 px
  "more" button at the right of the row: always in the tab order, visible
  on hover, on focus and while its menu is open, and at 60 % opacity on
  touch screens. Which entries exist comes from the `permissions` the API
  returned for the conversation. Editing happens in place: Enter saves,
  Shift+Enter adds a line, Escape cancels, and focus returns to the
  composer. Deleting asks first.
- On opening, the list is at the "New messages" divider when there is
  unread history, else at the end. It follows new messages only while the
  reader is at the end; otherwise a "Jump to latest" button appears above
  the composer ("New messages · Jump to latest" when something arrived
  since). Scrolling to
  the top loads the previous page and keeps the row being read exactly
  where it was. At most 500 messages are in the DOM: the window moves with
  the reader.
- Message text is rendered by our own parser into React elements (bold,
  italic, strikethrough, inline code, code blocks, links, quotes, lists,
  mentions, line breaks); no HTML is ever parsed or injected. Links are
  underlined, open in a new tab and carry
  `rel="noopener noreferrer nofollow"`. Long words wrap; code blocks scroll
  sideways inside themselves.

**Composer** (`composer.tsx`). A text area that grows with its content up
to 200 px and then scrolls, a primary "Send" button, and the hint "Enter to
send, Shift+Enter for a new line, @ to mention someone." It has focus when a
conversation opens (not on touch screens, where that would raise the
keyboard) and gets it back after an edit. Enter sends unless an input
method is composing. From 3,800 characters a counter appears ("3,990 /
4,000"); past 4,000 it turns `danger`, the button is disabled and Enter
explains instead of sending. Typing `@` at the start of a word opens a
list of the conversation's members above the box (`role="listbox"`, the
active option tracked with `aria-activedescendant`): Up and Down move,
Enter or Tab choose, Escape closes it and keeps the text. Up in an empty
box edits the reader's last message. Where the reader cannot post
(archived channel, not a member) a sentence replaces the box.

**Connection status line** (`connection-status.tsx`). Nothing is shown
while the connection is fine. Otherwise one line above the page content, in
a `role="status"` region: "Reconnecting… New messages will appear when the
connection is back.", "You are offline. SyncSpace will reconnect when the
network is back.", or the reason with a button when the tab must act
("Reconnect this tab", "Reload"). A first connection that takes under
1.5 s shows nothing.

Signed-out visitors are redirected from app routes to `/sign-in`. A
workspace or organization the caller cannot see renders the 404 page, the
same as an unknown ID.

## 8. Screenshots

Refreshed with `pnpm --filter @syncspace/web screenshots` (needs a build and
the Compose services), which writes eighteen images (the link in the dialog image belongs to a
throwaway test database that is dropped after the run):

| Screen | Light | Dark |
|---|---|---|
| Showcase | [showcase-light.png](screenshots/showcase-light.png) | [showcase-dark.png](screenshots/showcase-dark.png) |
| Sign in | [sign-in-light.png](screenshots/sign-in-light.png) | [sign-in-dark.png](screenshots/sign-in-dark.png) |
| Account settings | [account-light.png](screenshots/account-light.png) | [account-dark.png](screenshots/account-dark.png) |
| Workspace shell (a new workspace, in its empty default channel) | [workspace-shell-light.png](screenshots/workspace-shell-light.png) | [workspace-shell-dark.png](screenshots/workspace-shell-dark.png) |
| Conversation, with unread and mention badges in the sidebar | [conversation-light.png](screenshots/conversation-light.png) | [conversation-dark.png](screenshots/conversation-dark.png) |
| Channel browser | [channel-browser-light.png](screenshots/channel-browser-light.png) | [channel-browser-dark.png](screenshots/channel-browser-dark.png) |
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
| Messaging screens (M3c): axe in both themes with every overlay and state open | `messaging-screens.spec.ts` › "conversation, dialogs, mention list and channel browser have no serious axe violations (light)" and "(dark)": the conversation with a mention, an edit, a tombstone, lists, quotes and code; pending and failed sends; the mention list; inline edit; the message menu and delete confirmation; channel settings, create channel, new message, the workspace menu; the offline status line; the channel browser; the "no longer available" state |
| Messaging: keyboard only, polite log, focus | `messaging-ui.spec.ts` › "J1: sign up, name the organization, land in #general, send a first message and find it after a reload, keyboard only", "edit own message inline (Up arrow, Escape cancels), delete with confirmation; both show in the other browser", "mention autocomplete by keyboard: …"; `messaging-screens.spec.ts` › "the message list is a polite log; a new message never takes focus from the composer", "create a channel from the sidebar by keyboard; …", "a new message to one person opens a DM, to two a group; …" |
| Messaging at 360 px | `messaging-screens.spec.ts` › "works at 360 px: no sideways scrolling, the composer stays on screen, and the drawer holds the conversations" |
| Unread and mention badges, "99+" | `messaging-state.spec.ts` › "criterion 8: badges are exact for 0, 1 and 150 unread ("99+"), and reading in one tab clears the badge in a second tab within 1 s"; `messaging-ui.spec.ts` › "mention autocomplete by keyboard: …" (the "@1" badge) |
| Signal colour contrast on every background it is used on | `design-tokens.unit.test.ts` (the `live` pairs, including `live` on `live-soft`) |
