🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](0142-subject-data-reaches-a-table-through-its-parent-row.id.md)

# ADR-0142 — A subject-data descriptor may reach the person through ONE parent row

- **Status:** Accepted
- **Date:** 2026-10-15
- **Decision maker:** @ahliweb
- **Amended:** 2026-12-27 by [ADR-0201](0201-the-project-reads-the-applicable-law-itself-and-payroll-records-are-kept-until-ten-years-after-the-employment-ends.md), see the amendment at the end; by Issue #2402 and by Issue #2407, see the last two amendments.
- **Related:** Issue #985 (this ADR and its implementation; follow-up of #945 and #946); [ADR-0094](0094-a-data-subject-is-answered-per-tenant.md) (the subject-data model this extends); [ADR-0108](0108-what-an-export-withholds-and-what-an-erasure-destroys-are-different-questions.md) (the erasure semantics this must not weaken); [ADR-0132](0132-hr-payroll-module-family-admission.md) §13.2 (the employer's retention obligations over HR rows)

## Context

A `SubjectDataDescriptor` names the **columns of the table itself** that hold the person's id (`tenant_user`, `identity`, `profile`). Two `hr_workforce` tables do not have any:

- `awcms_hr_employment_terms` (#945) and `awcms_hr_shift_assignments` (#946) carry `employment_id`, and only the employment names the person (`awcms_hr_employments.profile_id` / `tenant_user_id`).

So both descriptors could only name their **actor stamps** (`created_by`, `published_by`, `cancelled_by`) and had to answer `exportable: false`. A subject-access export therefore omitted the employee's own terms history, scheduled shifts and time off. That is the failure ADR-0094 exists to prevent: a report that is complete in shape and silent about a table that holds the person's data.

## Decision

### 1. A descriptor may name ONE parent hop

`SubjectDataDescriptor.subjectVia?: SubjectDataJoin` (`MODULE_CONTRACT_VERSION` **4.6.0**, MINOR: purely additive, and omitting it means what every descriptor already meant):

```ts
subjectVia: {
  column: "employment_id",                       // FK column on THIS table
  parentKey: "hr_workforce.employments",         // another descriptor's key
  parentColumns: ["profile_id", "tenant_user_id"] // which of the PARENT's subject columns say "about the person"
}
```

The planner resolves it to `column IN (SELECT id FROM <parent> WHERE tenant_id = $1 AND (<parent column> = <subject id> OR ...))`. The tenant predicate is written inside the subquery as well as outside (the repo's rule: never lean on RLS alone). Soft-deleted parents are not filtered out: a terminated employment is still the person's history.

It is **one hop** and not a graph: a second hop would be a join planner on the privacy path, and no table in this schema needs it. The gate refuses a parent that itself uses `subjectVia`.

### 2. `parentColumns` is explicit, and the child's own `subjectColumns` must be empty

The parent's subject columns mix identity columns (`profile_id`) with actor stamps (`created_by`). Following all of them, or OR-ing the child's own `created_by` with the join, would put **other people's rows into the export of whoever recorded them**: an HR administrator's request would return the full terms history and rosters of every employee they entered. That is a disclosure bug in the direction that matters most for this feature. So:

- the descriptor names exactly which parent columns mean "this row is about the person";
- `subjectVia` and `subjectColumns` are **mutually exclusive** (gate-enforced). The child's stamps stay described in its `rationale`, and are answered like any other stamp: they resolve to nobody once `awcms_identities` is anonymised.

### 3. Erasure does NOT follow the join

A `subjectVia` descriptor must answer `retain_under_obligation` (gate-enforced), the planner's `erasureTargets` excludes it, and the executor throws if it is ever handed one.

| Option                                                              | Verdict                                                                                                                                                                                                                                                                                            |
| ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **A. Export follows the join; erasure does not (chosen)**           | Disclosure is read-only and the join cannot lose data. Both HR tables are append-only or immutable by trigger and retained under the employer's labour and pay obligations (ADR-0132 §13.2); the anonymised profile already makes the history resolve to nobody.                                   |
| B. Erasure also follows the join (anonymise or delete via the join) | Rejected for now. It is a different and more dangerous operation: an `UPDATE`/`DELETE` selected through another table. Neither HR table has a column to anonymise (no free text), the rows are evidence, and a mistake destroys payroll-relevant history. A table that needs it earns its own ADR. |
| C. Leave both tables non-exportable                                 | Rejected: the employee's own data is the subject of the request, and the gap would block `hr_workforce` leaving `experimental`.                                                                                                                                                                    |

### 4. The gate proves the join is real

`subject-data:registry:check` refuses: a join column the table lacks; one that is not a foreign key to the parent's table (a join over an unrelated uuid reads zero rows or the wrong ones and still "succeeds"); an unknown or global or unreachable or itself-joined parent; `parentColumns` that are empty or that the parent did not declare as subject columns; `subjectVia` together with `subjectColumns`; any erasure other than `retain_under_obligation`.

## Consequences

- **Positive:** the two tables are `exportable: true`; an employee's export carries their own terms history and shifts and nothing of anyone else's (integration test over a real database, RLS in force: own rows, colleague excluded, recorder excluded, other tenant excluded, erasure leaves the rows).
- **Negative:** the model gains a second matching shape for the planner, the executor and the gate to keep consistent, and a table with a `subjectVia` cannot take part in an erasure. Both costs are deliberate and bounded to one hop.
- **Neutral:** `MODULE_CONTRACT_VERSION` 4.5.0 -> 4.6.0 and the family manifest follow it. No migration. The `hr_workforce` attendance tables (`awcms_hr_attendance_events`, `awcms_hr_attendance_corrections`) have the same shape and stay `exportable: false`: a correction carries a sensitive free-text reason, and exposing it is its own decision, now one descriptor edit away.
- **Not changed:** the direct-column behaviour of every existing descriptor, including `awcms_hr_employments`, whose own actor stamps (`created_by` ...) still match the HR user who created an employment. That is existing behaviour of direct stamps in this registry and is recorded as an open question, not altered here.

## Alternatives considered

- **A generic join language (several hops, arbitrary predicates)** - rejected (§1): a query planner on the privacy path.
- **Put `employment_id` into a new `references` member** (`"employment"`) - rejected: it would bake one module's table into the shared contract and the registry's `REFERENCE_TARGET_TABLE`.
- **Copy `profile_id` onto the child tables** - rejected: a migration that denormalises a person link onto append-only evidence, kept consistent by a trigger, to avoid a one-hop subquery.

## Addendum (Issue #1018, 2026-10-15): attendance, commission earnings and actor stamps

Three questions §Consequences left open. Decided as follows; the first two are built, the legal part of the second and the third are flagged for the maintainer.

1. **Attendance events and corrections are exported through the employment.** Both descriptors use `subjectVia` (`employment_id` -> `hr_workforce.employments`, `profile_id` / `tenant_user_id` / `last_tenant_user_id`), drop their actor stamps (`recorded_by`, `requested_by`, `decided_by`) and stay `retain_under_obligation`. **The correction's free-text `reason` is a `redactedColumns` entry**, so the report names it as withheld: it is typed by the requester (not necessarily the employee), may describe a third party's health or family circumstances, and is sensitive everywhere else in the module. The employee still reads it through the ownership-granted GET. Releasing it through the export is deleting one entry.
2. **Commission accruals are exported through the employment, behind the payroll boundary.** `hr_commission.accruals` uses `subjectVia`; `hr_commission.transitions` stays `exportable: false` (it would need a second hop, and the accrual already carries the status, the timestamps and the void reason code). The export route requires the caller to ALSO pass `hr_commission.accruals.read` for any exportable payroll-boundary table (a table with no registered guard is withheld: default deny), names what it held back in the response's `withheld`, and records each read through `recordSensitiveRead` (ids and a count). A replay of a stored export re-checks the permission and records again. The boundary itself is unchanged: `subjectData` stays one of the two registries that MUST name payroll tables (`payroll-data-boundary.ts`).
3. **Actor stamps are no longer subject columns on `awcms_hr_employments`.** The header is about the employee; `created_by` / `updated_by` / `deleted_by` / `restored_by` name the HR user, and matching them put every header an HR user entered into that user's own export. The three identity columns remain. Erasure is unaffected (`retain_under_obligation`). The rule for the registry going forward: a stamp is a subject column only when the row is not primarily about someone else.

**Follow-up fixes from the security audit (same issue).**

- **`parentColumns` is `["profile_id"]` on every `subjectVia` descriptor** (terms, shifts, attendance events and corrections, accruals). Since `sql/228` the profile finds every employment that is truly the subject's; the two login columns only add rows when the login's profile differs, which is exactly a mislinked login (the replaced one is kept in `last_tenant_user_id`). Left as-is, a corrected mislink put a colleague's earnings and attendance into the login's export. `awcms_hr_employments` itself still matches the login columns, so the mislinked login still sees that one HEADER (employee number, dates): the registry has no conditional match, recorded as a follow-up.
- **The idempotency store keeps no payroll rows.** `awcms_idempotency_keys.response_body` lives 30 days outside the payroll boundary, so the stored export keeps payroll tables as ids plus a marker. A replay re-checks the permission, re-reads the rows by id and records the sensitive read again; a table withheld on replay is not also listed in `truncatedTables`.
- **A table is payroll-boundary by name OR by owner module** (`isPayrollBoundaryTable`), so a renamed table and non-pay tables of `hr_commission`/`hr_payroll` are caught and, with no registered guard, withheld.
- **`beneficiary_tenant_user_id`** (the `sql/236` segregation-of-duties snapshot) is a redacted column of the accrual export. The `sql/236` comment "not exposed by any API" is only true because of that; the applied migration is not edited.

**Open questions for the maintainer / counsel** (not decided here): (a) whether a person's commission earnings may be handed to the person through an operator-run export at all (this change makes it possible only for a caller who also holds `accruals.read`; the alternative is to keep the table `exportable: false`); (b) whether the correction `reason` may be released to the employee in the export.

## Amendment 2026-12-27 — both open questions are answered (ADR-0201)

- **Decision maker:** the owner, in the choice dialogue of 2026-12-27 (ADR-0201).
- This is the project's own reading of the law, not legal advice: [`legal-basis-and-retention.md`](../awcms/legal-basis-and-retention.md).

- **(a) Yes.** A person has a right to their own commission data (UU PDP Pasal 7), so the table stays exportable. If the caller does not hold `accruals.read`, a holder must finish the request within 72 hours (Pasal 32).
- **(b) Yes, after a check.** The `reason` of a correction is data about the person. It is released after somebody has checked that it reveals nobody else. Decided, not built (#2407).
- The rows of a legal retention duty stay after an erasure request, and the person is told why (Pasal 16(2)(g)).

## Amendment 2026-12-27 (second) — a module's own eraser may delete rows found through the parent (#2402)

- **Decision maker:** the owner, in the choice dialogue of 2026-12-27, recorded on Issue #2402.

§3 rejected erasure through the join until a table needs it and a decision is made for it. The first table is `awcms_hr_attendance_location_evidence`: no law was found that obliges anybody to keep a location verdict, so a granted erasure request deletes it (ADR-0138, amendments of 2026-12-27).

- A descriptor with `subjectVia` may now answer `erasure: "hard_delete"`, and only together with an `eraser` of its own module (`MODULE_CONTRACT_VERSION` **4.31.0**). The eraser is the whole deletion.
- **The generic engine still does not follow a join.** It writes nothing to such a table and reports the count that the eraser returns. A planted descriptor without an eraser is not a target, and the executor throws if it is handed one.
- `subject-data:registry:check` refuses every other combination: `anonymize`, `severed_with_subject_row` or `status_transition_then_purge` with `subjectVia`; `hard_delete` without an eraser; and an eraser beside `retain_under_obligation`. It also asks for the key in `JOINED_ERASURE_KEYS`, a list with one entry today, so a second table needs a decision of its own. It does not demand DELETE for the application role here, because the rows are deleted by a function of the module that holds the right.
- **Every other table that is reached through a parent keeps its answer.** Terms, shifts, clock-ins, corrections, acknowledgments and commission accruals are retained.

## Amendment 2026-12-29 — a reviewer releases a correction reason, row by row (#2407)

This builds answer (b) of the amendment of 2026-12-27. The owner decided that the reason is released after a check; the points below that go beyond that decision are choices of the implementation, open to the owner to change.

- **Where the declaration is stored:** on the correction itself, `reason_released_by` and `reason_released_at` (`sql/1270`). Both empty is the default. The reason is immutable, so a declaration keeps speaking about the text that was read. The audit log keeps every declaration and every withdrawal, with ids only.
- **Who may make it (owner decision of 30 December 2026):** a person whose roles grant `hr_workforce.corrections.release`, a high-risk permission of its own (`sql/1271`), together with `hr_workforce.corrections.read`, through `POST .../attendance-corrections/{id}/release-reason`. Reading reasons, or `data_lifecycle.subject_request.export`, is not enough. Not a machine credential, not a support session, and not the employee the correction is about (the database repeats that last refusal). `sql/1271` gives the permission to no existing role: the owner role of a new tenant gets it with every other tenant permission, an existing tenant through `bun run identity-access:permissions:backfill`. Each of the two steps is also recorded as a sensitive read of the correction under the read permission.
- **The author of the reason may release it (owner decision of 30 December 2026):** no second pair of eyes is asked for; only the employee the correction is about is refused.
- **It can be taken back:** `.../withhold-reason` empties both columns. It needs the same two permissions, except for the employee the correction is about, who needs only `corrections.read`, because it only closes. A later export, and a replay of an earlier one, withholds the reason again. What was already handed out cannot be recalled.
- **What the export says:** `SubjectDataDescriptor.releasableColumns` (`MODULE_CONTRACT_VERSION` **4.36.0**) keeps the column redacted and reads it only from a released row. The report counts the rows that still hold it back (`withheldValues`). `subject-data:registry:check` refuses a releasable column that is not listed in `RELEASABLE_COLUMN_KEYS`.
- **The status guard of `sql/198`** now fires for updates of the columns it was written for, so that it does not refuse a declaration on a decided correction. A column added to the table later has to join that list; a test compares it with the catalogue.
- **Not built:** a screen for the reviewer, any automatic check of the text, and editing or masking part of it.
