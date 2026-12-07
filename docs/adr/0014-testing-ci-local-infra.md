# ADR 0014: Testing, CI and local infrastructure

- Status: Accepted
- Date: 2026-12-07

## Context

A solo developer has no second reviewer, so automated tests are the safety
net for a system whose hardest properties are concurrency, ordering,
multi-user realtime behaviour and tenant isolation. Much of the design lives
in the database (constraints, locks, cascades); tests that mock the database
would not exercise it.

## Decision

**Test tools**

- **Vitest** (verified 5.1.2) for unit and integration tests.
  - *Unit*: pure logic — the policy matrix, contract schemas, the message
    renderer, client-side sequence and gap handling.
  - *Integration*: services, route handlers, the gateway and jobs against a
    **real PostgreSQL and a real Redis**. No mocks of the database or Redis.
    Each test file gets its own database, so files run in parallel in
    isolation. (Implementation note, M1a: the database is created empty and
    migrated, not cloned from a template. `CREATE DATABASE ... TEMPLATE` does
    not copy database-level privileges, so a clone would lose
    `REVOKE TEMPORARY ... FROM PUBLIC` and differ from a migrated database.
    Revisit if migration time per file becomes noticeable.)
- **Playwright** (1.65.2) for end-to-end tests with **multiple browser
  contexts as different users** in one test: one user sends, another
  receives; one admin removes, the removed user's tabs lose access.
  Network conditions (offline, reconnect) are driven through Playwright.

**Required test categories**

| Category | Rule |
|---|---|
| Permission matrix | Exhaustive table-driven test mirroring `PERMISSIONS.md` |
| Cross-tenant negatives | One per REST endpoint and per subscribe path, generated from the contract list |
| Concurrency | Parallel sends assert gap-free unique sequences; concurrent invitation accepts never exceed `max_uses`; concurrent demotions never remove the last owner |
| Resilience | Dropped events, forced disconnects, process restart mid-stream, lost control event caught by the sweep |
| Protocol contract | Recorded frames of each supported protocol version replayed against the gateway |
| Security corpus | XSS payloads against the message renderer and the editor schema |
| Journeys | PRD journeys J1–J4 as multi-user E2E tests |

**CI: GitHub Actions**, on every push and pull request: install with a frozen
lockfile → typecheck → lint (including import boundaries) → unit and
integration tests with PostgreSQL and Redis service containers → build →
Playwright E2E → dependency audit → secret scan → documentation consistency
check. `main` must be green to close a milestone.

**Local infrastructure: Docker Compose** provides PostgreSQL 18 and Redis for
development and tests. The three application processes run on the host for
fast feedback. The same Compose file backs the integration tests locally.

## Alternatives considered

| Alternative | Why not |
|---|---|
| Jest | Slower, more configuration for ESM and TypeScript; Vitest matches the toolchain. |
| Mocked repositories / in-memory database (pg-mem, SQLite) | Would not exercise row locks, partial indexes, composite foreign keys, cascades or `GETDEL` — exactly where the design's guarantees live. |
| Testcontainers started by the tests | Works, but Compose plus per-file databases is faster locally and maps directly to CI service containers. |
| Cypress | Weaker support for several independent users in one test. |
| Running the apps in containers during development | Slower edit–run loop for no gain while there is a single developer machine. |
| Another CI provider | The repository is on GitHub; Actions needs no extra account or integration. |

## Consequences

- Tests exercise the real concurrency and constraint behaviour the design
  depends on, at the cost of needing Docker locally and in CI.
- The suite is slower than a mocked one. Per-file databases and parallelism
  keep it practical; the target is under 10 minutes for the full CI pipeline
  at the MVP.
- Multi-user E2E tests are the acceptance tests for the roadmap's criteria;
  flakiness is treated as a defect (a flaky test usually signals a real race).
- Quality gates are listed in `CLAUDE.md` and enforced by CI from M1.
- Load and failure drills (NFR-001 to NFR-012) are run in milestone MR with a
  scripted harness, not on every commit.
