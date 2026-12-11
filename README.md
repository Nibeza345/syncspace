# SyncSpace

SyncSpace is a real-time team collaboration platform: one connected workspace for
team messaging, collaboratively edited documents and (after the MVP) task
coordination.

## Status

**M1a — toolchain, scaffold, database baseline and CI — complete
(2026-12-07).** The repository holds the documentation and a working
skeleton: nine packages, three processes with health checks, database roles
and migrations, tests and CI. No product feature exists yet. The next step is
M1b (see [docs/ROADMAP.md](docs/ROADMAP.md)); the live status is tracked in
[docs/PROJECT_STATUS.md](docs/PROJECT_STATUS.md).

## Local development

Requirements: Node.js 24 (see `.node-version`), Corepack (ships with Node 24)
and Docker.

```sh
corepack enable                       # provides the pinned pnpm
pnpm install
cp .env.example .env                  # fake, local-only values
docker compose -f infra/docker/compose.yaml up -d --wait
pnpm db:migrate                       # runs as the owner role
pnpm dev                              # web :3000, realtime :4001, worker :4002
```

| Command | What it does |
|---|---|
| `pnpm typecheck` | TypeScript strict over packages, apps and tests |
| `pnpm lint` | ESLint (with import boundaries) and Prettier check |
| `pnpm test` | Unit and integration tests; needs the Compose stack and `pnpm db:migrate` |
| `pnpm test:e2e` | Playwright end-to-end tests against the production build: creates its own test database and starts the app (and extra instances where a test needs other settings). Needs the Compose stack, `pnpm build` and a browser (`pnpm --filter @syncspace/web exec playwright install chromium`) |
| `pnpm --filter @syncspace/web screenshots` | Refreshes the six design screenshots in `docs/design/screenshots/` (same prerequisites as `test:e2e`) |
| `pnpm build` | Builds the packages, `realtime`, `worker` and the Next.js app |
| `pnpm --filter @syncspace/web start` | Runs the built web app behind its custom server (`apps/web/server/main.ts`) |
| `pnpm verify` | The gate before every push: typecheck, lint, check:docs and unit tests, stopping at the first failure with its exit code |
| `pnpm push` | The only way to push: runs `pnpm verify` and then `git push` only if the gate exited 0 (arguments go to `git push`) |
| `pnpm check:docs` | Checks that the docs agree with each other and with the error-code contract |
| `pnpm secret-scan` | Scans files for credential-shaped strings |
| `docker build -f infra/docker/Dockerfile --target web .` | Builds one image; targets are `web`, `realtime`, `worker` |

On Windows, `cp` works in PowerShell and Git Bash; everything else is plain
pnpm and Docker.

The web app needs `APP_ORIGIN` (the origin users open, for example
`http://127.0.0.1:3000`) and `AUTH_SECRET` (at least 32 characters; the value
in `.env.example` is fake and for local use only). Set `TRUST_PROXY=true` only
behind a reverse proxy that overwrites `X-Forwarded-For`.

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
| [docs/adr/README.md](docs/adr/README.md) | Index of architecture decision records 0001–0015 |
| [docs/database/SCHEMA.md](docs/database/SCHEMA.md) | ER diagram, every table, constraint and index, delete policy |
| [docs/api/API.md](docs/api/API.md) | Every MVP REST endpoint |
| [docs/api/REALTIME_PROTOCOL.md](docs/api/REALTIME_PROTOCOL.md) | WebSocket handshake, envelope, events, resync |
| [docs/design/DESIGN_SYSTEM.md](docs/design/DESIGN_SYSTEM.md) | Design tokens, themes, typography, components, accessibility rules, screenshots |
| [docs/security/THREAT_MODEL.md](docs/security/THREAT_MODEL.md) | Assets, trust boundaries, STRIDE analysis, mitigations |
| [docs/security/PERMISSIONS.md](docs/security/PERMISSIONS.md) | Role × action matrix |
| [docs/ROADMAP.md](docs/ROADMAP.md) | Milestones M1–M5, MR and M6–M10 with acceptance criteria; MVP cut after MR |
| [docs/PROJECT_STATUS.md](docs/PROJECT_STATUS.md) | Current phase, decisions, open defects, next task |
| [CLAUDE.md](CLAUDE.md) | Standing instructions for AI-assisted development sessions |

## Licence

No licence has been chosen yet; all rights are reserved by the author until one
is added.
