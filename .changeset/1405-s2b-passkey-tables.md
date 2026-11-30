---
"awcms": minor
---

feat(identity-access): passkey credential and challenge tables (Issue #1405, ADR-0168 slice S2b, `sql/472`). Schema only: still no passkey endpoint, screen, flag or caller.

- **`awcms_principal_passkeys`** is global and RLS-free, because the credential belongs to the human (ADR-0087). `awcms_app` gets `SELECT` and column-level `INSERT`/`UPDATE` only, with no `DELETE`. The owner, credential id, COSE key, algorithm, `backup_eligible`, `rp_id`, AAGUID and `created_at` cannot change after registration. A guard trigger enforces these rules:
  - `sign_count` never goes down;
  - `gate_eligible_at` (the recovery cool-down) is only extended, and is raised to at least the database clock at INSERT;
  - `clone_suspected_at` is never cleared;
  - a revoked row is frozen;
  - every stamp comes from the database clock.

  CHECKs enforce BE = 0 ⇒ BS = 0, the three algorithms, a DNS `rp_id` (never an IP or `localhost`), a credential id of at most 1023 bytes, clone quarantine only for BE = 0, and `disabled_by_tenant_id` only on a row revoked by `admin_reset`. `credential_id` is globally unique, revoked rows included.
- **`awcms_passkey_challenges`** is tenant-scoped under FORCE RLS. A challenge is bound to an identity plus a session (`step_up`), the password verification it completes (`authenticate`), or exactly one of those (`register`). A usernameless challenge therefore cannot be stored (Q3). A guard trigger makes each challenge single-use and otherwise immutable, refuses to consume an expired one, and caps the TTL at 15 minutes against the database clock. The runtime cannot delete a challenge. The data-lifecycle purge deletes it on `expires_at` (1-day floor, 30-day ceiling) and reads only the key, tenant and cursor, never the digest.
- **Security audit follow-ups (PR #1592):** a credential needs `registration_challenge_id`, naming a `register` challenge that the current tenant consumed within 15 minutes for the same principal (one ceremony yields one credential), and `gate_eligible_at` may no longer be omitted. A challenge's identity, session and MFA challenge are checked at INSERT: same tenant, same identity, live, and of the matching kind. A `register` through a session needs `aal2` once the principal holds a factor. `session_id` and `mfa_challenge_id` are soft references, so deleting a parent never removes a consumed challenge. Expiry at consumption uses `clock_timestamp()`.
- **Sessions and handoff codes:** `stepped_up_passkey_id` now has an FK to the credential, and `…_passkey_step_up_unavailable` is dropped in the same migration. A guard trigger refuses a passkey that belongs to another principal. The FK is added `NOT VALID` (every earlier row is NULL), so no lock-holding scan runs and a NOBYPASSRLS migration owner needs no RLS toggle.
- **Gates:** `identity:principal-access:check` guards the new table with an empty allow-list, and a new probe covers it. `security:readiness` gains the critical check `checkPasskeyStoreGuards`, which pins the three functions, the six triggers (enabled state `O` only, no other trigger on the four tables) and the exact column grants. The two tables are also registered with the credential-column, worker-grant, data-lifecycle and subject-data gates.
