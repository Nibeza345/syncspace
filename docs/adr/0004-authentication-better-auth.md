# ADR 0004: Authentication with Better Auth and database-backed sessions

- Status: Accepted
- Date: 2026-12-07

## Context

SyncSpace needs email/password authentication in the MVP and OAuth providers
later. Authentication code is security-critical and easy to get subtly wrong
(password hashing, session rotation, cookie handling). At the same time,
SyncSpace has strict requirements on revocation: removing a session must take
effect on the next request and close open sockets.

## Decision

- Use **Better Auth** (verified stable at 1.7.30, MIT) with the Drizzle
  adapter on PostgreSQL.
- Use it for **identity only**: users, credentials, sessions. Better Auth's
  organization, access-control and similar plugins are **not** used;
  tenancy and permissions are SyncSpace's own (ADR 0005).
- **Database-backed sessions**: each request looks the session up in
  `sessions`. The cookie session cache is disabled, so there is no window in
  which a revoked session is still accepted.
- Session lifetime 7 days, sliding (refreshed at most once a day).
- Cookie: `HttpOnly`, `Secure`, `SameSite=Lax`, host-only on the app origin.
- Passwords: 10–128 characters, hashed with Better Auth's default scrypt.
- Table names are configured as plural snake_case (`users`, `sessions`,
  `accounts`, `verifications`) and IDs are generated as UUIDv7 to match the
  rest of the schema (ADR 0013).
- One server helper, `requireSession()`, is the only way application code
  obtains the current user.
- Better Auth lifecycle hooks publish `session.revoked` and write audit
  entries on sign-out, revocation and password change.

## Alternatives considered

| Alternative | Why not |
|---|---|
| Hand-written authentication | Highest risk for the least product value; reimplements solved problems. |
| Auth.js (NextAuth) | Credentials sign-in is deliberately second-class there and database sessions with credentials need workarounds. |
| Hosted identity (Clerk, Auth0, Cognito and similar) | External dependency and cost for the core sign-in path; identity data leaves the database, complicating the single-transaction model and local/integration testing. |
| Stateless JWT sessions | Cannot be revoked before expiry without a server-side list, which removes their benefit and conflicts with the revocation requirement. |
| Better Auth's organization plugin for tenancy | Its role and permission model would become a second authorization system beside workspace-level policy; SyncSpace needs one (ADR 0005). |

## Consequences

- Sign-up, sign-in, session listing and revocation, and password change come
  from a maintained library; SyncSpace adds hooks, not flows.
- Every authenticated request costs one indexed session lookup. This is
  accepted in exchange for immediate revocation.
- The `/api/auth/*` routes follow Better Auth's conventions rather than the
  `/api/v1` envelope; this is documented in [API.md §3](../api/API.md).
- The identity tables are owned by the library: schema changes there follow
  Better Auth upgrades and are checked with its schema generator in CI.
- Without email delivery in the MVP there is no email verification and no
  self-service password reset (PRD A-01, A-02); both arrive in M10 using
  Better Auth's built-in flows and the existing `verifications` table.
- OAuth in M10 is configuration plus rows in `accounts`; no redesign.
- Residual risk: session credentials are stored as issued (threat model R-2).
- Better Auth releases very frequently; the version is pinned and upgraded
  deliberately.
