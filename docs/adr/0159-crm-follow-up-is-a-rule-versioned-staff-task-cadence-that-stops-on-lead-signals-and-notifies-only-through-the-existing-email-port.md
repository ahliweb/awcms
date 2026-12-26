🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](0159-crm-follow-up-is-a-rule-versioned-staff-task-cadence-that-stops-on-lead-signals-and-notifies-only-through-the-existing-email-port.id.md)

# ADR-0159 — `crm_follow_up` is a rule-versioned STAFF task cadence keyed by lead events; it stops on lead signals, sends nothing to the lead, and notifies staff only through the existing e-mail port

- **Status:** Accepted
- **Date:** 2026-11-11
- **Decision maker:** ahliweb (owner), **accepted 2026-11-11**. The implementation of Issue #1165 shipped with this ADR for review and stays `experimental` and off by default at every level; the open questions below remain open. Update 2026-11-24: see the Decision note at the end.
- **Resolves:** Issue #1165 (configurable follow-up tasks, cadence stop rules and notification triggers)
- **Extends:** [ADR-0153](0153-reusable-lead-prospect-pipeline-is-a-pre-customer-context-that-never-owns-the-customer.md) (N5 and the #1165 row of its downstream table: "subscribe to the lead events as stop signals; key tasks by lead id; do not store a lead copy; do not send without re-checking consent at dispatch; do not build a second approval engine"), [ADR-0134](0134-descriptor-declared-domain-event-consumers.md) (descriptor-declared consumers), [ADR-0011](0011-capability-ports-for-cross-module-collaboration.md) (ports), [ADR-0139](0139-cross-channel-notification-orchestration-not-admitted.md) (no facade, no fallback), [ADR-0148](0148-omnichannel-foundation-is-five-gated-capabilities-with-fail-closed-per-account-capability.md) (I1 to I13), [ADR-0063](0063-ownership-grants-run-through-the-authorization-chokepoint.md)
- **Related:** Issues #1163, #1166 (`crm_leads`), #1144 (inbound boundary), #1164 (conversation projection), downstream `ahliweb/awcms-one` #462

## Context

Verified on `main` on 11 November 2026:

- `crm_leads` exists (#1166, `sql/342`-`344`), `experimental`, off at three levels. It publishes eight id-only events (`lead.created`, `lead.stage_changed`, `lead.assigned`, `lead.merged`, `lead.merge_reverted`, `lead.converted`, `lead.conversion_reversed`, `lead.lost`). It does **not** yet publish `lead.consent_changed`, and nothing in the repository links an inbound message ("the person replied") to a lead: that is #1144 and #1164.
- ADR-0153 N5 says follow-up tasks and cadences "are #1165, built on `workflow_approval`, the existing jobs and the notification ports", and binds what #1165 must not do. It does **not** admit a module, tables, rule versioning, a simulation surface, a calendar or a notification path. Those need their own admission, which is this ADR.
- The notification seam that already exists is `WorkflowNotificationPort` (`_shared/ports/workflow-notification-port.ts`): `email` implements it by enqueueing an announcement into the e-mail outbox for **tenant users**, with a per-category variable allow-list and a worker-side category allow-list trigger (`sql/302`). `hr_workforce` already calls it from a descriptor-declared consumer running as `awcms_worker`. `push_delivery`, `whatsapp_delivery` and `telegram_delivery` are channel-specific ports for other purposes; ADR-0139 forbids a cross-channel facade and fallback.
- `workflow_approval` is an approval engine (graph, decisions, escalation). A follow-up task is not an approval: nothing is approved or rejected, and the engine has no notion of a lead.

The requirement (issue #1165, from the stakeholder SRS through `awcms-one` #462): reminders, an overdue queue, a daily worklist, escalation, a stop when the person replies, registers or converts, withdraws consent or blocks the sender, frequency caps and quiet hours, with idempotency, race safety and default-deny access.

## Decision

### 1. A new System module `crm_follow_up`, off by default

Admit `crm_follow_up` (`experimental`): its own permission namespace, the deployment switch `CRM_FOLLOW_UP_ENABLED` (default off), Module Management's per-tenant enable, and its own tenant switch (default off). It **depends on** `crm_leads` only through the events and stores **no lead copy**: a task carries the opaque lead id and nothing else about the lead (no name, no contact point, no stage name).

### 2. What it is: staff tasks, not messages to the lead

- **v1 sends nothing to the lead.** Every follow-up is a **manual task for a member of staff** (the issue's "manual task is default"). Outbound messaging to the lead (an automated WhatsApp or e-mail step in a cadence) is **not admitted**: it would need a consent check at schedule **and** at dispatch through each channel's own consent (ADR-0153 L11), per-channel pacing caps and a legal-purpose check, and is a separate ADR (O1).
- **Notifications go to staff only**, through the existing `WorkflowNotificationPort` (e-mail). Three fixed base e-mail categories — `crm.follow_up_assigned`, `crm.follow_up_due`, `crm.follow_up_escalated` — with a variable allow-list of `userName`, `taskTitle`, `dueAt` and `taskReference` only: **no lead name, contact value or note** can reach a template. No facade, no channel choice, no fallback (ADR-0139). The worker's e-mail category allow-list (`sql/302`) is widened by exactly these three categories.
- **Not a second workflow engine.** No graph, no approval, no expression language. `workflow_approval` is not re-implemented and not required; escalation is a task status plus a staff notification.

### 3. Rules are tenant data with immutable revisions

- A **rule** (tenant, code, name, `active`/`archived`) has **revisions**; a revision is **immutable once published** (trigger plus no `UPDATE` grant), and every task records the revision that created it.
- A revision is a closed, declarative record: a **trigger** from a closed list (`lead_created`, `stage_entered`, `lead_assigned`) with optional filters (pipeline id, stage category from ADR-0153's closed list, stage key); a task title (tenant-chosen, bounded, not personal data); a due offset in **working minutes**; an optional escalation offset and escalation recipient; an assignee mode (`lead_owner` or `fixed_user`); which staff notifications to send; a per-lead cap on open tasks; and a **working calendar**: an IANA zone, working weekdays, a daily window and a bounded list of holiday dates. There is no expression, script or callback.
- **Simulation** is a read-only evaluation of a draft revision against a sample trigger (and, optionally, a real lead id to check its stop signals and open-task cap) that returns whether a task would be created, its due and escalation instants and its assignee. It writes nothing.

### 4. Tasks, their transitions and idempotency

- A task is `open`, `escalated`, `completed` or `cancelled`. Allowed moves: `open -> escalated | completed | cancelled`, `escalated -> completed | cancelled`; closed tasks are frozen (database trigger). Completion records an **outcome** from a closed list (`reached`, `no_answer`, `rescheduled`, `not_interested`, `other`) and no free text. Every change appends an immutable **action** row.
- **Event idempotency.** A task is unique on `(tenant, rule, source event id)`: a replayed or redelivered event yields the same single task (on top of the runtime's per-consumer effect ledger).
- **Optimistic concurrency** on every staff transition (`expectedVersion`, `409` on conflict) and an `Idempotency-Key` on every mutation.

### 5. Stop signals win

- A **stop signal** is an append-only fact about a lead: `converted`, `lost`, `merged` (the absorbed lead), `reply_received`, `consent_withdrawn`, `sender_blocked` or `manual`. The first three come from `crm_leads` events; the last four are recorded by authorised staff through the API today, and by the inbound boundary (#1144/#1164) and the channel consent modules through a port once those exist (O2).
- Recording a stop signal cancels every open or escalated task of the lead and every pending notification of those tasks, and **no new task is ever created** for a stopped lead. Task creation and stop recording serialise on a per-(tenant, lead) transaction advisory lock, and a database trigger refuses a task insert for a lead that has a stop signal, so a stop **wins** over a simultaneous trigger regardless of order.
- A stop is permanent in v1: a reverted merge or a reversed conversion does not restart a cadence (O3).

### 6. Time, calendar and the dispatch-time re-check

- All instants are `timestamptz`. Due and escalation instants are computed in the revision's zone over working days and hours, skipping holidays, so the same rule gives the same answer whatever the server's zone, across daylight-saving changes.
- A scheduled job (`bun run crm-follow-up:dispatch`, `awcms_worker`) escalates overdue tasks and hands due notifications to the port. **At dispatch** it re-checks, under the same per-lead lock: the task is still open (or escalated, for an escalation notice), the lead has no stop signal, the recipient is still an **active** user of the tenant (a revoked assignee is never notified), the notification is inside working hours (quiet hours: otherwise deferred to the next working instant) and under the tenant's per-recipient hourly cap (otherwise deferred). A notification already handed to the e-mail outbox before a stop arrived is reported as sent; the stop does not claim to recall it.

### 7. Access, data and retention

- Permissions: `crm_follow_up.rules.read`, `crm_follow_up.rules.configure` (high-risk, audited at warning: create, publish, archive, the tenant switch), `crm_follow_up.tasks.read`, `crm_follow_up.tasks.update` (complete, cancel; audited), `crm_follow_up.stop_signals.create` (high-risk, audited at warning). Each is seeded by migration and enforced by its route. Every table is `FORCE` RLS with composite tenant foreign keys; the runtime holds no `DELETE`.
- Personal data: tasks, actions, stop signals and notifications carry opaque ids, staff ids, closed codes and instants only. The tenant-authored rule name and task title are configuration, not personal data. `subjectData` lists every staff-id column.
- Retention: the module's tables grow with lead events and are listed as bounded-by-design for now; the status-aware retention sweep (settled notifications, closed tasks after a window) is a recorded follow-up together with `crm_leads`' own (ADR-0153 O4).

## Options considered

| Criterion       | **A. Own module of staff tasks on the lead events (chosen)** | B. Model each follow-up as a `workflow_approval` instance | C. Automated outbound cadence to the lead now | D. Extend `crm_leads` with tasks |
| --------------- | ------------------------------------------------------------ | --------------------------------------------------------- | --------------------------------------------- | -------------------------------- |
| Security        | Sends nothing to the lead; staff notices by fixed categories | Approval semantics misapplied; no lead stop concept       | Consent at schedule and dispatch per channel  | Blurs ADR-0153 N5                |
| Privacy         | No lead copy; ids only                                       | Same                                                      | Contact values must be read and sent          | Same as A                        |
| Maintainability | One narrow module, removable alone                           | Bends an approval engine into a task list                 | Large surface (caps, consent, templates)      | Module with two jobs             |
| Compatibility   | Additive, off by default                                     | Changes engine semantics                                  | Needs channel ADRs first                      | Changes an Accepted ADR          |

## Consequences

- **Positive:** reminders, an overdue queue, escalation and stops exist without a second engine, a facade or any message to the person; the same rule gives reproducible due dates; replays and races are safe by construction.
- **Negative:** a cadence that writes to the lead waits for O1; stops from replies and consent withdrawals are manual until #1144/#1164 and a channel consent event exist; a task's assignee may become inactive and stays visible in the queue until reassigned.
- **Neutral:** nothing changes for any deployment until the module is enabled.

## Open questions for the owner

- **O1.** Is an automated outbound step to the lead admitted later, and through which channel ADR (consent re-check at schedule and dispatch, per-channel caps, approved templates)? Recommended: a separate ADR per channel after #1144.
- **O2.** The stop-signal port for #1144/#1164 and the channel consent modules: its shape and which events feed it. Recommended: a `CrmFollowUpStopPort` admitted with the first producer.
- **O3.** Should a reversed conversion or a reverted merge lift a stop? Recommended: no in v1; staff restart work manually.
- **O4.** Retention windows for closed tasks and settled notifications (with ADR-0153 O4).
- **O5.** Should `tasks.read` be narrowed to "my own tasks" through an ownership grant (ADR-0063) for agents who must not see the whole queue? The same question applies to `tasks.update`, which today lets any holder complete or cancel any task of the tenant.
- **O6.** A notice cancelled as `recipient_changed` is not re-scheduled when the lead is handed back to the same person (the `(task, kind, recipient)` key already exists). Is that acceptable, or should a hand-back re-arm the notice?

## Decision note (24 November 2026, K19.6 to K19.8 (#1485))

The owner approved the orchestrator's recommendations on 24 November 2026 (mass sign-off, K19). Dated note only: the Decision above is unchanged, and the answers below are the owner's, not an agent's.

- **O1: v1 sends nothing to a lead (K19.6).** Outbound is admitted later through one ADR per channel, after the inbox (#1164), with consent re-checked at scheduling and at dispatch, a per-channel limit and approved templates.
- **O2: `CrmFollowUpStopPort` is admitted together with its first producer (K19.7),** first the omnichannel reply event, then channel consent revocation.
- **O4: closed tasks and completed notifications are deleted after 12 months (K19.8),** in line with ADR-0153 O4. A lifecycle sweep descriptor replaces the `BOUNDED_BY_DESIGN` entry.
- O3, O5 and O6 are not answered by this note.

## Addendum 2026-12-26: a dated task that staff make (Issue #2337)

A reply stops the cadence, and after it no lead event creates a task again. That is right for the automation, but "call back on Tuesday", agreed in that same conversation, had no place. The owner approved the direction of the issue on 26 December 2026 and answered three questions the same day: the title is free text that is emptied when the task ends, a legal hold wins over that, and the admin form is a small one on the task page. `sql/1023` and `sql/1024` implement it. It amends sections 2, 3, 4, 5 and 7.

- **A task has a source.** `rule` is what this ADR described until now. `staff` is a task a person makes for one lead, with a title and a due time, for themselves or for a colleague (`POST /api/v1/crm-follow-up/leads/{leadId}/tasks`). It has no rule, revision, trigger, source event or escalation, and it records who made it. One database CHECK holds both shapes. The due time is any moment in the future and within 366 days; no calendar applies to it.
- **Which stop reaches which source.** A reply reaches `rule` tasks only: it neither refuses nor cancels a staff task. Every other stop does both, for both sources, a manual one included.

  | Stop                                  | `rule` task           | `staff` task          |
  | ------------------------------------- | --------------------- | --------------------- |
  | `reply_received`                      | refused and cancelled | **no effect**         |
  | `converted`, `lost`, `merged`         | refused and cancelled | refused and cancelled |
  | `consent_withdrawn`, `sender_blocked` | refused and cancelled | refused and cancelled |
  | `manual`                              | refused and cancelled | refused and cancelled |

  `awcms_crm_follow_up_stop_covers(kind, source)` is the one place that says so. The stop predicate (creation, insert guard, dispatch re-check) and the cancellation ask it. The order rule of ADR-0187 is not asked for a staff task, because it compares a stop with the start of a cadence.

- **A closed lead is refused when the task is made.** The lead must be open, in a stage that is not `converted`, `lost` or `disqualified`, and without a recorded `converted`, `lost` or `merged` stop. A stop is permanent (section 5), so a lead that was reopened stays refused. Moving a lead to a `lost` or `disqualified` stage afterwards records a `lost` stop, which cancels the staff tasks that are open.
- **Refusals a program can read.** `409 CRM_FOLLOW_UP_LEAD_STOPPED` with `details.reason` `lead_closed`, `consent_withdrawn` or `stopped`; `409 STAFF_TASK_LIMIT_REACHED` for more than ten live staff tasks of one lead; `422 USER_NOT_FOUND` for an assignee who could not open and close the task (`tasks.read` and `tasks.update`, covering the lead's pipeline), the caller included; `404` for a lead that does not exist or that the caller may not see.
- **Its own permission, `crm_follow_up.tasks.create`.** It is granted to no existing role. Grant it only once `crm-follow-up:dispatch` runs this release. An older dispatcher does not know staff tasks: when the lead has a recorded reply it settles the reminder as "lead stopped" for good, and otherwise it **mails the free-text title**. A tenant created after `sql/1024` gives its owner role the key at once (`platform-bootstrap.ts`), so upgrade first: run the migrations, refresh the jobs snapshot on every host, and only then start the new web application. Do not run `identity-access:permissions:backfill` before that either: it gives the key to the owner role of every tenant.
- **No unattended job may make one.** A RESTRICTIVE policy refuses a `staff` insert by `awcms_worker`, and the route refuses a machine credential (`403 ACCESS_DENIED`).
- **The title is personal data.** Section 7 said a task title is configuration. That holds for a rule; a staff title is free text that will name the person sooner or later. It is in the task and in no event, audit row, log, notice or answer: the notice carries the eight-character task reference where a rule's notice carries the title. A trigger empties it in the statement that completes or cancels the task and stamps `title_erased_at`. The daily `crm-follow-up:retention:purge` empties it for a live task whose lead was anonymized or no longer exists (ADR-0189). A title has no control or format character (Unicode `Cc`, `Cf`, `Cs`, `Zl`, `Zp`), except the joiner inside one emoji: `400` names the position.
- **A legal hold wins (owner decision, 26 December 2026).** While a hold covers the follow-up records (one on every record, or on any of the three lifecycle descriptors of this module), closing or cancelling a task keeps its title in the row, whoever does it. The trigger takes the tenant's shared retention lock before it reads the holds, as every retention sweep does, so placing a hold and closing a task wait for each other. The daily step empties the title once no hold covers it. Nobody sees a kept title in this module: a closed staff task has no title in the API and on the screens, and the API does not say that one was kept, because that would tell every reader of a task about the hold. For the same reason the daily step leaves the version and `updatedAt` of a closed task as they were.
- **Notices.** One when a colleague is the assignee, one when the task is due, with the re-checks of section 6. Working hours do not defer them, since there is no calendar; the hourly cap does.

Stated limits:

- **A title that ended before a hold was placed** is gone; a hold keeps only what is still there.
- **An opt-out that is in force without a stop row** cancels the reminder at dispatch as `lead_stopped`. The task stays open until the consent sweep records the stop or a person closes it. An opt-out ordered before the start of the lead's automatic cadence is never recorded as a stop (ADR-0187), so such a task stays open, without its reminder, until a person or another stop closes it.
- **A soft-deleted lead** can be restored, so a live staff task keeps its title until the lead is anonymized or gone.
- **The export of a person's data** has no row of this module: its tables are declared as not exportable, so neither the tasks a staff member made nor the titles written about a prospect are in it. The module knows the lead only by its id.
- **One person can make many tasks for one colleague**, each with a notice at once. There is no cap per pair of people, because handing out a day's calls is what the feature is for. The hourly cap per recipient (20 unless the tenant changed it) bounds the mail, every creation is audited with its maker, and ten live staff tasks per lead is the limit for one lead. What remains: a colleague's other follow-up notices can be delayed by such a batch.
- **A caller whose key comes only from a scoped grant** cannot assign to themselves when they are not confined to that scope, for the same reason a dispatcher would suppress the notice (`422`).

**Rollback.** In this order, because the previous dispatcher can mail the title of an open staff task:

1. go back to the previous web application, so that nobody can make a new staff task;
2. cancel every open staff task (`POST /api/v1/crm-follow-up/tasks/{id}/cancel`), which also cancels its notices that were not sent;
3. check that none is left in any tenant, as a role that sees every tenant: `SELECT tenant_id, count(*) FROM awcms_crm_follow_up_tasks WHERE source = 'staff' AND status IN ('open', 'escalated') GROUP BY tenant_id` returns no row;
4. only then go back to the previous jobs snapshot on every host.

The migrations stay. The previous release fails to render the worklist when a search term is set and the list has a task without a title, and it shows a title that a legal hold kept. Its jobs do not empty such a title either; it goes with the task, at the earliest 365 days after the task was closed.

Rejected: a new pseudo-rule per tenant that owns staff tasks (every reader of rules would have to know it, and a revision has working minutes and no date); a separate table (a second worklist, a second dispatcher and a second purge); a closed list of purposes instead of a title (smaller and without personal data; the owner chose free text).
