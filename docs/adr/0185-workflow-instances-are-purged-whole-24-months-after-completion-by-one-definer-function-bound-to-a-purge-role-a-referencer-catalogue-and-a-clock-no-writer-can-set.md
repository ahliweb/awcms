🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](0185-workflow-instances-are-purged-whole-24-months-after-completion-by-one-definer-function-bound-to-a-purge-role-a-referencer-catalogue-and-a-clock-no-writer-can-set.id.md)

# ADR-0185 — Workflow instances are purged whole, 24 months after completion, by one definer function bound to a purge role, a referencer catalogue and a clock no writer can set

- **Status:** Accepted; amended on 1 January 2027 (the default period is 1,825 days, see Amendments)
- **Date:** 2026-12-07
- **Decision maker:** ahliweb (owner). The **retention period** is already decided: the owner's class table of 2026-12-06 (Issue #1397, comment recorded there) says "Workflow `awcms_workflow_*`: 24 months after the instance completes". What this ADR decides is **how** a purge is allowed to exist at all: it loosens an append-only invariant (#999) and touches evidence that other modules rely on. The owner **accepted this ADR on 2026-12-07 with the recommendation on each of the seven questions** (Owner decisions section; recorded on Issue #1818). No code and no migration in this change.
- **Related:** Issue [#1818](https://github.com/ahliweb/awcms/issues/1818) (this decision, split from #1693 on 2026-12-07), Issue #1693 (`[#1397/8]` retention review of the workflow tables), Issue #1397 (retention programme), Issue #999 and `sql/252` (append-only decision log, final instances), `sql/301` (engine binding, delete guards), [ADR-0094](0094-a-data-subject-is-answered-per-tenant.md) (subject rights per tenant), [ADR-0132](0132-hr-payroll-module-family-admission.md) (HR attendance corrections approved through `workflow_approval`), [ADR-0134](0134-descriptor-declared-domain-event-consumers.md), [ADR-0175](0175-payroll-boundary-moves-to-allow-lists-pinned-definer-functions-atomic-bodies-and-table-fingerprints.md) (pinned definer functions, the pattern reused here), and the delegated-purge precedents `sql/550`, `sql/610`, and the two open slices of the same programme, the retention migrations of PR #1835 (temporary credentials) and PR #1840 (media registry).

## Context

The owner's retention table covers every `awcms_workflow_*` row. Today **nothing can delete any of them**, by design, and the descriptor of the module records no age policy. Verified in `origin/main` at `fb457d92`:

**What the database refuses, per table**

| Table                                                                          | Who is refused DELETE                                                                                                                                                          | Source                                      |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------- |
| `awcms_workflow_decisions`                                                     | **every role**: the trigger body is an unconditional `RAISE` for UPDATE and DELETE; `awcms_app` also lost UPDATE, DELETE and TRUNCATE                                          | `sql/252`                                   |
| `awcms_workflow_instances`                                                     | **every role**: DELETE is refused outright; a terminal row accepts **no** UPDATE (not even a no-op); `awcms_app` lost DELETE and TRUNCATE                                      | `sql/252`                                   |
| `awcms_workflow_tasks`, `awcms_workflow_task_assignments`, `..._join_arrivals` | every role **except the table owner and superusers** (`awcms_workflow_role_is_exempt`); `awcms_app` lost DELETE and TRUNCATE                                                   | `sql/301`                                   |
| `awcms_workflow_delegations`                                                   | **not constrained at all** by a trigger; whether `awcms_app` holds DELETE is a grant question this ADR leaves to slice 1 to read from the catalogue (it never deletes in code) | `sql/013`                                   |
| `awcms_workflow_definitions`                                                   | out of scope: kept while any instance pins a version (inventory row 65)                                                                                                        | `docs/awcms/legacy-ledger-pii-inventory.md` |

**Two properties of the data that decide the design**

1. **There is no completion timestamp.** An instance has `created_at`, `updated_at`, `due_at` and `cancelled_at`. The engine writes `updated_at = now()` in its terminal UPDATE (`workflow-graph-engine.ts`, recovery in `workflow-recovery.ts`), **using the application clock value, written by the same role the floor would protect against being back-dated**. A terminal row is frozen afterwards, so `updated_at` is stable, but nothing in the database forces it to be truthful at the moment of the terminal move. A retention floor that rests on it would be exactly the "floor on a column the restricted role can write" the audit programme rejected (rule 5 of the common brief), except that here the writer is not the purge role but `awcms_app`, and the effect is the same: whoever can back-date a verdict can make evidence purge-eligible early.
2. **Other tables lean on the decision log.** Verified:
   - `awcms_hr_attendance_corrections.workflow_instance_id` is `NOT NULL REFERENCES awcms_workflow_instances (id)` with **no action** (`sql/198:161`), and a composite `(tenant_id, workflow_instance_id)` foreign key with no action (`sql/541:61`). The correction trigger reads the workflow's decision rows to refuse a requester or a subject approving (`sql/198`, "HR_CORRECTION_SELF_APPROVAL", including delegation via `on_behalf_of`). That read happens **when the correction's status moves**, shortly after the verdict. Corrections are never deleted, and the HR descriptors declare `financial_tax` retention (2555 to 3650 days, no purge) for the related tables.
   - `awcms_omes_operation_requests.workflow_instance_id` and `awcms_omes_ai_egress_approvals.workflow_instance_id` are foreign keys with **`ON DELETE SET NULL`** (`sql/157`, `sql/160`, composite and column-limited in `sql/541:80-89`). Deleting the instance would silently null "which approval decided this", with no error.
   - `awcms_procurement_documents.approval_instance_id` is a **plain `uuid` column with no foreign key** (`sql/174:283`). A trigger reads the instance with `FOR SHARE` when the document's approval moves (`sql/300`). Nothing stops an instance delete; the document would dangle.
   - Resource types that start instances in the code today: `hr_attendance_correction`, `procurement_document`, `omes_operation_request`, `omes_ai_egress_approval`. The binding of an instance to its resource is `resource_type text` + `resource_id text`: a loose pair, not a reference.
   - No payroll code reads `awcms_workflow_*` today (grep of `src/` and `sql/`). The evidence relationship from attendance to payroll is an **obligation**, not a query: a payroll dispute months later would ask "who approved the correction that changed these hours", and the answer exists only in the decision rows.

**Why a purge is wanted anyway.** The tables hold `tenant_user_id` (assignments, delegations, decisions, requesters), free-text `reason`, `override_reason`, `cancel_reason`, `reassign_reason`, and the jsonb `facts`. They grow with every approval in every tenant and have no end. The owner decided 24 months. Indefinite retention of personal references and free text is the default this programme exists to end.

**What the generic engine cannot do.** The `data_lifecycle` generic purge deletes per table by a cursor column. A workflow instance is a tree (instance, tasks, assignments, join arrivals, decisions): a per-table purge could delete decisions of an instance that still exists, which is the state that destroys the separation-of-duties evidence while leaving the verdict standing. The purge must be per instance, atomic, and delegated.

## Decision

### 1. The unit of purge is a whole terminal instance, never a table slice

One call removes, in one transaction, one terminal instance and everything that hangs off it: decisions, assignments, join arrivals, tasks, then the instance. No role may delete a decision, task, assignment or join-arrival row whose instance is not being purged in the same call, and nothing deletes a `pending` instance (a stuck pending instance is a recovery matter, `workflow.recovery.*`, not retention).

Statuses that count as complete: `approved`, `rejected`, `cancelled`.

### 2. How the append-only invariant is loosened: one definer function, one owner role, one login role, nothing else

The loosening is the **narrowest delete path that can be stated**, and the update path of #999 is **not** loosened at all (no role, including the new ones, may UPDATE a decision or a terminal instance).

- **`awcms_workflow_purge_owner`**: a `NOLOGIN` role that **owns** the definer function and holds `DELETE` on the six runtime tables plus the column-level `SELECT` the function needs (ids, tenant ids, status, completion clock, and the referencer columns of section 5). No `BYPASSRLS`, no `INSERT`/`UPDATE`, no membership in any other role. It is subject to `FORCE ROW LEVEL SECURITY` like everyone else.
- **`awcms_workflow_purge`**: the `LOGIN` role of the new job `workflow:purge`, a **dedicated-role job** in `scripts/jobs-env-allowlist.ts` (the pattern of `telegram-engagement:dispatch` and `awcms_social_dispatch`: it does not inherit `DATABASE_URL` or `WORKER_DATABASE_URL`, checks `current_user` at start). It holds `EXECUTE` on exactly two functions and **no table privilege at all**.
- **`awcms_workflow_purge_instance(p_tenant_id uuid, p_instance_id uuid)`**: `SECURITY DEFINER`, owner `awcms_workflow_purge_owner`, `SET search_path = public, pg_temp`, `REVOKE ALL ... FROM PUBLIC`, `EXECUTE` only to `awcms_workflow_purge`. It fails closed unless `p_tenant_id` equals `current_setting('app.current_tenant_id')` (the owner is under FORCE RLS, so the tenant context decides what it can see anyway). It locks the instance `FOR UPDATE`, re-evaluates eligibility (section 4) on the database clock **inside the call**, deletes the tree in dependency order, writes the tombstone (section 7), and returns counts. A candidate id from the job is a **hint**; the function never trusts it.
- **`awcms_workflow_purge_candidates(p_tenant_id uuid, p_limit int)`**: the same shape, returns ids only, so the login role never needs `SELECT` on a workflow table.

**The trigger exemptions** (replacing the unconditional refusals through `CREATE OR REPLACE FUNCTION`; `sql/252` and `sql/301` are applied and are not edited):

- the decisions trigger refuses UPDATE for everyone, and refuses DELETE for everyone **except** `current_user = 'awcms_workflow_purge_owner'` **and** `awcms_workflow_instance_purge_eligible(OLD.tenant_id, <instance of OLD>)` is true;
- the instances guard, likewise, for DELETE only;
- the tasks, assignments and join-arrival delete guards keep their owner/superuser exemption and gain the same role-bound branch (their exemption today is by role _ownership_, which the definer function's owner is not, since the tables are owned by the migration role).

Why the exemption is a role name and not a flag: a transaction-local setting (`SET LOCAL app.workflow_purge = on`) is settable by **any** role that can run SQL, including `awcms_app`, so it would reopen #999 for the very role #999 closed it against. `current_user` inside a `SECURITY DEFINER` function is the function's owner, which no other role can become without membership; `security:readiness` pins that membership list as empty.

**Three independent layers**, each failing differently, in the style of `sql/252`, `sql/550` and `sql/610`:

1. **Privilege**: only `awcms_workflow_purge_owner` holds DELETE; `awcms_app` and `awcms_worker` keep their current grants (the `REVOKE`s of `sql/252` and `sql/301` stay, and `security:readiness` pins the exact verb lists and asks the catalogue afterwards, because a `REVOKE` only removes a privilege granted by the same grantor, `sql/304`).
2. **Trigger**: refuses any DELETE not made by the owner role on an eligible row, and every UPDATE of every role.
3. **RESTRICTIVE per-row DELETE floor**, `AS RESTRICTIVE FOR DELETE TO awcms_workflow_purge_owner USING (awcms_workflow_instance_purge_eligible(tenant_id, <instance>))`, on each of the six tables, ANDed with the tenant-isolation policy so a later PERMISSIVE policy cannot widen it.

### 3. A completion clock no writer can set

A new nullable column `awcms_workflow_instances.completed_at timestamptz`, set **by a `BEFORE UPDATE` trigger** to `clock_timestamp()` when a row moves from `pending` to a terminal status, and refused on any other transition. A client cannot supply it and the engine does not write it. This is the pattern `sql/198` uses for `recorded_at`.

- **Existing terminal rows are not touched.** The guard refuses every UPDATE of a terminal row and there is no reason to open a window to backfill. Eligibility reads `COALESCE(completed_at, updated_at)`: for a pre-migration row `updated_at` is frozen (the row can no longer be updated by anyone), so it is as good as it will ever be, and the 24 months run from the moment the engine wrote it. This is accepted and recorded as a limitation: for the legacy population the clock was application-supplied at the time and is unverifiable now.
- A terminal row with `completed_at IS NULL` that was written **after** the expand migration is a defect. A constraint cannot express it against the legacy rows, so the trigger itself refuses a terminal transition that leaves it NULL, and the readiness probe asserts that no row terminal after the migration has it NULL.
- The floor uses `now()` (the start of the purge transaction): it can only be **earlier** than the true instant, so an instance becomes eligible marginally later, never sooner (the bias is safe, as in `sql/550`).

### 4. Eligibility is one function, evaluated at three points

`awcms_workflow_instance_purge_eligible(p_tenant_id, p_instance_id)` is the single statement of when an instance may go; the candidate query, the trigger and the policy all call it, so they cannot drift. It is true only when **all** hold:

1. status is `approved`, `rejected` or `cancelled`, and `COALESCE(completed_at, updated_at) < now() - interval '24 months'`;
2. the resource-type floor of section 6 is also satisfied (`completed_at` plus the floor of the instance's `resource_type`, default 24 months);
3. no referencer of section 5 holds the instance;
4. **no active legal hold** covers it: an `awcms_data_lifecycle_legal_holds` row of the tenant with `status = 'active'`, `starts_at <= now()`, `ends_at` null or in the future, and `descriptor_key` either NULL (tenant-wide) or one of the seven `workflow.*` keys. The hold is **per descriptor or tenant-wide**, because `scope_description` is free text and cannot be evaluated; a hold on one `resource_type` is therefore expressed as a retention floor (section 6), not as a hold.

### 5. The referencer catalogue: the data side of the evidence obligation

One SQL function, `awcms_workflow_instance_referenced(p_tenant_id, p_instance_id)`, is the **only** place that knows which tables point at an instance. Today it names:

| Referencer                                             | Kind                     | Rule                                                                                                                                                                           |
| ------------------------------------------------------ | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `awcms_hr_attendance_corrections.workflow_instance_id` | FK, no action            | blocks while the correction row exists (it is never deleted today); an explicit check, so the refusal is a clean "not eligible", not a raised `23503` that would abort a batch |
| `awcms_procurement_documents.approval_instance_id`     | plain uuid, **no FK**    | blocks while any document references it                                                                                                                                        |
| `awcms_omes_operation_requests.workflow_instance_id`   | FK, `ON DELETE SET NULL` | blocks (**the purge never performs a silent `SET NULL`**)                                                                                                                      |
| `awcms_omes_ai_egress_approvals.workflow_instance_id`  | FK, `ON DELETE SET NULL` | blocks, same rule                                                                                                                                                              |

The honest consequence: **an instance referenced by an HR correction, a procurement document or an OMES request is not purged by this ADR's job until the referencing row is itself gone**, and none of those tables has a purge today. For those four resource types the "24 months" is a **ceiling that nothing will reach** until their own retention is decided (HR corrections follow the `financial_tax` class; OMES rows have no policy yet). That is the intended fail-closed behaviour, and the dry-run report (section 10) shows how many instances are held by which referencer so the owner sees it before enabling the job.

A new column that stores an instance id is the failure mode that already cost `media_library` a design round: nothing forces a consumer to declare it. Therefore **a static gate** (`tests/workflow-instance-reference-catalogue.test.ts`, the pattern of `media-registry-reference-catalogue.test.ts` in PR #1840) scans `sql/*.sql` for any column that references `awcms_workflow_instances` or is named `*workflow_instance_id` / `*approval_instance_id`, and fails unless the function or an explicit, reasoned exemption list names it.

### 6. Obligation per `resource_type`: a floor that can only lengthen

A **global reference table** `awcms_workflow_resource_retention (resource_type text primary key, min_retention_months integer not null check (min_retention_months >= 24), basis text not null)`, **written only by migrations** (no application role has INSERT/UPDATE/DELETE; no tenant edits it). Eligibility adds `completed_at + min_retention_months`. Unregistered `resource_type` defaults to 24 months, which is what the owner decided for "everything else".

A second static gate fails when a `resourceType:` passed to a workflow start in `src/` is not registered, so a new module cannot start approving a regulated resource without stating its floor. The seed values are **Owner decision 3**.

The registry is deliberately **not** tenant-editable: a tenant must not be able to shorten the floor of evidence a payroll or tax obligation depends on, and the one thing a tenant legitimately needs ("keep this for the audit") is the existing legal hold, which only lengthens.

### 7. Destruction leaves a record: the tombstone

`awcms_workflow_purge_tombstones` (tenant, instance id, `resource_type`, `resource_id`, final status, `completed_at`, `purged_at`, counts per child table, and a **SHA-256 digest** over the canonical text of the decision rows: decision, deciding user id, on-behalf-of id, instant, in id order). It holds no free text, no `facts`, no reason. It is append-only (trigger plus no UPDATE/DELETE for any role, the same two layers), kept without a purge of its own, and written **only** by the definer function. Purpose: "a record with this digest existed and was destroyed by policy on this date" is the one provable statement left, for a dispute that arrives after the window. `resource_id` is a business id (uuid text) and the descriptor classifies it as such; if the sampling of Owner decision 5 finds that some resource id carries a person, the tombstone stores its keyed hash instead (ADR-0179 pattern).

### 8. Delegations: a clock of their own, held while their authority is still evidenced

`awcms_workflow_delegations` has no instance, so it gets its own rule: eligible when `COALESCE(revoked_at, effective_to) < now() - interval '24 months'`. A delegation with `revoked_at` null **and** `effective_to` null (open-ended and still active) is never eligible.

Two additions the issue's proposed clock does not state:

- **A delegation is the authority behind every `on_behalf_of` decision made under it.** It is held while any **surviving** decision row matches it: same tenant, `on_behalf_of_tenant_user_id` = delegator, `decided_by_tenant_user_id` = delegate, `created_at` within `[effective_from, COALESCE(revoked_at, effective_to, now())]`. Decisions have no delegation id, so this is a match on the window; it needs a partial index on decisions `WHERE on_behalf_of_tenant_user_id IS NOT NULL`. Without this rule, the decisions of a held HR correction would outlive the delegation that makes their `on_behalf_of` meaningful.
- A hold covers delegations like the instance tables (descriptor key `workflow.workflow_delegations` or tenant-wide).

The delete path is a second definer function with the same owner role, in its own slice, so the instance purge can ship without it.

### 9. The `facts` column: kept whole until the instance goes; no pseudonymisation path

`facts` stays exactly as written, frozen, until the whole instance is purged. The owner's table says columns with verdict "unknown" are **held until a PII sampling exists**, and this ADR follows it. Pseudonymising `facts` earlier would need a second exemption from the instance immutability (a terminal row accepts no update, the #999 invariant) for a column whose PII status is not known; that is rejected here and recorded under alternatives. If the sampling later finds personal fields, the first remedy is **upstream** (the definition's `factsSchema` names the allowed fact keys, so the offending key is a definition change), and the second is a shorter floor for that resource type's _instances_, which only helps if the referencer rule allows it.

The descriptor keeps `redactedColumns: ["facts"]` for exports.

### 10. Operating the job

- Job `workflow:purge`, schedule off by default, **dry-run by default**; `--commit` (the `idn-regions:import` convention) and an environment gate `WORKFLOW_PURGE_ENABLED` (default `false`) are both required to delete.
- Per run: tenants in a stable order, each tenant isolated so one failure never stops the others (common brief rule 7), a bounded batch per tenant (`awcms_workflow_purge_candidates` returns at most N), **one transaction per instance** (one definer call), ordered by completion instant ascending so the oldest is always reached first and a batch limit cannot starve a row (brief rule 13). Candidate selection filters in SQL only instances that **can** be purged (eligibility function), so ineligible rows do not occupy the batch.
- The dry-run and the commit emit the same report: per tenant and `resource_type`, counts of eligible, held by each referencer, held by a legal hold, held by a floor, held by an on-behalf decision. This is what the owner reads before enabling.
- One summarised audit row per run and tenant (counts, the tombstone id range); the per-instance record is the tombstone, not a thousand audit rows.
- Domain events are not emitted for a purge: an event announcing the deletion of a decision would carry the very ids being destroyed to every consumer.

### 11. The descriptor and the ledger

The `workflow_approval` descriptor records the 24-month policy with its basis and `executionMode: "delegated"`, `deletion.mode: "hard_delete"` with the purge function as `existingAdopter`; the `tasks` and `join_arrivals` descriptors (`unreachableBySubject`, `retain_under_obligation`) change their erasure rationale to "follow the instance". The ledger entries of the workflow tables shrink in the slice that makes each purge real (never before: a descriptor that claims a purge that does not run is the inaccuracy `docs/awcms/data-lifecycle.md` warns about).

### 12. Plan: slices, each with its own PR and its own audit

| Slice | Content                                                                                                                                                                                                   | Deletes anything?             |
| ----- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- |
| S0    | this ADR                                                                                                                                                                                                  | no                            |
| S1    | expand: `completed_at` + trigger, partial indexes, `awcms_workflow_resource_retention`, the eligibility and referenced functions, the catalogue gates, the tombstone table; descriptor records the policy | no                            |
| S2    | roles `awcms_workflow_purge_owner` / `awcms_workflow_purge`, the definer functions, trigger branches, RESTRICTIVE floors, `security:readiness` pins and probes; still no job                              | only via direct call in tests |
| S3    | job `workflow:purge`: dry-run default, report, `--commit` + env gate, crontab entry **off**                                                                                                               | when enabled                  |
| S4    | delegations path (second function, floor, on-behalf rule)                                                                                                                                                 | when enabled                  |
| S5    | owner reviews the dry-run report in an environment, enables, and the ledger entries shrink                                                                                                                | yes                           |

Migration numbers are assigned per slice by the orchestrator; applied migrations stay immutable.

### 13. Test plan: what must redden when a control is broken

Each control gets a test shown red against the broken control, in the PR, and every test that exercises a role **logs in as that role** (not `SET ROLE` from a superuser: the trigger reads `current_user`, and the floor policies are per role).

| Mutation (temporary)                                                                                | Must redden                                                                                            |
| --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `awcms_app` runs `DELETE` on a decision / task / instance older than 24 months                      | refused by privilege and, with the privilege re-granted, by the trigger                                |
| `awcms_app` tries `SET LOCAL app.workflow_purge = on` (or any setting) then DELETE                  | still refused: the exemption is not a flag                                                             |
| drop the `current_user` test from the decisions trigger exemption                                   | the `awcms_app` DELETE test                                                                            |
| remove the eligibility call from the trigger exemption (role test only)                             | the "owner role deletes a 23-month-old tree" test                                                      |
| remove the RESTRICTIVE floor on `awcms_workflow_decisions`                                          | direct DELETE as the owner role (in the test) of an ineligible decision succeeds, so the probe reddens |
| back-date: `awcms_app` writes an old `updated_at` on the terminal UPDATE                            | `completed_at` is set by the trigger and ignores it; instance stays ineligible                         |
| client supplies `completed_at` in INSERT or UPDATE                                                  | refused or overwritten                                                                                 |
| a terminal transition that leaves `completed_at` NULL                                               | refused by the trigger                                                                                 |
| call the function for a **pending** instance, a 23-month instance, an instance of another tenant    | each returns "not eligible" with the same shape; nothing deleted                                       |
| tenant GUC differs from `p_tenant_id`                                                               | function raises, nothing deleted                                                                       |
| delete decisions but not the instance (partial failure injected after the first DELETE)             | the transaction rolls back; the tree is whole                                                          |
| HR correction references the instance                                                               | not eligible, **no** `23503` surfaces, the batch continues                                             |
| procurement document references the instance (no FK)                                                | not eligible (this is the case no constraint catches)                                                  |
| OMES row references the instance                                                                    | not eligible; its `workflow_instance_id` is **not** nulled                                             |
| active legal hold (tenant-wide, and by `workflow.workflow_instances`), then hold released / expired | held, then eligible; a hold on another descriptor does not hold it                                     |
| resource floor 120 months on a registered type                                                      | a 30-month instance of that type is not eligible                                                       |
| a migration that adds an unregistered `*workflow_instance_id` column                                | the catalogue gate                                                                                     |
| a `resourceType:` that starts an instance without a registry row                                    | the resource gate                                                                                      |
| delegation: revoked 25 months ago, surviving on-behalf decision within the window                   | not eligible; after the instance is purged, eligible                                                   |
| delegation open-ended and active                                                                    | never eligible                                                                                         |
| execute the functions as `awcms_app`, `awcms_worker`, `PUBLIC`                                      | `permission denied`                                                                                    |
| `awcms_workflow_purge` selects or deletes from a workflow table directly                            | `permission denied`                                                                                    |
| add a role to `awcms_workflow_purge_owner` membership; change a function's `search_path` or owner   | `security:readiness` fails                                                                             |
| the tombstone: UPDATE or DELETE as any role; a tombstone digest that does not match the rows        | refused; the digest test                                                                               |
| 250 eligible instances with a batch of 100                                                          | three runs reach all of them, oldest first                                                             |

Plus: a plan test (index scan, no sequential scan) for the candidate query against a table with many ineligible rows, with the parameters bound like the caller binds them; a query-budget test that the statements per purged instance do not grow with the number of its decisions; an independent security review (this loosens an append-only invariant in an approval module, and its evidence feeds HR).

## Rejected options

**A. Archive, then delete.** Copy the tree to cold storage (the `data_lifecycle` archive path), then delete. The archive is a second copy of the same personal references and free text with the same retention obligation, in a system that has none of the database's invariants, and a restore from it re-creates rows that bypass every trigger. It removes no exposure; it adds a store. Rejected as the default. (A legal hold, not an archive, is the supported way to keep something longer.)

**B. Pseudonymise in place, never delete.** Rewrite `decided_by`, `on_behalf_of` and `requested_by` to tombstone ids. Needs the UPDATE path of #999 reopened on decisions and on **terminal** instances, a much wider loosening than a bounded DELETE (any column, any value, any role that gets the exemption). It also **breaks the evidence**: the HR trigger and any later dispute compare user ids to detect a self-approval, and a pseudonym cannot be compared to the requester's id. It keeps every row forever, so growth is unchanged. Rejected.

**C. Never delete (status quo with a documented refusal).** The safest invariant and the cheapest. Rejected because the owner decided 24 months, personal references and free text are kept without limit, and the tables grow without bound. It remains the **default state**: with the job off, the database behaves exactly as today.

**D. Give `awcms_worker` direct DELETE and a role-named trigger exemption (no definer function).** Simpler, and the sibling retention floors do exactly this. Rejected here because the sibling tables are flat. This one is a tree whose parts must go together; a role holding raw DELETE can delete decisions without their instance, in any order, and every one of the six tables then needs a correct floor against every other. A definer function that takes an instance id and does the whole tree is one place to reason about, and the job role holds no table privilege to abuse.

**E. A superuser job using `session_replication_role = replica`.** The existing maintenance convention. Bypasses every trigger **and** foreign key (so the HR and OMES references are not even checked), puts superuser credentials in a scheduled job, and a managed PaaS can hand the application login a superuser, which makes the convention unusable as a boundary (`docs/awcms/deploy-coolify.md` requires the two-role model for exactly this reason). Rejected for the scheduled path; it stays the operator's tenant-purge tool.

**F. A transaction-local flag to switch the triggers off.** Settable by any role that can run SQL, including `awcms_app`; reopens #999 for the role it protects against. Rejected (section 2).

**G. Partition the six tables by completion month and drop partitions.** The efficient answer at very large volume. Rejected for now: it rewrites six tables with foreign keys from other modules (the partition key would have to enter every referencing key), cannot see referencers, and cannot honour a legal hold on one tenant. Remains a future performance option once volume is measured.

**H. The generic `data_lifecycle` engine per table.** Deletes by a cursor column, per table; cannot express "this whole tree or none" nor the referencer check. Rejected (see Context).

**I. A tenant-editable retention per resource type.** Lets a tenant shorten the evidence its own payroll depends on. Rejected; tenants lengthen through legal hold.

**J. Purge the decision log but keep instances and tasks.** Leaves a verdict with no record of who gave it, the state the HR separation-of-duties evidence cannot survive. Rejected.

## Consequences

- Positive: the owner's 24-month policy becomes enforceable without weakening the update invariant of #999; the destruction path has no table privilege to steal, is bound to a role no one can assume, is ANDed by three layers, and leaves a verifiable tombstone; evidence that other modules rely on is held by a catalogue the build keeps complete; default state (job off) is today's behaviour.
- Cost: two roles, three functions, a column with a trigger, a reference table, a tombstone table, two static gates, a new dedicated-role job, and a catalogue that every future referencing module must join.
- Negative: for HR corrections, procurement documents and OMES requests the 24 months is not reached until those resources' own retention exists; the legacy population's clock is application-supplied and unverifiable; legal hold is per descriptor or tenant-wide, not per resource type.

## Risks

- **Definer function hazards.** Search path, ownership drift, an EXECUTE grant that widens. Mitigation: pinned `search_path`, `security:readiness` pins owner, ACL, `proconfig`, empty membership of the owner role, and probes that run the function as the wrong roles.
- **Non-FK referencers nobody declared.** The procurement column is the existing example. Mitigation: the catalogue gate; and the eligibility function is the only reader, so a missed referencer is added in one place.
- **Evidence deleted on a clock that a dispute outlives.** 24 months can be shorter than a limitation period. Mitigation: the resource floor, the legal hold, the tombstone digest; the owner decided the numbers (Owner decisions 2 and 3).
- **Terminal-row clock for legacy rows** (section 3): a back-dated `updated_at` written before this change cannot be detected. Accepted and recorded.
- **Lock interaction.** The function locks the instance `FOR UPDATE`; the HR and procurement triggers take `FOR SHARE` on it. A purge and a settlement of the same instance serialise; a 24-month-old terminal instance is not settled in practice.
- **Growth until enabled.** With the job off, tables keep growing. The dry-run report quantifies it.

## Questions put to the owner (each answered, see Owner decisions)

1. **Is 24 months a default, or an absolute ceiling?** The inventory (`legal-ledger-pii-inventory.md`, group WF) offered 1825 days, 3650 days, or "follow the governed resource", and `data-lifecycle.md` warns that financial and payroll evidence runs under the KUP obligation. The class table says 24 months. **Recommendation:** read it as the **default for resources with no longer obligation**, and let the referencer rule and the per-resource floor (Owner decision 3) override it. This is the reading this ADR implements; if the owner means an absolute 24 months for HR and procurement evidence, sections 5 and 6 change and the HR consequence below applies.
2. **May an instance referenced by an HR correction, a procurement document or an OMES request be purged before the referencing row is?** **Recommendation:** no (fail-closed), as designed. If yes for OMES, the alternative is `SET NULL` after the OMES row has been terminal for 24 months, audited; this ADR does not do it without an explicit answer.
3. **Which floors per `resource_type`?** **Recommendation:** `hr_attendance_correction` and `procurement_document` **120 months** (the upper edge of the repo's `financial_tax` window, 3650 days), `omes_operation_request` and `omes_ai_egress_approval` 24 months. The owner, with the person responsible for tax and employment obligations, decides; the table is seeded by migration, so changing it later is a migration, not an edit.
4. **Delegations:** clock `COALESCE(revoked_at, effective_to) + 24 months`, held while a surviving on-behalf decision matches. **Recommendation:** accept both the clock and the on-behalf hold; the hold is the part the issue did not state and the one that keeps the decision rows meaningful.
5. **`facts`:** kept whole until the instance is purged; no pseudonymisation path. **Recommendation:** accept, and schedule the PII sampling (the `facts_schema` keys of the definitions tenants have actually published, plus a sample of values) as its own issue, because its answer decides whether a resource type needs a shorter floor.
6. **Tombstone content and life.** The digest of the decision rows, indefinitely. **Recommendation:** accept: it holds no personal data and no free text, and it is the only proof after the purge. The alternative (no tombstone) leaves destruction unprovable.
7. **Who may enable the job in production.** **Recommendation:** the owner enables `WORKFLOW_PURGE_ENABLED` per environment **after** reading the dry-run report, with the report attached to the enabling record (EKS-19). The first commit run is limited to one tenant by an explicit flag.

## Owner decisions (2026-12-07)

The owner answered the seven questions on 2026-12-07 (about 16:45 WIB, choice dialog; recorded on Issue #1818) and chose the recommended option on each:

1. **24 months is the default**, not an absolute ceiling: the referencer rule and the per-resource floor (decision 3) can lengthen it.
2. **An instance referenced by an HR correction, a procurement document or an OMES request is not purged** before the referencing row is (fail-closed; no silent `SET NULL`).
3. **Floors per `resource_type`:** `hr_attendance_correction` and `procurement_document` 120 months; `omes_operation_request` and `omes_ai_egress_approval` 24 months. Seeded by migration.
4. **Delegations:** clock `COALESCE(revoked_at, effective_to)` plus 24 months, held while a surviving on-behalf decision matches; an open-ended active delegation is never purged.
5. **`facts`:** kept whole until the instance is purged, with no pseudonymisation path; the PII sampling is its own issue.
6. **Tombstone:** the digest of the decision rows, kept without a time limit.
7. **Enabling the job in production:** the owner enables it per environment after reading the dry-run report; the first commit run is limited to one tenant.

Implementation follows in the slices of section 12, each its own PR; this ADR change itself has no code and no migration.

## Implementation notes (slice S2, Issue #1818)

Recorded after the independent audit of S2; the decisions above are unchanged.

- **The instance is not locked `FOR UPDATE`.** Section 2 says the purge function locks the instance `FOR UPDATE`; that needs an UPDATE privilege and the purge owner must hold none. It takes an advisory transaction lock per instance (concurrent purgers serialise) and holds no row lock.
- **What closes the race with a late referencer.** The "last look" the function takes right before the instance DELETE narrows the window and closes nothing. A referencing row committed by another session after that look is stopped by two layers, each proven alone by a two-connection test: (1) the BEFORE DELETE guard of the instance (`sql/793`) fires after the DELETE has waited for the row lock the referencing INSERT's foreign-key check took, and re-evaluates eligibility on a fresh snapshot (READ COMMITTED), so it refuses (SQLSTATE 55000); (2) since `sql/796` and `sql/797` the four OMES keys to an instance are validated NO ACTION like HR's, so the foreign key refuses (23503) instead of nulling the column. Before `sql/796` only layer 1 stood and a mutation of it let the purge succeed and null the OMES column silently. `security:readiness` pins every key to an instance as validated NO ACTION. The consequence for section 5 stands: an OMES row never loses its instance silently.
- **Poison pill.** The tombstone columns are bounded (`resource_type` 1 to 100, `resource_id` 1 to 200 characters) and the instance's are not. `awcms_workflow_purge_candidates` never proposes an instance that cannot be tombstoned, so it cannot starve the queue; a direct purge of one raises and deletes nothing.
- **Definer `search_path`** is `public, pg_temp`, the exact pin `security:readiness` (X3, `schema-create-and-tenant-policy-readiness`) requires of every `SECURITY DEFINER` function; `pg_catalog` is still searched first, implicitly. The trigger functions and the SECURITY INVOKER functions of this slice keep `pg_catalog, public, pg_temp`.
- **For the S3 job.** One transaction per instance, READ COMMITTED (the default). Treat SQLSTATE 55000 (the guard refused: the instance stopped being eligible) and 40001 (the purge rolled itself back) as "skip and try again on the next run", not as failures; 23503 likewise. One failing instance never stops the others or another tenant.
- **Prerequisites of S5**, filed separately: legal holds must not be deletable or rewritable by `awcms_app` (#1918), and a draft procurement document must not pin an arbitrary workflow instance (#1919).

## Implementation notes (slice S3, Issue #1818)

Recorded with the S3 change (`sql/947`, `scripts/workflow-purge.ts`); the decisions above are unchanged.

- **The job role holds three more things than "EXECUTE on two functions and no table privilege at all"** (section 2), the same three every dedicated-role job of this repository holds: `SELECT (id)` on `awcms_tenants` (it walks every tenant, whatever its status), the INSERT of the twelve audit columns bounded by a RESTRICTIVE policy (module `workflow`, action `purge`, resource type `workflow_purge`, a constant message, no actor, no resource id, a correlation id that is NULL or a UUID, attributes that are exactly seven counters, each a non-negative integer number of at most nine digits), and the dedicated-role session bounds. It still holds no privilege on any workflow table, the legal holds or the tombstones. `security:readiness` pins the exact column list, the policy and the bounds, and a test shows each widening red.
- **The hold clock (Issue #2107).** The eligibility function compared a hold's `starts_at` with `now()`; a hold committed after a purge transaction began but before it took the shared retention lock was missed. It compares with `clock_timestamp()` now. The wrappers take the shared lock first, as a separate statement in the same transaction as the call, and `tests/legal-hold-sweep-serialization.test.ts` names both. Proven by a two-session test that fails with `now()` put back.
- **Cursor.** The candidate function gained `(p_after_completed_at, p_after_id)`, both default NULL, so a held backlog is not re-evaluated by every scan and a candidate that cannot be purged right now cannot starve the ones behind it. The job moves the cursor past every candidate a pass saw and starts again from the beginning on the next run.
- **Two keys, dry run by default.** Section 10's `--commit` and `WORKFLOW_PURGE_ENABLED` are both required to delete; `--commit` without the gate is refused with exit 1; `--tenant=<uuid>` limits a run to one tenant (owner decision 7). The crontab line ships commented out.
- **What the S3 dry run does not report.** Section 10 asks for a breakdown of the eligible count by referencer, floor, legal hold and on-behalf decision. The job role has no table privilege to read those, so the breakdown needs a third reviewed definer function; S3 reports the eligible count and the oldest completion instant only. Remaining for S5, with the grace period after a legal hold is released (comment on Issue #1818 after the audit of PR #1920) and the owner's enablement.
- **The audit row** is written in its own transaction after the purges committed: a failing audit insert cannot undo an irreversible delete, so it is logged and makes the run `partial`.

## Amendments

- **2026-12-17 (Issue #1818, owner decision).** A legal hold that was released less than 30 days ago, by the database-stamped `released_at`, still holds the purge (the grace period the security audit of PR #1920 asked for). The same 30 days apply to an `active` hold whose `ends_at` has lapsed: it holds until 30 days after `ends_at`. Both rules are the `interval '30 days'` of the eligibility functions (`sql/956`) and apply to instances and delegations alike. The delegation slice S4 (section 8) shipped in the same change, with a guard trigger that makes the delegation clock one no writer can set. The ADR body above is not rewritten.
- **2026-12-17 (Issue #1818, S5 preparation).** The dry-run breakdown that section 10 asks for ships in `sql/957`: a third reviewed definer function, `awcms_workflow_purge_dry_run_breakdown(tenant)`, read only, same NOLOGIN owner, EXECUTE for the job role alone, refusing any tenant but the transaction tenant, returning counts only. `workflow:purge` without `--commit` prints it per tenant and in total (floor, referrer by kind, legal hold with the grace, not tombstonable, eligible; delegations cited, held, eligible). The per-`resource_type` split of section 10 is not reported: the function returns no content, and `resource_type` is caller-written text. "Referenced" is asked of `awcms_workflow_instance_referenced` (the single source; the four known kinds are non-exclusive extras and `heldByOtherReferrer` catches a later one). The scan is bounded: the oldest `p_row_cap` finished instances and ended delegations (default 1000, clamped 1..5000, the job passes 20 x 50 like its candidate scan), a tenant with more is reported as a lower bound, and a breakdown failure never changes the job status or exit code. The note "What the S3 dry run does not report" above is superseded by this line; the commit path and the owner's enablement are unchanged.
- **2027-01-01 (Issue #1397, owner decision).** Workflow history is kept **1,825 days** instead of 24 months. The owner approved the period on 2026-12-31 (with the other retention periods of Issue #1397) and confirmed on 2027-01-01 that it applies to workflow history and amends this ADR. It applies to a finished instance (clock `COALESCE(completed_at, updated_at)`) and to a delegation (clock `COALESCE(revoked_at, effective_to)`), which this ADR had tied to the same 24 months (owner decision 4). A resource floor still only lengthens: the longer of 1,825 days and the floor wins, so `hr_attendance_correction` and `procurement_document` stay at 120 months, and the 24-month rows of the two OMES types no longer have an effect. Everything else is unchanged: the referrer rule, legal hold with its 30-day grace, the roles, grants, triggers and RESTRICTIVE floors, the tombstone, and the job that ships off. `sql/1480` replaces the two eligibility functions, the two candidate scans and the dry-run breakdown (whose two `_24m` columns are now `_period`). Wherever the text above says 24 months as the default, read 1,825 days; the body is not rewritten, and the title and file name keep the original figure.
