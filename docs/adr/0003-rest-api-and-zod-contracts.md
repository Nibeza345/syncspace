# ADR 0003: REST API under `/api/v1` with Zod contracts

- Status: Accepted
- Date: 2026-12-07

## Context

The browser, the realtime process and tests all need a precise, shared
definition of every request and response. The API must be easy to secure
uniformly (authentication, authorization, CSRF, rate limits), easy to test
with plain HTTP, and independent of the UI framework so that other clients
remain possible.

## Decision

- The API is **REST over JSON**, implemented as Next.js route handlers under
  **`/api/v1`**.
- Every request (path parameters, query, body) and every response is defined
  as a **Zod schema** in the shared package `@syncspace/contracts`. TypeScript
  types are inferred from the schemas; there are no hand-written duplicate
  types.
- The same package holds the realtime event schemas (ADR 0007), the error
  code list, permission names and limits.
- Handlers follow one shape: parse → `requireSession` → service call (which
  authorizes) → serialize through the response schema. Response parsing
  strips any property not in the contract, so internal fields cannot leak.
- Request schemas are strict: unknown properties are rejected.
- **No tRPC and no GraphQL.**
- Conventions (envelope, errors, pagination, versioning) are specified in
  [API.md](../api/API.md).

## Alternatives considered

| Alternative | Why not |
|---|---|
| tRPC | Couples clients to TypeScript and to the server's router types; procedures are not a stable public contract; HTTP semantics (status codes, caching headers, idempotency) are obscured, and the realtime process would need a second mechanism anyway. |
| GraphQL | Flexible queries make per-field authorization and cost limiting a significant surface for a small team; resolvers invite N+1 queries; subscriptions would duplicate the gateway. The UI's data needs are few and well known. |
| Next.js Server Actions as the API | Not a documented, versioned contract; tied to the framework build; awkward to call from tests and from non-browser clients. |
| OpenAPI-first with code generation | More tooling than needed now. Zod schemas can emit OpenAPI later without changing the design. |

## Consequences

- One source of truth for shapes, used by server validation, the browser
  client, the gateway and tests.
- Every endpoint is a plain HTTP call that can be exercised with standard
  tools, and cross-tenant negative tests are straightforward to generate.
- Durable writes all pass through one layer where CSRF checks, rate limits,
  policy checks and audit logging are applied (see ADR 0007, which keeps
  writes off the socket for the same reason).
- REST needs more round trips than a tailored query for some screens; the
  conversation list endpoint is deliberately denormalized (unread and mention
  counts) to keep the sidebar to one request.
- Versioning discipline is required: additive changes within `v1`, breaking
  changes in `/api/v2` with a 90-day overlap.
- A CI check compares the contracts with `API.md` so the document cannot
  drift silently.
