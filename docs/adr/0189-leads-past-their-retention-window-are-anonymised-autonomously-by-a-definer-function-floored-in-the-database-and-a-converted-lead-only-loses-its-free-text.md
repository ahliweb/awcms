🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](0189-leads-past-their-retention-window-are-anonymised-autonomously-by-a-definer-function-floored-in-the-database-and-a-converted-lead-only-loses-its-free-text.id.md)

# ADR-0189 — Leads past their retention window are anonymised AUTONOMOUSLY by a definer function floored in the database, and a converted lead only loses its free text

- **Status:** Accepted (2026-12-08)
- **Date:** 2026-12-08
- **Decision maker:** the owner. The retention windows (open question O4 of ADR-0153) were decided on 2026-12-06 (choice dialogue, "accept all recommendations of the crm_leads policy") and made exact on 2026-12-08 05:25 WIB: an unconverted lead with no stage change for **12 months** and a `lost` or `disqualified` lead **6 months** after it closed are anonymised by the sweep (notes, evidence references and extension values included); a converted lead keeps the facts of the funnel and **loses its free text 90 days after it converted**; a tenant may shorten a window and may NOT lengthen the platform's. Recorded on Issue #1682 and #1830.
- **Builds on:** [ADR-0153](0153-reusable-lead-prospect-pipeline-is-a-pre-customer-context-that-never-owns-the-customer.md) (section 7 and O4), [ADR-0188](0188-profiles-and-identifiers-no-account-owns-are-anonymised-autonomously-90-days-after-a-soft-delete-by-a-definer-function-floored-in-the-database.md) (the pattern reused: a definer function owned by a NOLOGIN role, RESTRICTIVE policies on age and on the values it may write, a referrer registry, a legal hold that pauses the class, a crontab line that waits for a first-run review), [ADR-0184](0184-the-ninety-day-account-anonymization-sweep-proposes-and-a-human-checker-decides.md), [ADR-0094](0094-a-data-subject-is-answered-per-tenant.md) and the data subject's own erasure (`anonymizeLead`), whose effect this sweep reproduces exactly.
- **Amended:** 2026-12-26 (Issue #2338): the name and the contact points of a converted lead may go after a period the tenant sets. See the amendment at the end; it replaces the last sentence of Context 4, the converted part of Decisions 4 and 5, and open decision 1.
- **Amended:** 2026-12-27 by [ADR-0201](0201-the-project-reads-the-applicable-law-itself-and-payroll-records-are-kept-until-ten-years-after-the-employment-ends.md), see the amendment at the end.
- **Related:** Issue [#1682](https://github.com/ahliweb/awcms/issues/1682), [#1830](https://github.com/ahliweb/awcms/issues/1830), [#1843](https://github.com/ahliweb/awcms/issues/1843).

## Context

`crm_leads` holds a prospect before any contract: a name, contact points (as ciphertext, keyed hash and mask), staff notes, free-text reasons and notes, typed values and evidence references. ADR-0153 asked for a retention window and left it open (O4); the tables answered the data-lifecycle question with `BOUNDED_BY_DESIGN` and "the follow-up is the sweep", because an age-based `generic` purge would delete CONVERTED leads, whose conversion record is evidence, and cannot respect the append-only children (`transitions`, `conversions`, `milestones`, `source_touches` are immutable except for the one change an erasure makes).

Four facts shape the build:

1. **The data subject's erasure already exists** (`anonymizeLead`, `POST /leads/{id}/anonymize`): it erases the name, every contact point, the contact reference of every link (revoking it), every reason and note, the text of every staff note, every extension value and every milestone evidence reference, and keeps the lead row, its stage, source touches, transition and conversion facts and milestones, so a reported funnel does not change. The sweep must produce the SAME end state, not a second, different one.
2. **There is no checker.** The owner chose an autonomous sweep (as for #1843), so what bounds it must be the database and not a function body somebody can later edit.
3. **The clock must be one the restricted role cannot write** (retention floor lesson): a floor that rests on a column the role can set is not a floor.
4. **The converted class is not the same act.** A converted lead is a customer relationship's origin. Only its free text goes, 90 days after it converted; the lead itself is never anonymised or deleted.

## Decision

1. **The clock is the lead's own `stage_entered_at`.** It is written by the lifecycle code when the lead changes stage (creation, move, conversion, a reversal that moves back, stage migration) and defaults to the creation time; the sweep role holds NO UPDATE grant on it. A touch that does not change the stage (a note, an assignment, an edit) does not reset it, which is the owner's wording ("tanpa perubahan tahap"). `lost` / `disqualified`: the stage change into that category IS the closing. `converted`: a lead's category is `converted` if and only if it has a live conversion (the `sql/344` consistency trigger), and the move into a converted stage is the conversion, so the same column is the conversion clock. The conversion record's own `recorded_at` was NOT used because a policy over `awcms_crm_lead_conversions` that reads `awcms_crm_leads` while the lead's policy reads the conversions would recurse. The clock is moved forward only by a later stage change, which delays (fail-closed) and never hastens a sweep. **Reported:** `stage_entered_at` is reliable for these purposes but is an ordinary column of the application role; no trigger forbids the application from moving it backward. That does not affect the floor (the role under restriction cannot write it) and is listed as an open decision.
2. **"Due" is one SQL function** (`awcms_crm_lead_retention_due`, `sql/981`), read by the job, its dry run and the sweep itself. Unconverted (`new`, `working`, `qualified`): `stage_entered_at` at least 12 months old. `lost`, `disqualified`: at least 6 months. Both only for a lead with `status = 'open'` (an anonymised lead is not counted again; a `merged` lead is outside the sweep, see Open decisions). Converted: at least 90 days AND some free text still left (a transition reason, a conversion note, a live staff note, a merge note), so a lead already cleaned never starves one that is not and a note written afterwards is caught by the next pass.
3. **A tenant may shorten a window, never lengthen it.** Three columns on `awcms_crm_leads_settings` (`sql/980`) default to the platform limits and are CHECKed to `1..12` months, `1..6` months and `7..90` days; the due function and the floors both read them through `LEAST(COALESCE(setting, platform), platform)`, so a dropped CHECK still cannot lengthen a window. The platform limits are not configurable. (The settings API and screen do not yet expose the columns, see Open decisions.)
4. **What the sweep erases (anonymisation of an unconverted, `lost` or `disqualified` lead)** is exactly what `anonymizeLead` erases: the display name, every contact point, the link contact reference (the link is revoked with `lead_anonymized`, no person stamped), transition reasons, conversion notes, merge notes of either side, staff-note text (tombstone kept), extension values and milestone evidence references; the lead becomes `status = 'anonymized'` and its merge pointer is cleared. **A converted lead** loses only transition reasons, conversion notes, merge notes and staff-note text (tombstone `retention_sweep`); its row, display name, contact points, typed values, milestone evidence and every funnel fact stay. Source touches and owner assignments are kept in both cases (non-personal / staff stamps).
5. **Privilege: the floor is in the database.** The functions are SECURITY DEFINER, owned by the NOLOGIN, memberless role `awcms_crm_lead_retainer`. Every privilege is column-scoped; UPDATE covers only the columns an erasure overwrites, never `stage_entered_at`, the stage, `deleted_at`, a setting or a legal hold, never DELETE. Eighteen RESTRICTIVE policies bound it: the SELECT floor of `awcms_crm_leads` lets it see only a lead past its (capped) window; every child floor is "my lead is visible to this role" (no policy of the leads table reads a child table, so none recurses); every UPDATE floor adds the legal hold; every UPDATE WITH CHECK pins the VALUES (NULL, `now()` stamps, the erasure reason and which lead class it belongs to), and the leads WITH CHECK refuses to write a converted lead at all. `awcms_worker` gets EXECUTE on the sweep functions and no WRITE privilege on any lead table; its only reads of them are the central, read-only column grants of ADR-0187 O2 (`WORKER_COLUMN_GRANTS`: a lead's id, tenant, status and soft-delete stamp, and five columns of the contact-link evidence), which `security:readiness` derives from that source and holds it to exactly. Both functions refuse a tenant other than the transaction's, each with its own guard.
6. **Locking and re-validation.** The sweep locks the candidate lead rows (`FOR UPDATE`, through the UPDATE floor) and uses only the rows that come back, so a lead that moved stage, was anonymised by a person, or came under a hold since the list was read is not erased. The deferred conversion-consistency triggers run inside the function, as the owner role, instead of at commit as the worker (which holds no table privilege).
7. **Legal hold pauses all of it.** An active hold with no descriptor key, or on a `crm_leads.*` descriptor, makes the due list empty for the tenant and refuses every UPDATE floor (fail closed, per descriptor and not per person, as ADR-0184).
8. **Bounded, without starvation.** Each pass reads at most `p_limit` (clamped to 1000) leads of each kind, oldest first, and filters in SQL only leads that will be processed; a backlog above the limit drains over passes. The job loops passes per tenant to a ceiling and reports `partial` if it hits it; a failure in one tenant never stops the others. It visits EVERY active tenant, with the `crm_leads` switch on or off: erasure owed does not depend on a feature flag.
9. **Audit.** One audit row per tenant per pass (`crm_leads.lead.retention_swept`, warning) with COUNTS only; never a lead id, name, contact or note.
10. **A registry of referrers** (`src/modules/crm-leads/domain/lead-retention-referrers.ts`) says, for every table with a foreign key to `awcms_crm_leads`, whether the sweep erases it, erases its text or keeps it and why; `security:readiness` derives the foreign keys from the catalogue and fails on one that is not registered, so a table added later cannot be left behind by a sweep that then reads "anonymised".
11. **`security:readiness`** pins both functions exactly (body, owner, executors), the eighteen RESTRICTIVE policies to their exact canonical expressions, the owner role to its reviewed column privileges, and probes the behaviour in a rolled-back transaction (the windows, a converted lead, a legal hold, the floors AS the owner role, the worker's lack of table privilege), with a positive control.
12. **The first run waits for the operator.** The job ships REGISTERED BUT NOT ACTIVE (`backlog: "review-before-first-run"`): its crontab line is commented out with the reason, as for #1843 (owner decision of 2026-12-08). Every lead already older than its window is due on the first pass and is anonymised at once and irreversibly, so the operator reviews `--dry-run` per production tenant first.

13. **A merged lead is swept like any other, on its OWN clock** (audit of PR #1874, MEDIUM-1; the orchestrator's decision, in line with the owner's rule that neither a tenant nor a process may lengthen retention). Merging a stale lead into a fresh one must not keep the stale lead's personal data alive, and the sweep must not silently leave a PII-bearing duplicate. A `merged` lead is due when its own `stage_entered_at` is past the window of its class (unconverted 12 months, `lost`/`disqualified` 6 months) AND its merge can no longer be undone. The undo window is at most 720 hours (CHECK) and the merge writes the lead's `updated_at`, so `updated_at` at least 30 days old proves the window closed (a later write only delays); the lead policy cannot read the merge table (the merge policies read the lead table, which would recurse). The floors say the same (`status IN ('open','merged')` with that condition), and the audit row and the job report `mergedAnonymized` (a subset of `leadsAnonymized`).
14. **The sweep visits every tenant, whatever its status** (audit of PR #1874, MEDIUM-2): a suspended tenant still holds its prospects' personal data, so the job and its dry run use a tenant list with no status filter instead of the shared `active` list.
15. **Smaller hardening of the same audit.** The person-less revocation of a contact link is allowed only for a row whose contact reference is already erased (CHECK), and the floor requires `revoked_at = now()` for it; the sweep writes `updated_by = NULL` (no staff stamp on a row an automated process wrote; the floors require it); the lower bound of each window holds in both layers (`GREATEST(.., 1 month / 1 month / 7 days)`, so a dropped CHECK cannot make everything due); the sweep raises `40001` and rolls the pass back if a legal hold appears while it runs, rather than commit half an erasure; the dry run reports the tenants a hold is pausing (`tenantsHeld`) so a 0 is not read as "nothing due"; the count function of `sql/982` is pinned exactly; and `security:readiness` flags any PERMISSIVE policy reaching the role that is not the table's own tenant isolation. The pins and the probe are a check of their own (`checkCrmLeadRetentionSweep`), not part of `checkWorkerSetupRoleGrants`, whose tests call it repeatedly.

## Alternatives considered

- **A `generic` age-based purge descriptor.** Rejected (as in ADR-0153's follow-up): it deletes converted leads and cannot respect the append-only children.
- **The clock from the transitions history (`max(recorded_at)`) or the conversion's `recorded_at`.** More "evidence-like", but each makes the leads policy read a table whose own policy reads the leads table, which PostgreSQL rejects as infinite recursion; `stage_entered_at` is written in the same statement as each of those rows.
- **Proposing, with a human checker (ADR-0184).** Decided against by the owner for this class.
- **Anonymising a converted lead after a longer window.** Not decided; a converted lead is the customer relationship's origin and keeps its identity until the customer authority or the data subject says otherwise.

## Consequences

- A lead nobody moved for a year (or six months after closing) loses its personal data with no human step. A person can still anonymise a lead earlier through the erasure endpoint, and a restore of a backup revives what the sweep erased (the descriptor says to re-run the sweep before serving).
- Leads already older than their window are anonymised on the first pass after the operator enables it; the dry run shows the count first.
- `awcms_contact_link_evidence` may now carry a revocation with no `revoked_by` for the code `lead_anonymized`; `awcms_crm_lead_notes.erase_reason` gains `retention_sweep`.

## Open decisions

1. **DECIDED on 2026-12-26, see the amendment below.** Converted leads: contact points and display name stay. The owner said "teks bebasnya" (free text) for the converted class; the sweep erases exactly that. Whether a converted lead's contact points and name should also go after a longer window is not decided.
2. **Merged leads: DECIDED by the orchestrator (audit of PR #1874, MEDIUM-1), see Decision 13.** They are swept on their own clock once the undo window is closed, because leaving them out would let a merge of a stale lead into a fresh one extend its retention.
3. **The tenant's windows are not yet exposed.** The columns, their CHECKs and the sweep's reading of them are built and tested; `PATCH /api/v1/crm-leads/settings` and the settings screen do not carry them yet (an OpenAPI and screen change of its own).
4. **`stage_entered_at` is application-writable.** A trigger that makes it move only forward with a stage change would harden the clock further; it would also change how tests back-date fixtures. Not done here.

## Amendment 2026-12-26 — the name and the contact points of a converted lead go after a period the tenant sets (Issue #2338)

- **Decision maker:** the owner, in the choice dialogue of 2026-12-26, for the starting point, for what is erased, for the 30 days of grace and for the refusal of a new name.

### What is decided

1. **A tenant may set a period, and it is off by default.** `retention_converted_identity_months` (`sql/1008`), 1 to 120 or empty. Empty means what this ADR said before: a converted lead keeps its name and contact points.
2. **It counts from the REPORTED end of the customer relationship.** The module that owns the relationship reports it through the port (`recordRelationshipEnd`, `crm_lead` 1.5.0), and can report it active again. Without a report nothing is erased. The conversion date is not a substitute: it would erase the name of a customer who is still active.
3. **Only the display name and the contact points go.** The conversation links and the profile link, the customer and consent references, typed values, milestone evidence and source touches stay, and so does a copy in another module. The lead stays `open` and counts in the funnel as before. It is therefore not anonymous, and `identity_erased_at` says that its name and contact points were erased, for as long as the relationship is reported as ended.
4. **Thirty days to correct a mistake.** This is the first clock of the sweep that a caller supplies, and it may lie in the past. A lead is due only when the report and the setting have both stood for 30 days. Triggers write both stamps; shortening the period starts its 30 days again, lengthening it does not.
5. **The floor stays in the database.** The owner role still cannot write the reported end, the stamps or the setting. Two WITH CHECK expressions gain one branch each: the empty name of a converted lead whose period is over, and its contact points. The SELECT and USING floors are unchanged, so a lead is also not due before its 90-day text window has passed. The setting is compared as it is, without a default, so an empty one can never read as one month.
6. **After the period a new name or contact point is refused** (`409 RELATIONSHIP_ENDED`), because the next pass would erase it. Revoking a contact point is allowed.
7. **Setting it is guarded like other irreversible settings:** `crm_leads.pipelines.configure`, tenant-wide, and an enrolled MFA factor to switch it on or shorten it.
8. **A legal hold pauses it** like the rest of the sweep.
9. **"Active again" is stored with the module off.** The sweep runs whatever the switches say, so a refused correction would let it erase the name of an active customer. This one report can only stop an erasure. It is an exception to ADR-0153 section 1, decided by the owner; an END is still refused with the module off.

### Consequences

- **Positive:** a controller can keep a limit it has promised, and the funnel does not change.
- **Negative:** the setting does nothing until a product module reports ends. No module in this repository does, and a conversion recorded by hand has no module that could.
- **Negative:** an erased name does not come back when the period is emptied or the relationship is reported active again. A restore from a backup brings back the names, and also loses the reports made since: the owner of the relationship reports again. Until that is done a legal hold must cover the leads, or the next daily pass acts on an end that was corrected after the backup.
- **Negative:** the port writes the lead as the request role. A job or an event consumer that runs as `awcms_worker` cannot call it.
- A lead absorbed by a merge keeps its own clock (Decision 13) and does not follow the relationship of the lead that absorbed it.
- **Rollback:** empty the setting. That stops further erasure and restores nothing.

### Rejected alternatives

- **Fall back to the conversion date when nothing was reported.** Decided against by the owner.
- **Erase everything the anonymisation erases.** Decided against by the owner: only the name and the contact points.
- **Accept a new name and let the sweep erase it again.** The person who typed it would see it vanish without a word.

### Still open

- The profile link of such a lead keeps the linked profile out of the 90-day retention of ADR-0188 for as long as the lead exists.

## Addendum 2026-12-26: the titles of staff follow-up tasks (Issue #2337)

`crm_follow_up` now holds one piece of free text about a lead: the title of a task that staff made (ADR-0159, addendum of the same day). The sweep does not touch it and stays inside `crm_leads`. The title is removed on the side of its owner:

- it is emptied in the statement that completes or cancels the task, so nothing is left of it when a converted lead's task is closed. While a legal hold covers the follow-up records it stays in the row, and the daily step empties it once the hold has ended;
- a daily step of `crm-follow-up:retention:purge` asks `CrmLeadPort.listErasedLeadIds` (`crm_lead` 1.4.0) which leads of its live staff tasks are anonymized or no longer exist, and empties those titles. An anonymization publishes no event, whoever did it, so such a title can outlive it until the next daily run. A legal hold on the follow-up records pauses the step.

A lead that is converted, and so never anonymized, keeps the title of a live staff task until somebody closes the task. The conversion itself records a stop that cancels it.

## Amendment 2026-12-27 — the duty to tell the person is confirmed (ADR-0201)

- **Decision maker:** the owner, in the choice dialogue of 2026-12-27 (ADR-0201).
- This is the project's own reading of the law, not legal advice: [`legal-basis-and-retention.md`](../awcms/legal-basis-and-retention.md).

- UU PDP Pasal 45 already asks the controller to tell the person about an erasure. From 16 January 2027, PP 33/2026 Pasal 87(3) and (5) ask for two notices when data is erased at the end of a retention period. The one **before** is sent no later than 72 hours before the erasure (earlier is fine). The one **after** is sent no later than 72 hours after it.
- Pasal 87(2) lists what a notice contains at least: (a) the person, (b) information about the erasure, (c) the kind of data, (d) the reason, (e) the effective date, and (f) the contact of the controller.
- **#2378 uses a window of 7 days** (the owner, 27 December 2026, about 11:20 WIB; it replaces 96 hours): the base answers which leads are due for erasure within 7 days. Not built.
- **Who sends:** the base answers "due soon" (#2378) and "erased" (`listErasedLeadIds`, already in the port). The application module that sends must send **both** notices.
- The text of a converted lead is not in the notice. That text can hold personal data, so leaving it out is a small known risk.
- The retention periods of this ADR do not change.
