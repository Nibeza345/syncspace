# ADR 0010: Collaborative documents — Tiptap, Yjs, Hocuspocus, PostgreSQL persistence

- Status: Accepted
- Date: 2026-12-07

## Context

Several people must edit a rich-text document at once, see each other's
cursors, keep working through short disconnections and never lose or
overwrite each other's work (FR-052, FR-053, FR-057). Building concurrency
control for rich text from scratch is a research-grade problem; mature CRDT
tooling exists.

## Decision

- **Editor**: Tiptap 3 (verified 3.35.2, MIT), a schema-driven editor on
  ProseMirror, with `@tiptap/extension-collaboration` and its binding
  `@tiptap/y-tiptap`.
- **Concurrency model**: Yjs (13.6.33, MIT), a CRDT. All clients converge
  without a central transform step; offline edits merge on reconnect.
- **Server**: Hocuspocus (4.9.0, MIT) hosted in the `realtime` process at
  `/collab`, with SyncSpace hooks for authentication (tickets, ADR 0008),
  authorization and read-only enforcement (ADR 0005), and persistence.
- **Persistence**: the merged Yjs state of each document is stored in
  **PostgreSQL** as `bytea` in `document_states`, written with a debounce
  (2 s after the last change, at most 10 s after the first unsaved change,
  and when the last client leaves).
- **Snapshots**: periodic copies of that state in `document_snapshots` are
  the basis of version history. Automatic snapshots at most every 10 minutes
  per changed document (worker job), manual named snapshots, and a
  `pre_restore` snapshot before every restore.
- Document metadata, permissions and snapshot listing go through REST;
  document content goes only through the collaboration socket.

## Refinements made in Phase 0

- **Restore is a forward edit.** A CRDT cannot be rolled back by replacing
  its state while clients hold the newer one (they would merge it straight
  back). Restore therefore loads the snapshot, and on the server replaces the
  live document's content with the snapshot's content in one Yjs transaction,
  which every open editor receives as a normal change.
- **Whole-state storage, not an update log.** One row per document is
  overwritten on each store. Simpler and bounded; history comes from
  snapshots.
- **Read-only connections** are enforced on the server: updates from a
  connection without `document.edit` are discarded.
- **State size cap** of 5 MiB per document.
- **Closed schema**: the Tiptap schema is an allowlist; unknown nodes and
  attributes in stored or received content are dropped (XSS control).
- Mentions inside documents are out of MVP scope (PRD A-04).

## Alternatives considered

| Alternative | Why not |
|---|---|
| Operational transformation (ProseMirror collab module with a central authority) | Needs a strictly ordered central step log and rebasing on the client; weaker offline behaviour; more server logic to write and prove. |
| Automerge | Capable CRDT, but the rich-text editor integration and server tooling are less mature than Yjs with Tiptap and Hocuspocus. |
| Hosted collaboration backends (Tiptap Cloud, Liveblocks and similar) | Document content and access control would live with a vendor; revocation semantics and cost outside our control. |
| A custom Yjs WebSocket server (`y-websocket` style) | Hocuspocus already provides hooks for authentication, persistence, debouncing and multi-instance sync; rewriting them adds risk without benefit. |
| Lexical or Slate with their collaboration bindings | Viable editors; Tiptap's schema model, extension ecosystem and first-party Yjs and Hocuspocus integration reduce integration work. |
| Storing Yjs state in Redis or object storage | Redis is ephemeral by decision (ADR 0011); object storage adds a dependency before M7 and loses transactional coupling with document rows. |
| Last-write-wins saves of HTML or JSON | Loses concurrent edits; not collaborative editing. |

## Consequences

- Conflict-free concurrent and offline editing with little custom algorithmic
  code.
- The server holds each open document in memory; memory use scales with open
  documents and their size, bounded by the size cap.
- Up to 10 seconds of acknowledged-but-unsaved edits exist only in server
  memory. Clients keep their own Yjs state and re-sync it after a server
  crash, so loss requires the server and all editing clients to fail together
  (NFR-010).
- Yjs state grows with edit history (tombstones). The size cap and metrics on
  state size make this visible; compaction strategies are a post-MVP topic.
- Snapshots are full copies; retention rules bound storage
  ([SCHEMA.md §4.19](../database/SCHEMA.md)).
- There is no per-edit attribution (threat model R-5).
- Running more than one collaboration instance requires cross-instance
  document sync (`@hocuspocus/extension-redis`) or document-affine routing;
  see [ARCHITECTURE.md §9](../architecture/ARCHITECTURE.md#9-horizontal-scaling).
  That extension pins an older `ioredis` major than the rest of the system
  (version table flag F-4).
- Two integration points are verified at the start of M4 before feature
  work: attaching Hocuspocus 4 to the shared HTTP server (assumption AR-1)
  and fetching a fresh ticket on every provider reconnect.
- `y-prosemirror`, the historical Yjs–ProseMirror binding, has not been
  published since 2025-07; Tiptap 3 uses its own maintained binding, so
  SyncSpace does not depend on it directly (flag F-3).
