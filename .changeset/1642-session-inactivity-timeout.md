---
"awcms": minor
---

security(identity_access): sessions now end after a period of inactivity (#1642, S4 of #1531). Defaults: 60 minutes at `aal2` (NIST SP 800-63B-4), 720 minutes at `aal1`; configurable with `AUTH_SESSION_IDLE_TIMEOUT_AAL2_MIN` (5–60) and `AUTH_SESSION_IDLE_TIMEOUT_AAL1_MIN` (5–1440), validated by `config:validate` (which gains an upper-bound check) and falling back to the default at runtime when out of range. Enforced from the database on every request through the shared live-session fragment, so every session reader refuses an idle session. New column `awcms_sessions.last_seen_at` (`sql/484`, `NOT NULL DEFAULT now()`, no backfill DML), slid by `resolveActiveSession` at most once per minute with `FOR UPDATE SKIP LOCKED`. Behaviour change: an `aal2` session unused for more than an hour now gets `401` and must sign in again.
