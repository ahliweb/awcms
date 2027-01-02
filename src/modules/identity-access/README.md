🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](README.id.md)

# Identity & Access

Login identity, sessions, tenant user membership, and basic RBAC/ABAC.

## Schema

- `awcms_identities` — `login_identifier` unique per tenant, `password_hash` (Bun native argon2id, never exposed), lockout (`failed_login_count`/`locked_until`).
- `awcms_tenant_users` — identity membership in a tenant, `status` (active/inactive).
- `awcms_sessions` — opaque tokens: only the `token_hash` (SHA-256) is stored; the raw token is returned once at login.
- `awcms_permissions` — catalogue of `(module_key, activity_code, action)`, seeded through a migration.
- `awcms_roles`/`awcms_role_permissions`/`awcms_access_assignments` — roles per tenant + permissions per role + tenant_user->role assignment.
- `awcms_abac_policies` — not yet used by the evaluator (generic evaluator in `domain/access-control.ts`); prepared for Sprint 3.
- `awcms_abac_decision_logs` — every allow/deny decision is recorded.

Schema: `sql/004_awcms_identity_login_schema.sql`, `sql/005_awcms_abac_access_control_schema.sql`.

## Retention of identity and governance tables (Issue #1687, epic #1397)

Owner decision of 6 December 2026 (comment on #1397). The seven tables below are **not purged by age**; each carries a reasoned refusal in `module.ts` (`exemptions.boundedByDesign`) that states its class and basis, and left the legacy retention ledger.

| Class                | Tables                                                                                                                             | Policy                                                                                                                                                                                                                                               |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Identity and account | `awcms_identities`, `awcms_tenant_users`, `awcms_external_identities`                                                              | Kept while the account is active; anonymised 90 days after deactivation (ADR-0094). External identity links of a removed SSO provider are deleted with it after 180 days (`sql/1620`), unless a legal hold on identity data keeps them (`sql/1630`). |
| Governance evidence  | `awcms_sod_conflict_exceptions`, `awcms_sod_conflict_evaluations`, `awcms_business_scope_assignments`, `awcms_machine_credentials` | Audit-retention evidence, a reasoned exception, no age-based purge. Growth of the SoD evaluation log has no time ceiling by decision.                                                                                                                |

**The 90-day anonymisation after deactivation (Issue #1834, ADR-0184 Accepted).** The clock is `awcms_tenant_users.deactivated_at` (`sql/880`): a BEFORE trigger derives it from `status` on every insert and update (stamped when an account becomes inactive, kept while it stays inactive so no statement can back-date or reset it, cleared on reactivation); rows already inactive at that release started counting at the migration. The scheduled job `data-lifecycle:retention-anonymization:propose` (`sql/881`, module `data_lifecycle`) **proposes** a `pending_approval` ADR-0094 erasure request for each account that is due (inactive 90 days on the database clock, not the last administrator, no legal hold reaching the class, not already erased), and **a human checker decides it** through the ordinary decide endpoint, which re-checks that the account is still due and executes only the `identity_access` and `profile_identity` descriptors; `awcms_tenant_users.id` is never rewritten. The job erases nothing. **Owner decisions of 2026-12-07** (ADR-0184): the checker is NOT waived (one human approves; the proposal has no maker, so the SoD maker-is-not-checker rule is not involved), and accounts inactive before the release start counting at the migration time. An approved erasure writes only rows that ARE the person's (`kind: "subject"` columns, contract 4.22.0): rows the person merely stamped (`created_by`, `invited_by_tenant_user_id`...) are left alone. The four temporary-credential tables have their own section below. `awcms_tenant_auth_policies` is covered by the section that follows them.

## Old invitations and registration requests of a restricted person

While a request to restrict the processing of a person's data is `requested` or `applied`
(ADR-0203, #2463), the purge by age keeps the invitation that account accepted and the
approved registration request it was created from. A completed erasure of the account lets
both go. An invitation nobody accepted and a request without an account hold only an
address: they stay while it is a login or email identifier of a restricted person (trimmed,
lower case, `sql/1300`). A changed address is missed, and a shared address is kept longer.

## Retention of the tenant authentication policy (Issue #1687, epic #1397)

Owner decision of 7 December 2026: `awcms_tenant_auth_policies` is **bounded by design** and is not purged by age. It is one row per tenant (`tenant_id` is the primary key), written only by the audited tenant SSO policy endpoint, so it grows with the number of tenants and lives as long as its tenant. It carries a reasoned refusal in `module.ts` (`exemptions.boundedByDesign`) and has left the legacy retention ledger (84 to 83). The one personal column, `break_glass_identity_ids`, is not aged out: the ADR-0094 subject erasure removes the person from the list. No code deletes the row, and `tests/tenant-auth-policies-retention.test.ts` fails when one appears. The age of the tenant itself (`awcms_tenants`) is a separate decision, held pending legal confirmation. No schema, API, event or runtime change.

## Retention of temporary credentials (Issue #1833, epic #1397)

Owner decision of 6 December 2026, class "Kredensial sementara": **delete 30 days after expiry**. `awcms_sessions`, `awcms_mfa_challenges`, `awcms_session_handoff_codes` and `awcms_oidc_auth_requests` are purged by the generic `data_lifecycle` engine (`bun run data-lifecycle:archive-purge`, runs as `awcms_worker`), each through a `generic` descriptor in `module.ts` on `expires_at` with a 30-day default **and** floor, and have left the legacy retention ledger (`sql/860`).

- **The clock is `expires_at`.** NOT NULL, set once at INSERT, never updated by any code path, and not writable by the purging role. A session revoked before it expired is purged 30 days after its `expires_at`, not after `revoked_at`: `revoked_at` is not a stable age (several paths set it, a later revoke may overwrite it), the delay is bounded by the session lifetime (`AUTH_SESSION_TTL_MIN`, 120 minutes by default), and a revoked row is already rejected by every lookup. A consumed challenge, a redeemed handoff code and a consumed OIDC request follow the same reading: only expiry starts the 30 days.
- **Only expired rows, per tenant, in batches.** The engine deletes `WHERE tenant_id = ? AND expires_at < now - 30 days`, oldest first, 5000 rows per pass, passes repeated until nothing is left; an active credential is never selected.
- **The database holds the line when the engine is bypassed.** `awcms_worker` holds `DELETE` and a column-only `SELECT` of `id, tenant_id, expires_at` on each table (never `token_hash`, `challenge_token_hash`, `code_hash`, `state_hash`, `nonce` or `code_verifier`), no `INSERT` and no `UPDATE`, and is bound to a RESTRICTIVE `FOR DELETE` policy `<table>_worker_retention_floor` (`expires_at < now() - interval '30 days'`, database clock). `security:readiness` pins the four policies by their exact canonical expression and probes them as the worker on back-dated rows (an unconditional `DELETE`, a positive control, another tenant's row).
- **Nothing else depends on these rows.** No foreign key references any of the four tables; `awcms_session_handoff_codes.issued_by_session_id` and `awcms_passkey_challenges.session_id` / `.mfa_challenge_id` are soft references by design. RLS FORCE, the tenant-isolation policies and the runtime role's privileges are unchanged; session, MFA and OIDC behaviour does not change.
- **Decided (owner, 8 December 2026, #1837 F3): a session revoked early is still purged at `expires_at + 30 days`**, not `revoked_at + 30 days`. No new column and no purge function of its own: `revoked_at` is not a stable age, and a revoked row is already rejected by every lookup. What it stores meanwhile (token hash, pseudonymised IP, browser label) is therefore kept for at most the session lifetime plus 30 days.
- **That bound is only as good as the lifetime ceiling (#1837 F2).** `AUTH_SESSION_TTL_MIN` is capped at 10080 minutes (7 days, `MAX_SESSION_TTL_MIN`): `bun run config:validate` refuses a larger value at start-up, and at runtime a larger value falls back to the 120-minute default with a warning, so the worst case for an ended session is 7 + 30 days, never unbounded and never "not purged because `expires_at` is years away". The two numbers are pinned together by `tests/validate-env.test.ts`. The four descriptors carry `retentionMaxDays: 30` (equal to the minimum and the default): the SQL floor of `sql/860` is 30 days and the number is not a lever, so a larger ceiling would only mislead.

## Access-management reads (admin, read-only — Issue #166)

`application/access-directory.ts` exposes three tenant-scoped lists, all gated by
`identity_access.access_control.read` and used by the JSON endpoints **and**
the SSR admin screens (`src/pages/admin/{users,roles,abac-policies}.astro`):

- `listTenantUsers` → `GET /api/v1/users` — tenant users + the role codes
  assigned to them. `login_identifier` is **always masked** via `maskIdentifierValue`
  (PII is never returned raw in a list).
- `listRoles` → `GET /api/v1/roles` — non-deleted tenant roles + permission count.
- `listAbacPolicies` → `GET /api/v1/abac/policies` — tenant ABAC policies
  (seeded empty by default; the generic evaluator uses built-in rules).

All are bounded by `LIMIT 100` (low-cardinality config, no cursor), tenant-filtered,
and run inside `withTenant` (RLS FORCE is the real boundary).

## Access-management writes (admin — Issue #171)

The `roles`/`abac-policies`/`users` admin screens now have write actions, each
gated default-deny by `authorizeInTransaction` inside `withTenant`; the UI gate
is only UX, the endpoint is the authority. Every write is high-risk →
it writes an audit event (severity `warning`) AFTER the write succeeds (no audit
on the 409/404 paths).

**Permission note (important).** The `awcms_permissions` catalogue (`sql/005`)
seeds the `identity_access.access_control` activity with ONLY
`read`/`assign`/`configure` — there is NO `create`/`update`/`delete`. The owner
is granted every catalogue row at bootstrap, so a guard on an un-seeded action
will deny even the owner. That is why every write here uses a seeded
action:

- `POST /api/v1/roles`, `PATCH`/`DELETE /api/v1/roles/{id}`,
  `POST /api/v1/roles/{id}/restore`, `POST`/`DELETE /api/v1/roles/{id}/permissions`
  (`application/role-admin.ts`) — create/rename/soft-delete/restore role + grant/
  revoke permission. Gate **`configure`** ("Manage roles and role permissions").
  System roles (`is_system`) cannot be soft-deleted (409). Duplicate role code /
  duplicate grant → 409 inside `withTenant`.
- `POST /api/v1/abac/policies`, `PATCH /api/v1/abac/policies/{id}`
  (`application/abac-admin.ts`) — author + edit + enable/disable a policy. Gate
  **`configure`** (access-control administration). Duplicate `policyCode` → 409.
- `PATCH /api/v1/users/{id}` (`application/user-admin.ts` `setTenantUserStatus`)
  — activate/deactivate (there is no `deleted_at`; `status` is `active`/`inactive`).
  Gate **`configure`**.
- `POST`/`DELETE /api/v1/access/assignments` (`application/user-admin.ts`
  `assignRole`/`unassignRole`) — assign/unassign role↔user. Gate **`assign`**.
  Assign is idempotent on the unique index `(tenant_id, tenant_user_id, role_id)`
  (23505→409); a missing target → 404 before the write (anti existence-oracle).
  Granting rules (self-grant refusal, the granter bound, the `assignable` flag)
  are described once, in "Granter bounds and self-grant refusal" below.

The admin client uses the `sendJson(method, url, body?)` helper
(`src/lib/ui/admin-form-client.ts`) for PATCH/DELETE — an external script
(CSP-safe).

## Granter bounds and self-grant refusal (ADR-0191)

A person who may hand out roles cannot hand out more than they hold, and nobody decides their own access.

- **Self-grant refusal (`409 SELF_ASSIGN_DENIED`).** Refused before any write, outside the switch, owner included:
  - assigning a role to the acting tenant user (`POST /api/v1/access/assignments`, before any query);
  - assigning a role to a group the acting tenant user belongs to, local or directory-managed (`assignRoleToGroup`);
  - the acting tenant user adding themselves to a group that holds an unrevoked, unexpired role grant, including one on a soft-deleted role or one not yet in effect (`POST /api/v1/user-groups/members`).
  - Both group checks take a row lock on the group first, so they cannot pass in parallel. Adding yourself to an empty group, and adding other people, stay allowed.
  - Every refusal records the audit event `grant_self_assign_refused` (`warning`; attributes `rule: self_assign`, `path`, and the role id when one is being granted; the subject is the person or group; never a permission key, email or name). The route catches the refusal inside the transaction, so the row commits.
- **Granter bound (`409 ROLE_NOT_WITHIN_HOLDINGS`).** `assertRolesWithinGranterBounds` (`application/granter-bounds.ts`): the permission keys a grant confers must be a subset of what the granter holds through tenant-wide grants in force now, direct or through a group. A holding confined to one business scope does not count, except for a business-scope assignment (below). A granter holding the `owner` system role is bounded by what a role of the tenant may hold. ABAC conditions are not compared. Neither the response nor the audit row lists permission keys (a count only). The target role row is locked `FOR SHARE` during the check (`FOR UPDATE` in `grantPermissionToRole`; the group row `FOR SHARE` when adding a member).
  - Paths covered: `assignRole`, `assignRoleToGroup`, `grantPermissionToRole` (`POST /api/v1/roles/{id}/permissions`), `addUserGroupMember` for another person (every live role the group holds must be within the actor's holdings; re-adding an existing member is a no-op), `createInvitation` (bounded by the inviter), `resendInvitation` (bounded by the resender), `approveRegistrationRequest` (bounded by the reviewer), `POST /api/v1/access/delegated-grants` (bounded by the approver, in the route, before its savepoint) and `restoreRole` (`POST /api/v1/roles/{id}/restore`: the restorer must hold every permission of the role).
  - Named exceptions: platform bootstrap (`bootstrapPlatformTenant`, `createTenantWithOwner`); invitation acceptance and delegated-access redemption, which apply a role bounded where it was chosen and are NOT re-checked at redemption (ADR-0191 Amendment 1, decision B); the business-scope expiry job, which has no acting administrator.
- **Business-scope assignment (ADR-0191 Amendment 4).** `createBusinessScopeAssignment` applies two rules, after the scope is resolved and before the segregation-of-duties evaluation:
  - Key rule (`409 ROLE_NOT_WITHIN_HOLDINGS`): the role's keys must be within the granter's tenant-wide keys plus the keys of their scoped grants at that scope or an ancestor of it. The role on an assignment confers no key today (ADR-0080). A blank role has no key to compare.
  - Scope rule (`409 SCOPE_NOT_WITHIN_HOLDINGS`, `assertScopeWithinGranterBounds`): a granter confined to some scopes gives away only a scope they hold, or one under it. A granter with no scope assignment of their own that has not ended, who holds the create permission tenant-wide, is not confined; they and a tenant-wide `owner` are free. A confinement that has not started yet confines and holds nothing. The audit row carries `rule: scope_not_within_holdings` and the scope type, never the scope id.
  - Revocation (`409 LAST_SCOPE_ASSIGNMENT`, `assertLastConfinementKept`, ADR-0191 Amendment 5): somebody who is confined does not end a person's last live confinement, their own or another's, because that lifts the limit. The last one is the one that ends last: another one counts only when it ends no earlier, so a confined administrator cannot replace a permanent confinement with a dated one; an owner or somebody who is not confined does. Somebody who is not confined and a tenant-wide `owner` are free, by the same definition as in the scope rule (`isLimitedByConfinement`). The person's live confinements are locked first and compared after that, on the clock of the database. The audit row carries `rule: last_confinement`.
  - Expiry is not a revocation: the end date is set when the assignment is made. No path changes the dates, the scope or the person of an existing assignment, or deletes one. Deactivating a person or deleting an office leaves it active.
  - Ids are compared in normalized form (`_shared/uuid-text.ts`).
- **Switch.** `IDENTITY_ACCESS_GRANTER_BOUND_MODE` = `off` / `report` (default) / `enforce`. In `report` the audit event `grant_bound_would_refuse` is recorded (severity `warning`) and the grant proceeds; in `enforce` the audit event `grant_bound_refused` is recorded and the request is refused. An unrecognized non-empty value fails closed to `enforce` (logged once). The self-grant refusals are not behind it. The check costs a few queries on an administrative path, not on request authorization.
- **Static gate.** `bun run access:granter-bounds:check` fails when a source file that writes a grant table or calls a grant function neither calls the helper nor is a named exception with a reason. The gate is a tripwire: it reads the text of the TypeScript files under `src` only, and it is file-granular; `tests/granter-bounds-writers-gate.test.ts` pins each bounded function by name.
- **Impact report (enforce runbook).** `bun run identity-access:granter-bounds:report -- --tenant <uuid> [--days 30] [--max 200] [--json]` is read-only and prints counts and masked ids only:
  - the assigners with `grant_bound_would_refuse` rows in the window, and the earliest such row (to confirm `report` mode covered the window);
  - every still-pending invitation (expired ones counted separately, because a resend revives them) and every unredeemed delegated grant whose role exceeds its creator's CURRENT holdings; `--max` (1 to 5000) caps the pending artifacts examined per kind, unexpired first;
  - for information only, active business-scope assignments whose role exceeds what their granter holds now at that scope (`--max` applies);
  - a VERDICT line, which is not safe while the switch is `off`.
  - Revoke and reissue what it lists, or widen the assigner's holdings, rerun until the verdict is safe, then switch to `enforce`, and keep the switch for one further release as the rollback.
- **`assignable` on the role list.** `GET /api/v1/roles` (and `listRoles` / `listRolesPage` when given the acting tenant user) adds an advisory boolean `assignable` to each role: false for a system role, and false when the role confers a key outside the caller's tenant-wide holdings (`owner` exception included). It reuses `countKeysOverGranterBound` (`application/role-assignability.ts`: one query for a page's role keys plus the actor's holdings once; no lock on a read, the write path re-checks under `FOR SHARE`) and is computed in every switch mode. It does not reflect `SELF_ASSIGN_DENIED`. The role pickers of `/admin/users`, `/admin/invitations`, `/admin/registrations` and `/admin/partners` MARK non-assignable roles instead of hiding them: only in `enforce` are they disabled (with a visible reason); in `report` and `off` they stay enabled with a visible warning note, because the server still accepts the grant (ADR-0191 Amendment 3). System roles are not offered.
- **Residual risks.** Point-in-time check (later changes to the granter's access do not cascade); ABAC conditions are not compared; and the self-grant refusals are audited (`grant_self_assign_refused`, PR #2178; described with the assignments bullet above). See the threat model, `docs/awcms/20_threat_model_security_architecture.md`.

## Auth flow

`POST /api/v1/auth/login` — the `X-AWCMS-Tenant-ID` header is mandatory, rate limit per `clientIp:tenantId` (a backstop outside the per-identity lockout), password verification, sets httpOnly cookies (`awcms_session`/`awcms_tenant_id`) + returns a token for API clients. `POST /api/v1/auth/logout` revokes the session. `GET /api/v1/auth/me` only accepts a bearer token.

**What a presented credential costs before it is verified** (`lib/auth/presented-credential.ts`, ADR-0066 update of 2026-12-26). `resolveAuthInputs`, the admin pages and every other place that reads a session or a machine credential check the SHAPE first: a value that is neither the 43-character session token nor a well-formed machine token is answered like a missing one (`401 AUTH_REQUIRED`, or the redirect to `/login`) before any transaction is opened. A credential of the right shape that turns out to be unknown counts against its source address, also when the answer is not a `401`: a stream that ends with a denial, or the `403 TENANT_SUSPENDED` of a self-service route (a live session of a suspended tenant does not count). After 30 of those within 60 seconds, further UNKNOWN credentials from that address are looked up one at a time, with at most 20 waiting for up to 2 seconds; past that the answer is `429 RATE_LIMITED` with `Retry-After: 1`. A credential this process verified for the same tenant in the last 15 minutes never waits and is never refused, whatever the address does; a new sign-in there gets its turn in the queue. An admin page that has to wait answers `429` with `Refresh` and keeps the cookies. The counters are per process, because what they protect is the connection pool of that process. New code that reads a credential must go through `presentCredential` (or `isCredentialShaped` when the credential is optional), and a query that finds a live session by its token hash must call `verifyPresentedCredential`; `tests/presented-credential.test.ts` fails otherwise.

`POST /api/v1/auth/sessions/revoke-all` (self-service "sign me out everywhere else") is **audited** since #1643: `revokeOtherOwnSessions` writes one `identity_access` / `own_sessions.revoked_all` entry (`severity: info`, `resource_type: identity`, actor = the caller's own tenant user) in the same transaction as the revocation, also when nothing else was live. Attributes are ids and a count only — `revokedCount`, `revokedSessionIds` (at most 100) and `revokedSessionIdsTruncated`; never a token, token hash, IP or User-Agent. Revoking a single own session (`DELETE /api/v1/auth/sessions/{id}`) is still not audited.

Login layer split: `domain/login-policy.ts` is a pure decision function (`evaluateLoginAttempt`); `application/login-policy.ts` holds the environment/infra-dependent parts — thresholds from env (`resolveLoginPolicyConfig`), argon2id verify (`verifyPasswordOrDummy`), and the response shape for each deny reason (`resolveLoginDenyResponse`) — so the route stays thin and the rules can be tested without a database.

### Login audit & hardening (Issue #145, #147)

- **Audit** — login writes `login_succeeded`/`login_failed` to `awcms_audit_events` (`module_key: identity_access`, `resource_type: identity`). The `login_failed` row is written in the same transaction as the `failed_login_count` UPDATE so it commits with it; if the transaction rolls back, an out-of-band recorder rewrites it with `reason: internal_error` in a new transaction and the original error is still thrown. This is what makes resetting `failed_login_count = 0` on a successful login no longer erase the brute-force trail that preceded it.
- **Audit attributes** — only `method`, `reason`, `ipHash`, `userAgent`. **Never** the raw IP (`redactSensitiveAttributes` would turn it into `[REDACTED]` — a permanently empty column) and **never** `loginIdentifier` (usually email/PII, and storing an attacker-supplied string on failed attempts actually creates an enumeration leak). `ipHash` = keyed HMAC-SHA256 from `src/lib/security/client-fingerprint.ts`: stable for grouping per source, but not reversible.
- **Lockout and session containment (#1641, S3 of #1531; owner decision 2026-12-01, option A)** — split by where the failure comes from.
  - **Login** (with or without a tenant header): a lockout blocks new logins and ends **no** session and advances no epoch, because anyone who knows the address can trigger it. Instead `countLoginFailure` (`application/lockout-containment.ts`, the only caller of `recordPrincipalLoginFailure`) sends the person one `system.security_notice` email through the email outbox ("locked after N failed attempts; not you? end all your sessions" with the account-page link where end-everywhere (#1644) lives), at most once an hour per identity, no IP and no identifier. Opt-in like every security notice: a tenant without an active template sends nothing. Every lock is audited as `login_lockout.notice` (`enqueued` | `no_template` | `rate_limited` | `no_member`); concurrent locks are serialized by an advisory lock. The tenantless login sends no notice.
  - **Current-password check** (`verifyCurrentPassword`: self-service password change, MFA enrolment re-authentication from a session) has its own **per-session** budget: `awcms_sessions.reauth_failed_count` (`sql/486`), `AUTH_REAUTH_MAX_FAILURES_PER_SESSION` (default 3, allowed 1–10). Spending it revokes the requesting session, advances the principal's credential epoch (every session, every tenant) and audits `session.reauth_budget_exhausted`; the caller gets `401`. A correct password resets it. This path never writes the login counter, so nobody can fill a person's counter for their own next typo to lock them out.
  - A **correct** password on an inactive identity or membership is no longer counted as a failed login.
  - **Open decision:** the MFA-enrolment grant path (no session) has no per-session budget; it is bounded by the grant's lifetime and the route's per-source rate limit.
- **Anti-enumeration** — an unknown identifier still pays for one argon2id verify against a constant dummy hash (removing the ~75 ms vs ~0 ms timing oracle), and the `locked` deny reason answers exactly the same as `invalid_credentials`. `tenant_inactive` is deliberately kept distinct (the tenant is named by the caller in the header, so it does not leak which identities exist).
- **argon2id outside the transaction (#1962)** — login (with and without a tenant header) and password reset run in three phases: a short read-only transaction resolves the credential (or the reset link) to work on; the argon2id verify or hash runs with **no transaction open**, so it holds neither a pool connection nor an `interactive` work-class slot nor the reset token's row lock; a second transaction re-reads everything it decides on and acts only if the state still holds. Login takes the principal row with `FOR NO KEY UPDATE` (`lockPrincipalByEmail`) and accepts the password only when the credential it re-reads equals the one that was verified, so a reset, a change or a lock that lands in between is refused like a wrong password (and counted); the reset re-takes the token's `FOR UPDATE` lock and re-checks the link, the identity, the SSO-only policy and the password policy before it writes the hash made in between (`hashNewPassword` binds that hash to its plaintext). Every argon2id call that runs outside a transaction (`hashPassword`, `verifyPassword`: login and password reset) goes through the `auth_hash` gate (`src/lib/auth/password-hash-gate.ts`): concurrency = vCPUs / `APP_PROCESS_COUNT`, a bounded FIFO queue of 4× that, 2 s queue timeout, and a queued caller leaves when its client disconnects. A full gate answers `503 AUTH_BUSY` + `Retry-After: 2` + `Cache-Control: no-store` before any password is checked, identically for a known and an unknown identifier, and records no failed attempt. The gate is **process-wide, not per tenant or per source**: it bounds CPU and memory, and it relies on the per-IP and per-tenant login rate limits in front of it for fairness between callers (a flood that passes those limits can still fill it, and is then answered `503`, never a 500: the middleware maps an escaped `PasswordHashBusyError` to the same answer). The rest of the argon2id sites follow the same rule (second slice): own-password change, the current-password re-authentication (`verifyCurrentPassword`: MFA enrolment, end-everywhere), invitation acceptance, tenant provisioning and the setup wizard. A handler that holds `tx` returns an `OutsideTransactionWork` (`lib/auth/outside-transaction-work.ts`) instead of verifying or hashing; `runWithOutsideWork` (used by `defineTenantRoute` / `defineSelfServiceTenantRoute` and by the hand-written routes) runs it with no transaction open and calls the handler again with the result as `proof`. The first pass writes nothing; the second takes the principal row `FOR NO KEY UPDATE` FIRST (`lockPrincipalById`, the same order as login and reset, which also ends the old own-password-change vs login deadlock, where the change wrote the identity row before the principal), re-reads the credential and counts the proof only if it is still the hash that was verified. A password replaced while the verify ran is refused like a wrong one and charged to the session's re-authentication budget; the new password of a change is hashed only after the current one matched and the policy accepted it, bound to its plaintext (`hashNewPassword`), and the policy is re-run in the second pass with the MFA state as it is then. Registration approval, SSO provisioning and a second-tenant membership store `generateUnusablePasswordHash()` (a valid argon2id string around 32 random bytes that no password maps to, so no argon2id run). On `defineTenantRoute` routes the authorization runs in both transactions, so `POST /api/v1/tenants` writes two `allowed` decision-log rows per successful request (one when the idempotency replay or a refusal ends it in the first pass). `tests/password-hash-outside-transaction.test.ts` fails on any hash or verify call inside a transaction, except inside `new OutsideTransactionWork(...)`.
- **Env thresholds** — read via `parsePositiveIntEnv`: non-numeric/zero/negative values fall back to the default with a `log("warning", ...)`, rather than a `NaN` that would make `failedLoginCount >= NaN` always false and silently disable lockout.
- **New env** — `TRUSTED_PROXY_ENABLED` (default `false`): `X-Forwarded-For` is only trusted as a rate-limit key when set to `true`; otherwise `clientAddress` is used, so an attacker on a directly-exposed topology cannot forge the header per request to always get a fresh bucket. `TRUSTED_PROXY_HOP_COUNT` (default `1`) determines which entry is read: counted **from the right** by that number, because the entries to the left of your trusted hop are written by something you do not control (#438) — previously the leftmost entry was read, and behind a proxy that APPENDS (rather than overwrites) that header an attacker could pick their own bucket again. `AUTH_IP_HASH_SECRET` (optional) keys the `ipHash` HMAC; if empty/placeholder, a per-process random key is used (still non-reversible, but `ipHash` cannot be compared across restarts/instances) and one warning is written.

### Session inactivity timeout (#1642, S4 of #1531)

A session ends after a period without activity as well as at its absolute `expires_at`. The bound depends on the session's `assurance_level`: **60 minutes at `aal2`** (the NIST SP 800-63B-4 AAL2 figure) and **720 minutes at `aal1`**, configurable through `AUTH_SESSION_IDLE_TIMEOUT_AAL2_MIN` (5–60) and `AUTH_SESSION_IDLE_TIMEOUT_AAL1_MIN` (5–1440) — `application/session-idle-policy.ts`. A value outside its range fails `bun run config:validate` and falls back to the default at runtime (never to "no limit").

- **Enforced from the database on every request.** The check lives in the shared `sessionCredentialCurrent` fragment that every live-session reader already embeds (gated by `identity:session-readers:check`), so authentication, SSR, the own-session list, the admin session list, introspection, step-up, tenant switch, handoff and delegated redemption all refuse an idle session the same way. Any assurance level other than `aal1` gets the stricter `aal2` bound. Nothing is cached.
- **Sliding activity stamp.** `awcms_sessions.last_seen_at` (`sql/484`, `NOT NULL DEFAULT now()`, so rows live at deploy start their idle clock at the migration instant) is rewritten by `resolveActiveSession` at most once per minute, with the database clock on both sides, through `FOR UPDATE SKIP LOCKED` so a request never queues behind another request of the same session.
- **Background requests do not count.** SSE ticks (`tenant-route.ts`, `progress-sse-route.ts`) and requests carrying `x-awcms-background: 1` (the admin polling clients send it; marked in `src/middleware.ts` through `withoutSessionActivity`, `application/session-activity.ts`) are checked for liveness but do not slide `last_seen_at`; `resolveActiveSession` also takes `{ countsAsActivity: false }`.
- **An idle refusal is stamped.** When the lookup finds nothing, an unrevoked row with that token that is idle by the current bound gets `revoked_at` (one `SKIP LOCKED` statement in the request transaction), so loosening the env later does not revive it.
- **Limits.** A session never presented again after going idle is not stamped, and a loosened bound would revive it. A client holding a session it does not use (for example a BFF between visits) sees `401` after the bound and must sign in again.

### End all my sessions in every tenant (#1644, S6 of #1531)

`POST /api/v1/auth/sessions/end-everywhere` ends every live session of the calling person in **every tenant** they belong to, except the calling session, without changing the credential. Self-service (no body, no parameter that could name anybody else); `Idempotency-Key` required (a repeat replays the first answer); when the person has an enrolled second factor a fresh step-up is required (`403 STEP_UP_REQUIRED`, ADR-0058), and without one `currentPassword` must be sent and is verified (`verifyCurrentPassword`, the #1004 enrolment pattern). A pending tenant-selection token is cleared, and `sql/485` accepts the caller only with an epoch-current session. The answer is one number, `revokedCount`, across all tenants: no tenant id, name or count of memberships reaches the caller, and an unknown token and a token of another tenant get the same `401`.

- `application/end-sessions-everywhere.ts`: advances `awcms_principals.credential_epoch` (every other session in every tenant is refused from its next request), re-stamps the calling session, then calls `awcms_end_own_sessions_everywhere` (`sql/485`, re-created by `sql/580`), passing the two idle bounds from `resolveSessionIdlePolicy()` as seconds.
- `sql/485`: SECURITY DEFINER, **bound to the caller** (the principal is derived from the live session of the transaction tenant whose token hash is passed). For each of the person's identities it switches `app.current_tenant_id` to that tenant (the existing tenant-isolation policies govern every write), stamps `revoked_at` on the live sessions except the calling one and writes one `identity_access` / `own_sessions.ended_everywhere` audit row there (`revokedCount`, `initiatedHere`; never where it came from), then restores the caller's tenant. Owner `awcms_session_containment`: NOLOGIN, memberless, column grants only, one reviewed cross-tenant read policy on `awcms_identities (id, tenant_id, principal_id)`; EXECUTE for `awcms_app` only. Pinned by `security:readiness` (body hash, executors, settings, column grants, reviewed policy, definer owner).
- `sql/580` (#1650): the caller lookup inside the definer now also refuses an **idle** session, with the rule `sessionCredentialCurrent` applies everywhere else (`last_seen_at > now() - bound`; `aal1` gets the aal1 bound, any other level the stricter aal2 bound). The definer cannot read the environment, so the operator's bounds arrive as two integer parameters (seconds) and are **validated inside the function** against the range the application enforces (aal1 300-86400, aal2 300-3600; NULL or out of range falls back to the default 43200 / 3600, never to "no limit"): a caller can pick a stricter value, never a looser one than the ceiling, and cannot switch the check off. The signature therefore changed, and `sql/580` drops the `sql/485` `(text, text)` overload (it would be an entry point with no idle check); `security:readiness` fails on any other overload of the name, pins the new body hash, and the owner role gains column SELECT on `assurance_level` and `last_seen_at` only. An idle caller gets the same `{0, 0}` as a revoked or unknown token. The application path already refuses an idle session before the call, so this is defence in depth.
- **Open decisions:** the calling session is kept (as with `revoke-all`; `POST /auth/logout` ends it); people without a second factor re-authenticate with their password. No admin screen button yet.

## RBAC/ABAC

`domain/access-control.ts` — `evaluateAccess()`: default deny, deny overrides allow, a permission is identified as `module_key.activity_code.action`. `application/access-guard.ts` — `authorizeInTransaction()` is the single chokepoint called by every protected route.

A module's disabled status is not merely a UI signal: `authorizeInTransaction` checks `resolveModuleEnabled(tx, tenantId, guard.moduleKey)` (`auth-context.ts`) **before** the permission is looked up, so a module disabled for a tenant is denied `403 MODULE_DISABLED` whatever permissions the actor holds, and the denial is still recorded in the decision log (`matchedPolicy: "module_disabled"`). Because this guard is used by every protected endpoint, this single check closes every endpoint of a disabled module without touching any individual route. `module_management` itself is `isCore` (cannot be disabled), so a tenant is never locked out of re-enabling it.

## Dynamic ABAC policy evaluator (Issue #179)

Until Issue #179, `evaluateAccess` never read `awcms_abac_policies` rows — authorization was RBAC + built-in guards only (and the flat #171 CRUD at `/api/v1/abac/policies` wrote to a table that was never evaluated). This issue connects **stored policies** to the `authorizeInTransaction` chokepoint in a **default-deny** way without weakening the existing guards. The full decision (DSL, precedence, cache, two surfaces) is in **[ADR-0033](../../../docs/adr/0033-abac-dynamic-policy-evaluator.md)**; a summary:

- **DSL (`domain/abac-policy.ts`).** `conditions` = a restricted jsonb AST: `allOf`/`anyOf`/`not` nodes and `{attr, op, value}` or `{attr, op, valueAttr}` leaves (attr-to-attr for ownership checks). Attributes come from a **server-side allow-list** (`subject.*` from the authenticated context — not the client body; `resource.*` from `request.resourceAttributes`, which the endpoint must fill from the real resource; `action`; `env.*` server-derived, `env.ipTrusted` default `false`). Operators: `eq/ne/in/nin/lt/lte/gt/gte/exists` (comparisons numeric/date only). `dsl_version` starts at 1. The parser/validator is **fail-closed**; allow-list membership is **own-property only** (`hasOwnProperty`) so prototype keys (`__proto__`/`constructor`/…) do not slip through.
- **Evaluator (`domain/abac-evaluator.ts`).** A **pure** interpreter over the AST — no `eval`/`new Function`/dynamic import/SQL. `evaluateAccess` gains an optional 5th param `abac?: { policies, env }` (after `businessScopeFacts` as the 4th param); if absent/empty → ABAC is a no-op (every old call site with ≤4 arguments is unaffected).
- **Precedence (fail-closed).** After the built-in guards (tenant isolation, self-approval, force-decision, business-scope #180) and the applicability filter (nullable = wildcard): (1) **explicit DENY wins** — a satisfied `deny`, an invalid active policy, or any evaluation error → DENY, **before** the RBAC check; (2) **the RBAC permission is still required** — `allow` never creates a permission; (3) `allow` acts as a **constraint** — if any are applicable, at least one must be satisfied, otherwise → DENY (`abac_allow_unsatisfied`). SoD enforcement #181 remains additive after this decision.
- **Cache (`application/policy-cache.ts`).** Active **DSL-managed** policies are compiled once per tenant, cached in-process **tenant-keyed**, and invalidated **in every process** by the database (Issue #1482, `sql/432`): a SECURITY DEFINER trigger on `awcms_abac_policies` writes a fresh sequence value into `awcms_abac_policy_versions` in the same transaction as every INSERT/UPDATE/DELETE/TRUNCATE, whoever makes it; the chokepoint reads the version on its principal query (no extra round trip) and serves a cached snapshot only when the versions are equal. `invalidatePolicyCache` (after commit) remains a local optimisation. `queryAndCompile` filters `is_active AND is_dsl_managed` — only DSL policies are evaluated. Loading always happens in `withTenant` (RLS + `awcms_app`). The runtime role can read the version table and never write it; `security:readiness` pins the trigger, its body and the grants and probes the bump.
- **Two authoring surfaces — only the DSL one is consumed.** New (DSL, #179): `GET/POST /api/v1/access/policies`, `GET/PUT /api/v1/access/policies/{id}`, `POST /api/v1/access/policies/{id}/{enable,disable}` (guard `identity_access.abac_policies.{read,configure}`, full DSL, audited) + `POST /api/v1/access/policies/simulate` (guard `.analyze`, read-only, audited without a decision log; a foreign subject also needs `access_control.read`) + `POST /api/v1/access/evaluate` (mirrors the real decision). Permissions are seeded by `sql/032`, the DSL columns by `sql/031`. Old (#171): `/api/v1/abac/policies` flat — only `effect`/`description`/`is_active`, it **cannot** be scoped/conditioned. **The `is_dsl_managed` discriminator** (`sql/031`, default `false`): flat rows are **never read by the evaluator** (otherwise a flat `deny` = wildcard + always-true = denying EVERY request = bricking the tenant with no in-band recovery); **only** the DSL surface sets `is_dsl_managed = true` (INSERT + UPDATE). Flat rows stay inert (pre-#179 behaviour); their cache invalidation is now a defensive no-op; the `sql/031` migration is deploy-safe. **Part B**: the DSL validator (`validateAbacPolicyInput`) rejects a `deny` that is unscoped + unconditional (`{allOf:[]}`) — the deny-everything footgun is closed on both surfaces. See [ADR-0033](../../../docs/adr/0033-abac-dynamic-policy-evaluator.md) §3.
- **Examples (not base).** The base does **not** ship domain policies. Five ERP examples live in `fixtures/abac-example-policies.json` to be authored through the API.

## Business-scope hierarchy (Issue #180)

A **generic** organisational authorization layer on top of tenant + role — restricting access by organisational hierarchy (legal entity, branch, office, department, cost center, project) without pulling real ERP domain entities into the base. Ported from awcms-mini (Issue #746), **stripped** of segregation-of-duties (SoD, that is Issue #181). Full detail: [ADR-0030](../../../docs/adr/0030-business-scope-hierarchy-generic-authorization-layer.md).

- **Generic references + capability port.** `scope_type`/`scope_id` are generic references (not FKs to an organisation table). Validity/ancestry is resolved through `BusinessScopeHierarchyPort` (`_shared/ports/business-scope-hierarchy-port.ts`, ADR-0011), which is supplied by a **provider module** for that capability. Since [ADR-0060](../../../docs/adr/0060-business-scope-hierarchy-provided-by-tenant-admin.md) the provider is **`tenant_admin`** (`office-scope-hierarchy-port-adapter.ts`): the `office` scope type resolves against `awcms_offices` (only live rows — not soft-deleted, not `inactive` — belonging to the tenant itself; depth/count bounded and cycle-safe), other scope types stay `resolved: false`. Previously the base shipped a **no-op** resolver waiting for a derived application; ADR-0034 removed that pathway, so creating an assignment rejects `scope_unresolved` for ALL inputs in ALL deployments. The tenant-wide scope type (`tenant`) never touches the port: the service resolves it intrinsically and **requires `scope_id` = the tenant's own id**. `identity_access` still declares `capabilities.consumes` `business_scope_hierarchy` (`optional: true` — a tenant without offices still works, fail-closed); the `tests/fixtures/example-domain-modules/` fixture ships a dummy resolver for heterogeneous ancestry.
- **Schema (`sql/027`, seed `sql/028`)** — two tenant-scoped RLS `FORCE` tables: `awcms_business_scope_assignments` (subject→scope, optional role, effective dating, `is_temporary`, status active/expired/revoked, grantor/approver/revoker) + `awcms_business_scope_assignment_events` (**append-only** lifecycle). Every subject/role/actor FK is a **composite FK `(tenant_id, …)`** — PostgreSQL RI checks bypass RLS (GHSA-r7cx-c4jh-cvvw/sql/020), so a single-column FK can point across tenants even with FORCE on; composite + RLS closes that (proven by `tests/integration/business-scope.integration.test.ts` running as `awcms_app`).
- **`evaluateAccess` integration.** An optional 4th parameter `businessScopeFacts` (backward-compatible — old call sites unchanged). Requests opt in through `resourceAttributes.requiredScopeType`/`.requiredScopeId` (+ `requiredScopeRelations`, a subset of `exact`/`descendant`/`ancestor`, default `["exact"]`). Supported relations: **exact, descendant, ancestor, tenant-wide** (`scopeType === "tenant"`). Subject facts are resolved first (`business-scope-facts.ts`) so the evaluator stays pure. `authorizeInTransaction` accepts an optional `options.hierarchyPort` to resolve + thread the facts.
- **Fail-closed.** Unknown scope type / unresolved / stale hierarchy → default-**DENY** for high-risk actions. `resolved: false` ≠ "resolved with an empty ancestor set": descendant/ancestor coverage comes only from `resolved` facts, and exact-match on high-risk actions requires `resolved: true` (a mutation-tested RED predicate).
- **Effective dating & immediate revocation.** `isBusinessScopeAssignmentCurrentlyActive(row, now)` is the authoritative gate (status = cache). Revoke/expiry affects the very next authz decision **without** waiting for a job. The scheduled job `identity-access:business-scope:expiry` (worker) flips `status` + writes events/audit as housekeeping.
- **Endpoints** — `GET`/`POST /api/v1/identity/business-scope/assignments` (list/create; create is high-risk, `Idempotency-Key` mandatory, self-grant rejected), `POST …/{id}/revoke`. Guard `identity_access.business_scope_assignments.{read,create,revoke}` default-deny; create/revoke/expire are audited.

## Segregation of duties (SoD, Issue #181)

A **generic** SoD restriction layer on top of the #180 business-scope hierarchy — detection of conflicting permission pairs/groups + exception/override, default-deny, audit-ready. Ported from awcms-mini (Issue #746), filling the seam #180 left behind. Full detail: [ADR-0031](../../../docs/adr/0031-segregation-of-duties-conflict-enforcement.md).

- **Code-only rule descriptors (#178/#181).** `SoDRuleDescriptor` (`_shared/module-contract.ts`) is declared in the owning module's `module.ts` (`sodRules`) — a pair of `conflictingPermissionKeys` (≥2), `scopeApplicability` (`same_scope_only`/`global_within_tenant`/`any`), `severity`, `exceptionPolicy`. **The base does not hardcode domain rules**; rules flow in through `listModules()` from domain modules. The illustrative examples (≥5) live in the test-support fixture `tests/fixtures/example-domain-modules/`, **not** in a base module. The gate `bun run identity-access:sod-registry:check` (`domain/sod-rule-registry.ts`) validates the registry; drift (duplicate ruleKey/owner mismatch) → CI red.
- **A pure matcher + two fact sources.** `domain/sod-conflict-evaluation.ts` (no I/O) detects conflicts; subject facts are resolved by `business-scope-facts.ts` (`resolveSoDAssignmentFacts`), **merging** permissions from business-scope assignments **and** ordinary RBAC grants (`awcms_access_assignments`). `same_scope_only` is hierarchy-aware (facts in an ancestor/descendant scope count as a match); without a `requestedScope` → INDETERMINATE (default-deny).
- **Enforcement at two points.** Assignment-time: `createBusinessScopeAssignment` rejects `sod_conflict`. Action-time (**fail-closed**): `high-risk-sod-guard.ts` is wired into `authorizeInTransaction` for every high-risk action (deny-overrides-allow) — conflicts are checked at **execution**, not only at assignment.
- **An exception is a sanctioned administrative override (`sql/029`).** `awcms_sod_conflict_exceptions` (RLS FORCE): scope-bound, time-bound (`effective_to` NOT NULL), revocable, audit `critical`. It **must not be self-approved** (approver ≠ requester, re-checked from the row; a dedicated approve permission). Expired/revoked stops applying **immediately** (`isSoDConflictExceptionCurrentlyValid`: `effective_to` vs `now`, status is only a cache). Composite FK `(tenant_id, …)` + RLS → tenant A's exception cannot be used by tenant B (proven as `awcms_app`).
- **Append-only decision log.** `awcms_sod_conflict_evaluations` records every check (a safe projection, no payload). Evaluation is bounded/non-N+1 (query count is constant with respect to subject size). The expiry job flips lapsed `approved` exceptions to `expired`.
- **Endpoints** — `GET /api/v1/identity/business-scope/conflicts` (preview/log, keyset), `GET`/`POST …/exceptions` (list/request; create requires `Idempotency-Key`), `POST …/exceptions/{id}/approve|reject|revoke`. Guard `identity_access.business_scope_conflicts.read` + `business_scope_exceptions.{read,create,approve,reject,revoke}` default-deny (seed `sql/030`).

## MFA TOTP, recovery codes, and step-up (Issue #184)

Ported from awcms-mini, adapted: mini gated MFA behind a "full-online" gate (#587) that **does not exist** in this base, so the feature switch here is `AUTH_MFA_ENABLED` alone — and it only gates the **enrollment** surface. Login challenge, disable, and step-up are driven by **database state** (an `active` factor row), not the flag, so turning the flag off can never let an already-enrolled identity skip the second factor (fail-closed).

- **Schema (`sql/024`, moved by `sql/114`)** — since [ADR-0087](../../../docs/adr/0087-mfa-moves-to-the-principal.md) factors and recovery codes belong to the **human**: `awcms_principal_mfa_factors` (AES-256-GCM encrypted TOTP secret — the `sql/024` construction is used as-is, `status` pending/active/disabled, `last_used_step` for anti-replay, `disabled_by_tenant_id` for the administrative reset trail) and `awcms_principal_mfa_recovery_codes` (sha256 hash, single-use), both **GLOBAL without RLS** keyed by `principal_id`, standing on ADR-0085's four substitute controls and the gate `bun run identity:principal-access:check`. Still tenant-scoped RLS `FORCE`: `awcms_mfa_challenges` (the ephemeral password→session bridge — one login attempt in one tenant) and `awcms_tenant_mfa_policies` (a tenant's product decision). Both old `awcms_identity_mfa_*` tables are kept as history, with `awcms_app` privileges reduced to `SELECT`. Plus the assurance columns on `awcms_sessions` (`assurance_level` aal1/aal2, `last_authenticated_at`, `stepped_up_at`).
- **Passkey preparation, ADR-0168 slice S2 (`sql/442`, `sql/443`, Issue #1405)** — no passkey surface exists yet; this slice only changes what passkeys will stand on. **A1:** recovery codes belong to the principal and name no factor (`factor_id` and its cascade are dropped); a code is spendable while the principal has an active factor of any type, the set is replaced on first-factor enrolment and on regenerate, and deleted only when no factor is left. The migration keeps exactly the codes that were spendable before it. **A2:** `awcms_sessions` and `awcms_session_handoff_codes` record `stepped_up_method` (`totp|recovery_code|passkey`, NULL exactly for aal1) and `stepped_up_passkey_id`; `createSessionWithAssurance` takes a `SessionAssuranceGrant`, so an aal2 session cannot be minted without naming its proof, and `stepUpSession` replaces the method on refresh. **Q7:** `origin_auth` admits `passkey`, produced by nothing and listed in `NON_SWITCHABLE_ORIGIN_AUTH`. The credential table was deferred to S2b (below), which added the FK on `stepped_up_passkey_id` and dropped `awcms_sessions_passkey_step_up_unavailable` in the same migration.
- **Passkey tables, ADR-0168 slice S2b (`sql/472`, Issue #1405)** — schema only: still no endpoint, flag, screen or caller (S3 onward). **`awcms_principal_passkeys`** is GLOBAL without RLS (the credential belongs to the human, ADR-0087) and stands on ADR-0085's four controls; `awcms_app` holds `SELECT` plus **column-level** `INSERT`/`UPDATE` only and no `DELETE`, so the owner, credential id, COSE key, algorithm, `backup_eligible` (A6.5), `rp_id`, AAGUID and `created_at` can never change after registration. The guard trigger `awcms_principal_passkeys_guard` keeps `sign_count` from going down (the floor under A7's compare-and-set, README M2), only ever extends `gate_eligible_at` (A2/Q6, raised to at least the DB clock at INSERT), never clears `clone_suspected_at` (A7: no admin clear; the CHECK admits it only for BE = 0), freezes a revoked row, and stamps `created_at`/`updated_at`/`revoked_at`/`clone_suspected_at` from the database clock. `credential_id` is globally unique, revoked rows included. Since the security audit of PR #1592, a credential is admitted only with `registration_challenge_id` naming a `register` challenge of the **current tenant context**, consumed within 15 minutes, whose identity belongs to the same principal (unique: one ceremony, one credential), and `gate_eligible_at` may not be omitted. **`awcms_passkey_challenges`** is tenant-scoped under FORCE RLS, bound to an `identity_id` (not `principal_id`: a tenant-scoped descriptor may not name the global principal, ADR-0094) plus a stepped-up session (`step_up`), the password verification it completes (`authenticate`, A9) or exactly one of those (`register`, A8) — so no usernameless challenge is representable (Q3). At INSERT the guard checks every reference under RLS and with explicit tenant predicates: the identity is of the challenge's tenant; a session is live and of that identity; an MFA challenge is live, of that identity, and of the matching kind (`register` ↔ `enrollment`, `authenticate` ↔ `login`); and a `register` through a session needs `aal2` once the principal already holds a factor (§5.5; a first factor follows A8's application-layer re-authentication). `session_id`/`mfa_challenge_id` are soft references, not FKs, so deleting a parent never removes a consumed challenge. Its guard trigger makes a challenge single-use and otherwise immutable, refuses to consume an expired one, and caps the TTL at 15 minutes against the DB clock at INSERT. `awcms_app` cannot delete a challenge; `awcms_worker` purges on `expires_at` (one-day floor, above the TTL ceiling) with a column-only `SELECT` that excludes the digest. **Sessions/handoff codes:** the FK `…_stepped_up_passkey_fk` (added `NOT VALID`: every earlier row is NULL) proves the credential exists and `awcms_session_passkey_owner_guard` proves it belongs to the row's own principal; it fires only when the passkey or the identity changes, so revoking a passkey never makes a session it raised un-revocable (§7). `identity:principal-access:check` guards the new table with an **empty** allow-list until S3 adds its store module; `security:readiness` pins the three functions, six triggers (enabled state `O` only, and no other trigger on those four tables) and the exact column grants (`checkPasskeyStoreGuards`). **Open decisions:** (1) A3's "a tenant-scoped reset only disables the credential for the acting tenant" needs a per-tenant disablement that one `disabled_by_tenant_id` column cannot represent; until S5 decides, the CHECK reads it as `sql/114` does (present only on a row revoked by `admin_reset`, i.e. revoked for everyone). (2) and (3) of the S2b review — the per-principal credential limit and the WebAuthn `user.id` handle — are settled by `sql/550` and `sql/551` (next entry).
- **Passkey S3 prerequisites, Issue #1608 (`sql/550`, `sql/551`)** — database controls the S2b review asked for before the first endpoint exists; still no endpoint, flag, screen or caller. **Purge floor:** `awcms_passkey_challenges_worker_purge_floor` is a RESTRICTIVE, `awcms_worker`-only, DELETE-only policy `USING (expires_at < now() - interval '1 day')`, AND-ed with the tenant policy, so the retention floor of A9 holds in the database and not only in the purge descriptor; `security:readiness` pins it to its exact canonical expression and probes it (a worker DELETE of a live, a 23-hour-old and a two-day-old challenge, in a rolled-back transaction). **Credential ceiling:** at most **10 active** (non-revoked) passkeys per principal, by the BEFORE INSERT trigger `awcms_principal_passkeys_limit`, which takes `FOR NO KEY UPDATE` on the principal row before counting so concurrent registrations queue (proven with 16 parallel connections); 10 is the database ceiling and S3 configuration may choose lower. **WebAuthn user handle (A11):** `awcms_principals.webauthn_user_handle` — 32 bytes generated by the database at INSERT from core `pg_catalog` functions only (the SHA-256 of three `gen_random_uuid()`; no `pgcrypto`, so it works whatever schema the extension lives in) (a supplied value is overwritten), `NOT NULL`, `UNIQUE`, `octet_length BETWEEN 32 AND 64`, immutable for every role by trigger, backfilled for every existing principal, readable by the runtime only; it lives on the principal (not on the credential) because all credentials of one account must carry the same handle, and it replaces the principal UUID as the WebAuthn `user.id`. **Owner guard:** `awcms_session_passkey_owner_guard` now also refuses a revoked or clone-suspected passkey on a NEW session or handoff row, reading it `FOR SHARE` by key so a step-up racing a revoke serialises behind it (a handoff consume whose passkey was revoked after issue fails with `23514`: S3/S4 must answer it as "step up again"). **S3/S4 notes:** the ceiling of 10 counts every non-revoked credential, so a clone-SUSPECTED one keeps its slot until the person revokes it; and lock order is the principal row first, then credential rows (the limit trigger locks the principal, the owner guard locks a credential), so a path that locks a credential and then its principal can deadlock with a registration. Both migrations `SET LOCAL lock_timeout = '5s'`: they fail fast and are simply re-run, rather than queueing every login behind an idle transaction. Restoring or importing principals with triggers firing regenerates every handle and disables every passkey (see `docs/awcms/restore-drill.md`). `docs/awcms/20_threat_model_security_architecture.md` carries the passkey threat model and permission matrix (A11). **Still open, deliberately out of this change:** erasure of revoked credentials (K16: a digest column and an erasure-only transition), per-tenant overlays of A3/Q6 (S5), and the S3 enforcement and test of `reauthenticateForEnrollment` for a first factor at `aal1` (A8).

  The HTTP surface and every function exported by `application/mfa.ts` **still** take `(tenantId, identityId)`: what moved is the storage, not the model — you act as a member of a tenant. The identity→principal hop is keyed by `(tenant_id, id)`, so an identity id from another tenant resolves to nothing.

- **Secret encryption** — `AUTH_MFA_SECRET_ENCRYPTION_KEY` (32 bytes base64), with **no default key**: `resolveMfaEncryptionKey` returns `null` when missing/invalid → every path fails closed with `MFA_MISCONFIGURED`. A DB backup alone is not enough to obtain a secret. Recovery codes are 80-bit (`XXXX-XXXX-XXXX-XXXX`), stored one-way as an HMAC-SHA256 under a server-side pepper ring (`AUTH_MFA_RECOVERY_PEPPER_KEYS`, Issue #1960; no default, fail-closed `MFA_MISCONFIGURED`), verified via an UPDATE CAS, single-use, regenerable, and shown once. Pre-#1960 codes (8 characters, unkeyed sha256) stay valid until regenerated.
- **Concurrency-safe anti-replay** — `verifyTotpCode` returns the absolute step; it is only accepted when `step > last_used_step` AND the advance is a compare-and-swap (`WHERE ... AND last_used_step < ${step}`). Two concurrent requests on the same timestep: the loser UPDATEs zero rows → rejected as a replay. Recovery codes are consumed with the same `used_at IS NULL` CAS. Drift window is bounded (`AUTH_MFA_TOTP_WINDOW_STEPS`, max 10).
- **Two-stage login challenge** — in `login.ts`, the MFA branch is only reached **after** the password is valid (the deny block has already `return`ed), so there is no new enumeration oracle: an attacker without the password never gets there. Valid password + active factor → `401 MFA_REQUIRED` + `mfaChallengeToken` (not a session). `POST /auth/mfa/totp/verify` (public, authenticated by possession of the challenge token) completes it → an **aal2** session. Every challenge deny path collapses to `MFA_CHALLENGE_INVALID`.
- **Real tenant policy enforcement** — `optional` (default) / `required_for_privileged` (holding any non-read permission) / `required_for_all` via `PUT /api/v1/auth/mfa/policy` (guard `configure`). When the policy requires MFA for a user whose password is valid but who has **no factor yet**, login does not issue a full session: it returns `401 MFA_ENROLLMENT_REQUIRED` + an `mfaEnrollmentToken` (an `awcms_mfa_challenges` grant with `purpose='enrollment'`) that **only** authorizes `enroll/start`/`enroll/verify` (header `X-AWCMS-MFA-Enrollment-Token`); once enrollment completes → the grant is consumed + an `aal2` session. Fail-closed but self-recoverable (no admin lockout); gated by `isMfaFeatureEnabled()`.
- **The sign-in origin survives the second factor** ([ADR-0088](../../../docs/adr/0088-tenant-selection-and-switching.md), `sql/1440`) — a login challenge records `origin_auth` (`password`, `sso` or `switch`), and `mfa/totp/verify` writes it into the session; an enrollment grant does the same through `enrollment_origin`. An SSO sign-in therefore stays an `sso` session and cannot switch tenants. A challenge or grant with no recorded origin yields a `handoff` session, which cannot switch either. A new path that issues a challenge must name its origin.
- **A new factor after a restore** ([ADR-0209](../../../docs/adr/0209-a-restore-makes-a-changed-password-or-second-factor-be-set-up-again.md), Issue #2437, `sql/1420`) — `awcms_principals.mfa_reenrollment_required_at` is set by the replay of an MFA change. While set, password sign-in, `session/tenant`, `session/switch` and the SSO callback answer `MFA_ENROLLMENT_REQUIRED` with an enrollment grant (origin `sso` for the callback), whatever the tenant policy says, and `403 MFA_DISABLED` when `AUTH_MFA_ENABLED` is off. An `sso` grant still needs the current password when the person has an identity in another tenant. Grants issued before the mark and MFA challenges under it are refused, and the replay drops a pending tenant selection. Only the activation of a new factor clears it. A new path that mints a session from a credential must apply the same check, in the transaction that writes the session.
- **Assurance & step-up** — sessions carry an `assurance_level`. `requireStepUp` is a reusable gate, called **after** `authorizeInTransaction`. `AUTH_MFA_STEPUP_TTL_SEC` is short & server-controlled. Raising aal1→aal2 **rotates** the session (anti-fixation). It is **already wired** into every high-risk action of this module: self-service `disable`, `recovery-codes/regenerate`, `admin/reset`, and `PUT policy` (a derived ERP application installs `requireStepUp` on its own sensitive actions, #179/#181).
- **Permissions that require an enrolled factor** ([ADR-0141](../../../docs/adr/0141-permissions-may-require-an-enrolled-mfa-factor.md), Issue #977 / finding PS-13) — a module marks a permission `requiresMfaEnrolment: true` in its descriptor and `authorizeInTransaction` then refuses it `403 MFA_ENROLMENT_REQUIRED` to anyone without an **active** factor (a pending one does not count). It runs only after an allow and only ever denies; a caller who lacks the permission still gets plain `ACCESS_DENIED`. `details.reason` is `not_enrolled` (the message names `/admin/account`), `enrolment_unavailable` (`AUTH_MFA_ENABLED` off — fail-closed, names an administrator) or `machine_credential` (a credential can never hold a factor). One decision-log row (`mfa_enrolment_required`), enrolment read fresh every time (never in the authorization read cache). It is **not** a step-up and never calls `requireStepUp`; the owning module keeps its conditional step-up. No migration: declared in code, like `scope`. Not a lockout — enrolment needs no permission and is outside the chokepoint, and every unflagged permission keeps working. `bun run security:readiness` reports the holders who have no factor yet (`warning`) and a deployment where nobody can enrol (`critical`). No base module sets the flag; `hr_payroll` will (list in `docs/awcms/hr-payroll.md` §17, PS-13).
- **Per-factor lockout** — `failed_verify_count`/`locked_until` are cumulative (independent of source IP & challenge rotation; `AUTH_MFA_MAX_VERIFY_ATTEMPTS`/`AUTH_MFA_LOCKOUT_MINUTES`), reset on a successful verify. A locked factor collapses to `MFA_CHALLENGE_INVALID` (login) / `MFA_LOCKED` (step-up).
- **Tenant selection & switching** ([ADR-0088](../../../docs/adr/0088-tenant-selection-and-switching.md), `sql/115`) — a login **without** `x-awcms-tenant-id` answers `409 MEMBERSHIP_SELECTION_REQUIRED` + a **selection token** (≤120 seconds, single-use, two columns on `awcms_principals`), exchanged at `POST /api/v1/auth/session/tenant` for a session on the tenant **named by the caller** — with no membership list, because reading one demands a cross-tenant scan that FORCE RLS refuses. `POST /api/v1/auth/session/switch` moves a live session; sessions with `origin_auth` `sso`/`handoff` are **rejected** (`SESSION_NOT_SWITCHABLE`), otherwise tenant B's IdP administrator could assert an address and then switch into tenant A. Both go through `evaluateTenantEntry`, which re-applies serviceability, membership, auth policy, and **the destination tenant's MFA policy** — without that, tenant switching is an MFA bypass. Assurance does not travel (a new session is always `aal1`).
  - **Invariant that must be preserved:** a selection token NEVER authenticates `authorizeInTransaction`. Its kind is carried by the hash namespace (`pt-sha256:`) and rejected as the FIRST statement in the gate, without a single query — `tests/principal-selection-token.test.ts` goes red if that rejection is moved further down.

- **Admin reset** — `POST /api/v1/auth/mfa/admin/reset` guard `identity_access.mfa_admin.reset`, `reason` mandatory, **a fresh step-up mandatory**, audit `critical`, **self-reset forbidden**. **Since ADR-0087 it reaches OUTSIDE the acting tenant** (the only such action in this repo): the factor belongs to the human, so a reset in tenant A revokes the same authenticator in tenant B. This is recorded as `crossTenantReach: true` on its audit row and `disabled_by_tenant_id` on the factor row — stating THAT it reached outward, not where to. The list of tenants on the other side is deliberately not built: it is impossible to read under FORCE RLS, and it is a cross-tenant membership oracle.

Full detail (auth flow, env reference, admin recovery SOP, threat model, OWASP ASVS/ISO mapping): [`docs/awcms/mfa-totp-step-up.md`](../../../docs/awcms/mfa-totp-step-up.md), [ADR-0027](../../../docs/adr/0027-mfa-totp-session-assurance-step-up.md), and [ADR-0087](../../../docs/adr/0087-mfa-moves-to-the-principal.md). Before the `sql/114` deploy window: `bun run identity:mfa-collisions:preflight` reports every human holding more than one live factor, along with which one is kept.

## Passkey (WebAuthn) verifier — ADR-0168 slice S1 (Issue #1405)

**Ships dark.** Three pure domain files and nothing else: no endpoint, no migration, no UI, no configuration. Nothing in `src/` imports them, and `tests/webauthn-verifier.test.ts` fails the moment something does — that is when `AUTH_PASSKEY_ENABLED` (default `false`) and the G7 security review must land, with the first caller in S3. Passkeys are not usable on this deployment yet.

- **`domain/webauthn-cbor.ts`** — the CBOR subset WebAuthn needs (A6.10): unsigned/negative integers up to 2^53 − 1, byte and text strings (strict UTF-8), arrays and maps; depth ≤ 4, input ≤ 16 KiB, no indefinite lengths, no tags, no floats or simple values, map keys int/text only, duplicate keys refused, trailing bytes refused. Nothing is allocated from a declared length.
- **`domain/webauthn-cose.ts`** — COSE key parsing bound to exactly three algorithms (A6.7): −7 ES256 (EC2, P-256, 32-byte coordinates), −8 EdDSA (OKP, Ed25519 only; non-canonical y ≥ p refused first, then small-order keys matched with the sign bit masked — the runtime itself accepts y ≥ p, and y = p + 1 is the identity, #1456 G7 H1), −257 RS256 (RSA 2048–4096 bit, minimal modulus, e = 65537). Signatures go to `node:crypto`; ECDSA is verified as DER with `dsaEncoding: "der"` (A6.8). **There is no curve or big-integer arithmetic here (G1)**: off-curve points are refused by the runtime at import. `supportedCoseAlgorithms()` probes each algorithm by a real sign/verify round trip, so an algorithm the runtime lacks is never advertised. Fully-specified Ed25519 (−19) is not supported (optional per K16 Low).
- **`domain/webauthn-verifier.ts`** — `verifyRegistration` / `verifyAssertion` over the `PublicKeyCredential.toJSON()` shape, implementing A6.1–A6.10, and `evaluateSignCount` (A7: both zero accept; otherwise strictly greater; not advancing → `counter_quarantine` for BE = 0, `counter_synced` for BE = 1). The counter is evaluated only after the signature, so a forgery cannot quarantine a credential. Any attestation `fmt` is accepted; `attStmt` must be a map and is never verified or trusted, `fmt` is returned for telemetry only.
- **What the caller still owns (stateful, S2+):** the atomic challenge consume (digest AND purpose AND tenant AND principal/session in one `UPDATE … WHERE`, using the returned `challengeDigest`), the compare-and-set counter update (`UPDATE … WHERE sign_count < $n RETURNING`), global credential-id uniqueness with a uniform duplicate error, and the uniform client error with equal work (A9). The `reason` values are for internal logs and audit only and must never reach a response.

**Gates (A10) as of this slice.**

- **G1** — `tests/webauthn-vectors.test.ts` asserts the running Bun equals the CI pin (`1.5.0`) and that all three algorithms round-trip on it.
- **G2** — W3C WebAuthn L3 §16 vectors end to end (each with its expected policy outcome, signature correctness proved underneath), and Wycheproof 100%: ECDSA P-256/SHA-256 DER 484 (174 valid accepted, 310 invalid refused, incl. r = s = 0), Ed25519 210, RSA PKCS#1 v1.5 2048/SHA-256 259. "100%" means every vector in those files is classified correctly, not that the files cover every weak key: Wycheproof Ed25519 carries only the **canonical** small-order encodings, so it never exercised the non-canonical identity (`eeff…7f`) that G7 found (H1); that class has its own tests. Provenance and the projection check: `tests/fixtures/webauthn/README.md`.
- **G4** — red matrix: 69 mutations, each removing or weakening one check, every one turns at least one test red (list in the PR for #1405).
- **G5** — seeded fuzz/property tests over the CBOR decoder and both ceremonies: no exception escapes, no mutated assertion is accepted, mean cost well under 1 ms per input (printed by the test).
- **G6** — three files, zero dependencies.
- **G3 — NOT YET VERIFIED.** A partial differential was run outside the repository against `@simplewebauthn/server` 13.3.3 (73 cases: the software-authenticator matrix plus the W3C registration vectors). There were 21 disagreements, all explained: in 18 this verifier is stricter by ADR policy (`crossOrigin`/`topOrigin`, BE change, AT on assertion, rawId vs authData credential id, credential id > 1023, COSE shape and curve checks, extra attestation keys, trailing bytes after a DER signature, foreign `userHandle`), and in 3 the reference refuses because it verifies `attStmt` (`packed` with a garbage signature, `tpm`, `android-key`), which A6 forbids us to do. **The oracle is not ground truth for weak keys:** after G7 H1, `@simplewebauthn/server` 13.3.3 on Bun 1.4.4 was re-run on the four non-canonical Ed25519 encodings — it registers all four and accepts the constant signature R = B, S = 1 for 20/20 random challenges (y = p + 1) and 4–6/20 (y = p); this verifier refuses all four at key parse. A disagreement where we refuse a key is therefore not automatically ours to explain away, and agreement on acceptance proves nothing about key validity. **Still missing:** the CDP virtual-authenticator matrix and real devices. Procedure: in an empty directory outside the repo, `bun add @simplewebauthn/server`; build ceremonies with `tests/support/webauthn-authenticator.ts` (imported by absolute path) and with a CDP virtual authenticator (`WebAuthn.addVirtualAuthenticator`, ctap2 × internal/usb × UV on/off × resident key on/off) and real platform and roaming authenticators; feed each response to both verifiers with the same expectation; every disagreement must be explained by an ADR-0168 policy line, otherwise it is a defect. Nothing of this is added to the repository.
- **G7** — review by the orchestrator on #1456: one High (H1, non-canonical Ed25519 small-order keys accepted) fixed in the same PR with tests that fail when the new check is removed; the remaining findings are S3 prerequisites below.

**Prerequisites for S3 (from the G7 review; not done in S1).** S3 may not turn `AUTH_PASSKEY_ENABLED` on until each of these is met:

- **M1** — one mapper from every `WebAuthnRejectReason` to a single uniform client error with equal work (A9); call `supportedCoseAlgorithms()` at start-up, not lazily on the first request, and derive `pubKeyCredParams` from it.
- **M2** — the A7 compare-and-set predicate must be `(sign_count < $n) OR (sign_count = 0 AND $n = 0)`, not `sign_count < $n` alone (which refuses every 0/0 synced passkey), and a test must prove a replayed challenge for a 0/0 credential is refused by the challenge consume, since the counter cannot catch it.
- **L1** — bound and sanitise `fmt` before logging it; `aaguid` is never an input to policy (attestation is not verified).
- **L2** — S3 uses the `challengeDigest` the verifier returns for the consume `WHERE`; it never re-parses `clientDataJSON` with another JSON parser.
- **L3** — high-S ECDSA signatures are accepted (as the runtime does), so signature bytes are not a unique token and must never be used as one (no dedup or replay key on them).
- **L4** — pin the production runtime to the CI Bun, or run `tests/webauthn-*` in the CI floor job, before the flag is turned on, so G1/G2 hold for the runtime that actually serves requests.
- **G3 in full** — CDP virtual-authenticator matrix plus real devices, at least: Windows Hello (RS256), synced iOS and Android passkeys (BE = 1, counter 0), and a hardware security key (BE = 0, counting).

## Tenant-aware OIDC/SSO, account linking, and break-glass (Issue #185)

Ported from awcms-mini (Issue #590/#591), adapted + hardened. The feature switch `AUTH_SSO_ENABLED` gates the login/callback/link/unlink flow (admin provider/policy CRUD is always available). Provider configuration is per-tenant DATA, not env. A successful OIDC flow mints an **opaque AWCMS session** (not the ID token as the session); authorization still goes through RBAC/ABAC/RLS.

- **Schema (`sql/025`)** — four tenant-scoped RLS `FORCE` tables: `awcms_auth_providers` (provider config; the client secret is AES-256-GCM ciphertext OR an env reference, never plaintext), `awcms_tenant_auth_policies` (password/SSO/JIT/break-glass, one row per tenant), `awcms_external_identities` (linking keyed by `(tenant_id, provider_id, issuer, subject)` — the immutable `sub`, never email; tenant-bound composite FK), `awcms_oidc_auth_requests` (the ephemeral bridge: `state_hash` bearer, `nonce` + PKCE `code_verifier` plaintext single-use, a validated `redirect_after`). Permission seed `sql/026`.
- **SSRF guard (`lib/auth/ssrf-guard.ts`)** — risk #1: every discovery/JWKS/token fetch is HTTPS-only, blocking private/loopback/link-local/ULA/CGNAT/metadata IPv4+IPv6 (including IPv4-mapped/NAT64), validating every DNS result before connecting, manual redirects + re-validation on every hop, timeout + response-size cap. The loopback escape hatch only exists via `AUTH_SSO_ALLOW_INSECURE_HOSTS` (refused in production). The opposite of mini's risk-acceptance decision.
- **Auth Code + PKCE + state + nonce** — the `state` bearer is hashed, single-use (`FOR UPDATE` + CAS), short TTL, tenant-bound since `start`. `code_challenge` S256; `code_verifier` server-side.
- **Fail-closed ID token validation** (`domain/oidc-policy.ts` + `lib/auth/jwt-verify.ts`) — an algorithm allow-list `{RS256, ES256}` that must match the key type (rejecting `none` + alg-confusion), signatures via native WebCrypto (without a `jose` dependency), issuer + audience + `azp` + expiry + `iat` + nonce.
- **JWKS/discovery cache** — bounded TTL + negative-TTL + a circuit-breaker keyed `${tenantId}:${providerKey}`, **outside** the DB transaction. The breaker only trips on transport/SSRF failures.
- **Explicit account linking + step-up** — `POST /sso/{providerKey}/link` & `unlink` require a valid session **and** `requireStepUp` (#184). The identity is taken server-side from the stepped-up session. No auto-linking just because the email matches.
- **Auto-link & JIT default OFF** — auto-link requires the tenant master switch + a verified email + the provider domain (and the policy domain when set). JIT creates a new identity at **minimum privilege** (no roles).
- **JIT names the profile from the IdP, never from the email (Issue #1901).** `jitProvisionIdentity` used to write the login email as `display_name`, the column directory screens render and search (`/admin/profiles` ILIKE), while the identifier is masked everywhere else. It now takes the verified token's `name` (else `given_name` + `family_name`) after `domain/sso-display-name.ts` normalises it (control characters become a space; every format character such as bidirectional overrides, soft hyphen and language tags, the combining grapheme joiner and the Hangul fillers are dropped, only ZWNJ and ZWJ kept; whitespace collapsed; at most 200 characters; at least one letter or digit must remain), and a claim containing `@` is refused outright, checked on an NFKC-folded copy so the fullwidth and small commercial-at lookalikes count too (the stored value stays NFC); with no usable claim the profile is named the constant placeholder `SSO user`. Profiles written before the fix are repaired by `bun run identity-access:sso-jit-display-name:backfill` (dry-run by default, `--commit` to write, `--tenant <code>` to stage; runs as `awcms_app` under RLS). It rewrites only a live (not soft-deleted) profile whose name still equals its login identifier (case-folded, trimmed), that was never edited (`updated_at = created_at`), whose account has an SSO link made within 10 minutes of the account's creation, and whose account has NO trace of another creation path: no invitation (any status) and no self-registration request for the same identifier, and no request that names the identity it created. Only `active` tenants are visited unless `--include-suspended` is passed. A tenant that fails is reported with the error class and its SQLSTATE, never a message. Residual: invitation and registration rows are aged out by the data-lifecycle purge, so for an account whose trace is already gone the 10-minute window is the only guard. One audit row per rewrite (`sso_jit_profile.display_name_neutralised`) carries no value, and the job is idempotent. The write itself lives in `profile_identity` (`neutraliseLoginIdentifierDisplayNames`, which re-asserts the name and untouched guards inside the `UPDATE`). **Open decision:** the placeholder is one shared constant, not per-user, so any suffix would have to be derived from the address or the IdP subject; and the original IdP name cannot be recovered for old rows (it exists only in a live token), so the user renames themselves from their profile.
- **One display-name normaliser for the writers listed here (Issue #1922).** The pure rule moved to `src/modules/_shared/display-name-normalizer.ts` (so `profile_identity`, which must not import this module, can use it; `domain/sso-display-name.ts` re-exports the old names). Covered: JIT SSO and delegated access (#1901/#1908), the self-service rename, the administrative `PATCH`/`POST /api/v1/profiles` (`displayName` only), the invitation `displayName` (create, and the invitee's correction on accept) and the PUBLIC self-registration `displayName` (`POST /api/v1/auth/register`); the 120 ceiling of the last two still applies on top. The rule: invisible and bidirectional characters removed (including U+2800 and the Hangul fillers; ZWJ/ZWNJ kept), a letter or digit required, `@` and its lookalikes refused, a raw value over 1024 UTF-16 units REFUSED rather than cut (for an IdP claim that means the placeholder), and `400 VALIDATION_ERROR` with a fixed message that never echoes the value. **Extended by Issue #1940** to `legalName` (`party-validation.ts`), the tenant bootstrap `ownerDisplayName` and the partner registry `displayName` (`domain/partner-registration.ts`, 160 ceiling), through `normalizeNameAllowingAt`: same removal of control, bidi and invisible characters, but only an address-shaped value is refused and an `@` elsewhere (a brand name) is accepted. **Deliberate limits:** an organisation profile name is a display name too, so `Cafe@Work` is refused; rows already stored with an `@` are not migrated, and a `PATCH` that re-sends such an old name gets `400` until it is changed. The PUBLIC byline (`validatePublicBylineName`, ADR-0109) is the one deliberate variant, by owner decision: every control character (the whole `Cc` category: C0, DEL and C1) is refused, bidirectional and other invisible characters are DROPPED, and the result must still contain a visible base character (a value of only joiners, variation selectors, combining marks, U+2800 or fillers is refused, not read as "no byline"; joiners and variation selectors are kept inside a real name because scripts, emoji and CJK variation sequences need them); a value shaped like an email address (a letter, digit or `._%+-` immediately before the `@`, then a dotted domain, checked after NFKC and counting U+3002/U+FF61 as the dot) is refused, while handles (`@budi`, `@budi.id`, `Budi (@budi.bsky.social)`) stay allowed and disguised spellings (`nama (at) domain`) are intentionally not caught. `null` or an empty string still means "no byline"; the 120 ceiling is unchanged.
- **Delegated access and the self-service rename follow the same rule (Issue #1908).** `redeemDelegatedAccess` used to pass `displayName: principal.emailNormalized` to `materializeMembership`, so a partner who redeemed a code was listed, and searchable, in the customer's directory under their address. It now stores the shared placeholder `SSO_PLACEHOLDER_DISPLAY_NAME` (`SSO user`): the global principal row carries no name, and copying the partner-tenant profile's name across the tenant boundary would be a cross-tenant disclosure no ADR has decided. The backfill job gained a second source, chosen with `--source sso-jit | delegated | all` (default `all`): a delegated profile is selected by `awcms_tenant_users.principal_kind = 'delegated'` instead of an SSO link, with every other safeguard of the SSO source unchanged (live person profile, name equals the login identifier, never edited, no invitation or registration trace) and the value-free audit action `delegated_profile.display_name_neutralised`; the grant row is not required because the lifecycle purge ages it out. `PATCH /api/v1/auth/profile` now runs the name through `normalizeOwnDisplayName` (the SSO normaliser: control and invisible characters removed, at least one letter or digit, no `@` or lookalike, at most 200 characters) and answers `400 VALIDATION_ERROR` with one fixed message, never echoing the value, so a person can no longer type their address back into the column. **Open decisions:** the placeholder reads `SSO user` for a delegated partner too (one shared constant by decision; a dedicated label is a one-line change).
- **Break-glass** — enforced when the policy is SAVED (`saveTenantAuthPolicy`): `sso_required`/`password_login_disabled` requires ≥1 active break-glass owner, else `409 BREAK_GLASS_REQUIRED`. At login time `isPasswordLoginDisabledForIdentity` (gated by `isSsoEnabled`, run **before** the MFA branch) rejects non-break-glass password login. An IdP outage does not block break-glass.
- **Break-glass, the second half (drift after save).** The guarantee above is a guarantee **at save time**, and eligibility is not a property of the policy — it is a property of `awcms_identities`/`awcms_tenant_users`. Deactivating that identity through `PATCH /api/v1/users/{id}` (or revoking its membership) makes the stored policy wrong **without the policy ever being touched**, through an ordinary user administration action that looks unrelated to SSO. `scripts/security-readiness.ts` `checkSsoBreakGlassReady` (critical) closes that: it RE-derives eligibility for every active tenant using the **same** `fetchEligibleBreakGlassIdentityIds` + `evaluateBreakGlassRequirement` (not a copy of the rules), one `withTenant` per tenant because the policy table is FORCE RLS, with no cap. Proven by mutation: replacing the eligible count with `breakGlassIdentityIds.length` turns 4 integration tests red. See [`docs/awcms/oidc-sso.md`](../../../docs/awcms/oidc-sso.md) §4.
- **Admin & audit** — provider CRUD (`sso_providers.{read,create,update,delete}`) & policy (`sso_policy.{read,update}`), soft delete, high-severity audit (link/unlink/provider/policy/JIT/login outcome) without raw tokens/claims/secrets.

Full detail (auth flow, provider setup, break-glass SOP, privacy mapping, threat model): [`docs/awcms/oidc-sso.md`](../../../docs/awcms/oidc-sso.md) and [ADR-0028](../../../docs/adr/0028-oidc-sso-tenant-aware-account-linking-break-glass.md).

## Password policy (Issue #1961, A-SEC-09)

One shared validator, `validateNewPassword` in `src/lib/auth/password-policy.ts`,
owns the rules for every path that creates or replaces a password. No route
restates a number. The numbers live in `src/lib/auth/password-requirements.ts`
(`MIN_PASSWORD_LENGTH`, the only definition under `src`, and
`MAX_PASSWORD_LENGTH`), which a browser script may import without bundling the
blocklist.

- **Length** (owner decision of 2026-12-12, after NIST SP 800-63B-4): at least
  **12** characters for an account **without** MFA, at least **8** for an account
  **with** an active MFA factor, at most **128** for everyone. Length is counted
  in Unicode code points. The maximum is checked first and without iterating the
  input, and `hashPassword` itself refuses an input over the maximum, so argon2id
  never sees an oversized password.
- **Which minimum applies** is decided by the account's MFA state, which the
  caller states explicitly (`mfaEnrolled` is a required field, never defaulted).
  A path that cannot show an enrolled factor uses 12: first tenant setup and
  platform tenant creation (`validateSetupInitializeInput`), and invitation
  acceptance (the account does not exist yet; the principal-global MFA factor of
  someone who already has an account elsewhere is deliberately not consulted).
  Password reset and own-password change read `getMfaStatus` for the identified
  account.
- **Refused as well**: a password equal to the account's login identifier
  (case-insensitive, trimmed) and a common password. The common-password check is
  a locally bundled list (`src/lib/auth/password-blocklist.ts`, a `Set` built once
  at load, O(1) lookup, **no network call**) plus structural rules: one repeated
  character, consecutive runs (`12345678`, `abcdefgh`), a short block repeated
  (`abcabcabc`), keyboard rows, and a listed base followed only by digits or
  punctuation (`dragon2024!`). The list is a hand-written starter set, not a
  published top-N list; replacing it is a data-only change.
- **Where each path applies it**: setup and tenant creation inside the pure
  `validateSetupInitializeInput`; reset in `completePasswordReset`, after the
  token names the account and before anything is hashed or written, so a refused
  password does not spend the link; own-password change in `changeOwnPassword`,
  after the current password is proven (the refusal text states the minimum, so
  running it earlier would let a session holder who lacks the password learn
  whether MFA is on); invitation acceptance in `acceptInvitation`, which is the
  first place that knows the invited login identifier. The route validators
  (`validateCompleteResetInput`, `validateCredentialChangeInput`, the accept
  route) only run the context-free `checkPasswordBounds` (present, at most 128).
- **One error shape**: every refusal is `400 VALIDATION_ERROR` with a `details`
  entry `{ field, message }` for the password field, one wording per reason on
  every path, never echoing the value. A reset or invitation whose token is live
  and whose password is refused answers `VALIDATION_ERROR` instead of the generic
  invalid-link error, so that distinction is visible to whoever holds a live
  token; the public pages read nothing from the body and show one fixed sentence
  that is true for both.
- **Registration** has no password (the account is created with an unusable one
  and a reset link is sent), so it is covered through the reset path.

## Password reset via email (Wave 2 auth delta)

Adapted from awcms-micro Issue #496. Two public endpoints + two pages:
`POST /api/v1/auth/password/forgot`, `POST /api/v1/auth/password/reset`,
`/forgot-password`, `/reset-password`.

- **Schema (`sql/073`)** — one tenant-scoped RLS `ENABLE`+`FORCE` table:
  `awcms_password_reset_tokens` (`token_hash` sha256 of 32 CSPRNG bytes —
  the raw token is NEVER stored, `expires_at`, `used_at` for single-use).
  `awcms_worker` is granted only `SELECT, DELETE` (the `data_lifecycle`
  `generic` purge engine; the worker never issues nor redeems a token).
- **Safe against account enumeration by construction** — `requestPasswordReset`
  returns an **identical** `outcome: "ineligible"` for an unknown identifier,
  an inactive identity/tenant-user, an inactive tenant, an SSO-only identity,
  and an identifier that is not an email address; the route always replies 200 with
  the same body. The difference only lives in the audit log (tenant-scoped, RLS,
  never part of the response). `login.ts` already uses the same principle
  for its 401. The TIME is the same too: an eligible account costs a few
  milliseconds more, so the answer leaves at a multiple of 500 ms
  (`ANSWER_STEP_MS`, `lib/security/paced-response.ts`), after the transaction
  has ended.
- **The failure side is generic too** — `PASSWORD_RESET_INVALID` for not-found,
  expired, already-used, an identity deactivated after the token was issued, and
  password login being disabled after the token was issued. This endpoint is
  therefore not a token-status oracle.
- **Same answer for an unknown tenant.** A tenant id that does not exist gets,
  on the invitation, password recovery and registration routes, the status and
  body a known tenant gets for an unknown token or address. There is no tenant to audit
  it under, so the event goes to the log as `…unknown_tenant`
  (`application/public-auth-audit.ts`).
- **Single-use in the DATABASE, not in JS** — reading the token uses
  `FOR UPDATE`. Without the row lock, two redemptions of the same link both read
  `used_at IS NULL` and **both** succeed in resetting the password (proven red
  by mutation in `tests/integration/password-reset.integration.test.ts`). The same
  pattern as the MFA anti-replay counter (#184).
- **Honouring the SSO-only policy** — `isPasswordLoginDisabledForIdentity`
  is checked on the REQUEST PATH **and** RE-read at redemption, so a still-live link
  does not survive a tenant turning password login off. Without
  this, password reset is the official unauthenticated way to create a working
  password on a tenant that deliberately disabled it.
- **A reset revokes ALL sessions** — `revokeAllSessionsForIdentity`; `aal2` sessions
  die too because `mfa-session-assurance.ts` treats `revoked_at` as
  gone. The lockout (`failed_login_count`/`locked_until`) is cleared: whoever holds
  the link has already proven control of the mailbox.
- **Delivery through a capability port** — `identity_access` does NOT write to
  `awcms_email_messages` (a table owned by `email`, ADR-0013 §6; the original micro
  wrote to it directly). The `auth_notification` port
  (`_shared/ports/auth-notification-port.ts`), with the adapter owned by `email`, is wired
  at the composition root (the route). Not a `dependencies` entry: `email` already depends
  on `identity_access`, so the reverse direction would close a cycle.
  A tenant without an active `auth.password_reset` template → `delivery_unavailable`
  (a warning in the log + audit), the response stays generic.
- **An account without a mailbox** — an operator prints the same one-time link on
  the server with `bun run identity:reset-link --tenant=<code> --user=<tenant user id>`
  (`issueOperatorResetLink`, ADR-0209). Same refusals as the public route, and a
  `critical` audit event `password_reset_link_issued` without the link.
- **The link** — `${APP_URL}/reset-password?token=…&tenantId=…`, or a single opaque
  AES-256-GCM `?p=` when `AUTH_URL_PARAM_ENCRYPTION_KEY` is set
  (`lib/security/secure-url-params.ts`). The plain fallback is not a weakness: the token
  is already 256-bit CSPRNG and the tenant id is not a secret.
- **Rate limit + Turnstile** — per `clientIp:tenantId` on BOTH endpoints,
  checked before touching the DB; Turnstile uses its own `password_reset` action
  (a token from the login form cannot be replayed here).
- **Challenge seam (Issue #1353)** — Turnstile is the first provider behind the
  public-form challenge seam. The module declares it in its descriptor
  (`publicFormChallengeProviders`, `infrastructure/turnstile-challenge-provider.ts`),
  and every pre-session route (login x2, register, forgot, reset, invitation
  accept, setup) calls `enforcePublicFormCaptcha` instead of Turnstile
  directly. Published contract unchanged (`turnstileToken`,
  `TURNSTILE_REQUIRED` / `TURNSTILE_INVALID`); the neutral `challenge*` fields
  are read as well. See `docs/awcms/public-form-challenge.md`.

## Self-registration with admin approval (Wave 2 auth delta)

Adapted from awcms-micro. `POST /api/v1/auth/register` (public) +
`/register`, the `/admin/registrations` queue, and three admin endpoints
(`GET /api/v1/registration-requests`, `.../{id}/approve`, `.../{id}/reject`).

- **OFF by default** (`AUTH_SELF_REGISTRATION_ENABLED`, `sql/074`–`075`).
  A public endpoint that is always live and writes rows is a spam surface that
  EVERY deployment would inherit. When off, the endpoint answers `404` — the same
  answer as a route that does not exist, so the switch cannot be discovered by
  probing. This is a DEPLOYMENT-level gate (like `AUTH_MFA_ENABLED`), so
  turning it on opens registration for ALL tenants; per-tenant
  granularity is a recorded follow-up, not something pretended to exist.
- **It never creates an account.** A public submit only writes a `pending` row in
  `awcms_registration_requests`; it rejects any privileged field (`roleIds`,
  `status`, `tenantUserId`) and does NOT accept a password at all.
  The validator returns exactly two fields, and that is enforced in both directions (a runtime
  key-set + a structural "which fields are read from the body").
- **The address has to be one that mail can reach** (Issue #2260,
  `domain/new-account-address.ts`): what a browser asks of
  `<input type="email">`, with dots before the `@` only between other characters
  and a domain that contains a dot. An invitation follows the same rule. Password
  recovery keeps its looser check (`isMailableLoginIdentifier`), so an account
  that already has another kind of address is not locked out.
- **It does NOT store credentials — a deliberate divergence from micro.** The
  micro version stored an argon2id hash chosen by an unverified anonymous submitter
  for an account that might never exist. Here approval creates the identity
  with an **unusable password** (a hash of 32 CSPRNG bytes that are immediately
  discarded) and then issues a password-reset link through the same `requestPasswordReset`
  path as `/forgot-password`. The applicant proves mailbox control
  before they can get in; rejected/abandoned requests leave behind no
  credential at all; and a spam flood no longer means a flood of argon2id hashes.
- **Safe against enumeration.** An address that already has an account, an already
  pending request, an inactive tenant, and a brand-new request all reply with an identical 200.
  "This address is already registered" is the most useful sentence an attacker
  could obtain here — which is exactly why it is never spoken. The audit records which one
  happened (WITHOUT the address, for failed submits). The answer leaves at the
  same 500 ms step as `/password/forgot`.
- **`approve` and `reject` are SEPARATE permissions** (`registration_requests.*`,
  a new activity — `access_control` is the RBAC catalogue, not the authority to admit
  people; `/api/v1/users` in this repo is read-only, so approval is the FIRST
  admin path that brings an identity into existence). Only one of them creates an account.
- **Race-proof approval.** The row is locked `FOR UPDATE` with the predicate
  `status = 'pending'`. Without the lock, two simultaneous reviewers trigger a 23505 in
  the middle of the transaction → a 500 for the reviewer who did nothing wrong; with the lock the
  second gets `not_found` → a clean 404. Proven by mutation.
- **`roleIds` is optional and defaults to empty** — approval never silently grants a
  role. An unknown role rejects the WHOLE approval rather than granting a subset.
- **Reject tells nobody** — a rejection email confirms to the
  anonymous submitter that this tenant exists and reviewed them, which is precisely the
  disclosure its public endpoint refuses.
- Reviewed rows are purged by the GENERIC `data_lifecycle` engine (default 90 days,
  with a 7-day floor so the `registration_approved` audit still points at something);
  the worker is granted `SELECT, DELETE` only.

## The `/admin/security` screen (Wave 2 auth delta)

The authentication policy endpoints have existed since #184/#185; **the screen has not**, so
until now the only way to change a tenant's policy was a hand-written `curl`.

- **It adds no enforcement whatsoever.** Every mutation POSTs to the original
  endpoint (`PATCH /api/v1/auth/sso-policy`, `PUT /api/v1/auth/mfa/policy`) and
  inherits its ABAC guard, break-glass rules, and audit rows. The permission
  checks on the page are pure UX.
- **The gate uses the endpoint's EXACT permission keys**, including
  `mfa_admin.reset` as the MFA READ gate — it looks wrong but that is genuinely
  what `GET /api/v1/auth/mfa/policy` demands. Inventing an `mfa_admin.read`
  that no migration seeds = the latent-authz trap that has already bitten this
  repo twice; `tests/admin-security-page-contract.test.ts` turns 3 tests red
  if the page's keys diverge from the endpoint's.
- **Deployment posture is shown read-only** (online-security profile,
  Turnstile, the MFA/SSO switches). Without it, a tenant policy cannot be judged:
  `ssoRequired` while `AUTH_SSO_ENABLED=false` produces a tenant that cannot
  log in at all — a contradiction that now surfaces as a warning
  rather than silence. No secret values are rendered.
- **The break-glass picker uses IDENTITY ids**, not tenant_user ids (the policy
  column stores identity ids; both are uuids, so picking wrong would be accepted by the
  endpoint and then filtered down to an empty list — a silent no-op exactly where the
  operator is trying to keep themselves able to log in). `listBreakGlassCandidates`
  uses a predicate identical to `fetchEligibleBreakGlassIdentityIds`;
  `tests/integration/admin-security-policy.integration.test.ts` binds
  the two (inactive identity, inactive membership, locked identity, cross
  tenant).
- **`409 BREAK_GLASS_REQUIRED` is shown specifically**, not collapsed into
  "save failed": the caller is an authenticated admin who already holds
  `sso_policy.update`, so nothing leaks — whereas a generic message would
  make them retry a change the server will never accept.
- OIDC provider CRUD stays API-only (a read-only list on the screen). A form that
  POSTs a client secret deserves to be its own change.

## Machine credentials + session introspection (ADR-0049)

The FIRST foundation feature broken ground on directly in this repo under the
[ADR-0047](../../../docs/adr/0047-mini-micro-frozen-foundation-built-here.md) freeze —
and therefore recorded as a divergence in `awcms-family-compatibility.yaml`.
Schema: `sql/082` (the table + a `machine_credential_id` column on the decision log),
`sql/083` (permissions).

**The problem it closes.** The only bearer this repo accepts is a hashed
**session** token. A build cannot hold one: sessions expire, are
revoked wholesale on password reset (`sql/073`), and are rotated by MFA step-up
(`sql/024`). As a result `awcms-astro` could not fetch its own content.

**Its shape.**

- `awcms_machine_credentials` — tenant-scoped, `FORCE` RLS, bound by composite
  `(tenant_id, tenant_user_id)` to one existing **service account**.
- Token: `awcmsm_<tenantIdHex32>_<secret>`; it **carries its own tenant**,
  so a build client needs a single env var and the tenant header is irrelevant to it
  (a differing header is ignored — the token wins).
- The hash is stored in the `mc-sha256:` namespace. `hashSessionToken()`
  **dispatches** on the token prefix, so the 183 routes that already
  call it between `resolveAuthInputs` and `authorizeInTransaction`
  get this behaviour without a signature change.
- **It AUTHENTICATES, never AUTHORIZES**: once the principal resolves,
  the module-enabled → RBAC → ABAC → decision log → SoD chain runs as-is.
- **Read-only**, enforced BEFORE permissions are consulted: the `read` action only. A
  leaked token cannot change anything even if its service account is an `owner`.
- **It narrows, never widens**: effective permissions = the intersection of
  `allowed_permission_keys` with the service account's permissions.
- `expires_at` is mandatory (max 365 days), revocation takes effect on the very next
  request, `last_used_at` is refreshed at most once per hour.
- **Deactivating the service account immediately kills its credentials** — the machine
  path requires `awcms_tenant_users.status` AND `awcms_identities.status` to be active,
  deliberately stricter than the session path (which checks neither, but
  is bounded by the session lifetime). Without it, "deactivate this account" would silently
  leave a key that keeps working for months, because nothing
  revokes credentials when an account is deactivated.
- The decision log records **which credential** acted, not just the account.

**Endpoints.** `GET`/`POST /api/v1/access/machine-credentials`,
`POST /api/v1/access/machine-credentials/{id}/revoke` (permissions
`identity_access.machine_credentials.read`/`create`/`revoke`). The plaintext token
appears **once only**, at issuance (its 201 response is `private, no-store` —
the only response in this system whose body carries a live credential);
no endpoint can return it again — and issuance deliberately does **not** take an `Idempotency-Key`,
because replaying it would mean storing the plaintext token in
`awcms_idempotency_keys`.

**`GET /api/v1/auth/session`** — session introspection for the cross-origin BFF
(ADR-0045). Safe claims only (`identityId`, `tenantId`, `displayName`, `roles`,
`assuranceLevel`, `expiresAt`, `scopes`), **without** the raw identifier that
`GET /auth/me` returns. A single 401 shape for every failure — including
when a machine credential is presented, so this endpoint cannot be used
to classify bearers. `private, no-store` on every path, rate-limited
per source.

**A trap found while building it.** `Bun.SQL` does **not** bind a JS
array as a Postgres array: `${["a","b"]}` reaches the server as the text `a,b`
(22P02 "malformed array literal"), and the single-element shape is the most dangerous
because it arrives as `a`, which looks like an ordinary string. Use
`toPostgresTextArray(...)::text[]`.

## Session handoff for the BFF (ADR-0050)

Schema: `sql/088` (`awcms_bff_clients` + `awcms_session_handoff_codes`).

**The problem it closes.** ADR-0049 answered half the question: a BFF
that ALREADY holds a session token can ask "whose session is this". What
remained unanswered is where that token came from. The `awcms_session` cookie belongs to
the `awcms` origin; a browser on the `awcms-astro` origin will never send it,
and must not — that is an origin boundary working, not a hole that needs
patching.

The obvious shortcut (a login form in `awcms-astro` proxying
`POST /api/v1/auth/login`) was rejected twice over: the password crosses a repo that is not the
identity store, and **login here is not one step** — it can reply
`401 MFA_REQUIRED`, redirect to the tenant's OIDC provider, or demand a
Turnstile token. Proxying it means a second copy of the MFA flow, the OIDC callback, and the
Turnstile widget in a second repo.

**Its shape.** Two endpoints, two different principals:

- `POST /api/v1/auth/session-handoff/issue` — **an already logged-in human**
  requests a single-use code (≤60 seconds). Self-service, not permission-based:
  the identity and assurance are taken from the SESSION, never from the body, so a caller
  can only mint a code for themselves. Inventing a permission here
  is the latent-authz trap this repo has already shipped twice.
- `POST /api/v1/auth/session-handoff/redeem` — **a registered client**, server-to-server,
  with a client secret. The only endpoint in this repo authenticated
  that way (`defineClientCredentialTenantRoute`): it is the request that
  OBTAINS a session, so there is no session yet to present. Not a machine credential
  either — those are read-only by construction, and a read-only principal that can
  mint a human session is an escalation path.

**What binds its security.**

- **An exact-match `redirect_uri` allow-list.** ADR-0050 names open-redirect
  here as the way this design fails. Not a prefix (`https://app.example.com`
  shares a prefix with `https://app.example.com.evil.test`), and not an
  origin either (an attacker who can choose a path on an allowed origin is already
  enough). Query and fragment are REJECTED, not stripped.
- **The code carries no token.** Its row stores the `identity_id` + the assurance
  the login actually REACHED; redeem mints a new session through
  `createSessionWithAssurance`. No live credential is stored other than
  the one-way hash of the code itself — and assurance never rises, so an
  `aal1` login cannot be laundered into an `aal2` session.
- **Single-use under concurrency.** The claim is `UPDATE … WHERE redeemed_at IS
NULL RETURNING …`, this table's mutual-exclusion primitive. A
  read-then-write version lets two simultaneous redemptions both succeed —
  proven RED in `tests/integration/session-handoff.integration.test.ts`.
- **Used rows are KEPT, not deleted.** A replay is answered from evidence, not
  from the absence of evidence: a deleted row and a code that never existed cannot
  be told apart.
- **One answer for every failure** (`401 HANDOFF_REJECTED`), including a malformed
  body. The difference is recorded in the audit trail; giving it to the caller tells
  whoever holds a stolen code whether that code was ever valid.
- The ≤60 second TTL is enforced by a **database CHECK**, not just a TypeScript constant.

**A trap found while building it.** `created_at` DEFAULT `now()`
is the TRANSACTION START instant, whereas `expires_at` is derived from the application
clock — two different clocks, so the CHECK `expires_at <= created_at + 60 seconds`
rejects a perfectly normal code as soon as the transaction has been open for a moment.
The application writes BOTH from one clock. Found by an integration test, not
by reading.

**What still belongs to `awcms-astro`:** the `/internal/login` route, server-side
BFF session storage, the portal cookie, CSRF, and calling introspection per request.
The `awcms` side is complete.

## Invitations (Wave 4, ADR-0082)

The opposite direction from self-registration: registration is **pull**
(a stranger asks, an admin decides), an invitation is **push** (an admin
offers, a stranger decides). Both remain, each with its own
permissions and its own audit story.

- **Schema (`sql/106`, permissions `sql/107`)** — `awcms_invitations` (tenant-scoped,
  RLS `ENABLE`+`FORCE`) stores a `token_hash` sha256 of 32 CSPRNG bytes —
  the raw token is NEVER stored — plus `status`, `expires_at`,
  `resend_count` (CHECK `<= 5`), and `skip_email_confirmation`.
  `awcms_invitation_policies` are the grants that offer carries.
- **An offer is NOT a grant.** `activeRoleGrants` does not read this table and
  must not be taught to — a subject holding a role because some row states
  they were once invited is the SECOND grant path that ADR-0079 collapsed.
  Acceptance calls `grantRolePolicy`, and the `awcms_access_policies` row
  it produces is the only thing any reader sees.
- **Inviting and GRANTING A ROLE are two authorities.** An invitation carrying a role demands
  `invitations.create` AND `access_control.assign` (the ADR-0081 separation, with
  higher stakes: a grant via invitation reaches a person who does not exist yet).
  The `is_system` rejection is checked at creation AND again at acceptance — a role
  can change between those two moments.
- **Scope is pinned tenant-wide** by a database CHECK. The column exists so that
  widening later is a single `DROP`/`ADD CONSTRAINT`; the CHECK exists because ADR-0080
  forbids shipping a scoped grant writer before the routes declare their required
  scope.
- **`skip_email_confirmation` is PLATFORM-scoped** (`invitations.configure`,
  this module's only platform permission) unless the address already holds an
  active identity in this tenant. It removes the only proof of mailbox
  control, and after Wave 7 the object it mints is a GLOBAL
  principal.
- **Resend ROTATES the token** and is gated by `create`, not by a separate action.
  Without rotation, "send again" is a token-multiplication surface: one invitation
  grows N live links and revoking it means revoking N secrets that
  nobody counted.
- **Admin endpoints** — `GET`/`POST /api/v1/invitations` (keyset list + create,
  `Idempotency-Key` mandatory), `POST /api/v1/invitations/{id}/revoke`,
  `POST /api/v1/invitations/{id}/resend`. Addresses are ALWAYS masked in the list.
- **Public endpoints** — `GET /api/v1/auth/invitations/{token}` (preview:
  tenant name + inviter name, **never** their address) and
  `POST …/accept`. Both `checkAuthRateLimit`; accept has its own Turnstile
  action. Unknown / revoked / already accepted / expired / wrong tenant
  are all **404** — not 410, which would tell whoever holds the token that
  it was once valid.
- **Acceptance does not issue a session.** A session from here would step over the tenant's
  MFA policy, `isPasswordLoginDisabledForIdentity` on an SSO-only tenant, and the login rate
  limit. An invitation mints an ACCOUNT; `/login` decides the session.
- **`materializeMembership()`** (`application/membership-materialization.ts`)
  is ONE function with one caller, deliberately: Wave 7 needs exactly
  one place to redirect when identities become global principals.
- **The row lock is load-bearing** — `acceptInvitation` reads `FOR UPDATE`.
  Without it two acceptances of the same link both pass the status check and the
  loser hits `awcms_identities_tenant_login_key` mid-transaction
  (proven RED by mutation in
  `tests/integration/invitations.integration.test.ts`).
- **Delivery through a capability port** — `identity_access` does not write
  `awcms_email_*` (ADR-0013 §6). `AuthNotificationPort` gains a SECOND operation
  (`enqueueAuthAddressNotification`) because an invitation has no
  `awcms_tenant_users` row to be addressed by yet. A tenant without an active
  `auth.invitation` template → `delivery: "unavailable"` in the response (the caller is an
  authenticated admin; hiding it would only leave them waiting for a link that
  will never arrive).
- **Admin screen** — `/admin/invitations` lists, creates, resends and revokes
  (Issue #541); every success reloads the page and says so through the shared
  flash primitive in `src/lib/ui/admin-form-client.ts`, which carries only a
  catalog key across the reload and shows the page's own translated sentence for
  it. `/admin/users` offers an "Invite user" link to it, shown only to a caller
  holding BOTH `invitations.create` and `invitations.read` (the destination
  renders nothing without `read`). UX only: the endpoints decide every request.

## Not yet available (Sprint 3+)

Advanced user/role management endpoints. Recorded follow-ups:
self-registration is still a deployment-level gate (not yet per-tenant), and OIDC
provider CRUD is still API-only (a read-only list only, on `/admin/security`).
