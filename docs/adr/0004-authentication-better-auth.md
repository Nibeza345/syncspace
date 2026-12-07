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

## Implementation notes (M1b, 2026-12-07)

The decision stands. Details that differ from the Phase 0 text above,
verified against the installed version's types and source:

- **Version 1.7.29** (MIT, published 2026-11-28), not 1.7.30: 1.7.30 was
  published on 2026-12-07 and pnpm's one-day release-age policy refuses it.
- **Cookie**: `Secure` and the `__Secure-` prefix apply when `APP_ORIGIN` is
  `https` (production); local development and CI run on `http` and send the
  cookie without them. Cookie name prefix `syncspace`.
- **Hashed session storage (R-2)**: 1.7.29 has no option to store session
  tokens hashed. The only `"plain" | "hashed"` switch
  (`StoreIdentifierOption`) applies to `verification.storeIdentifier`, not to
  sessions (`@better-auth/core/dist/types/init-options.d.mts`). The cookie
  value is `token.HMAC(token, AUTH_SECRET)` and `getSession` accepts only a
  correctly signed cookie, so a leaked `sessions` row is usable only together
  with the secret. R-2 stays open with that evidence
  ([threat model](../security/THREAT_MODEL.md) §7).
- **Configuration that matters**: `session.cookieCache` off (immediate
  revocation), `session.freshAge: 0` (1.7.29 otherwise refuses
  `list-sessions` for sessions older than a day), `rateLimit` off (SyncSpace
  limits first, API.md §6), `telemetry` off, `onAPIError.throw` (unexpected
  errors reach the SyncSpace logger instead of being printed raw),
  `advanced.ipAddress.ipAddressHeaders` = the header the custom server sets,
  `generateId` = UUIDv7, Drizzle adapter with `usePlural` and transactions.
- **Front door**: Better Auth's handler is reached only through a SyncSpace
  wrapper that allows eight endpoints and maps errors to the SyncSpace
  envelope ([API.md §3](../api/API.md)). The Consequences bullet above about
  `/api/auth` following Better Auth's conventions now holds for paths and
  success bodies only.
- **Concurrent sign-up**: Better Auth checks for an existing user, then
  inserts. Two concurrent sign-ups for one email both pass the check; the
  unique index `users_email_key` rejects the second insert, which Better Auth
  reports as `422 FAILED_TO_CREATE_USER`. The front door confirms that the
  email now exists and answers the same `409 CONFLICT` as for any duplicate.
- **Hooks deferred**: the `session.revoked` publication and the audit
  entries need the realtime gateway (M3) and `audit_log` (M2); no hook is
  registered in M1b.
- **Schema check**: instead of running Better Auth's schema generator in CI,
  the identity tables come from the SyncSpace Drizzle migration, Better
  Auth's own start-up schema validation compares them on first use, and
  `identity-schema.int.test.ts` asserts the constraints.
