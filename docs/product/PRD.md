# SyncSpace — Product Requirements Document

| | |
|---|---|
| Status | Approved for MVP planning |
| Version | 1.1 (2026-12-11) — FR-062 (mention autocomplete) moves from M5 to M3; J1 step 4 describes the connection status line as built. 1.0 (2026-12-07) |
| Owner | Product owner / sole developer (GitHub: Nibeza345) |
| Related | [Architecture](../architecture/ARCHITECTURE.md) · [Roadmap](../ROADMAP.md) · [Permissions](../security/PERMISSIONS.md) |

## 1. Vision

Small teams split their work between a chat tool, a document tool and a task
tool, and lose context every time they switch. SyncSpace is one connected
workspace where a conversation, the document it is about and (later) the tasks
that come out of it live side by side, update in real time and share one
permission model.

**Product principles**

1. **Real time is the default.** Anything another person does appears without a
   refresh, and nothing is lost or duplicated when the network misbehaves.
2. **One permission model.** A person's access is decided by their role in a
   workspace and their membership of a channel or document. No hidden second
   system.
3. **Removing access works immediately.** When someone is removed, their open
   tabs stop receiving data within seconds.
4. **Small surface, done properly.** The MVP is narrow on purpose. Every
   feature in it is complete, tested and secure.

## 2. Personas

| Persona | Description | Primary goals | Typical role |
|---|---|---|---|
| **Amina — founder** | Runs a 12-person agency. Creates the organization and pays for it. | Set up quickly, invite the team, stay in control of who has access. | Organization owner, workspace owner |
| **Jonas — team lead** | Runs day-to-day work for one team. | Organize channels, keep meeting notes in shared documents, onboard and offboard people. | Workspace admin |
| **Mei — team member** | Designer. Lives in chat and documents all day, usually with several tabs open. | Never miss a message directed at her, co-edit documents without conflicts. | Member |
| **Priya — external collaborator** | Freelancer working with the agency on one project. | Take part in the one channel and document she needs, see nothing else. | Guest |

## 3. MVP scope

In scope:

- Email/password authentication with database-backed sessions.
- Organizations and workspaces.
- Invitations by link.
- Roles: owner, admin, member, guest.
- Public and private channels.
- Direct messages and group messages.
- Persistent message history.
- Real-time delivery.
- Message edit and delete.
- Read state and unread counts.
- Presence.
- Typing indicators.
- Collaborative rich-text documents with automatic persistence and snapshots.
- Document permissions.
- In-app mention notifications.

## 4. Deferred scope (post-MVP)

| Feature | Milestone | Notes |
|---|---|---|
| Threads | M6 | Replies attached to a root message |
| Reactions | M6 | Emoji reactions on messages |
| File uploads | M7 | Attachments on messages, images in documents, avatars |
| Search | M8 | Messages and documents, permission-aware |
| Projects and tasks | M9 | Task coordination linked to conversations and documents |
| Notification preferences | M10 | Per-conversation mute, do-not-disturb |
| Email delivery | M10 | Verification, password reset, invitation and digest emails |
| OAuth providers | M10 | Google and GitHub sign-in |

Consequences of deferring email delivery, accepted for the MVP:

- **A-01** Email addresses are not verified at sign-up.
- **A-02** There is no self-service password reset. A signed-in user can change
  their password. An operator can reset a password out of band.
- **A-03** Invitations are links that the inviter copies and shares; SyncSpace
  sends nothing.

Other MVP assumptions resolved in this document:

- **A-04** Mentions are supported in messages only. Mentions inside documents
  are post-MVP.
- **A-05** Read state is private. Other people do not see read receipts.
- **A-06** Group message membership is fixed at creation (3–9 people including
  the creator). To change the group, start a new one.
- **A-07** Messages are plain text with a restricted Markdown subset. There is
  no HTML and no rich embeds.
- **A-08** There is no self-service account deletion in the MVP; an operator
  performs it on request (see [SCHEMA.md](../database/SCHEMA.md) §5).
- **A-09** The UI is English only and targets current desktop and mobile
  browsers. There are no native apps.

## 5. User journeys

### J1 — Sign-up to first message

1. Amina opens SyncSpace and signs up with name, email and password (FR-001).
2. She is signed in immediately and asked to name her organization (FR-010).
3. SyncSpace creates the organization, a first workspace and a `#general`
   channel, and makes her owner of both (FR-010, FR-012).
4. She lands in `#general`, connected: the connection status line stays
   hidden, as it appears only when the connection is not healthy (FR-042).
5. She types a message and presses Enter. It appears instantly in a pending
   state and is confirmed with its server order (FR-034, FR-037).
6. She reloads the page. The message is still there (FR-035).

Success: from opening the site to a persisted first message in under two
minutes with no instructions.

### J2 — Invite a teammate

1. Jonas (admin) opens workspace settings → Invitations and creates a link for
   role "member", valid 7 days, 10 uses (FR-014).
2. He copies the link and sends it to Mei through any channel he likes.
3. Mei opens the link. She sees the workspace name and the role she will get
   (FR-016). She has no account, so she signs up; the invitation survives the
   sign-up step.
4. She accepts. She becomes a member, is added to `#general`, and lands there
   (FR-016).
5. Jonas and everyone online see Mei appear in the member list with a green
   presence dot, without refreshing (FR-060).
6. Jonas later revokes the link; opening it now shows "This invitation is no
   longer valid" (FR-015).

### J3 — Co-edit a document

1. Mei creates a document "Launch plan" (FR-050). It is editable by all
   workspace members by default (FR-055).
2. She pastes the link in `#launch`. Jonas opens it.
3. Both type at once. Each sees the other's cursor and name, and both edits
   merge without conflict (FR-052).
4. Mei's train enters a tunnel. She keeps typing offline. When the connection
   returns, her edits merge automatically (FR-057).
5. Nobody presses save. Closing and reopening the document shows the latest
   content (FR-053).
6. Jonas opens version history, previews this morning's snapshot and restores
   it. Everyone's editor updates, and the state from before the restore is
   itself kept as a snapshot (FR-054).
7. Mei restricts the document and gives Priya (guest) view-only access. Priya
   can read but her editor is read-only (FR-055).

### J4 — Member removal

1. Priya's contract ends. She has SyncSpace open in two tabs: a channel and a
   document.
2. Jonas opens Members and removes Priya (FR-018).
3. Within 2 seconds both of Priya's tabs stop receiving data: the channel tab
   and the document tab show "You no longer have access to this workspace"
   (FR-043, FR-056).
4. Any request Priya's browser makes for that workspace now fails as "not
   found" (FR-019).
5. Her past messages stay in the history with her name (FR-035). Documents
   where she was the only manager are transferred to Jonas (FR-055).
6. The removal is recorded in the audit log (FR-020).

## 6. Functional requirements

Each requirement maps to the milestone that delivers it. "M" columns refer to
[ROADMAP.md](../ROADMAP.md).

### 6.1 Identity and sessions

| ID | Requirement | M |
|---|---|---|
| FR-001 | A visitor can sign up with display name (1–80 chars), email and password (10–128 chars). Email is unique, case-insensitive. | M1 |
| FR-002 | A user can sign in with email and password and sign out. Sessions are stored in the database and carried in an HttpOnly cookie. | M1 |
| FR-003 | A user can list their active sessions (device, IP, last use) and revoke any of them. A revoked session stops working on the next request and closes its realtime connections. | M1 (HTTP), M3 (sockets) |
| FR-004 | A signed-in user can change their password by supplying the current one. All other sessions are revoked. | M1 |
| FR-005 | A user can view and update their display name. | M1 |

### 6.2 Organizations, workspaces, roles

| ID | Requirement | M |
|---|---|---|
| FR-010 | A user can create an organization (name, unique slug). The creator becomes organization owner, and a first workspace is created with them as workspace owner. | M2 |
| FR-011 | An organization owner can rename or delete the organization, list its members, promote a member to organization owner, and remove a person from the organization (which removes them from all its workspaces). | M2 |
| FR-012 | An organization owner can create further workspaces (name, slug unique within the organization). Each new workspace gets a default public channel `general` that cannot be archived, deleted or left. | M2 (workspace), M3 (channel) |
| FR-013 | A workspace owner can rename or delete the workspace. Deletion is soft for 30 days, then permanent. | M2 |
| FR-014 | A workspace owner or admin can create an invitation link with a role (member or guest), an expiry (1 hour–30 days, default 7 days), a maximum number of uses (1–100, default 1) and, for guests, the channels the guest will join. | M2 (member links), M3 (guest links) |
| FR-015 | A workspace owner or admin can list active invitations (never the link itself after creation) and revoke one. | M2 |
| FR-016 | A signed-in user can preview an invitation (workspace name, role) and accept it, becoming a workspace member with the invitation's role and a member of the organization. Invalid, expired, revoked and exhausted links are indistinguishable to the visitor. | M2 |
| FR-017 | Each workspace member has exactly one role: owner, admin, member or guest. Owners can change any role. Admins can change roles only between member and guest. Nobody can change their own role, except an owner stepping down when another owner exists. | M2 |
| FR-018 | Owners and admins can remove members (admins cannot remove owners or other admins). Any member can leave. A workspace always keeps at least one owner. | M2 |
| FR-019 | All access decisions are made server-side by one policy module, deny by default. A user can never read or change data in a workspace they do not belong to; such resources are reported as not found. | M2 |
| FR-020 | Security-relevant actions (membership, role, invitation, permission, deletion and session events) are written to an audit log that workspace owners and admins can read. | M2 |
| FR-021 | An organization owner can claim the owner role in any workspace of the organization. The claim is audited. | M2 |

### 6.3 Messaging

| ID | Requirement | M |
|---|---|---|
| FR-030 | Owners, admins and members can create public and private channels (name 1–80 chars, lowercase letters, digits, hyphens; unique in the workspace). | M3 |
| FR-031 | Owners, admins and members can browse public channels, read their history without joining, join and leave them. Private channels are visible only to their members. | M3 |
| FR-032 | A channel's creator and workspace owners/admins can rename it, set its topic, archive or delete it, and remove members. Any non-guest channel member can add workspace members to it. | M3 |
| FR-033 | Owners, admins and members can start a direct message with one person or a group message with 2–8 other people. Starting a conversation with the same set of people reopens the existing one. Guests can take part in conversations they were added to but cannot start them. | M3 |
| FR-034 | A conversation member can send a message of 1–4,000 characters using the Markdown subset (bold, italic, strikethrough, inline code, code block, quote, lists, links). | M3 |
| FR-035 | Messages persist. History loads newest-first in pages and stays readable after the author leaves or is removed. | M3 |
| FR-036 | A new, edited or deleted message is delivered in real time to every connected member of the conversation. | M3 |
| FR-037 | Messages in a conversation have one total order that is identical for all members. Retrying a send never creates a duplicate. | M3 |
| FR-038 | A client that misses events (disconnect, sleep, dropped frame) detects the gap and recovers exactly the missed changes, including edits and deletions. | M3 |
| FR-039 | An author can edit their own message. Edited messages are marked "edited". | M3 |
| FR-040 | An author can delete their own message. Owners and admins can delete any message in a channel they can read. A deleted message leaves a "message deleted" marker and its content is erased. | M3 |
| FR-041 | Each member has a read position per conversation. The sidebar shows exact unread counts (capped at "99+") that stay in sync across the member's tabs and devices. | M3 |
| FR-042 | Realtime connections are authenticated with short-lived, single-use tickets, and every subscription is authorized individually. | M3 |
| FR-043 | When a user loses access to a conversation or workspace, or their session is revoked, their open connections stop receiving the affected events within 2 seconds (p95), and within 60 seconds in the worst case. | M3 |

### 6.4 Collaborative documents

| ID | Requirement | M |
|---|---|---|
| FR-050 | Owners, admins and members can create a document (title 1–200 chars), rename it and delete it (soft for 30 days). | M4 |
| FR-051 | A user can list the documents they have access to in a workspace, most recently updated first. | M4 |
| FR-052 | Several people can edit a document at once with rich text (headings, bold, italic, strike, inline code, code block, quote, bullet/ordered lists, links, horizontal rule), see each other's cursors and names, and converge on the same content. | M4 |
| FR-053 | Changes are saved automatically within 5 seconds, with no save action. | M4 |
| FR-054 | The system takes automatic snapshots of changed documents (at most one per 10 minutes per document). Editors can create a named snapshot, list snapshots, preview one and restore one. Restoring first snapshots the current state. | M4 |
| FR-055 | A document has a workspace access level (none, view, edit; default edit) that applies to owners, admins and members, plus per-user grants (viewer, editor, manager). Guests have access only through per-user grants. Only managers change access. A document always has at least one manager. | M4 |
| FR-056 | When a user's document access is removed or reduced, their open editor loses access or becomes read-only within 2 seconds (p95), 60 seconds worst case. | M4 |
| FR-057 | Edits made while disconnected are merged automatically on reconnect, provided the user still has edit access. | M4 |

### 6.5 Presence, typing, notifications

| ID | Requirement | M |
|---|---|---|
| FR-060 | Each workspace member is shown as online, away or offline to the other members. A user goes offline at most 60 seconds after their last tab disconnects. | M5 |
| FR-061 | A conversation shows who is currently typing; the indicator clears within 6 seconds after typing stops. | M5 |
| FR-062 | A message can mention workspace members with `@name` autocomplete. Only people who can read the conversation can be mentioned. | M3 |
| FR-063 | A mentioned user receives an in-app notification in real time, sees an unread badge, can open a notification list, jump to the message and mark notifications read. | M5 |
| FR-064 | State is consistent across a user's tabs: read positions, notifications and sent messages appear in every tab; presence reflects the union of all tabs. | M5 |

### 6.6 Deferred requirements

| ID | Requirement | M |
|---|---|---|
| FR-100 | Threads: reply to a message in a side thread with its own unread state. | M6 |
| FR-101 | Reactions: add and remove emoji reactions on a message. | M6 |
| FR-110 | File uploads: attach files to messages, embed images in documents, set an avatar. | M7 |
| FR-120 | Search messages and documents the user is allowed to see. | M8 |
| FR-130 | Projects and tasks with assignees, status and due dates, linkable from messages and documents. | M9 |
| FR-140 | Notification preferences: mute a conversation, do-not-disturb hours. | M10 |
| FR-141 | Email delivery: address verification, password reset, invitation emails, unread digests. | M10 |
| FR-142 | Sign in with Google or GitHub. | M10 |

## 7. Non-functional requirements

Targets are for one `web`, one `realtime` and one `worker` instance of 2 vCPU /
4 GB each, PostgreSQL 4 vCPU / 16 GB and Redis 1 GB in one region, unless
stated otherwise. All are finally verified in milestone MR (MVP hardening and
release); where an earlier milestone is named, it is first verified there.

| ID | Category | Requirement and measurable target | Verified in |
|---|---|---|---|
| NFR-001 | Performance | `POST` message: server latency p95 ≤ 150 ms, p99 ≤ 400 ms at 50 messages/s across 100 conversations. | MR load test |
| NFR-002 | Performance | End-to-end delivery (send accepted → event received by another client): p95 ≤ 300 ms, p99 ≤ 800 ms with 1,000 concurrent connections. | MR load test |
| NFR-003 | Performance | History page (50 messages): p95 ≤ 120 ms. Conversation list with unread counts (100 conversations): p95 ≤ 200 ms. | MR load test |
| NFR-004 | Performance | Document open (state ≤ 1 MB) to editable: p95 ≤ 1.5 s. Keystroke to remote cursor/content update: p95 ≤ 250 ms with 10 concurrent editors. | MR |
| NFR-005 | Performance | Web vitals on the workspace shell (4G throttled, mid-range laptop): LCP ≤ 2.5 s, INP ≤ 200 ms, CLS ≤ 0.1. | MR Lighthouse CI |
| NFR-006 | Capacity | One `realtime` instance sustains 2,000 concurrent gateway connections with ≤ 1.5 GB RSS. | MR load test |
| NFR-007 | Scalability | `web` and the `realtime` gateway scale horizontally with no sticky sessions; a message sent through instance A reaches a client on instance B. | MR two-instance E2E |
| NFR-008 | Reliability | No acknowledged message is lost and none is delivered out of order or twice in the UI, under forced disconnects and process restarts. | M3 chaos E2E, MR |
| NFR-009 | Reliability | A client reconnects and fully resyncs within 5 s of the network returning (p95). | M3 |
| NFR-010 | Reliability | Acknowledged document edits survive a `realtime` crash with at most 5 s of unacknowledged local edits re-sent by clients. | M4 |
| NFR-011 | Availability | Target 99.5 % monthly for the HTTP API once deployed. Redis loss degrades realtime and rate limiting but loses no durable data. | MR failure drill |
| NFR-012 | Durability | PostgreSQL backups: RPO ≤ 5 minutes (WAL archiving), RTO ≤ 1 hour; one restore drill before MVP release. | MR |
| NFR-013 | Security | Access revocation reaches open connections in ≤ 2 s p95, ≤ 60 s worst case (FR-043, FR-056). | M3, M4 |
| NFR-014 | Security | 100 % of `/api/v1` endpoints and gateway subscribe paths have an automated cross-tenant negative test. Zero high or critical findings open in `pnpm audit` at release. | M2 onward, gate in MR |
| NFR-015 | Security | Sessions: HttpOnly, Secure, SameSite=Lax cookies; 7-day sliding expiry; revocation effective on the next request. Passwords hashed with a memory-hard function (scrypt, Better Auth default). | M1 |
| NFR-016 | Security | Rate limits as specified in [API.md](../api/API.md) §6 and [REALTIME_PROTOCOL.md](../api/REALTIME_PROTOCOL.md) §11 are enforced and tested. | M2, M3 |
| NFR-017 | Quality | TypeScript strict with zero errors. Line coverage ≥ 80 % for `packages/authz` and `packages/core`; ≥ 95 % branch coverage for the policy table. | Every milestone |
| NFR-018 | Quality | Every user journey in §5 has a passing multi-user Playwright test. CI on `main` is green before any milestone is closed. | M2–M5, MR |
| NFR-019 | Observability | Every request and event carries a request/trace ID through logs. Dashboards exist for the metrics listed in ARCHITECTURE §11, and alerts for the four listed conditions. | MR |
| NFR-020 | Accessibility | WCAG 2.2 AA for the MVP UI: full keyboard operation, visible focus, screen-reader announcements for new messages (polite live region), contrast ≥ 4.5:1. Zero serious axe violations in E2E. | M1 (components), MR (full audit) |
| NFR-021 | Compatibility | Latest two versions of Chrome, Edge, Firefox and Safari (desktop and mobile). Usable from 360 px width. | MR |
| NFR-022 | Data limits | Message ≤ 4,000 chars; document state ≤ 5 MB; ≤ 500 subscriptions per connection; ≤ 10 connections per user. Limits fail with explicit errors. | M3, M4 |
| NFR-023 | Privacy | Message bodies and document content never appear in logs, traces or metrics. | M3, M4 |

## 8. Success measures for the MVP

- All FR-001 to FR-064 delivered and all NFRs verified in milestone MR.
- Journeys J1–J4 pass as automated multi-user tests on every commit to `main`.
- A new user completes J1 unaided in under two minutes in a hallway test with
  three people.

## 9. Out of scope for the product as a whole (for now)

Voice and video, native mobile and desktop apps, public (anonymous) document
sharing, end-to-end encryption, single sign-on (SAML/OIDC), billing, bots and
third-party integrations, data residency options.
