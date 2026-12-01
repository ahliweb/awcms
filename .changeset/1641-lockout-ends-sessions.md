---
"awcms": minor
---

security(identity_access): lockout and session containment split by origin (#1641, S3 of #1531; owner decision 2026-12-01, option A).

- A LOGIN lockout ends no session (anyone who knows an address can trigger it). It sends the person one `system.security_notice` email through the email outbox, with the account-page link to end all sessions (#1644), at most once an hour per identity and with no IP; opt-in per tenant template, every lock audited as `login_lockout.notice`.
- The current-password check (`verifyCurrentPassword`: password change, MFA enrolment re-auth) has its own per-session budget (`awcms_sessions.reauth_failed_count`, `sql/486`; `AUTH_REAUTH_MAX_FAILURES_PER_SESSION`, default 3, 1–10). Spending it revokes the session, advances the person's credential epoch and audits `session.reauth_budget_exhausted` (`401` to the caller). It never writes the login counter.
- A correct password on an inactive identity or membership no longer counts as a failed login.
- `config:validate` gains an upper-bound check.
