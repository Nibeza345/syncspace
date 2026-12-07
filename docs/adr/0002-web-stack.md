# ADR 0002: Web stack — Next.js 16 App Router, React, TypeScript strict, Tailwind CSS

- Status: Accepted
- Date: 2026-12-07

## Context

The `web` process serves public pages (landing, sign-in, invitation), a
highly interactive authenticated application (messaging and a rich-text
editor) and the REST API. One developer maintains it, so the stack should
provide routing, bundling, server rendering and API hosting without custom
build tooling.

## Decision

- **Next.js 16 (App Router)**, verified stable at 16.5.1.
- **React 19** (19.3.1).
- **TypeScript in strict mode** across the whole repository
  (`strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`),
  verified stable at 7.0.2.
- **Tailwind CSS 4** (4.3.5) for styling.
- Usage rules:
  - Public pages may be statically rendered. Everything under the
    authenticated app is dynamic; caching rules are in
    [ARCHITECTURE.md §10](../architecture/ARCHITECTURE.md#10-caching-policy-for-authenticated-routes).
  - Server components render the application shell and perform the session
    check. Conversation and document views are client components that load
    data through the REST client and the realtime connection, because their
    state is live.
  - No Server Actions for domain mutations: every mutation goes through
    `/api/v1` so that there is exactly one write path to validate, authorize,
    rate-limit and test (ADR 0003).
  - Next.js does not host WebSockets; they live in `realtime` (ADR 0007).

## Alternatives considered

| Alternative | Why not |
|---|---|
| Vite single-page app plus a separate API server (Fastify or Hono) | A valid design, but it adds a second HTTP server to build and deploy and loses server rendering for the public pages and the authenticated shell. |
| Remix / React Router framework mode | Comparable capability; Next.js was preferred for ecosystem fit with Better Auth and for familiarity. No technical blocker. |
| Pages Router | Legacy API; layouts and streaming are weaker; new framework work targets the App Router. |
| CSS Modules or a CSS-in-JS runtime | Tailwind gives a consistent design vocabulary with no runtime cost and less custom CSS to maintain. |

## Consequences

- One deployable serves pages and API with shared types.
- The App Router's caching behaviour is powerful and easy to misuse for
  tenant data. The project adopts an explicit "no shared caching of tenant
  data" rule, enforced by lint and tests, instead of relying on defaults.
- The interactive core is client-rendered, so the server-component model is
  used mainly for the shell, routing and access checks.
- **Flag**: TypeScript 7 is a new major (native compiler). Compatibility with
  Next.js 16.5, Drizzle Kit and Vitest is checked in the first M1 task; the
  fallback is TypeScript 6.0.3 with no design impact.
- Framework upgrades are deliberate: exact versions are pinned and the E2E
  suite gates each bump.
