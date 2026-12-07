# Architecture Decision Records

Each record states the context, the decision, the alternatives considered and
the consequences. Records are immutable once accepted: a decision is changed by
adding a new ADR that supersedes the old one and states the evidence.

| ADR | Title | Status | Date |
|---|---|---|---|
| [0001](0001-modular-monolith.md) | Modular monolith, one repository, one database, three processes | Accepted | 2026-12-07 |
| [0002](0002-web-stack.md) | Web stack: Next.js 16 App Router, React, TypeScript strict, Tailwind CSS | Accepted | 2026-12-07 |
| [0003](0003-rest-api-and-zod-contracts.md) | REST API under `/api/v1` with Zod contracts | Accepted | 2026-12-07 |
| [0004](0004-authentication-better-auth.md) | Authentication with Better Auth and database-backed sessions | Accepted | 2026-12-07 |
| [0005](0005-authorization-policy-module.md) | Authorization: own tables, one policy module, workspace-level roles | Accepted | 2026-12-07 |
| [0006](0006-drizzle-orm.md) | Drizzle ORM on the stable line with SQL migrations | Accepted | 2026-12-07 |
| [0007](0007-ws-gateway-and-event-envelope.md) | Messaging realtime: `ws` gateway with a versioned, validated envelope | Accepted | 2026-12-07 |
| [0008](0008-realtime-connection-tickets.md) | Realtime authentication with single-use connection tickets | Accepted | 2026-12-07 |
| [0009](0009-message-ordering.md) | Message ordering, idempotency and resync by sequence | Accepted | 2026-12-07 |
| [0010](0010-collaborative-documents.md) | Collaborative documents: Tiptap, Yjs, Hocuspocus, PostgreSQL persistence | Accepted | 2026-12-07 |
| [0011](0011-redis-ephemeral-only.md) | Redis for ephemeral state only | Accepted | 2026-12-07 |
| [0012](0012-background-jobs-pg-boss.md) | Background jobs with pg-boss | Accepted | 2026-12-07 |
| [0013](0013-uuidv7-and-tenant-keys.md) | UUIDv7 primary keys and `workspace_id` on tenant-owned tables | Accepted | 2026-12-07 |
| [0014](0014-testing-ci-local-infra.md) | Testing, CI and local infrastructure | Accepted | 2026-12-07 |
| [0015](0015-radix-ui-primitives.md) | Radix UI primitives for interactive components | Accepted | 2026-12-07 |

All fourteen default decisions were confirmed against current package
versions on 2026-12-07 (see
[ARCHITECTURE.md §15](../architecture/ARCHITECTURE.md#15-dependency-versions)).
**None was overturned.** Refinements made within a decision are recorded in
the "Refinements" section of the relevant ADR. ADR 0015 (M1b) adds a
decision ADR 0002 left open; it supersedes nothing.

## Template for new ADRs

```markdown
# ADR NNNN: Title

- Status: Proposed | Accepted | Superseded by ADR NNNN
- Date: YYYY-MM-DD
- Supersedes: ADR NNNN (if any)

## Context
## Decision
## Alternatives considered
## Consequences
## Evidence (required when superseding an earlier ADR)
```
