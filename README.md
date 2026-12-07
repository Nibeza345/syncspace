# SyncSpace

SyncSpace is a real-time team collaboration platform: one connected workspace for
team messaging, collaboratively edited documents and (after the MVP) task
coordination.

## Status

**Phase 0 — discovery, architecture and planning — complete (2026-12-07).**
The repository contains documentation only. No application code exists yet.
The next phase is milestone M1 (see [docs/ROADMAP.md](docs/ROADMAP.md)); the
live status is tracked in [docs/PROJECT_STATUS.md](docs/PROJECT_STATUS.md).

## What the MVP includes

- Email/password accounts, organizations, workspaces, invitation links, four
  roles (owner, admin, member, guest).
- Public and private channels, direct and group messages, persistent history,
  real-time delivery, edit and delete, read state and unread counts.
- Presence, typing indicators and in-app mention notifications.
- Collaborative rich-text documents with automatic persistence, snapshots and
  per-document permissions.

Deferred until after the MVP: projects and tasks, search, file uploads,
notification preferences, OAuth providers, threads, reactions, email delivery.

## Architecture in one paragraph

A modular monolith in one pnpm workspace, backed by one PostgreSQL database,
running as three processes: `web` (Next.js 16, REST API under `/api/v1`),
`realtime` (a `ws` messaging gateway and a Hocuspocus collaboration server) and
`worker` (pg-boss jobs). Redis holds only ephemeral state (presence, pub/sub
fan-out, rate limits, connection tickets). Authentication is Better Auth;
authorization is a single SyncSpace policy module that resolves every
permission at workspace level.

## Documentation map

| Document | Purpose |
|---|---|
| [docs/product/PRD.md](docs/product/PRD.md) | Vision, personas, scope, user journeys, functional and non-functional requirements |
| [docs/architecture/ARCHITECTURE.md](docs/architecture/ARCHITECTURE.md) | System design, module boundaries, flows, scaling, caching, observability, dependency versions |
| [docs/adr/README.md](docs/adr/README.md) | Index of architecture decision records 0001–0014 |
| [docs/database/SCHEMA.md](docs/database/SCHEMA.md) | ER diagram, every table, constraint and index, delete policy |
| [docs/api/API.md](docs/api/API.md) | Every MVP REST endpoint |
| [docs/api/REALTIME_PROTOCOL.md](docs/api/REALTIME_PROTOCOL.md) | WebSocket handshake, envelope, events, resync |
| [docs/security/THREAT_MODEL.md](docs/security/THREAT_MODEL.md) | Assets, trust boundaries, STRIDE analysis, mitigations |
| [docs/security/PERMISSIONS.md](docs/security/PERMISSIONS.md) | Role × action matrix |
| [docs/ROADMAP.md](docs/ROADMAP.md) | Milestones M1–M5, MR and M6–M10 with acceptance criteria; MVP cut after MR |
| [docs/PROJECT_STATUS.md](docs/PROJECT_STATUS.md) | Current phase, decisions, open defects, next task |
| [CLAUDE.md](CLAUDE.md) | Standing instructions for AI-assisted development sessions |

## Licence

No licence has been chosen yet; all rights are reserved by the author until one
is added.
