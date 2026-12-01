🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](0178-per-message-delivery-status-topics-are-one-per-channel-each-a-projection-of-that-channels-own-outbox.id.md)

# ADR-0178 — Per-message delivery status topics are one per channel, each a projection of that channel's own outbox

- **Status:** Accepted
- **Date:** 2026-12-01
- **Decision maker:** ahliweb (owner, 2026-12-01, recorded on Issue #1597: one topic per channel, following the existing `whatsapp.sender.progress`).
- **Amends:** [ADR-0154](0154-realtime-progress-is-sse-first-on-the-existing-bun-process-reading-durable-state-websocket-not-admitted.md) (section 1 and the "task 3" it deferred: per-message status across channels). It does not relax any invariant of ADR-0154 or [ADR-0075](0075-sse-reauthorizes-every-tick.md).
- **Related:** Issue [#1597](https://github.com/ahliweb/awcms/issues/1597) (split from #1171), [ADR-0074](0074-push-delivery-is-a-second-outbox.md) (the push outbox), [ADR-0133](0133-generic-delivery-capability-whatsapp-promotion.md) (one queue per channel).

## Context

Only the WhatsApp sender lane streams per-message progress. Email, push and Telegram each keep their own outbox as the system of record, and operators have no live view of them. Issue #1597 asked whether the answer is one topic per channel or one generic per-module topic.

## Decision

**One topic per channel**, named `<channel>.<noun>.progress`, each admitted in its own change by adding an entry to `REALTIME_TOPICS` together with its projection, its permission and its two routes (the rule ADR-0154 already set).

Why not a generic per-module topic:

- Each outbox has its own statuses, its own visibility rule (WhatsApp rows carry a business scope and a sender; push rows carry neither) and its own counting index. A generic topic would need the union of all of them, or a lowest common denominator that hides what each channel needs.
- The permission is per module (`<module>.progress.read`). A generic topic would either need a second permission family or let a holder of one module's grant read another's queue.
- A topic names the rows it projects, so the registry gate, a per-topic query-budget test (for push: `tests/integration/push-delivery-progress-query-budget.integration.test.ts`) and the wake-hint trigger can each stay per table.

The cost is one small topic per channel. It is accepted because each is a copy of a pattern that already has a test suite, and because the slices stay reviewable.

## Admitted by this ADR

- **`push.delivery.progress`** (`push_delivery.progress.read`), over `awcms_push_messages`. One resource per tenant, no path id (like `inbox.status.progress`), because a push queue belongs to the tenant and `push_delivery.diagnostics.read` already shows every row of it; a push message has no business scope, so there is no row filter. Routes: `GET /api/v1/push/progress` and `GET /api/v1/push/progress/stream`. Counts per status over a seven-day window, each capped (1000; equal to the cap means "at least") so a fan-out cannot make a tick expensive; per changed message only its id, status and time. Never the subscription, endpoint or token (raw, masked or hashed), recipient, title, body, target path, data, provider name or id, or error text. The wake-hint triggers fire on INSERT and on a STATUS change only, never on lease or bookkeeping updates (`sql/495`).

## Not admitted yet

`email` and `telegram` each follow in their own change, with their own ADR amendment only if their visibility rule differs from the above.

## Consequences

- `REALTIME_TOPICS` grows by one entry per channel; `tests/realtime-topics-registry.test.ts` checks permission, seed, routes and OpenAPI for each.
- The existing `GET /api/v1/push/stream` (ADR-0075, queue summary under `diagnostics.read`) is unchanged; the new stream also names which messages changed and has its own permission.
- A tenant created before `sql/495` needs `bun run identity-access:permissions:backfill` to receive the new permission on its `owner` role, as for every permission seed.
