---
"awcms": minor
---

feat(push_delivery, realtime): the `push.delivery.progress` topic (Issue #1597, a slice of #1171, ADR-0178).

- ADR-0178 records the owner decision: per-message delivery status is one topic per channel, each a projection of that channel's own outbox (amends ADR-0154's deferred per-message task). Email and Telegram follow in their own changes.
- `GET /api/v1/push/progress` (snapshot) and `GET /api/v1/push/progress/stream` (SSE, re-authorized every tick) project `awcms_push_messages`: counts per status over seven days (each capped at 1000: equal to the cap means "at least"), and per changed message only its id, status and time. Never a subscription, endpoint or token, recipient, title, body, target path, provider name or id, or error text. Cursor `psh1.<micros>.<id>`; per-actor, per-tenant and per-instance caps as the other topics.
- New permission `push_delivery.progress.read` (`sql/495`), separate from `diagnostics.read`; existing tenants receive it on `owner` with `bun run identity-access:permissions:backfill`. `sql/495` also adds the keyset and counting-window indexes (plain `CREATE INDEX` takes SHARE: writes to the push queue wait while they build; the trigger DDL takes ACCESS EXCLUSIVE until the migration commits, bounded by the runner's `lock_timeout`, so run it in a quiet window) and two wake-hint triggers that fire on INSERT and on a STATUS change only, never on lease or bookkeeping updates; they stay off unless `awcms.realtime_wake = 'on'`.
