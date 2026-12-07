# ADR 0005: Authorization — own tables, one policy module, workspace-level roles

- Status: Accepted
- Date: 2026-12-07

## Context

Access control in a multi-tenant collaboration product is where the most
damaging defects occur: cross-tenant reads, privilege escalation, stale access
after removal. Checks are needed in three different hosts (REST handlers, the
WebSocket gateway and collaboration server, and background jobs). If each
host implements its own checks they will diverge.

The tenancy model has two levels (organization → workspace). Two levels of
roles that both grant resource access would create combinatorial rules and
ambiguous outcomes.

## Decision

- Authorization data lives in **SyncSpace's own tables**:
  `organization_members`, `workspace_members`, `conversation_members`,
  `documents.workspace_access`, `document_members`.
- **Organizations are a thin parent**: they carry ownership and membership
  only. An organization role (`owner`, `member`) governs the organization
  record, its member list, and creating or claiming workspaces. It grants
  **nothing inside a workspace**.
- **All resource permissions resolve at workspace level.** Workspace roles:
  **owner, admin, member, guest**. Conversation membership and document
  grants narrow access within a workspace.
- A **single server-side policy module**, `@syncspace/authz`, exposes
  `can(actor, permission, resource)`. It is the only code that turns roles
  and memberships into decisions. It is used by `web`, `realtime` and
  `worker`.
- **Deny by default**: an unknown permission or a missing fact is a denial.
- Facts are read from PostgreSQL at decision time; there is no cross-request
  permission cache.
- Resources outside the actor's view are reported as "not found", not
  "forbidden".
- The full role × action matrix is in
  [PERMISSIONS.md](../security/PERMISSIONS.md) and is mirrored by an
  exhaustive table-driven test.

## Refinements made in Phase 0

- Workspace owners and admins have no implicit read access to private
  channels, direct messages or restricted documents.
- An organization owner can explicitly **claim** the owner role in a
  workspace of their organization. This keeps recovery possible (for example
  when a workspace's only owner is unreachable) without giving the
  organization role standing access to workspace content. The claim creates a
  normal `workspace_members` row and is audited.
- Admins may change roles only between member and guest; invitations may
  grant only member or guest.

## Alternatives considered

| Alternative | Why not |
|---|---|
| Role checks inline in each handler | Guaranteed drift between HTTP, WebSocket and jobs; impossible to test exhaustively. |
| Organization roles that cascade into workspaces | Two sources of access for every resource; "who can see this?" stops having a one-table answer. |
| A general policy engine (Casbin, Oso, OpenFGA, Cedar) | The model is small and fixed; an engine adds a language, a deployment concern and a second place where facts must be kept in sync. Can be revisited if custom roles are ever needed. |
| PostgreSQL row-level security as the primary mechanism | Would require per-request session variables on pooled connections and splits logic between SQL policies and code; hard to express conditions such as "author and still a member". Composite foreign keys are used as defence in depth instead (ADR 0013). |
| Better Auth organization/access-control plugins | See ADR 0004: it would be a second authorization system. |

## Consequences

- One place to read, test and audit every access rule. The matrix test makes
  it impossible to add a permission without declaring it for every role.
- Every decision costs one or two primary-key lookups. No invalidation logic
  exists because nothing is cached; revocation is effective on the next check.
- Long-lived connections cannot rely on "next check" alone, so the realtime
  process re-runs the policy on control events and on a 60-second sweep
  ([REALTIME_PROTOCOL.md §9](../api/REALTIME_PROTOCOL.md)).
- Administrators cannot read private content by default. This is a product
  position (privacy over administrative convenience) and must be explained in
  the UI.
- Custom roles and per-channel roles are not supported; adding them would
  extend the policy module's fact model, not replace it.
