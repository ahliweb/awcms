---
"awcms": minor
---

feat(email, realtime): the `email.delivery.progress` topic (Issue #1597, a slice of #1171, ADR-0178).

- `GET /api/v1/email/progress` (snapshot) and `GET /api/v1/email/progress/stream` (SSE, re-authorized every tick) project `awcms_email_messages`: counts per status over seven days (each capped at 10,000, a counter at the cap means "at least"; the per-tick cost is bounded by the cap), and per changed message only its id, status and time. Never a recipient address (raw, masked or hashed), subject, template key or variable, sender, business scope, provider name or message id, category, correlation id or error text. Cursor `eml1.<micros>.<id>`; per-actor, per-tenant and per-instance caps as the other topics.
- New permission `email.progress.read` (`sql/590`), separate from `email.message.read`; existing tenants receive it on `owner` with `bun run identity-access:permissions:backfill`. There is no row filter (a message may carry a business scope, which `email.message.read` does not confine either); confining rows to a caller's scopes is recorded as an open decision in the module README. `sql/590` also adds the keyset and counting-window indexes (plain `CREATE INDEX`: writes to the email queue wait while they build; `CREATE TRIGGER` briefly blocks writers; no `DROP TRIGGER`; `lock_timeout` 10s) and two wake-hint triggers that fire on INSERT and on a STATUS change only; they stay off unless `awcms.realtime_wake = 'on'`.
