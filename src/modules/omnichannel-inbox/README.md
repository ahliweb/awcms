🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](README.id.md)

# `omnichannel_inbox`

A tenant-scoped staff work queue over the verified inbound envelopes (Issue
#1164, [ADR-0160](../../../docs/adr/0160-omnichannel-inbox-is-a-rebuildable-body-free-staff-work-projection-over-verified-envelopes.md),
**Accepted** 2026-11-11; it refines ADR-0150 §1 for staff work state only).

Ships **`active` and off** (`OMNICHANNEL_INBOX_ENABLED`): every route answers
`404`, the screens say the inbox is switched off, the projector consumer does
nothing and `bun run omnichannel-inbox:sla` is inert.

## What it is

- **Projection.** The consumer `omnichannel_inbox.conversation_projector`
  subscribes to `awcms.telegram_engagement.interaction.received` and
  `awcms.website_engagement.submission.received` / `withdrawn`. It keeps one
  conversation row per (source kind, opaque reference): the account-scoped
  contact id or the submission id, the channel account and its business scope
  (brand), first/last inbound time and a customer state. **No message body, no
  content reference, no sender address, no external id, no name, no media.**
  `awcms.telegram_engagement.consent.changed` is projected too, but it is
  **not subscribed** (see below).
- **Website aggregate type.** Submission events carry
  `website_engagement.submission`
  (`_shared/ports/website-submission-port.ts`). Before `sql/1550` the inbox read
  another spelling, so a website withdrawal did not close its conversation and
  its delivery dead-lettered. The migration settles the stored conversations.
  An operator need not do anything more. To clear the old dead letters, replay
  each one (`POST /api/v1/domain-events/deliveries/{id}/replay`); a replay
  changes no conversation.
- **Runs as `awcms_worker`.** The dispatcher (`bun run domain-events:dispatch`)
  runs the consumer on `WORKER_DATABASE_URL`. `sql/382` gives that role
  column-level INSERT/UPDATE on exactly the columns the projector writes, an
  append-only INSERT on the activity history, and a read of the SLA policy
  terms. It cannot read or write the assignee. It may move the response stamps only
  to what a stored reply event of another module's source says (`sql/1360`),
  never on a `telegram` or `website` conversation.
  Triggers in `sql/384` narrow the VALUES too, so a leaked worker credential
  can write only what the projector writes: the business scope must be the
  channel account's; the status moves only to `open` (reopening active
  settled work) or to `closed` with a withdrawal; the wait is cleared only
  when nothing is owed; a breach can be cleared, never stamped; and the only
  history it appends is the reopen row. For every role, a customer state must
  name the real, applicable event that set it, and a withdrawn conversation is
  closed and owes nothing (a CHECK).
- **Idempotent by value.** First/last inbound are LEAST/GREATEST; an inbound
  counts as unanswered only if received after `answered_through`; a
  customer-state change applies only with a newer `event_sequence`; `withdrawn`
  is terminal (`sql/384`). A duplicate delivery, a replay and a rebuild converge
  on the same row. A customer-state event that arrives before the conversation
  exists is applied when the conversation is created (read back from the log,
  newest first).
- **Customer-state sweep.** The customer bot dispatcher publishes
  `consent.changed` under its own role, which `sql/374` keeps from writing
  delivery rows, so no consumer may subscribe to it
  (`tests/domain-event-delivery-forbidden-subscriptions.test.ts` pins that for
  every module). The SLA job applies the consent changes and website
  withdrawals of the last 48 hours that the projection has not applied yet.
  It reads only events that can change a state (support consent, a
  withdrawal, of the conversation's own aggregate), so a flood of marketing
  consent cannot fill its batch and hide an opt-out.
  For withdrawals this is a safety net behind the consumer: a withdrawal whose
  delivery dead-lettered is still applied.
- **Rebuild.** `POST /projection/rebuild` replays the four event types inside
  the window (at most 365 days) in batches of 2000. Staff work state is never
  reset. Only a caller acting tenant-wide may run it.
- **Staff work state.** Status (`open`, `pending`, `resolved`, `closed`; a NEW
  unanswered inbound reopens a settled conversation), assignment with an
  append-only history, tags (≤ 20, per-tenant catalogue), responses, SLA.
  Deleting a catalogue tag unlinks it everywhere, records `tag_removed` and
  moves each affected conversation's version.
- **SLA.** Per tenant or per business scope: an IANA zone, weekday windows,
  holidays, first/next response budgets in business minutes. The clock starts
  at the server receipt time of the first unanswered inbound. The inbox sends
  nothing, so a response is recorded by staff (`POST …/responses`) after
  replying through the channel's own route.
- **SLA job** (`omnichannel-inbox:sla`, every 5 minutes, `awcms_app`, one
  transaction per tenant, a failing tenant never stops the others): the
  customer-state sweep; then a re-check of at most 500 (assignee, scope) pairs,
  least recently checked first, so every pair is reached within a few runs;
  assignees who lost eligibility are unassigned (`assignee_revoked` with a
  reason); then breaches are stamped once and **only the assignee** is told,
  through the existing `workflow_notification` port (template
  `omnichannel_inbox.sla_breached`, variables `breachedCount` only; a missing
  template is a silent no-op).
- **Daily summary of unassigned breaches** (K19.12, same job, its own
  transaction per tenant): a conversation nobody holds breaches in silence, so
  once per tenant per UTC day (first run at or after 01:00 UTC) the people who
  hold `conversations.assign` tenant-wide are told, through the same port
  (template `omnichannel_inbox.sla_unassigned_daily`, variable
  `unassignedBreachedCount` only), how many open or pending, breached,
  unassigned conversations there are **within the scopes they cover** (an
  unconfined holder: all, including tenant-wide ones; a confined holder, whose
  confinement must have started: only their scopes and ancestors, decided by
  the same `assigneeEligibility` rules as assignment). A holder with a zero
  count is told nothing. One row per (tenant, day) in
  `awcms_inbox_sla_summaries` (`sql/474`, counts only) is the idempotency key,
  written in the same transaction as the outbox rows under an advisory lock, so
  a failed run retries and a concurrent run sends nothing. A missing template
  queues nothing (the tenant's opt-in); the day is still recorded. Audited as
  `sla_summary.produced` (counts and a `truncated` flag). Bounded: 500 scope
  groups and 200 recipients per day. Rows older than 90 days are pruned by the
  job itself. The operator screens are built (see Screens below); the internal
  note of K19.13 is built as closed codes (see "Internal notes" below).

## Access

Default-deny permissions (seeded by `sql/383`): `conversations.read`,
`conversations.update`, `conversations.assign` (high-risk, `Idempotency-Key`),
`tags.configure`, `sla_policies.read`, `sla_policies.configure`,
`projection.configure` (high-risk).

- **Tenant-wide** means: not scope-confined **and** holding the route's
  permission through a tenant-wide grant (ADR-0080 keeps a scoped grant's keys
  tenant-level at the chokepoint, so the key alone is not enough). Such a
  caller sees every conversation and may configure tags, the tenant default SLA
  policy and the rebuild.
- **Everyone else** sees only the business scopes they cover, through
  `channel_accounts`' rules, and **never a tenant-wide conversation** (every
  website submission is tenant-wide). A scope-confined caller is one with any
  active non-tenant assignment that has not ended, **including one that has
  not started yet** (#1270). A caller with neither sees nothing. The SLA policy
  list shows them the tenant default plus their scopes' policies.
- **Assignee.** An active user holding `conversations.update` on a tenant-wide
  grant and, if confined, an active, started assignment on the conversation's
  scope or an ancestor. A refusal is one `422 ASSIGNEE_NOT_ELIGIBLE` with no
  reason, so the route is no oracle on a colleague's account.
- Every write is guarded by `expectedVersion`; concurrent writers get one
  success and one `409`.

## Retention

Conversations are purged by `data_lifecycle` on `last_inbound_at` after the
descriptor's `defaultRetentionDays` (365). The purge has **no per-tenant
override** today, and the rebuild window is capped at the same number
(`MAX_REBUILD_WINDOW_DAYS`, bound to the descriptor by
`tests/omnichannel-inbox-domain.test.ts`), so a rebuild cannot bring back a
conversation the purge removed.

## Internal notes (Issue #1668, K19.13)

An internal note is a **mark with a closed code**: the code, who added it and
when. There is no text column, no label, no JSON and no attachment anywhere in
the table or the API, so no free-text retention decision is needed (owner
decision of 2026-12-06: the code list is a **fixed platform list in code**,
never tenant-authored).

- **Codes** (`NOTE_CODES`): `needs_follow_up`, `waiting_on_customer`,
  `waiting_on_internal_team`, `escalated_to_supervisor`, `callback_requested`,
  `identity_check_needed`, `duplicate_conversation`, `suspected_spam`,
  `handed_to_other_team`, `resolved_outside_inbox`. Each has an English and an
  Indonesian label (`noteCodeLabel`).
- **Enforced in the database.** `sql/600` holds the list in a CHECK
  (`awcms_inbox_notes_code_check`) and the shape `^[a-z][a-z0-9_]{2,63}$` in a
  second, independent one, so a bug or another writer cannot store anything
  else. A test reads the CHECK back and holds it equal to `NOTE_CODES`. Adding
  a code is **one PR**: one entry in `NOTE_CODES`, one label, and one small
  migration that swaps the list CHECK with `NOT VALID` then `VALIDATE` (the
  recipe is in the header of `sql/600`). The alternative, a shape CHECK with the
  list only in code, would make a new code free but let the database accept an
  unknown one; a lookup table would add a global table and its readiness
  entries for ten rows.
- **Endpoints.** `GET /conversations/{id}/notes` (`notes.read`, newest first, at
  most 100) and `POST /conversations/{id}/notes` (`notes.create`, a signed-in
  person, body exactly `{ code }`). Both apply the conversation's visibility
  (business scope): unknown, foreign and invisible are one `404`, and a
  confinement that has not started yet still confines. `sql/601` seeds the two
  permissions; they are separate from `conversations.*`.
- **Append-only, bounded.** The runtime role has no UPDATE or DELETE on the
  table; a note goes with its conversation (`ON DELETE CASCADE`, the retention
  purge) and has a delegated `data_lifecycle` descriptor and a `subjectData`
  stamp (the author column). At most 100 notes per conversation, counted under
  the conversation's row lock (`409 NOTE_LIMIT_REACHED`). A withdrawn customer's
  conversation takes none (`409 CUSTOMER_UNREACHABLE`, fail closed).
- **No effect elsewhere.** Adding a note does not move the conversation's
  `version`, writes no history row, sends nothing and emits no domain event.
  The audit event `omnichannel_inbox.conversation.note_added` names the
  conversation and the note id only (the code stays in the table).
- **No `Idempotency-Key`.** Like a tag change it is a bounded, append-only,
  closed-code mark, not a high-risk action; a retry costs one extra mark, never
  more than the bound. Recorded here so it is a decision, not an omission.
- **Screen.** `/admin/omnichannel-inbox/{id}` gains an "Internal notes" section:
  a `<select>` of the platform codes (no text input), the list with "you" or
  "another staff member" and the time. The list needs `notes.read`, the form
  `notes.create`.

## Open decisions (recorded, fail-closed in the meantime)

- Q2: should visibility also need the channel-account assignment? Today it
  does not.
- Q3: unassigned breaches notify nobody.
- Q4: decided 2026-12-06: internal notes exist as closed codes from a fixed
  platform list, never free text (see "Internal notes").
- The assignee's own ABAC deny policies cannot be evaluated for them; the
  chokepoint applies them on each of their requests.
- What a leaked `awcms_worker` credential can still do in the inbox: start a
  wait and a due time on an active conversation, reopen active settled work,
  and move `version`. Each is exactly what a real inbound envelope does, and
  telling a forged write from a real one would need the event itself, which a
  grant or a row trigger cannot see without re-running the projector in SQL.
  Accepted as the residual; the worker credential is an operator secret.
- What the `awcms_worker` role may write is limited (`sql/1520`, `sql/1540`):
  - A reply, consent or erasure event of another module's source only for a
    (source key, producer module, event type) row of
    `awcms_inbox_worker_reply_sources`. The table is written only by migrations
    and is empty. A registration covers the stored event, not who stored it:
    register only what a worker job of that source really records.
  - No Telegram consent event. A website withdrawal event only for a submission
    that is stored as withdrawn.
  - A new event gets its `id`, `event_sequence` and `recorded_at` from the
    database.
  - It deletes only conversations whose last inbound message is older than 30
    days, and cannot move that time backwards. A longer configured retention
    period and a legal hold are enforced by the purge job, not by the database.
  - These limits need a separate worker login. A deployment that runs on the
    table owner's login is not restricted.

## Screens (Issue #1164, UP-14)

Server-rendered Astro pages under `/admin/omnichannel-inbox`, two sidebar
entries (the queue, `omnichannel_inbox.conversations.read`; the settings page,
`omnichannel_inbox.sla_policies.read`), all reading through the routes' own
functions (`visibilityFor`, `listConversations`, `getConversation`,
`listSlaPolicies`), so business-scope confinement and tenant isolation are the
API's and not a copy. They show no message body, name, address or Telegram id:
a staff member is "you" or "another staff member".

- `/admin/omnichannel-inbox` — the queue (ADR-0149 data page): filters for
  status, assignee (me / unassigned), overdue, source and tag pushed to SQL;
  search and sort over the loaded rows (at most 200, with a notice when more
  exist and no total it cannot stand behind). A **work-counts panel** (open,
  pending, awaiting a reply, unassigned, overdue) is shown to holders of
  `status.read`: it renders the snapshot on the server, then follows the
  `progress/stream` SSE (ADR-0154) and falls back to a refresh button and
  bounded polling, so it works with the cross-instance wake-up hint off (the
  stream ticks on its own). Counts only, scope-confined like the list; "assigned
  to me" is not a stream count (it would be per-actor), use the assignee filter.
- `/admin/omnichannel-inbox/{id}` — state, tags, deadline and the append-only
  history; change status, set tags, record a response (`conversations.update`),
  assign to me / unassign (`conversations.assign`, `Idempotency-Key`). Every
  write carries `expectedVersion`. **"Assign to another person"** loads the
  eligible assignees on demand from
  `GET .../conversations/{id}/eligible-assignees` (Issue #1486, see the picker
  section below): a page at a time, only people who pass the assignment rule,
  never a free user-id box. The choice goes through the same assignment
  endpoint as "assign to me", which re-checks eligibility at write time. The
  controls are disabled for a customer who opted out or withdrew.
- `/admin/omnichannel-inbox/settings` — SLA policies (list; create the tenant
  default, retire), the tag catalogue (create, delete) and the projection
  rebuild. A new policy picks its scope: the whole-tenant default (not offered
  to a scope-confined caller) or a business scope that one of the tenant's
  channel accounts carries, narrowed for a confined caller to the scopes they
  cover. The endpoint re-authorises whatever scope it receives.

## Open decisions

- ADR-0160 Q2/Q3 stay open and fail closed; the screens add no decision. Q4 is
  decided (closed-code notes, see "Internal notes").
- The downstream commerce inbox (an embedder's own threads) is **not** projected
  into this inbox. Whether it ever should be is a human decision; nothing here
  reads it.
- Not built, on purpose (tracked on #1667 and the follow-up issues it names): a
  split-pane thread view, free-text notes and quick replies (the inbox stores no
  text, ADR-0160 section 1; there is no reply box either, an answer goes out
  through the arrival channel's own route and is then recorded here), and a
  bulk-action toolbar (no bulk API exists).

## Realtime wake-up (sql/418)

The `inbox.status.progress` stream (ADR-0154) is woken across instances by a row trigger on `awcms_inbox_conversations` that notifies `{tenant id, topic}` at commit (PostgreSQL LISTEN/NOTIFY, no new service). It ships OFF (database GUC `awcms.realtime_wake` plus `REALTIME_WAKE_HINT_ENABLED`; a NOTIFY commit costs throughput, measured). It only shortens the wait before a stream's next tick: the stream still re-authorizes and reads from its cursor, so a lost hint costs latency, never correctness. See `docs/awcms/realtime-progress-streams.md`.

## Query-plan budget of the realtime reads (Issue #1595)

The `inbox.status.progress` reads run once per tick per stream, so their cost is multiplied by the open streams. `tests/integration/omnichannel-inbox-status-plan-budget.integration.test.ts` runs the REAL exported functions (bound as the stream binds them, as the runtime role in tenant context) over `INBOX_PLAN_ROWS` conversations (default 50,000, three tenants 60/20/20, about 3% active) and measures what each touched with the transaction-local statistics counters (index tuples, heap tuples, buffer blocks of the table and all its indexes), never with `enable_seqscan = off`. Written budget, for the caller's tenant with `A` active (open/pending) rows:

| Read                              | Index tuples | Heap tuples          | Blocks      | Measured (A = 910) |
| --------------------------------- | ------------ | -------------------- | ----------- | ------------------ |
| counts (unconfined and scoped)    | <= 2A        | <= A/10 (index-only) | <= A/8 + 30 | 910 / 0 / 24       |
| head, snapshot recent             | <= 300       | <= 300               | <= 60       | 2-5 / 0 / 7-16     |
| changes since a cursor (limit 50) | <= 400       | <= 400               | <= 80       | 52-128 / 0 / 9-17  |
| cursor honourable                 | <= 10        | <= 10                | <= 30       | 1 / 0 / 6-15       |

The cost of the counts follows the active work (`awcms_inbox_conversations_active_work_idx`), not the retention window; the changes read follows its page (`awcms_inbox_conversations_progress_idx`). Two controls drop each index and assert the budget is then exceeded (without the partial index the counts read scans the whole table: 50,000 heap tuples), so the budget is not vacuous. Lower `INBOX_PLAN_ROWS` to run it faster locally; the budget is stated relative to `A`, but the controls and the 300/400 ceilings assume at least a few thousand rows.

## Derived event for the CRM follow-up stop (Issue #1485 O2, ADR-0187)

The projector consumer emits ONE body-free event, `awcms.omnichannel_inbox.conversation.contact_replied` (version 1.0), when it applies a verified inbound for the first time, so that `crm_follow_up` can stop the staff cadence of the lead linked to that contact. The inbox reads no `crm_*` table and learns no lead: the event costs one outbox row where nothing consumes it (ADR-0013: a System module emits, a domain module consumes). Payload: ids only, `sourceKind`, `channelAccountId`, `contactRef` (the opaque reference the source event already carries), `sourceEventId` (the inbound envelope event it was derived from; the consumer orders by THAT event's `event_sequence`) and `inboundAt`; never a body, a name, a Telegram id or a contact value. Never on a rebuild or a replay; never for a staff response, an outbound echo or a notice.

**Status: emitted (slice S2).** The ONE call site is the projector consumer in `module.ts`, right after `projectEvent` (`application/contact-replied-emitter.ts`). A rebuild (`rebuildProjection`) calls `projectEvent` directly and the SLA sweep applies customer states only, so neither reaches it, so replaying history emits nothing; the effect ledger (`runtime_effect_once`) makes a redelivered or operator-replayed delivery a no-op. The emitter reads the envelope with the projection's own reader, so only a verified inbound counts: a membership update, a consent change, a website withdrawal, a staff response, an outbound echo and a notice never produce it. **A website submission is not emitted either**: the payload contract requires a `channelAccountId` (a link binds a lead, an ACCOUNT and a contact, ADR-0148 section 6) and a submission names none; it is one message and the lead it creates is created BY it. The event's aggregate is the conversation, its `causationId` is the inbound event, and it is appended in the consumer's own transaction as `awcms_worker` (the right exists since `sql/022`, verified by a test as that role): an append that fails rolls the projection back and the delivery is retried, so no conversation exists without its event. With the inbox switched off, or the module off for the tenant, the consumer returns before projecting and nothing is emitted. Where the deployment has no consumer of the event, it costs one outbox row, bounded by the event log's retention.

## Sources other modules own (Issue #2322, ADR-0206 `Proposed`)

A module of the app can show its own work queue in the inbox. `application/source-event-projector.ts` projects its events into body-free conversation rows; the rules are in ADR-0206, "Slice 2".

A module of the app declares a source in its own `module.ts` (`inboxConversationSources`: `sourceKey`, `label`, `description`, optional `channelProviders`), lists `domain_event_runtime` in `dependencies` and the events it sends in `events.publishes`, and appends them with `buildInboxSourceEvent` (`_shared/inbox-source-contract.ts`) in the transaction of its own change, serialised per contact across all four types; they are read only with `readInboxSourceEvent`:

| Event (version 1.0)                       | Payload besides `contractVersion`, `privacyClass`, `sourceKey`             |
| ----------------------------------------- | -------------------------------------------------------------------------- |
| `awcms.inbox_source.interaction.received` | `conversationRef`, `contactRef`, `receivedAt`, optional `channelAccountId` |
| `awcms.inbox_source.reply.recorded`       | `conversationRef`, `repliedAt`                                             |
| `awcms.inbox_source.consent.changed`      | `contactRef`, `action` (`opt_in`, `opt_out`), `occurredAt`                 |
| `awcms.inbox_source.contact.erased`       | `contactRef`, `erasedAt`                                                   |

The payloads are closed: the outbox refuses any other field. An instant is written as `Date.toISOString()` writes it. The references are version 4 or 7 UUIDs the source module mints at random, never made from a number, a name or a provider id. `sql/1232` accepts such a source in `source_kind` and keeps its contact in `contact_ref`; `sql/1360` grants the projector `contact_ref` and the response stamps, which its guard trigger moves only with a real reply event. `sql/1371` keeps the declaring module in `source_module`: the customer-state sweep of the SLA job applies only events of that module.

- **Channel account.** An interaction may name one only of a provider listed in the source's `channelProviders`; otherwise it is not projected. Without one the conversation is tenant-wide.
- **Events from a worker job.** A source that records replies, consent changes or erasures as `awcms_worker` registers its `sourceKey`, module key and `event_type` in `awcms_inbox_worker_reply_sources` with a migration of its own, one row per event type (`sql/1520`, `sql/1540`; `event_type` defaults to the reply event); without the row the insert is refused. A source that records them on the request path needs no row.
- **Reply.** It moves the response stamps and ends a wait that began at or before it. It writes no history entry.
- **Consent and erasure** reach every conversation of the contact and are applied even while the source module is off; interactions and replies are not.
- **`contact_replied`** is emitted for a neutral conversation with an account, naming `contact_ref`.

## Follow-ups

- An outbound "reply queued" event from the channel modules to replace the
  manual response record, and WhatsApp inbound once it exists. (The business
  scope picker for SLA policies shipped with #1580, the people picker with
  #1486, and the realtime topic `inbox.status.progress` with #1171.)
- If `data_lifecycle` ever gains a per-tenant retention override, the rebuild
  window must follow it.

## Eligible-assignee picker (Issue #1486)

`GET /api/v1/omnichannel-inbox/conversations/{id}/eligible-assignees` lists the
staff who could be assigned that conversation, for the "assign to another
person" picker on `/admin/omnichannel-inbox/[id]`.

- Needs `conversations.assign`, a signed-in person and **visibility of the
  conversation**; unknown, foreign and invisible are one `404`.
- It is the **set form of `assigneeEligibility`**: an active person
  (`principal_kind = 'user'`) holding `conversations.update` on a tenant-wide
  grant and, if scope-confined (including a confinement that has not started),
  covering the conversation's scope or an ancestor. An ineligible colleague is
  absent, exactly like one who does not exist: it is never a staff directory.
  The assignment endpoint still re-checks at write time.
- Items are `{ tenantUserId, displayName }` only, keyset-paginated by display
  name (`limit` 1-50, default 25, opaque `cursor`). A withdrawn customer's
  conversation yields an empty list.
- The query lives in `identity-access`
  (`application/eligible-staff-directory.ts`, `listEligibleStaff`) and is
  parameterised by permission key and scope, so another module's picker (the
  `crm_follow_up` rule editor, #1484/#1486) reuses it behind its **own** route,
  guard and visibility rule rather than this one.
