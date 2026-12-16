---
"awcms": patch
---

perf(identity-access): argon2id no longer runs inside a database transaction on login and password reset (Issue #1962, finding A-PERF-01).

- Login (with and without `x-awcms-tenant-id`) and `POST /api/v1/auth/password/reset` run in three phases: a short read transaction, the argon2id verify or hash with no transaction open, and a short write transaction. The verify no longer holds a pool connection, an `interactive` work-class slot or, on reset, the token row lock.
- The write phase re-reads everything it decides on. Login locks the principal row (`FOR NO KEY UPDATE`) and accepts the password only if the credential it re-reads is the one that was verified, so a reset, a change, a lockout, a deactivation or a newly enrolled MFA factor that lands in between is honoured (a stale password is refused like a wrong one and counted). The reset re-takes the token `FOR UPDATE` lock and re-checks the link, the identity, the SSO-only policy and the password policy before writing the hash. The reset now writes the principal before the identity row, the same lock order the login write phase uses.
- New process-wide `auth_hash` gate (`src/lib/auth/password-hash-gate.ts`) in front of the argon2id hash and verify that run outside a transaction (login, password reset): concurrency is vCPUs divided by `APP_PROCESS_COUNT`, with a bounded FIFO queue (4x), a 2 s queue timeout and cancellation when the client disconnects. A full gate answers `503 AUTH_BUSY` with `Retry-After: 2` and `Cache-Control: no-store` before any password is checked, identically for a known and an unknown identifier, never counts a failed attempt, and does not spend a reset link. New metrics `auth_password_hash_active`, `auth_password_hash_queued`, `auth_password_hash_rejected_total{reason}`.
- The middleware maps any escaped `PasswordHashBusyError` to the same `503 AUTH_BUSY`. (The sites that still hashed inside a transaction after this change were moved out in the follow-up changeset `1962-remaining-hash-sites.md`.)
- OpenAPI: `503` documented on `POST /api/v1/auth/login` and `POST /api/v1/auth/password/reset`. No change to argon2id parameters or to the login response contract.
