---
"awcms": minor
---

feat(telegram_delivery, realtime): the `telegram.delivery.progress` topic (Issue #1597, a slice of #1171, ADR-0178).

- `GET /api/v1/telegram/progress` (snapshot) and `GET /api/v1/telegram/progress/stream` (SSE, re-authorized every tick) project `awcms_telegram_messages`: counts per status over seven days (each capped at 10,000, a counter at the cap means "at least"; the per-tick cost is bounded by the cap), and per changed message only its id, status and time. Never a chat id (raw, ciphertext, hash or mask), binding, recipient, template key or variable, body, provider message id, failure code or error text. Cursor `tgm1.<micros>.<id>`; per-actor, per-tenant and per-instance caps as the other topics.
- New permission `telegram_delivery.progress.read` (`sql/520`), separate from `messages.read`; existing tenants receive it on `owner` with `bun run identity-access:permissions:backfill`. The queue has no business scope, so there is no row filter. `sql/520` also adds the keyset and counting-window indexes (plain `CREATE INDEX`: writes to the Telegram queue wait while they build; `CREATE TRIGGER` briefly blocks writers; no `DROP TRIGGER`, which would take an ACCESS EXCLUSIVE lock; `lock_timeout` 10s) and two wake-hint triggers that fire on INSERT and on a STATUS change only; they stay off unless `awcms.realtime_wake = 'on'`.
