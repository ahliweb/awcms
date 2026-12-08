🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](0187-crm-follow-up-stops-automatically-when-a-linked-contact-replies-through-a-port-crm-follow-up-provides-fed-by-an-event-the-inbox-projection-emits.id.md)

# ADR-0187 — CRM follow-up stops automatically when a linked contact replies, through a port `crm_follow_up` provides, fed by an event the inbox projection emits

- **Status:** Accepted
- **Review:** accepted by the owner on 2026-12-08 with the recommendation on each open question; the answers are in the Owner decisions section. This change has no code and no migration. **Stacked on PR #1852** (ADR-0186) only so the ADR index does not conflict; the two ADRs are unrelated. Implementation follows once the crm scope chain (#1813/#1814) has merged.
- **Date:** 2026-12-08
- **Decision maker:** ahliweb (owner). Decided 2026-12-08 00:16 WIB, recorded on Issue #1485: build O2 (`CrmFollowUpStopPort`: stop automatically when a lead replies or withdraws consent; first producer is the omnichannel-inbox projection) through an ADR; **O1 (sending to the lead) stays deferred** until there is one ADR per channel. Implementation follows once the crm scope chain (#1813/#1814, ADR-0181 and ADR-0183) has merged.
- **Related:** Issue [#1485](https://github.com/ahliweb/awcms/issues/1485), [ADR-0159](0159-crm-follow-up-is-a-rule-versioned-staff-task-cadence-that-stops-on-lead-signals-and-notifies-only-through-the-existing-email-port.md) (the module; its open questions O1 to O3 and decision note K19.6 to K19.8), [ADR-0183](0183-crm-follow-up-tasks-rules-and-stop-signals-inherit-the-business-scope-of-their-lead.md) (tasks and stop signals inherit the lead's scope), [ADR-0181](0181-crm-lead-access-is-confined-by-the-business-scope-of-its-pipeline-evaluated-at-the-chokepoint-with-uniform-refusal.md), [ADR-0160](0160-omnichannel-inbox-is-a-rebuildable-body-free-staff-work-projection-over-verified-envelopes.md) (the inbox projection), [ADR-0148](0148-omnichannel-foundation-is-five-gated-capabilities-with-fail-closed-per-account-capability.md) section 6 and invariant I7 (`contact_link_evidence`: deterministic links only), [ADR-0134](0134-descriptor-declared-domain-event-consumers.md) (descriptor-declared consumers and the effect ledger), [ADR-0013](0013-extension-layers-and-boundary-model.md) (extension layers and boundary model: a System module consumes no domain capability).

## Context

ADR-0159 section 5 defines seven stop kinds. Three (`converted`, `lost`, `merged`) arrive from `crm_leads` events. The other four (`reply_received`, `consent_withdrawn`, `sender_blocked`, `manual`) are recorded **by staff through the API** today, and ADR-0159 O2 and decision K19.7 (24 November 2026) say they are to come "through a port once the inbound boundary exists", admitted "together with its first producer": first the omnichannel reply event, then channel consent revocation. The inbox now exists (#1164, ADR-0160). What the code does today, verified at `origin/main`:

- **The write exists and is correct.** `recordStopSignal` (`crm-follow-up/application/task-engine.ts`) takes the per-(tenant, lead) advisory lock, inserts the append-only stop fact, cancels every open or escalated task and every pending notice with reason `stop_<kind>`, and a trigger refuses a task insert for a stopped lead (`sql/369`). A lead-event stop is unique on `(tenant, source event, kind)`.
- **The table cannot hold an automatic reply stop.** `awcms_crm_follow_up_stop_signals` has a CHECK that allows `source = 'lead_event'` only for `converted`/`lost`/`merged` and `source = 'staff'` only with a `recorded_by` and no source event. A `reply_received` row from an event satisfies neither branch.
- **The inbox is a System module and knows no lead.** `omnichannel_inbox` is `type: "system"`, depends on `channel_accounts`, and projects verified inbound envelopes into one conversation per (source kind, opaque reference): the account-scoped Telegram contact id or the website submission id. It has an interpretation worth keeping in one place: what is an inbound after the last answer, a customer-state change applies only if its event sequence is newer, a withdrawal is terminal. It publishes **no** domain event today.
- **Contact to lead is a deterministic, revocable link.** `contact_link_evidence` (`crm_leads`, `sql/464`) binds a lead, a channel account and an opaque contact reference with a method from a **closed** list (`first_party_form`, `reply_to_addressed_message`), revocable in place and severed by erasure. ADR-0148 section 6 and I7 forbid any fuzzy, username-based or enrichment-based match.
- **The direction rule.** A System module consumes no domain capability (ADR-0013; the header of `media-library/module.ts` records the same rule for its own port). The inbox therefore cannot call `crm_follow_up` or `crm_leads`, whatever the port is called. `crm_follow_up` is a domain module that already consumes `crm_lead` and already subscribes to another module's events.
- **Time hazards on record.** A "withdrawal wins" order that uses `now()` is wrong; it must use a monotone commit-order value taken under a lock. The identity of a sequence is visible at COMMIT, not at INSERT, so a consumer cannot assume it sees every lower sequence (ADR-0077).

## Decision

### 1. The port is provided by `crm_follow_up`; the inbox feeds it by an event, not by a call

`CrmFollowUpStopPort` is declared in neutral ground, `src/modules/_shared/ports/crm-follow-up-stop-port.ts`, importing nothing from any module. `crm_follow_up` **provides** it (a capability `crm_follow_up_stop`); its adapter is a thin wrapper around `recordStopSignal`, the one write path. It is keyed by **contact**, because a producer knows a channel account and an opaque contact reference and never a lead:

`recordContactStop(tx, { tenantId, channelAccountId, contactRef, kind, sourceEventId, sourceSequence, occurredAt }) -> { leads: number, stopped: number, replayed: number }`

with `kind` limited to `reply_received`, `consent_withdrawn` and `sender_blocked`. The result carries counts, never a lead id, so a producer cannot learn which leads exist.

**Who calls whom.** The first producer, the inbox projection, **emits** a body-free domain event, and `crm_follow_up` consumes it through a new descriptor-declared consumer `crm_follow_up.contact_signals` that calls the port. So the dependency points from the domain module to the System module's event, never the reverse, the existing consumer pattern is reused (the effect ledger of ADR-0134 makes the consumer idempotent per event), and a future in-process producer that is allowed to depend on `crm_follow_up` (a domain module) may call the port directly.

### 2. The first producer: one derived event from the inbox projection

When the projection applies a verified inbound to a conversation, it appends `awcms.omnichannel_inbox.conversation.contact_replied` (version 1.0) through `appendDomainEvent`. Payload, body-free and ids only: `sourceKind`, `channelAccountId`, `contactRef` (the opaque reference the source event already carries), `sourceEventId`, `inboundAt`. Never a message body, a name, a Telegram id or a contact value. The aggregate is the conversation, so the existing order key keeps one conversation's events in order.

- **Once per source event.** It is emitted when the inbound is applied for the first time and **never on a rebuild or a replay** (the rebuild replays events by value and must not re-emit). The consumer is idempotent anyway, by the natural key of section 5.
- **Only inbound.** Staff responses, outbound echoes and notices never produce it. Only a verified inbound envelope (Telegram interaction, website submission) does, as the projection already defines it.
- **The inbox stays off the lead.** It reads no `crm_*` table and learns no lead. Where the deployment has no `crm_follow_up`, the event has no consumer and costs one outbox row.
- **Verification before build.** The dispatcher role's right to append is checked in slice S2. If it lacks it, the grant is added under ADR-0160's role rules; if that is refused, the fallback is option C under Rejected options, not a bypass.

### 3. Contact to lead: only through active link evidence

Inside the consumer, `crm_follow_up` asks `crm_leads` through the existing `CrmLeadPort` (capability `crm_lead`, system actor, ids only) for a new **read-only** method `listLeadIdsLinkedToContact(tx, tenantId, channelAccountId, contactRef)`. It returns the ids of leads with an **active** link: not revoked, not erased, the lead open (not merged, not anonymized), same tenant (composite tenant keys). A contact with no link stops nothing and is **not an error**: most inbound is not from a lead. No match is ever guessed. A link whose method is not on the closed list cannot exist (the CHECK), and a username or display name is never evidence.

### 4. What counts as a reply: ordered after the cadence began, by a monotone value

A reply counts for a lead only if it is ordered **after the event that began the cadence**, and the order is the domain event's `event_sequence` (a monotone commit-order value), never `now()` and never a provider timestamp. Two consequences the tests must hold in both processing orders:

1. A reply ordered **before** the lead's triggering event (for example the very message that created the lead through `reply_to_addressed_message`) never stops that lead's cadence. Without this rule the lead's first task would be cancelled by the message that created it.
2. A reply ordered **after** always stops it, **whichever event the consumer processes first**. The stop row carries `source_event_sequence` and the task-creation guard compares it with the triggering event's sequence, so a reply that overtakes the lead event in processing still wins. A sequence is visible at commit, so the consumer never assumes it has seen every lower sequence; it compares the two values it holds.

### 5. The stop row: widening the CHECK, one natural key, one lock

A migration (numbers taken at implementation from the range the orchestrator reserves; none here) widens the source CHECK: `source = 'inbound_event'` is allowed only with a source event id, no `recorded_by`, a non-null `source_event_sequence` and a kind in (`reply_received`, later `consent_withdrawn`). The unique index `(tenant, source event, kind)` already makes a replay a no-op; an event naming several leads writes one row **per lead**, so the key becomes `(tenant, source event, kind, lead)`. The write runs under the same per-(tenant, lead) advisory lock as every other stop, so a reply, a lead-event stop and a dispatch re-check serialise. A stop is permanent (O3, unchanged): a later message or a re-opt-in never restarts a cadence.

### 6. Scope, audit, running work and failure isolation

- **Scope (ADR-0183).** The consumer is a system actor and sees no person's scope; the effect is bounded by the lead: each stop is stamped with the lead's pipeline id like every stop signal (set-once, ADR-0183 section 1), so a confined person sees a reply stop only for leads of the brands they cover, and `GET /leads/{id}/stop-signals` keeps its uniform `404`. The producer learns nothing (counts only). A contact linked to leads of two brands stops both; the stop is a fact about the contact's own reply, not a scope decision.
- **Audit.** One audit row per **applied** stop: action `crm_follow_up.stop_signal.recorded`, severity `warning` (parity with the staff stop), actor kind system, source `omnichannel_inbox`, the lead id, the kind, the source event id and the counts of cancelled tasks and notices. Never the contact reference, a body or a name. A replayed event writes no second row.
- **Running tasks.** Open and escalated tasks and pending notices are cancelled with reason `stop_reply_received`. A notice already handed to the e-mail outbox is reported as sent, not recalled (ADR-0159 section 6). A task a person completes at the same moment follows the existing version rule (`409`); a closed task stays closed. An in-flight dispatch run re-checks the stop under the same lock before it notifies.
- **Failure isolation.** The dispatcher runs each consumer per tenant per event inside that tenant's transaction. In the consumer, each lead is stopped in its own savepoint, so one lead's failure rolls back that lead alone; an event that keeps failing is retried and quarantined by the runtime's rules and **never** halts another tenant or later events. S1 verifies that claim against the runtime with a poison-event test before it relies on it; if the runtime halts a consumer on a poison event, that is fixed first.
- **Module state.** As for the lead stops (audit LOW-2 of #1266): the stop is recorded whenever the deployment switch is on, even while the module or the tenant switch is off, so a stop still wins when the module is switched back on. With the inbox off there is no event and the staff stop remains the only path; with `crm_follow_up` off the event has no consumer.
- **Lag is bounded and visible.** A reply reaches the cadence after the projection and the dispatcher have run; until then a due notice can still go out, and the dispatch re-check cannot see the reply because it reads stops, not the inbox. The staff queue already shows the inbound in the inbox. This is accepted and stated, not hidden.

### 7. The boundary with O1 and with consent

- **O1 stays deferred.** Nothing here sends to a lead. The port records stops and cancels staff work; no step is added to any cadence. The consent re-check at scheduling and at dispatch belongs to the per-channel outbound ADR.
- **Consent revocation is the next producer, not this slice.** `consent_withdrawn` and `sender_blocked` reuse the port and the stop row and arrive in their own slice. They are **not** fed by the inbox's customer-state rule, which counts only the `support` purpose for whether a conversation can be answered. Whether a withdrawal of `transactional` or `marketing` consent also stops a staff cadence is a different question, and it is Owner decision 2.

### 8. Slices, tests and security audit

**S0** this ADR. **S1** the neutral port, the `CrmLeadPort` read method, the consumer, the CHECK and `source_event_sequence`, the ordering guard, audit, the poison-event test. **S2** the inbox emission, the event registry entry and the AsyncAPI channel, and the append-right check. **S3** the consent-revocation producer. Both start after the scope chain (#1813/#1814) has merged. Each is its own PR; `awcms-security-auditor` reviews S1 (a new automatic writer of a high-risk stop, a new cross-module read).

Mutation tests, each of which must turn red when its control is broken:

- accept a link that is revoked, erased or whose lead is merged: a stop lands on the wrong lead;
- match a contact without evidence: a stop lands with no link;
- drop the sequence ordering: the message that created the lead cancels its first task; then break it the other way, so a reply that overtakes the lead event fails to stop it (**both processing orders**);
- emit the event on rebuild: a second stop row or a second audit row appears;
- put the contact reference, a body or a lead id into the event payload, the audit row, the port result or an error;
- drop the per-lead savepoint: one failing lead blocks the others of the same event;
- drop the per-lead lock: a concurrent dispatch notifies a stopped lead;
- let a staff response or an outbound echo produce the event;
- widen the source CHECK for another kind or without a sequence: a direct SQL write succeeds;
- skip the pipeline stamp: a confined person sees another brand's reply stop.

Role-bound tests log in as the real worker role, not a superuser.

## Rejected options

- **A: the inbox calls the port directly in its transaction.** It breaks ADR-0013 (a System module calling a domain module), runs follow-up writes under the inbox consumer's grants, and couples the projection's success to a CRM write: a failing lead would roll back the projection for everyone.
- **B: the port keyed by lead id, called by whoever knows the lead.** No System producer knows a lead, and the contact-to-lead resolution would be duplicated in every producer, each free to resolve differently.
- **C: `crm_follow_up` consumes the raw envelope events itself.** It duplicates the inbox's reading of an envelope (aggregate binding, ordering) in a second place, which drifts. It is the **fallback** only if the dispatcher role cannot append (section 2).
- **D: `crm_follow_up` polls the inbox tables.** A cross-module table read, and a second watermark to maintain.
- **E: stop on any inbound of any contact with the same display name or username.** Forbidden by ADR-0148 I7.
- **F: a time comparison with `now()` or a provider timestamp.** The ordering lessons on record say a clock cannot order two commits.
- **G: let a later opt-in or message lift the stop.** Contradicts the owner's O3 answer (a stop is permanent in v1).

## Consequences

- Positive: the cadence stops without a person noticing a reply; one write path for every stop; the inbox stays free of any CRM knowledge; no contact value, body or lead id crosses a module boundary; replays and rebuilds are safe by construction; the same scope semantics as every other stop signal.
- Cost: one derived event type and AsyncAPI channel; one new consumer; one read method on `CrmLeadPort`; a widened CHECK and one column on a high-risk table; a two-order ordering test.
- Negative: reply handling is delayed by the projection and dispatcher latency; a contact never linked to a lead stops nothing (by design); a stop is permanent, so a false reply (a different person on the same account) ends a cadence that staff must restart by hand.

## Risks

- **Append right.** The dispatcher role may lack the right to append events; S2 verifies it and, if refused, the design falls back to option C rather than weakening a grant.
- **Poison events.** The isolation claim rests on the runtime's behaviour; S1 proves it before use.
- **Wrong link.** A wrong `contact_link_evidence` stops the wrong cadence. Revocation is the remedy and the link method list is closed on purpose.
- **Event volume.** One event per inbound message adds outbox rows even where no lead exists; the retention rules of the event log apply and the emission is skipped when no `crm_follow_up` consumer is active for the deployment.
- **Dependency order.** Waits for the crm scope chain; shipping before it would stamp stops without the pipeline column ADR-0183 adds.

## Implementation, slice S1 (recorded 2026-12-08, after the independent audit of PR #1873)

This section records what S1 built and the owner's reading of sections 4 to 6 on 8 December 2026. Where it differs from the text above, **this section governs**.

- **A stop is permanent from the START of the lead's cadence (reading of section 5 and O3).** The start is the smallest `source_event_sequence` among the lead's tasks, derived (not stored): a task's sequence is stamped at INSERT, a trigger refuses any later change, only the dispatcher role adds a task, and the retention purge removes only closed tasks a full window after they closed, while a stop blocks every later task, so what remains is never later than the stop. No task yet, or any task without a sequence, means UNKNOWN, and unknown means "the stop applies" (fail closed). A stop that applies applies to EVERY task of the lead and to every later trigger event, aligned with the staff stop. This replaces the per-task comparison of the first draft of section 4, under which a task created by a later trigger event after a reply was not blocked.
- **A reply ordered before the start writes nothing.** The message that created the lead is ordered before the lead's first task, so when the start is already known it writes no stop row and no audit row (`ignored` in the port result). If it was processed before the start was known, its row exists and is inert: the predicate ignores a stop ordered before the start.
- **One predicate.** `awcms_crm_follow_up_stop_applies` (sql/970) is the only statement of the rule; the task insert guard, the creation check, the dispatch re-check and the simulation all call it.
- **Order is INSERTION order, not commit order.** `event_sequence` is an identity: assigned at INSERT, visible at COMMIT. Two overlapping transactions can commit in the reverse of their sequence (ADR-0077). The window is the duration of the appending transactions (milliseconds); it matters only for a reply and a cadence-opening lead event that land inside it, and it cannot be closed without serialising the writers. Stated, not hidden.
- **A failure is not swallowed (section 6, corrected).** The first draft isolated each lead in a savepoint and kept the others' stops while dropping the failed one, which made the delivery `delivered` with a stop lost for good. S1 re-throws: the delivery rolls back, is retried with backoff and dead-lettered by the runtime's rules, and a retry is safe because every write is idempotent on `(tenant, source event, kind, lead)`. The savepoint was also unnecessary: a live contact links to at most one lead per channel account (`awcms_contact_link_evidence_live_contact_key`). The mutation "drop the per-lead savepoint" of section 8 is replaced by "swallow the failure", which must turn red.
- **The payload is bound to its source event.** `sourceKind` must match the source event's type, the source event must be produced by the module that owns that envelope, and the channel account and contact reference must be the ones the source event carries (a website submission has no account of its own, so none is claimed for it). A refused event is logged at warning (tenant, event id, reason) and not retried.
- **Contact reference case.** A uuid-shaped reference is compared case-insensitively at the lookup, because a link is immutable evidence and cannot be rewritten; links are not canonicalised on write, to keep `crm_leads`' write path untouched.
- **ADR-0183 pipeline stamp**: made by the DATABASE (trigger `awcms_crm_follow_up_pipeline_stamp`, sql/750, once #1813 merged); the consumer writes no `pipeline_id`. Tested, including the "skip the pipeline stamp" mutation (trigger disabled).

## Implementation, slice S2 (recorded 2026-12-09)

This section records what S2 built. Where it differs from section 2 above, **this section governs**.

- **One call site.** The projector consumer (`omnichannel_inbox.conversation_projector`, `module.ts`) calls `emitContactReplied` right after `projectEvent`; `rebuildProjection`, the SLA sweep and the rebuild route call `projectEvent` and never reach the emitter. "Never on a rebuild or a replay" therefore holds by construction, not by a flag, and `tests/omnichannel-inbox-contact-replied-contract.test.ts` pins the single call site from source. A redelivered envelope or an operator-replayed delivery finds the effect-ledger marker (`runtime_effect_once`) and the handler, with its emission, does not run again.
- **Telegram inbound only.** The emitter reads the envelope with the projection's own reader (`readEnvelope`), so only a verified inbound can emit. It also requires a channel account: the payload contract makes `channelAccountId` required (a link binds a lead, an account and a contact), and a website submission names none. Section 2's "(Telegram interaction, website submission)" is corrected: a website submission is projected as before and **emits nothing**. It is one message, and the lead it creates is created by it, so it could never be a reply ordered after the cadence began; a later website channel that has an account can lift this in its own ADR.
- **The append right is verified, as the real role.** `awcms_worker` holds `SELECT, INSERT` on the event and delivery tables since `sql/022`; no grant was added. `tests/integration/omnichannel-inbox-contact-replied.integration.test.ts` runs the whole chain through `dispatchDomainEventsForTenant` as `awcms_worker`: inbound, projection, emission, the follow-up delivery, the stop. Option C was not needed.
- **An append that fails rolls the projection back.** The append runs in the consumer's own transaction: with the append refused (a trigger on the event table in the test) no conversation exists, no event exists, and the delivery is retried. No conversation can exist without its event.
- **Emission is skipped when nothing was projected.** With the inbox switched off, or the module off for the tenant, the consumer returns before projecting; and the emitter looks the conversation up and emits nothing when none exists. The event is not suppressed when no consumer is subscribed: it then costs one outbox row, as the Decision says; the "skip when no consumer is active" remark of Risks is not implemented (a module descriptor, not the deployment, decides which consumers exist, and the event log's retention bounds the rows).
- **Fields.** The event's `aggregateType` is `omnichannel_inbox.conversation`, its aggregate id the conversation, its `causationId` the inbound event id, its `correlationId` the inbound's, its `occurredAt` the inbound instant; the payload is exactly `contractVersion`, `privacyClass`, `sourceKind`, `channelAccountId`, `contactRef`, `sourceEventId`, `inboundAt` (AsyncAPI `OmnichannelInboxContactReplied`). The key set is pinned in both the unit and the integration test.

## Implementation, slice S3 (recorded 2026-12-09)

This section records what S3 built and the one design question the sections above leave open: HOW the consent producer feeds the port. Where it differs from section 7, **this section governs**.

- **The producer is a sweep of the event log, inside `crm_follow_up`'s own dispatch pass, not an event subscription.** `awcms.telegram_engagement.consent.changed` can be appended by `awcms_telegram_engagement_dispatch` (a block, a provider 403), a role that holds no delivery INSERT on purpose (`sql/374`: a delivery INSERT let a role forge another module's delivery), and `tests/domain-event-delivery-forbidden-subscriptions.test.ts` forbids any module from subscribing to that type, because the producer would fail with "permission denied" and a blocked bot's consent would never be recorded. So the consumer pattern of S1 and S2 is not available here. The inbox reads the same envelope back from the log for the same reason, and S3 does the same in `crm_follow_up`: a bounded, ordered read of the consent events of contacts that have an ACTIVE link, run FIRST in each tenant's `crm-follow-up:dispatch` pass. Alternatives rejected: a delivery INSERT for the dispatch role (weakens a grant that was narrowed on purpose; ADR-0160 role rules), an inbox-emitted derived consent event (the inbox projects only the `support` purpose and only for contacts that have a conversation, so it would miss a linked contact who never wrote), and a new scheduled job (new job infrastructure for no gain: the dispatch pass already visits exactly the tenants that should be swept, and sweeping first is what closes the lag below).
- **The lag is the dispatch interval and no longer.** The sweep runs before the escalation and the notices of the same pass, and the dispatch re-check reads the stop under the same per-lead lock, so a withdrawal recorded before the pass is applied before any notice of that pass is handed over. This is tighter than the reply path (section 6, "Lag"), and is tested by a pass that finds a pending notice and a withdrawal at once.
- **Owner decision 2 as built.** An `opt_out` of ANY purpose (`support`, `marketing`, `transactional`) stops the cadence, each tested. A block or a provider refusal (`bot_blocked`, `provider_forbidden`) is kind `sender_blocked`; every other `opt_out` is `consent_withdrawn`. An `opt_in` stops nothing and restarts nothing (a stop is permanent, O3).
- **The ordering rule is the reply rule, unchanged (reading of section 7, to be confirmed by the owner).** An `opt_out` ordered before the start of the lead's cadence writes nothing; after it, it stops permanently; an unknown start means the stop applies. The alternative, that any earlier opt-out ever recorded for the contact blocks every future cadence, would end staff work for a person who opted out of marketing years ago; it is not what section 4 says of a reply, and the staff cadence sends nothing to the lead (O1 is deferred), so the conservative reading costs a task, not a message.
- **Schema: one CHECK, `sql/971`.** The `inbound_event` branch admits `reply_received`, `consent_withdrawn` and `sender_blocked`, and every other requirement is carried over. It is numbered 971, not from the range reserved for this slice, because it re-creates a constraint that `sql/970` creates and must run after it on a fresh database. No new column, index, function or grant: the writer is the same `awcms_worker` on the same table, and the CHECK is what bounds the VALUES it may write.
- **Port versions.** `crm_follow_up_stop` 1.0.0 -> 1.1.0 gains the two request kinds; `crm_lead` 1.1.0 -> 1.2.0 gains the read-only `listActiveContactLinks` (one keyset page of the active links), because the ADR-0183 boundary forbids `crm_follow_up` to name a lead table: the sweep walks the page and joins it to the event log, and what "active" means stays in one place with `listLeadIdsLinkedToContact`.
- **Selection and the port agree, so nothing starves.** The sweep keeps only events the port will act on: the links it walks are active (the port filters a revoked or erased link and a lead that is not open), and its SQL drops an event that already has its stop row for the lead or is ordered before the cadence. An event that the port would ignore, or that is done, never occupies the batch (50 per tenant per pass), and the job's pass loop drains a backlog larger than a batch. Tests exceed the batch in three ways (all pending, ordered-before, dead link or lead).
- **Failure is isolated and retried.** Each event runs in a savepoint; a failure is logged (class and SQLSTATE), counted (`stopFailed`, the job reports `partial`) and LEFT PENDING, so it is retried next pass and never blocks the tenant's notices. Section 6's "a failure is not swallowed" is about deliveries, which the runtime retries; here the candidate set is the retry.
- **One `/stop`, up to three rows.** A `/stop` withdraws every purpose and appends one event per purpose, so one lead gets up to three stop rows and `warning` audit rows (one per source event, the existing key). The first applies; the others are redundant, harmless and bounded.
- **Not covered, recorded.** Website consent (a submission names no channel account, so it can be neither linked nor swept through a link) and any channel other than Telegram. The sweep's plan-measured budget is a follow-up: its cost grows with live links x consent events per contact and it runs every minute per active tenant.

## Owner decisions (2026-12-08)

The owner accepted this ADR on 2026-12-08 with the recommendation on each of the four questions (recorded on Issue #1485):

1. **Owner decision 1.** The event, not a direct call; a direct call stays open only for a later producer that is itself a domain module (section 1).
2. **Owner decision 2.** An `opt_out` of any purpose stops a staff cadence, decided and tested in S3 (section 7).
3. **Owner decision 3.** Only inbound on the channel account named by the lead's link counts (section 3).
4. **Owner decision 4.** Audit severity `warning`, parity with the staff stop (section 6).
