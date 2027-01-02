🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](hr-payroll.id.md)

# HR and payroll — workforce, commission, payroll (design pack)

> **Status:** admitted by [ADR-0132](../adr/0132-hr-payroll-module-family-admission.md)
> (Issue #916). **Design, plus one landed slice:** the phase 1 _foundation_
> (module `hr_workforce`, `experimental`, `sql/176`–`sql/177`: employments,
> effective-dated terms, settings, employee-sees-own; Issue #945), the **shift
> slice** (`sql/184`–`sql/185`: shift templates, shift assignments with a
> database-enforced overlap rule, and the `StaffAvailabilityPort` adapter; Issue
> #946), the **attendance slice** (`sql/198`–`sql/199`: append-only attendance
> events and corrections with approval; Issue #947) and the phase 2 _rule
> foundation_ (module `hr_commission`, `experimental`, `sql/182`–`sql/183`:
> versioned commission rules and their pure evaluation; Issue #950) exist. The
> commission accrual ledger exists too (`sql/188`, Issue #951). Phase 3
> (`hr_payroll`) is built in part and **switched off** (#1449); §7 says per part what
> exists.
>
> **Law:** statements about the law in this pack are the project's reading, not legal
> advice. Articles and quotes are in
> [`legal-basis-and-retention.md`](legal-basis-and-retention.md).
>
> This pack is the PRD-lite per phase, the state machines, the ERD and data
> dictionary, the permissions/RLS matrix, the masking, audit and idempotency
> matrices, the RBAC/ABAC acceptance scenarios, the threat and privacy analysis,
> the provisional events, and the open owner decisions. Decisions and rejected
> alternatives are in the ADR. The pattern follows
> [`procurement.md`](procurement.md), [`inventory-ledger.md`](inventory-ledger.md)
> and [`tax-calculation.md`](tax-calculation.md). Table, permission and route
> names below are **proposals for the implementing issues** and become real only
> when a migration, OpenAPI and tests land; where this pack says "must", that is
> a requirement on those issues.

## 1. The family, its phases and its gates

_Columns:_ Phase — Module key — Scope — Depends on — Buildable when

- **1**
  - Module key: `hr_workforce`
  - Scope: employment context, attendance, corrections, shifts, **staff-availability port**
  - Depends on: `tenant_admin`, `profile_identity`
  - Buildable when: now (usual DoD, security review of the new port and the ownership paths)
- **2**
  - Module key: `hr_commission`
  - Scope: commission rules and accrual ledger
  - Depends on: `hr_workforce`
  - Buildable when: phase 1 landed
- **3**
  - Module key: `hr_payroll`
  - Scope: compensation, payout accounts, periods, runs, lines, payslips, payroll rule versions
  - Depends on: `hr_workforce`, `hr_commission` (soft)
  - Buildable when: **O4 and O7 answered (2026-10-10); the configurable SoD mode decided by ADR-0136, amending ADR-0132 (§7.5); payout-account at-rest encryption decided (**done: [ADR-0137](../adr/0137-payout-account-encryption-at-rest-and-keyed-hashing.md), built by #959, [x]**); security review (**recorded: [§17.2](#172-results-by-area), [x]; its blocking findings are written into the design, [§17.5](#175-status-of-the-blocking-findings-design-statements-written-28-october-2026)**); legal questions (**answered from the law by the project, [§17.3](#173-legal-questions-answered-from-the-text-of-the-law), [x]**)**. Building may start with the module off and no real data (owner, 27 December 2026, ADR-0201)
  - Enabled for a tenant when: the controller has adopted the DPIA (#976) and the addendum (#1449), the terms are signed, and the restore rehearsal is done

**Out of scope for the whole family:** general ledger and any accounting entry;
fiscal documents (annual return, withholding certificates); bank-file generation
and any payment-provider call (a later issue, through the outbox, never inside a
database transaction); leave balances and accrual; loans and benefits; applicant
tracking; performance review; **affiliate commission** (a different beneficiary,
not an employee); photo, biometric and device-fingerprint attendance evidence (never, O6); geolocation-only evidence is decided in ADR-0138 and built by Issue #970, off for every tenant by default (§4.3).

## 2. PRD-lite

### 2.1 Phase 1 — Workforce

**Problem.** A business that schedules people needs one answer to "who works here,
where, under whom, and when", that a booking or POS module can ask without
learning anything about pay, and without a private `employees` table that copies
names and national ids.

**Goal.** An employment context that **references** a `profile_identity` profile,
append-only attendance with approved corrections, shift templates and assignments
with conflict detection, and a narrow port exposing working intervals.

**Users.** An employee (clocks in, sees own attendance and schedule); a supervisor
(approves corrections and sees their office scope); a scheduler (assigns shifts;
cannot read salary); an HR administrator (employments, accounts links); a Booking
module (reads availability through the port); an auditor.

| Acceptance criterion (from the issue)                                                                                  | Where                                                             |
| ---------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| Employment stores a `profile_identity` reference and never copies name, contact, national id                           | §3, `profile_id` composite FK; no personal column in any HR table |
| Org unit, manager, effective-dated status                                                                              | §4.1 `employment_terms`                                           |
| Attendance events, corrections, approval via `workflow_approval`                                                       | §4.2                                                              |
| Geolocation-only evidence is a separate feature, off by default per tenant; photo, biometric and device evidence never | §4.3 (ADR-0138, built by #970; off by default)                    |
| Shift templates and assignments with conflict detection                                                                | §4.4                                                              |
| A staff-availability port for Booking                                                                                  | §5                                                                |

### 2.2 Phase 2 — Commission

**Problem.** Staff are paid a share of what they sell or deliver. Computed in a
spreadsheet or in each consumer, the same sale pays twice, a refund never claws
back, and a changed rate silently rewrites last month.

**Goal.** A versioned rule, an accrual ledger that posts each source exactly once
and compensates instead of mutating, and a lifecycle to payable and paid.

**Users.** A commission administrator (rules), a sales or service manager
(approves accruals), an employee (sees own accruals), payroll (phase 3 consumes
payable accruals), a downstream adapter (posts accruals).

| Acceptance criterion                                                                | Where    |
| ----------------------------------------------------------------------------------- | -------- |
| Versioned rule + accrual ledger pending → approved → payable → paid/voided/reversed | §6.1, §8 |
| Unique source reference, exactly-once accrual                                       | §6.2     |
| Reversal compensates, never mutates                                                 | §6.3     |
| Not affiliate commission; source consumers are downstream adapters                  | §6.4     |

### 2.3 Phase 3 — Payroll (admitted, gated)

**Problem.** Pay is the highest-consequence, most-regulated computation a tenant
performs: wrong once is a legal and human event, a changed regulation is a data
change not a code change, and the people with the power to compute, approve and
disburse must not be one person.

**Goal.** Periods and runs with segregated duties, rules as effective-dated data,
immutable finalized runs corrected by reversal, and payslips visible only to their
owner.

**Users.** A payroll preparer (calculates), a payroll approver (approves and
finalizes), a disburser (records payment), an employee (own payslip), an auditor,
a finance reader (totals, through an authorized read).

| Acceptance criterion                                          | Where               |
| ------------------------------------------------------------- | ------------------- |
| Period, run, line, payslip                                    | §7                  |
| SoD: calculate vs approve vs pay, configurable per tenant     | §7.5, O7 (answered) |
| Period lock; immutable finalized runs; correction by reversal | §7.2, §7.4          |
| Effective-dated, jurisdiction-neutral rules                   | §7.3                |
| Indonesian profile is rule data, owned by each consumer       | §7.3, O4 (answered) |

## 3. Identity reference and what the family never stores

The employment row carries `profile_id` as a **composite `(tenant_id, profile_id)`
foreign key to `awcms_profiles (tenant_id, id)`**: the mechanism procurement uses
for its supplier ([ADR-0128](../adr/0128-generic-procurement-supplier-receiving-transfer-module-admission.md)
§2), backed by the `UNIQUE (tenant_id, id)` that `sql/174` added to
`awcms_profiles`. The decision, the six alternatives and the verdict on each are
in ADR-0132 §2. The consequences for every table in this pack:

- **Never a column of any HR table:** a name, legal name, e-mail, phone, address,
  birth date, **NIK**, **NPWP**. Display reads `profile_identity` (name, masked
  identifiers). Phase 3 resolves a tax or national identifier from
  `profile_identity` when a run needs it, under the same masking rules.
- **A login link** (`tenant_user_id`, nullable composite FK to
  `awcms_tenant_users`) is the basis of self-service ownership, not an identity.
  Setting or changing it is high-risk (`assign`), audited, and is how "this
  payslip is mine" is decided.
- **`_shared/ports/party-directory-port.ts` does not exist.** It is cited by
  [`erp-extension-contracts.md`](erp-extension-contracts.md) §4 and ADR-0020; the
  contract text is corrected in this change. A summary-resolving port is built
  only when a second in-process consumer needs one.
- **Merge:** profile merge never rewrites an employment; a merge between two
  profiles that both have an _active_ employment is refused by the phase 1 PR.
- **Orphan visibility:** a soft-deleted or anonymised profile leaves the
  employment readable by id, with `profile_identity` supplying whatever name it
  still holds. HR history is retained under the employer's legal obligations
  (§13.2), not severed with the profile. **Decided, not built (#1447):** the identity
  fields that payroll records need (name, NIK or NPWP, employee number) stay until the
  payroll period ends; the rest of the profile is erased at once.

## 4. Workforce design (phase 1)

### 4.1 Employment context

`awcms_hr_employments` — a stable header: `profile_id`, `employee_no` (unique per
tenant among live rows), `hired_on`, optional `tenant_user_id`, soft-delete
stamps. `awcms_hr_employment_terms` — **effective-dated, append-only** rows:
`office_id` (composite FK to `awcms_offices`; the office tree **is** the
organisational unit and the `office` business-scope type), `manager_employment_id`
(self composite FK, chain acyclic and depth-bounded), `job_title`, `employment_type`
(`permanent`, `fixed_term`, `part_time`, `casual`), `status` (`active`, `on_leave`,
`suspended`, `terminated`), `effective_from`, `effective_to`. Terms for one
employment never overlap (trigger). A change closes the current row and inserts
the next; history is never edited. A `department_label` is descriptive text and
**not** a scope. Terminated is terminal for the employment; rehire is a new
employment on the same profile.

### 4.2 Attendance and corrections

`awcms_hr_attendance_events` is **append-only** (no UPDATE/DELETE for `awcms_app`,
and a trigger): `employment_id`, `kind` (`clock_in`, `clock_out`, `break_start`,
`break_end`), `occurred_at` (claimed, UTC), `recorded_at` (server), `source`
(`self`, `supervisor`, `kiosk`, `import`), `client_event_key`, `office_id`,
`supersedes_event_id`. Unique `(tenant_id, employment_id, client_event_key)`: an
offline kiosk or POS replaying its queue posts each event once, and a replay
returns the original. `occurred_at` more than a configured skew into the future is
refused; a stale `occurred_at` is accepted (offline) and flagged `late` for review.

A **correction** (`awcms_hr_attendance_corrections`) never edits an event. It
proposes an added or replaced event with a mandatory reason, starts a
`workflow_approval` instance, and on approval appends a new event that
`supersedes` the old. The effective record is "events not superseded". Approval is
**required and fail-closed**: a tenant with no published `hr.attendance_correction`
workflow gets `409 APPROVAL_WORKFLOW_NOT_CONFIGURED` at submit. The
self-approval guard stops both the requester and the employee the correction is
about from approving it (a colleague filing it for them does not get around it). The
reason text is personal data and never rides in an audit row or event.

**As built (Issue #947, `sql/198`–`sql/199`).** Two refinements of the text above,
both enforced by the database. (1) `source` has a fifth value, `correction`, written
only by an approved correction (the event also carries `correction_id`; the guard
requires the correction to be `approved` and the event to match its kind, instant,
employment and target exactly, once). (2) The stale-time rule is split by source, to
satisfy both the offline-replay rule and the tampering control: a `self`/`supervisor`
event claims "now", so a claimed time older than the tenant skew is **refused**
(`ATTENDANCE_BACKDATED`: use a correction); a `kiosk`/`import` event is a replayed
queue, so a stale time is **accepted** up to 7 days and flagged `late` past 15
minutes (older: refused). The correction row only changes status and that status
must follow the `workflow_approval` verdict, neither the requester nor the employee the
correction is about (the login linked at request time, snapshotted in
`subject_tenant_user_id`, and the one linked now) can be the approver or settle it
(CHECK, trigger over the workflow's decision rows including a delegate acting on
either person's behalf, the chokepoint and the handler; a manager-chain exclusion is
deliberately not part of it), and the workflow instance is started with no
facts. A correction whose proposed instant is further in the future than the tenant
skew is refused at creation with `422 ATTENDANCE_TIME_IN_FUTURE` (the event guard
would refuse it at approval and leave the correction pending for good); the
employment's hire and termination dates are not checked, as the event guard checks
neither for a correction-sourced event. A verdict is applied automatically: the domain-event consumer `hr_workforce.attendance_correction_settler` (#998, ADR-0134) calls the same `settleCorrection` as `POST .../attendance-corrections/{id}/settle` when `workflow_approval` publishes the instance's `approved` / `rejected` / `cancelled` event (the dispatcher runs as `awcms_worker` with the narrow grants of `sql/280`); a refusal leaves the correction `pending` with an `auto_settle_skipped` audit row and the manual route remains. After a successful automatic settlement the consumer queues one e-mail to the requester (#1044): the optional `workflow_notification` capability, an outbox row sent later by `email:dispatch`, one template per outcome (`hr.attendance_correction_applied` / `_rejected` / `_cancelled`, EN/ID) naming the employee and the date and never the reason; the worker's INSERT on `awcms_email_messages` is column-scoped (`sql/302`). The requester may settle their own rejected / cancelled correction (nothing is applied); approving stays segregated. Recording an event for somebody else is audited (every `supervisor` event, and a `kiosk`/`import` event flagged `late`).
Read bases: own (`?mine=true`, every live employment of the caller, so a rehired
person reads the old and the new) and the manager chain below the caller (`?reports=true`)
are ownership grants on the READ routes; a soft-deleted employment breaks the chain.
The permission keys added are `clock.create`, `attendance.create`/`read` and
`corrections.create`/`read`/`cancel`/`approve`. See the module README for the full
list of deferrals.

### 4.3 Geolocation, photo and device evidence

**Owner decision O6 (answered 2026-10-10, awcms-one DoR):** attendance **may**
use **geolocation only** — **no photo, no biometric and no device fingerprint,
ever** — and it is **off by default per tenant**. **Decided in ADR-0138
(Accepted, 2026-10-12) and implemented by Issue #970 (`sql/306`): the tables,
the two permissions (`attendance_evidence.read`, `geolocation_evidence.configure`),
the geofence evaluator and the routes under `/api/v1/hr-workforce/geolocation/*`
exist, and the switch is off for every tenant until a person holding the
dedicated permission enables it with a DPIA reference, a notice and a geofence.**
A position reported by the client is forgeable: the verdict is a supporting
indicator for human review, never proof, and decides nothing by itself.
`attendance_evidence.read` is tenant-wide and HR-only (no supervisor scope
yet). A verdict is purged after its retention period. A granted erasure request deletes
the person's verdicts earlier, in the transaction that approves it, unless a legal hold
applies (#2402, `sql/1160`). A hold covers the table or the tenant, never one person: one
dispute stops the erasure of everybody who has verdicts, and the purge for all, until it
is released. After a merge of two profiles, verdicts on an employment of the merged
profile are not found and leave by retention; no code merges profiles today. To enable the feature a tenant needs its own DPIA (ADR-0138, amendments of
27 December 2026).

`sql/1161` turned every stored switch off once. The migration writes no audit row. An
operator with a connection that is not bound by row security finds those tenants with this
query. Run it at once after `bun run db:migrate` and keep the result: a tenant drops out
as soon as somebody changes its settings.

```sql
SELECT s.tenant_id
FROM awcms_hr_geolocation_settings s
JOIN awcms_schema_migrations m
  ON m.migration_name = '1161_awcms_hr_geolocation_switch_off_once.sql'
 AND m.executed_at = s.updated_at
WHERE NOT s.enabled AND s.updated_by IS NULL;
```

The decision:

- **Verdict-only evidence.** At `clock_in`/`clock_out` only, the server evaluates
  one position sample against a tenant geofence and persists a verdict
  (`inside`/`outside`/`not_provided`) with coarse distance and accuracy bands.
  **No coordinate is ever at rest**, in a log, event, audit row or export. Raw and
  rounded coordinates, a client-side verdict and a raw short-lived window were
  rejected.
- **Separate append-only table** linked to the event (no location column on
  `awcms_hr_attendance_events`), so evidence is purged without touching the
  payroll-relevant event.
- **Off for every tenant**; enabling needs `hr_workforce.geolocation_evidence.configure`
  (not seeded to default roles), a recorded DPIA reference, a published notice
  version and a geofence; audited at `critical`. Disabling is always allowed.
- **Notice acknowledgement** per employee is evidence of notice, not consent as
  the lawful basis; declining records `not_provided` and never blocks clocking.
- **Purpose-limited:** presence at an authorised site only; a non-`inside`
  verdict raises a human-review flag and decides nothing automatically.
- **Read roster:** `hr_workforce.attendance_evidence.read` for HR and supervisors
  in scope, the employee's own rows via `ownershipGrant`; schedulers, cashiers,
  marketers and payroll operators have no path.
- **Retention** by a `data_lifecycle` descriptor created with the table
  (30 / 90 / 180 days min / default / max, hard delete, no archive, legal hold
  overrides), plus a subject-data descriptor for export and erasure (ADR-0094).
- **Explicitly out:** photo, biometric, device fingerprint or network identifiers;
  coordinates at rest; tracking or history; any location outside the two events;
  provider calls; automated adverse decisions; kiosk or import positions.

The photo option (stored through `media_library`) and any biometric or
device-fingerprint option that earlier drafts of this section kept open stay
**removed**: the owner excluded them.

### 4.4 Shifts and conflict detection

`awcms_hr_shift_templates`: `code`, `name`, `local_start` (time), `duration_minutes`
(1–1440), `break_offset_minutes` and `break_minutes` (optional), `time_zone` (IANA),
optional `office_id`, soft-delete. A template is a **pattern**.
`awcms_hr_shift_assignments`: `employment_id`, optional `template_id`, `kind`
(`work`, `time_off`), `starts_at`, `ends_at` (UTC `timestamptz`, half-open
`[starts_at, ends_at)`, `ends_at > starts_at`, work ≤ 24 h, time off ≤ 31 days),
optional single break `[break_starts_at, break_ends_at)` inside the interval,
`time_zone` snapshot, `office_id`, `status` (`draft`, `published`, `cancelled`).
**Materialising** a template into an assignment resolves the local wall-clock to
UTC once, at assignment time, and stores both; editing a template later never moves
an existing assignment. Overnight shifts are intervals that cross midnight, not
date-keyed rows. Time off carries a coarse `time_off_kind` (`leave`, `holiday`,
`other`) and **never a reason**: sick leave is health data.

**Conflict rule.** For one employment, no two assignments with `status <>
'cancelled'` may overlap as half-open intervals, **across kinds** (work over time
off conflicts). Violation is `409 SHIFT_CONFLICT` naming the conflicting assignment
id only. **As built (Issue #946, `sql/184`):** a `BEFORE INSERT OR UPDATE` trigger
takes a transaction-scoped advisory lock keyed on (tenant, employment) and then
refuses an overlapping non-cancelled row (`23P01`, `HR_SHIFT_CONFLICT`); the handler
takes the same lock and pre-checks, so the refusal is a named `409` and not a
poisoned transaction, and a maintenance session cannot create an overlap either. No
`btree_gist` exclusion constraint is used (the extension needs a privileged
`CREATE EXTENSION` no migration in this repo asks for; `sql/171` records the same
decision). Only `published` assignments are visible to the availability port.
A published assignment is cancelled, never deleted.

## 5. The staff-availability port

### 5.1 Purpose and ownership

Booking (Issue #915, ADR-0131) must know when a staff member can be booked. It
reads that through `StaffAvailabilityPort`, never a table, never an event cache of
this family's schema, and never anything near compensation. The port is a pure
TypeScript interface in `src/modules/_shared/ports/staff-availability-port.ts`
(created by the phase 1 PR; imports nothing from any module, ADR-0011); its
adapter lives in `hr_workforce` and reads **only** `awcms_hr_shift_assignments` and
`awcms_hr_employment_terms`. Booking's composition root (its route or job) injects
the adapter.

### 5.2 Contract

```ts
export type StaffAvailabilityQuery = {
  /** Opaque staff references (= employment ids), 1..200, duplicates collapsed. */
  staffRefs: readonly string[];
  /** Window start, INCLUSIVE. ISO 8601 UTC instant ending in `Z`. */
  fromUtc: string;
  /** Window end, EXCLUSIVE. Must be after `fromUtc`; span at most 35 days. */
  toUtc: string;
  /** Optional: only intervals assigned to this office. */
  officeId?: string;
};

export type AvailabilityInterval = {
  startUtc: string; // inclusive
  endUtc: string; // exclusive
};

export type StaffAvailability = {
  staffRef: string;
  /** `unknown` = cannot vouch: not found, other tenant, soft-deleted, not
   *  active anywhere in the window. Indistinguishable on purpose. */
  status: "resolved" | "unknown";
  /** Working time, sorted, disjoint, merged, clipped to the window. Empty when
   *  `unknown`. An empty array with `resolved` means "scheduled for nothing". */
  intervals: readonly AvailabilityInterval[];
};

export type StaffAvailabilityResult = {
  asOf: string; // server instant the answer was computed
  staff: readonly StaffAvailability[];
};

export interface StaffAvailabilityPort {
  getAvailability(
    tx: TenantTx,
    query: StaffAvailabilityQuery
  ): Promise<StaffAvailabilityResult>;
}
```

### 5.3 Semantics (normative)

- **Instants and intervals.** Every instant is UTC. Every interval is half-open
  `[start, end)`: inclusive start, exclusive end. Two intervals where one's end
  equals the other's start are **adjacent and merged**, so a consumer never sees a
  zero-width seam. The window is half-open the same way; results are **clipped**
  to it.
- **No local dates cross the port.** The consumer converts a business-local day to
  UTC itself; the port neither accepts nor returns a local date or a zone, so the
  Indonesian zones (WIB UTC+7, WITA UTC+8, WIT UTC+9) and any future DST rule are
  the consumer's concern and cannot disagree between the two sides. Assignments
  were resolved to UTC at creation (§4.4), so a later template edit changes nothing.
- **What counts as working time.** The union of `published`, non-cancelled `work`
  assignments, **minus** the union of `published` `time_off` assignments and
  **minus** each assignment's break, for employments whose terms are `active` at
  that instant. `on_leave`, `suspended` and `terminated` terms contribute nothing.
- **Fail-closed.** Anything the adapter cannot vouch for is `unknown` with empty
  intervals. There is no "available by default" and no distinguishing "does not
  exist" from "not active" (no existence oracle).
- **Bounded.** At most 200 staff and a 35-day window per call; larger asks are a
  `RangeError`-class refusal the caller must split. Result size is bounded by
  staff × assignments in the window.
- **No payroll exposure, structurally.** The result has three fields per staff
  member: `staffRef`, `status`, `intervals`. No name, office, template code, kind
  label, grade, rate or any HR attribute. The adapter's SQL names only the schedule
  (`awcms_hr_shift_assignments`), the terms (`awcms_hr_employment_terms`) and the
  employment header (`awcms_hr_employments`, because soft-delete lives there; none
  holds a name or a rate); a test fails if it ever names a compensation, payroll or
  commission table. The port reads, so it carries no write and no event.
- **Authorization and audit.** The port authorizes nothing and audits nothing
  (as `InventoryLedgerPort` documents): the consumer's composition root authorizes
  _its own_ permission before calling. The call runs in the caller's tenant-scoped
  `tx`, so FORCE RLS applies.
- **No hold.** The answer is a read, not a reservation. Booking must re-check at
  commit; `asOf` lets it tell how old the answer is. `awcms.hr.shift.assigned`
  (§10) lets it invalidate.

### 5.4 Consumer duties

Resolve display names through its own resource or `profile_identity`, never from
this port. Treat `unknown` as unbookable. Do not infer a person's absence reason
from a gap. Never log the full result with staff references at `info`.

## 6. Commission design (phase 2)

### 6.1 Rules and the accrual ledger

`awcms_hr_commission_rules`: `rule_key`, `version`, `status` (`draft`, `published`,
`retired`), `effective_from`, `effective_to`, `calculation` (`percent` of a base
amount, or `fixed` per unit), `rate` or `fixed_amount`, `currency_code`,
`rounding_mode`, `source_type` it applies to. Published and retired versions are
**immutable** (trigger); change is a new version. The rule applied to an accrual is
the one **effective at the event's `occurred_at`**, never `now()`.

> **Landed in #950 (rules only).** `percent` and `fixed` (per whole unit) exist,
> plus an optional floor and ceiling applied to the rounded amount; `status`
> moves `draft` → `published` → `retired` (a draft may also be retired); a
> published window may not overlap another published version of the same rule
> (trigger, advisory-locked). Evaluation is the pure
> `src/modules/hr-commission/domain/hr-commission-evaluation.ts` (`bigint`
> decimal strings, no tiers, no expression language). The ledger below landed in #951.
>
> **Landed in #951 (the ledger, without reversal).** `awcms_hr_commission_accruals`
> and `awcms_hr_commission_transitions` (`sql/188`; permissions `sql/189`);
> `operation` is `accrue` only for now and `amount` is therefore non-negative (a
> reversal's negative row is the next step). The status machine is `pending →
approved → payable → paid`, and `voided` from `pending` or `approved`; the log is
> written only by the accrual's own triggers, so status and log cannot diverge.
> **Back-dated rules (decided in #951, `sql/187`):** the rule is selected by the
> event's own date, so publishing a version whose window starts before today (UTC)
> changes which rule applies to events not yet accrued; such a publish needs a
> `backdatedReason` (409 without), the database stamps `publish_backdated` and
> refuses a publish without a reason even if the application is bypassed, and the
> audit row carries only the flag. Existing accruals cite their rule by foreign key
> and never change. **PS-19** is designed for, not built: `paid` is terminal and
> reached once, a partial index serves `FOR UPDATE SKIP LOCKED` selection of
> payable accruals, and a reversal never re-opens its original; the claim record
> belongs to #962. Not yet: reversal, the `awcms.hr.commission.*` events, own-read
> and the `office` scope.

`awcms_hr_commission_accruals` is the ledger. The monetary facts —
`employment_id`, `rule_id` and `rule_version` snapshot, `source_type`,
`source_ref`, `source_line`, `operation` (`accrue`, `reversal`), `base_amount`,
`rate` snapshot, signed `amount`, `currency_code`, `occurred_at` — are
**immutable**. Only `status` and its stamps advance, by a transition trigger.
`awcms_hr_commission_transitions` is the append-only log of who moved what when.

### 6.2 Exactly-once accrual

Unique key `(tenant_id, source_type, source_ref, source_line, employment_id,
operation)`. A downstream adapter calls a port (`src/modules/_shared/ports/commission-accrual-port.ts`)
with the source identity; posting an existing identity with the same canonical
request returns the original (`replayed: true`); a different amount or rule for the
same identity is `409 SOURCE_CONFLICT`. `employment_id` is in the key so one source
line may be split between staff, each accruing once. The ledger **trusts the
caller's source** exactly as the inventory ledger does (it can prove a source was
not posted twice, not that the order exists): verifying the order is real, paid and
belongs to the actor is the adapter's duty, written into the port documentation.
The `Idempotency-Key` header is additionally required on HTTP accrual endpoints.

### 6.3 Lifecycle and reversal

See §8 for the diagram. `pending → approved` (a manager other than the
beneficiary), `approved → payable` (`release`), `payable → paid` (recorded by
`accruals.pay`, or by a finalized payroll run in phase 3). `voided` is from
`pending|approved` only: no money was committed, no compensation row. After
`payable`, an error or a refunded sale is a **reversal**: a **new** accrual with
`operation = reversal`, negative `amount`, `reverses_accrual_id`, under its own
source identity; the original's monetary facts are untouched and its status is
stamped `reversed`. A reversal of an already-`paid` accrual is netted by the next
payroll (a negative line), not clawed from a closed run. Reversal is once per
accrual (partial unique index) and a reversal is not reversible.

**Voiding by source identity (Issue #1109).** `CommissionAccrualPort.void` reverses
the accrual of a `(source, employment)` for a consumer that voids, refunds or
cancels the sale, without the consumer knowing this module's ids. A `pending` or
`approved` accrual goes to `voided` (outcome `voided`; the audit row, the
`awcms.hr.commission.voided` event and the transition-log row are written in the
caller's transaction); a replay is `already_voided` and writes nothing; an unknown
source is `not_found`. A `payable` or `paid` accrual is **refused as `period_closed`**
and nothing is written: until the reversal row above exists there is no way to
reverse money payroll may already hold without breaking PS-19, so the closed case is
refused and handed to a human, never silently voided. Port contract:
`commission_accrual` 1.1.0. Details: `src/modules/hr-commission/README.md`.

**The beneficiary's login is snapshotted (Issue #1019, `sql/236`/`sql/237`).**
Separation of duties needs to know who the beneficiary is. The employment's login
(`tenant_user_id`) can be unlinked and relinked by whoever holds
`hr_workforce.employments.assign`, so an accrual stamps the login at birth
(`beneficiary_tenant_user_id`, set by trigger; a writer-supplied value is discarded;
immutable like every monetary fact), and approve, release and pay are refused for
BOTH the snapshotted and the current login. When the employment has neither a linked
login nor a snapshot the beneficiary cannot be identified, and the transition is
refused (**fail closed**, `409 BENEFICIARY_LOGIN_UNRESOLVED`) until a login is linked;
`void` stays allowed. Consequence: commission for an employee without a login cannot
be approved, released or paid until one is linked.

### 6.4 Boundaries

This is **employee commission**: the beneficiary is always an employment (so there
is a person with identity, an office and a manager). Affiliate or referral payouts
have an external beneficiary, other terms and another module's ledger; at most this
design is a pattern they may copy. **Source-event consumers** — a paid order line,
a completed reservation — are **downstream adapters** in the consuming repository;
this family imports neither commerce nor booking, and the adapter, not this module,
decides which events are commissionable.

**A consumer with no signed-in person (a domain-event consumer, ADR-0147,
Issue #1189).** A consumer that runs in `domain-events:dispatch` runs as
`awcms_worker`, which the payroll boundary forbids any privilege on an accrual. It
therefore does not call `CommissionAccrualPort`; it submits a request to the
`hr_commission`-owned intake queue `awcms_hr_commission_intents` through the port
`commission_intake` (one `INSERT ... ON CONFLICT DO NOTHING`; `INSERT` is the
worker's only privilege on the table, and it reads only the one-boolean switch
`commission_intake_enabled`, default off per tenant, changed by the high-risk
`hr_commission.intake.configure`). The job `hr-commission:intents:post`, which runs
as `awcms_app` every minute, claims the rows (`FOR UPDATE SKIP LOCKED` with a
lease) and posts each through the same posting core (`accrueCommission` /
`voidCommissionBySource`) in a tenant transaction with the stored actor, so the
audit row, the `awcms.hr.commission.voided` event and the transition log are the
synchronous path's own. A request is `posted`, `refused` (a business refusal such
as `source_conflict`, `no_effective_rule` or `period_closed`: terminal, listed for a
human at `GET /api/v1/hr-commission/intake/exceptions`, outcome code and masked ids
only) or, after eight transient failures, `failed`. A redelivery of the same
request is a `duplicate`; a replay after a crash is the ledger's own `replayed`.
Settled rows are purged after 30 days, `refused` and `failed` rows after 90 (floor 7, ceiling 90, clamped at run time). The worker's own claim about who acted is never trusted: the poster stamps the tenant's configured **intake system actor** (named when the switch is turned on) on the ledger and the audit, and posts a void only for an accrual this intake itself created. The boundary, its
worker allow-list, `PAYROLL_CATALOG_EXEMPTIONS` and `commission_accrual` 1.1.0 do not
change. Decided by [ADR-0147](../adr/0147-event-driven-commission-accrual-enters-through-an-intake-queue-posted-by-an-app-role-job.md)
(Issue #1138); built by Issue #1189 (migrations `sql/316` and `sql/317`); the
module README has the map. The downstream adapter (`ahliweb/awcms-one#391`) is not
in this repository.

## 7. Payroll design (phase 3)

### 7.1 Compensation and payout accounts

`awcms_hr_compensation`: **append-only, effective-dated** versions per employment —
`effective_from`, `pay_basis` (`monthly`, `daily`, `hourly`), `base_amount`,
`currency_code`, `status` (`proposed`, `approved`, `rejected`), `proposed_by`,
`approved_by`. A change is proposed by one person and approved by a different one
(self-approval guard); `approved_by <> proposed_by` is also a CHECK. A version whose
`effective_from` is on or before the last day of **any locked** period is refused: it
would be the pay in force in that period. **Built (#957, first slice)** with four
details this pack did not settle. A date in the past needs a reason code, when it is
proposed and again when it is approved; there is no separate `backdate` permission.
"The past" is before today in the time zone of the tenant. Several approved versions may
share a date: each version has a number that counts up per employment, and the highest is
in force, which is how a wrong amount is corrected. A proposal can be
rejected or withdrawn at any time, but never by the person it pays.
**The approver needs two permissions.** `compensation.approve` decides,
`compensation.read` shows the amount. A person who holds only the first decides without
seeing what is decided, so give both to whoever approves pay.
`awcms_hr_payout_accounts`: bank or wallet reference per employment, classification
`sensitive`; decided by [ADR-0137](../adr/0137-payout-account-encryption-at-rest-and-keyed-hashing.md): the account number is stored only as AES-256-GCM
ciphertext with the key id inside the value and the row bound as associated data,
a keyed tenant-bound HMAC (`account_hash`, separate key ring) for equality lookup,
and a mask; there is **no plaintext `normalized_value` column** (unlike the supplier
identifier pattern of ADR-0128, whose unkeyed hash is not reused here).

**Built (#959, `sql/1390`, `sql/1391`): table, routes and keys, switched off.** There is no
screen, and no run, payslip or payment reads an account yet.

- **Two people put an account in force (PS-12).** `payout_accounts.update` adds a proposal;
  another person with `payout_accounts.approve`, an enrolled factor and a fresh step-up
  approves it, and the account it replaces is retired in the same transaction. The person it pays
  does neither and does not retire it. A proposal is also refused at the approval when the
  employment was linked to its proposer later: withdraw it, and somebody else adds it again.
  The mode of §7.5 does not relax this. One person can retire an
  account alone: no money goes anywhere, but the employment is left without an account.
- **The approver types the number again** from the source document (owner decision, 31 December 2026). The server compares its keyed hash with the stored one; the answer and the audit rows never carry a number, typed or stored. A number that does not match is `409 PAYOUT_ACCOUNT_NUMBER_MISMATCH` and writes an `approve_mismatch` row. One login gets `PAYOUT_APPROVAL_MISMATCH_LIMIT = 5` of them per rolling hour; after that every approval of that login is `429` and nothing is compared. The limit is per login, not per account. A match does not prove that the document is right.
- **Whoever has revealed the number may not approve it** (owner decision, 1 January 2027), under any login of the same person: `403 PAYOUT_ACCOUNT_REVEALED_BY_APPROVER`, audit row `approve_after_reveal`. A reveal of this proposal is answered before the number is compared. A reveal of the same number on another row, retired ones too (adding a number again can make a new row), is answered after the number matched, so it does not say which proposals share a number; bank and wallet rows both count. Reveals and approvals of one tenant do not run at the same time (an advisory lock), so a reveal sent together with the approval counts. "Ever" lasts as long as the audit rows of the reveals are kept (`AUDIT_LOG_RETENTION_DAYS`). Somebody who typed the number when adding it, and did not reveal it, is not covered.
- **The proposer and the approver are not paid to it for somebody else** (owner decision, 1 January 2027). The approval is `403 PAYOUT_ACCOUNT_NOT_INDEPENDENT` when the proposer or the approver has a payout account with the same number on an employment of theirs, live (proposed or approved) or retired after it was in force (a withdrawn proposal does not count), and the account being approved is for a different profile. "Theirs" is an employment that pays them, or whose linked login, now or last, is the same person. `acknowledgeSharedAccount` does not lift it. It is asked only after the number matched. The answer does not say which of the two, or who else has the number; an approver who is not paid to it can still infer that it is the proposer. The `approve_not_independent` audit row records which (`proposerHasIt`, `approverHasIt`). The way out is another approver, or, if the proposer has it, withdrawing the proposal so that another person adds it. Only accounts the system holds are seen: one that was never entered is not found. An open proposal with that number on an employment of the approver is enough to block that approver until it is withdrawn; the refusal is audited. The shared account warning of the next item counts the same rows.
- **The same account for two employees is allowed** (owner decision, same day). An approval of such an account is first answered `409 PAYOUT_ACCOUNT_SHARED_UNCONFIRMED`, and goes through with `acknowledgeSharedAccount: true`. The answer does not say who the other employee is. A second employment of the same profile does not count. It is asked only after the number matched. The unconfirmed answer writes an `approve_shared_unconfirmed` row, and the `approved` row says with `sharedWarningGiven` whether this login had got it for this account before it acknowledged.
- **"The same person"** means a login that shares the login, the profile or the principal
  directly, over one step. For the person who is paid it also covers the one login that was
  linked last before. An earlier one, or a login that shares none of these, counts as
  somebody else.
- **A bank code is readable**, so one with more than four digits is refused, except a BIC of
  eight or eleven characters. That keeps most account numbers and every IBAN out of it.
- **Removal is `retired_at` with a reason code.** No route deletes a row. The owner decided on 31 December 2026 how long a retired row is kept: as long as the payroll records that used it, and 180 days for one that never paid anybody. **The 180 days are built** (`sql/1600`, job `hr-payroll:payout-accounts:purge`). A row goes when it was retired 180 days ago or longer and never paid anybody: a proposal nobody approved, or an account for which no run with a line of the employment was approved before it was retired, leaving out runs recorded paid or cancelled before the account came into force. A payslip names the account approved when it was derived (#961); the purge does not read it, so every other row is kept as before, also one that in fact paid nobody. A legal hold on the tenant or an `hr_payroll` descriptor, or a processing restriction on the person, keeps the row. The database asks the same question on every `DELETE`; the worker role holds nothing on the table and gets a count, from a function owned by the `NOLOGIN` role `awcms_payroll_retention`, which holds only the columns it reads and one `DELETE` (ADR-0175, amendment of 2027-01-02). The web role cannot delete. The job asks the payroll addendum gate first and does nothing while payroll is switched off. It writes an audit row with the count only. A purged row also leaves the checks at approval: a later account with the same number is no longer compared with it, and a reveal of it no longer stops the person who revealed from approving that number. **Not built:** the purge of an account that paid, or might have, together with the payroll records (#1447).
- **Adding always answers the same `202`** with the same body, without an id, also when the
  account is already known. The time to answer is not made equal. The audit row says whether this or another employment has it. An account on two employments is recorded and not refused; the approver is warned, as above. Whoever holds `read` as well can still see in the list whether a row
  appeared.
- **Reveal** opens one number per call. It needs `payout_accounts.reveal`, an enrolled
  factor, a fresh step-up and a reason code. One login gets `PAYOUT_REVEAL_LIMIT = 10` per
  rolling hour, counted from its own audit rows; the next is `429`. Each reveal writes a
  `warning` row with who, which account and why. The number exists only in that answer
  (`no-store`).
- **Keys.** `HR_PAYOUT_ENCRYPTION_KEYS` and `HR_PAYOUT_HASH_KEYS` are two rings that share no
  key. Without a usable pair, adding, revealing and re-keying answer
  `503 PAYOUT_ENCRYPTION_UNAVAILABLE` and store nothing; the masked list works.
- **Rotation.** Two steps. First add the new key as the **second** entry of the ring
  (the first key still writes), deploy everywhere, so every process can read rows under
  the new key. Then move the new key to the **first** place, deploy, and call
  `POST /payout-accounts/rekey` in **every tenant** until `next` is `null` and `remaining` is 0. `bun run security:readiness` counts the rows per key id over all tenants. Remove an old
  key only when no row and no retained backup needs it. A row that cannot be opened is
  left as it is and stays in the count.
  - **A suspended tenant, and one where the module is disabled, is refused** (`403`), and so
    is every tenant while payroll is switched off in the deployment. Its rows need the old key until it is active again and moved. Rotate before you disable.
  - **Never reuse a key id for another key.** Rows are found by their key id: old rows would
    be taken for current, and no reveal could open them.
  - **`duplicate` above 0**: another live row of the same employment has this account under
    the new key. It needs a hash key that was removed too early, or a process that still ran with the old keys while others used the new one. Find the employment with two
    live rows and the same mask, retire one of them and call the rotation again.

**What this does not stop.** Whoever can run SQL as `awcms_app` chooses the actor the
triggers read, so that session can add an account as one person and approve it as another.
It has no key: the reveal refuses a value it wrote itself. It can also overwrite a stored
ciphertext, and then the number comes back only from a backup or by entering it again. Whoever can read the environment
of the web process has the keys. And #960 still has to refuse or flag a run whose
employment changed its account after the approval.

### 7.2 Periods, runs, lines, payslips

`awcms_hr_payroll_periods`: `period_key` (`2026-10`), `starts_on`, `ends_on`,
`pay_date`, `status` (`open`, `locked`, `voided`), lock and void stamps. **A tenant has one calendar**: one
period per month key, at most 62 days long, never overlapping; the calculation of a regular run
also needs it to be exactly one month (§7.3). **A tenant with both
weekly and monthly staff is not supported yet.** A period cannot be edited or deleted. A
mistyped one is **voided** while it is still open, with a reason code
(`POST /periods/{id}/void`, permission `periods.create`): its month and its days are free
again, the row stays in the list, and it closes no date. Voiding is final. A
period is locked (`POST /periods/{id}/lock`, permission `periods.lock`) only when its last
day is today or earlier and every earlier period that is not voided is locked. A lock closes
every date before the end of the period, so a lock on a mistyped far period would close them
all. Every run in it is paid, reversed or cancelled, or is a finalized reversal; a finalized
run that was not paid still counts as open. In strict mode the person who locks did not
prepare, approve, finalize or pay a run of the period. The database refuses a lock with a
draft, calculated or approved run; the route checks the other conditions, under the lock
that every new run and period waits for. A period may be voided only while no
run refers to it, in any state, a cancelled run included: a run must not lose the month it
was made for. The database refuses it.
**There is no unlock**; a
mistake in a locked period is corrected by reversal, with the correction flowing as
adjustment lines into the next open period. `awcms_hr_payroll_runs`: `period_id`,
`run_no`, `kind` (`regular`, `off_cycle`, `reversal`), `status`, the ids of the
**rule versions** and compensation versions used (snapshot), counts and totals
(`numeric`, decimal strings on the wire), and one actor stamp per transition.
`awcms_hr_payroll_run_lines`: `run_id`, `employment_id`, `element_code`,
`element_kind` (`earning`, `deduction`, `employer_contribution`, `withholding`),
`amount`, `basis`, `rule_version_id`, plus the **non-personal inputs** used (worked
minutes, unit counts) — never a salary copy beyond the amount itself.
`awcms_hr_payslips`: one per employment per run, derived at finalization,
**immutable**, `released_at` (stamped when the payment is recorded; an employee sees it
only from then), `acknowledged_at` (section 7.6). A payslip's detail is read from the
lines. A regular payslip is unique per `(tenant, period, employment)` while not reversed:
an employee is paid once per period per regular run.

**Built (#957, second slice, `sql/1153`): runs, lines, deduction types and the event log.**
The tables hold the rules of §7.4, §7.5 and §8 as triggers and constraints. The
routes of the lifecycle are below. A line can name the rule version it used (§7.3). The
reversal (`sql/1154`) is in §7.4.

- A run is born an empty draft of an open period. A line is added or removed while the run
  is draft or calculated and is never edited. An update that leaves a calculated run
  `calculated` is a new calculation: it raises the revision.
- **A removed line stays in the table** with who removed it and when (`removed_at`,
  `removed_by`). It counts in no total and no check, except that its author and whoever
  removed it prepared the run. Nothing deletes a line. Removing a line and writing the same
  one again blocks the approval until the run is calculated again.
- The database adds up the lines. Nobody can be paid less than nothing, and an employee is
  in one regular run per period.
- **A deduction names a published deduction type** (`awcms_hr_payroll_deduction_types`,
  L-C4). The tenant writes the legal ground and says whether one document covers every use
  or each line names its own. A second person publishes it. Publishing and retiring need a
  recent step-up, as approving pay does (ADR-0141 section 6 names only the latter);
  rejecting a pay proposal does not. The product ships no type.
- Every step of a run writes one row in `awcms_hr_payroll_run_events` from a trigger,
  without an amount. The database refuses an event that does not repeat the run it belongs
  to, wherever it comes from.
- **The application writes runs and events** (`sql/1400`), **inserts lines** (`sql/1460`),
  marks them removed on a recalculation (`sql/1530`) and only reads netting approvals. The
  right on a run is for the whole row;
  the trigger refuses every step that is not in §8 and every figure or stamp that was sent.
- **No purge can pass these triggers yet.** The ten-year removal needs its own way through
  them (#1447).

**Built (#960, first slice, `sql/1400`): the steps of a run as API routes.** Create an
empty draft, cancel, approve, finalize, record the payment, request a reversal, lock a
period, list the events of a run.

- **A reversal is calculated** by the second slice (below), **a regular run** by the sixth
  (§7.3). No route calculates an off-cycle run, so such a run can only be cancelled.
- Approve, finalize and pay name the `calculationRevision` that was read. Another one is
  `409`. The database asks this for the approval and the finalization; for the payment only
  the route does.
- A step waits for the row of the run, so of two people who take the same step one succeeds
  and the other gets `409`.
- Approve, finalize, pay and reverse need an enrolled factor and a recent step-up
  (ADR-0141 §6). The lock of a period cannot be undone, so a person who has an enrolled
  factor needs a recent step-up for it too (ADR-0141 §4); enrolment is not required, and the
  audit row then says `not_enrolled`. Create and cancel ask for neither: they move no money,
  and a cancelled run is replaced by a new draft.
- **Who may not cancel a reversal.** Cancelling a reversal keeps the original payment
  standing, so neither a person the original run pays nor the person who paid it may cancel
  it, and whoever cancelled a reversal of a run does not record the payment of that run. The
  database holds both rules (`awcms_hr_payroll_runs_people_guard`, `sql/1400`).
- The original payer may finalize the reversal of their own payment.
- A mutation answers with a masked receipt: no total, no count, no person. The events show
  who took each step and need `runs.read`; each read is recorded.
- A payment is a recorded fact. The route calls no bank.
- **Later slices of #960:** the calculation of an off-cycle run, payslips, the netting of
  claims and its approval, the replacement run, reconciliation, the attendance and commission
  ports, and the late payment.

**Built (#960, second slice, `sql/1460`): the calculation of a reversal**
(`POST /runs/{id}/calculate`, permission `runs.calculate`).

- It takes no body. In one transaction the database copies the negation of every live line
  of the original, adds one claim (`recovery`, `overpayment`, basis `original_net`) per
  employee over what they received when the original was paid, and moves the run to
  `calculated`. No amount passes through application code, and no rate or rule is applied.
- Only a `draft` run of kind `reversal`: another kind is `409 RUN_CALCULATION_NOT_AVAILABLE`,
  another state `409 RUN_INVALID_STATE`. It is calculated once, because the original is frozen.
- Refused for the requester (R × C) and for a person the run pays. The requester check, the
  payee check and the exact negation are held by the triggers of `sql/1154` too.
- No step-up and no enrolled factor: the permission is not one ADR-0141 §6 lists. Approving
  and finalizing the reversal ask for both.
- **Not covered:** a rate limit or a cap on the lines of one calculation (finding PS-16).
  The size is that of the original run, and a calculation that outlasts the statement
  timeout writes nothing.

**Built (#960, third slice, `sql/1470`): a payout account that changed after the approval
(PS-12; owner decision, 1 January 2027).** `finalize` and `pay` answer
`409 RUN_PAYOUT_ACCOUNT_CHANGED`.

- **Changed** means: for an employment the run pays (its live lines net more than zero), an
  account was put in force after `approved_at` of the run, or one that was in force was
  retired after it. A first account and the same number added again count. A proposal that
  was not approved and a key rotation do not. A change between the calculation and the
  approval does not.
- A reversal moves no money and is never refused.
- **The way out is a new run, only if no money was sent.** No step leads from `approved` or
  `finalized` back to `calculated`. An approved run is cancelled; a finalized one is reversed.
  The new run is calculated and approved. A period with a reversed paid run takes no new
  regular calculation until the replacement run is built (§7.3).
- **Money already sent but not recorded.** `pay` records a transfer made outside the system,
  so record it together with the transfer. If the money went out first, do not cancel or
  reverse: the system sees an unpaid run, the reversal holds no claim, and the new run pays
  everyone again. **Open question, to decide before payroll is switched on:** how a payment
  already made is recorded when this rule refuses it.
- The answer and the audit row (`hr_payroll.run.payout_account_changed`, `critical`, with
  the run, its period and the step) name no account and no employee. Who changed which
  account is in the audit rows of the accounts.
- **Concurrency.** Approve, finalize and pay take a share lock on the employments of the
  run, which every writer of a payout account locks first. A step waits for a change that is
  being written; a later change is stamped later. A change after the payment is not covered
  by anything here.
- **Limit: key rotation.** A rotation rewrites the stored number and no stamp, so the rule
  does not look at it. SQL run as the application role can overwrite a ciphertext as if it
  were a rotation (`sql/1391`); that is not seen here.
- **Limit: wall clock.** The rule compares timestamps of the database server
  (`clock_timestamp()`). If the clock is set back, or a failover lands on a server whose
  clock is behind, a change made after the approval can carry an earlier time and be missed.
- A payslip records the account approved when it was derived (#961, section 7.6), not the
  one the calculation saw. A line records none.

**Calculation reads attendance and commission as snapshots**: attendance summary
(worked and overtime minutes) and payable commission accruals are read **through
two family-internal ports** (shape deferred to the phase 3 PR) at calculation time
and recorded on the lines. A later attendance correction never alters a finalized
run; it flows into the next period.

### 7.3 Rules as effective-dated data

`awcms_hr_pay_rule_sets` / `awcms_hr_pay_rule_versions` follow the tax module's
pattern (ADR-0127): a version is immutable once published, effective-dated, and
published by maker/checker. Versions draw from a **closed set of calculation
kinds** — `fixed`, `percent` (with floor/cap), `progressive_bracket` (marginal
tiers), `lookup` (a category and a base range select a rate) — over named
components of the run (gross, taxable base, contribution base). There is **no
expression engine and no `eval`**. The engine is **jurisdiction-neutral**: it
contains no rate, no ceiling, no category and no regulation name.

**Indonesian profile (rule data, not constants).** The issue names PPh 21 under
PMK 168/2023, PP 49/2025 and BPJS. This pack does not assert their content: the
parameters (monthly withholding brackets by status category with a periodic
true-up, contribution rates and salary ceilings, overtime multipliers, holiday
allowance) must be **transcribed from the regulation text by a named reviewer,
with the citation and effective date stored on the version**, and a later
regulation arrives as a **new version**, never an edit. **Owner decision O4
(answered 2026-10-10, awcms-one DoR): the Indonesian payroll profile is owned by
each consumer.** Upstream ships **only the engine and effective-dating** and
**no Indonesian rates, ceilings, categories or regulation text** — not as seed
data and not as a data package of this repository. A consumer that needs the
profile authors it as rule versions in its own repository under the provenance
rule above (a named reviewer, the citation and the effective date on each
version) and is responsible for its content. Only users of the tenant publish a version;
the operator may prepare a draft (ADR-0201). The scope of that profile (PPh 21
only, or BPJS, overtime and holiday allowance as well) is therefore the
consumer's decision, not an upstream one; the regulations named above describe
what a consumer's profile would transcribe and are not a commitment of this
pack.

**Added on 27 December 2026 (ADR-0201); built in parts below (#958).** Each rule kind
stores a `selection_basis`: the due date for tax, the work period for wage and overtime,
the contribution month for BPJS. A version has a nullable `effective_to` and a
`transition_note`; a period without a version makes the run fail closed. Rounding can
also apply to an intermediate base, with a unit such as 1,000. Publishing a version dated
inside a finalized period lists the affected runs and requires a recorded decision for
each. The screen says: "The platform ships no rates. The employer checks and publishes
every rule and stays responsible to employees, the tax office and BPJS."

**Built (#958, first part, `sql/1240` and `domain/hr-payroll-pay-rules.ts`).** The two
tables and a pure engine.

- A set holds a code and its `selection_basis` (`due_date`, `work_period`,
  `contribution_month`). A version is a draft that only its author edits, is published
  by a second person (neither the author nor the last editor, also behind another login),
  and then never changes. Each edit of a
  draft raises `revision`, for the publish route to name what was read.
- **At most one version is in force by the order of selection**, not by an overlap
  trigger as said above: among the published versions that start on or before the date,
  the latest `effective_from` wins, then the latest publication. A published row is never
  closed or rewritten, so a wrong version is corrected by another one with the same start.
  `effective_to` is exclusive; an ended winner leaves nothing in force, and an earlier
  version does not come back. The engine refuses two versions with one start and one
  publication time, and any date that is not a real calendar date.
- A work period or a contribution month needs ONE version for all of its days. When the
  rules change inside it, the engine stops. Which day would otherwise decide, or how to
  split a period, is not decided.
- A percentage rule has bounds for the base and for the result; rounding (`half_up`,
  `half_even`, `down`, `up` to a multiple of a unit) applies to the base and to the
  result. Rates are fractions. A lookup applies the rate of its row to the whole base.
- **Built (#958, second part, `sql/1350`).** A run line has an optional
  `rule_version_id`. The database accepts a published version of the tenant only, a line
  of a reversal repeats the version of the line it negates, and the line is never edited,
  so a later version cannot change a finalized run. The totals digest of a run
  covers the recorded version (`sql/1351`). Publishing writes `content_digest`,
  a SHA-256 over the terms, and a new line is refused when the terms no longer match it.
  The digest shows an edit by a privileged role that left it behind, not one that also
  rewrote it.

**Built (#958, third part, `sql/1380`, `sql/1381`): writing rules, and the decision on
finalized runs.** The routes are under `/api/v1/hr-payroll/pay-rule-sets`, with
`rules.read`, `rules.create` and `rules.publish`. The terms are read by the engine on the
draft and again on the publication.

- **One statement publishes a version:** a row in `awcms_hr_payroll_rule_publications`,
  which names the revision that was read. Who published and when is on the version. A row
  is never changed or deleted.
- **What stops another way to publish, and what does not.** A version changes to published,
  and a decision is written, only from inside a trigger. So a statement that a caller sends to
  those tables is refused, also one of their owner. SQL that somebody sends with the login
  of the application itself is not stopped by that: a trigger on a temporary table is a
  trigger too. It can publish a version without decisions, and write a decision without a
  publication. The database refuses the author, the last editor and a support session as the
  **named actor**, and a session that sends its own SQL also chooses that name. No route
  sends such SQL.
- **Exactly one decision per affected run that is finalized by then.** Affected are the
  finalized or paid runs, not reversed, whose period has its last day that counts on or
  after the start of the version. That day follows the `selection_basis` of the set:
  - `work_period`: the last day of the period;
  - `due_date`: the later of that day and the pay date, because a run of an earlier period
    can be paid after the start;
  - `contribution_month`: the last day of the month of that later date, because a version
    has to hold for the whole month and which month a run belongs to is not recorded yet.
- **The end of a version does not shorten the list.** No earlier version comes back when one
  ends, so it leaves every later period without a rule.
- **What is recorded:** `no_correction` or `correct_by_reversal` with a reason of 3 to 250
  characters, in
  `awcms_hr_payroll_rule_run_decisions`. If one is missing or too many, the answer is
  409 with the runs: id, period and state, no person and no amount. The database makes the
  same check under the lock of a finalization, so a run finalized at the same moment
  cannot slip through.
- **The test is on the period, not on the lines.** A rule that is new, or that a run failed
  to use, leaves no trace in the lines, and exactly those runs may be wrong. So the list is
  wider than the runs whose amounts change; `no_correction` is the answer for the rest.
- **A decision is a record. It starts no reversal**; whoever holds `runs.reverse` does that
  (#960). **Do not name a person in a reason or a citation:** both are kept as long as the
  version, and no erasure reaches into them.
- **Limits in the database:** 200 sets per tenant and 500 versions per set. The API
  accepts at most 200 decisions per publication; a version that affects more runs needs a later start.
- **Only a user of the tenant publishes.** A support session is refused at the access check
  and by the trigger. **An operator who holds an ordinary login of the tenant cannot be told
  apart**: nothing in the schema marks one. Not giving an operator `rules.publish` is a duty
  of the tenant.
- A draft cannot be discarded: the database never deletes a version. It stays unused.

**Open, to be decided:**

- **For #960:** a run that was calculated or approved before a publication and is finalized
  after it is not in the list. The finalization has to check that the versions of its lines
  are still in force.
- **For #960:** which contribution month a run belongs to. Until it is recorded, the latest
  month it can be counts, so the list can hold a run that is not affected.
- **For #960:** which due date a run has. Until it is recorded, the planned pay date counts, so
  a run that is paid later than planned, after the start of a version, is not in the list.
- **An option, not built:** a function with the rights of its owner (`SECURITY DEFINER`) that
  publishes, with the UPDATE of the state and the INSERT of a decision taken from the login of
  the application. It closes the way through a temporary table named above. It also needs an
  entry in the reviewed list of such functions of the payroll boundary, so it is a decision of
  its own. Taking the right to create temporary tables from that login closes the same way.
  Neither stops a session from choosing the actor.
- The limits of 200, 500 and 200, the 250 characters of a reason (200 decisions of that length
  fit the body limit of 128 KiB in a script of two bytes per character), and who may read the affected runs (now: whoever may
  publish), are choices of this change.
- How long a set, a draft, a version no run used, a publication and a decision are kept:
  ADR-0201 lists none of them. Nothing removes them (§10).

**Built (#960, fourth slice, `sql/1490`): a rule set declares its element (owner decision,
1 January 2027).** A new set names `elementKind` (`earning`, `deduction`, `withholding` or
`employer_contribution`; `deduction` since `sql/1510`) and `elementCode` besides its code and
`selection_basis`. The database requires both, reserves the code `base_pay`, never changes
them, and refuses a run line that names a version of the set with another kind or code. A set
created before `sql/1490` has neither and cannot get one.

**Built (#960, fifth slice, `sql/1510`, `sql/1511`): what a calculation has to be told.**
The calculation of a regular run reads them.

- **Bases.** A new `earning` set states `countsInGross` and `countsInTaxable`. Another set
  may state `ruleBase` (`gross` or `taxable`), and has to before it takes a rule other than
  `fixed` (409 `PAY_RULE_BASE_REQUIRED`, and a trigger). A set is never changed, so one
  created without these has to be retired and replaced.
- **Deductions.** A `deduction` set takes the code of a published deduction type with
  `evidenceScope` `type`. This is checked by the route when the set is created, not by the
  database, and a calculation has to ask again.
- **Calculation settings.** `GET`, `PUT /pay-calculation-settings` (`rules.read`,
  `rules.publish` with a step-up): whether `base_pay` counts in the gross and the taxable
  base, and the unit a prorated base pay is rounded to, half up. There is no default. A
  support session cannot set them.
- **Retirement.** `rules.retire` (high-risk, enrolled factor, recent step-up):
  `POST /pay-rule-sets/{id}/retirement` proposes the first day on which the set no longer
  applies; `.../confirm` and `.../withdraw` decide on it. Another person confirms, also
  behind other logins, and not a support session. A confirmed retirement never changes. A
  set has at most one open or confirmed one, and one person proposes it at most 5 times in
  24 hours. A set with a confirmed retirement, also one dated in the future, takes no new
  draft and no publication (409 `PAY_RULE_SET_RETIRED`, and a trigger). The date may be in the
  past, but not so that a finalized or paid run, not reversed, of a period from that date
  used the set (409 `PAY_RULE_SET_USED_AFTER_DATE`; checked by the route under the payroll
  lock of the tenant, not by a trigger). Nobody who holds `rules.retire` may approve a run.

**Built (#960, sixth slice, `sql/1530`, `sql/1531`): the calculation of a regular run**
(owner decisions of 1 January 2027). `POST /runs/{id}/calculate` takes a draft or calculated
regular run, again if asked. The switch of the DPIA addendum (#1449) still refuses every
caller until the deployment records the approval.

- **Who is paid.** Every employment that is not deleted, was hired by the end of the period
  and whose termination date is not before its start. **The termination date
  (`terminated_on`) is the last working day and is paid** (owner decision). It is the
  `effectiveFrom` of the `terminated` term.
- **A period is exactly one month** (owner decision): it ends the day before the same day of
  the next month, such as 26 March to 25 April. A start whose day the next month does not
  have (31 January) has no such day, so no period with that start is accepted; what one
  month is from there is not decided. A regular run is refused for such a period when it is
  created (409 `RUN_PERIOD_NOT_ONE_MONTH`), because a period with any run, a cancelled one
  too, cannot be voided; the period itself is still accepted.
- **Base pay** is written as `earning` / `base_pay` from the approved compensation version in
  force on each day. A start, an end or a change inside the period is prorated by calendar
  days; only such an amount is rounded, half up, to the stated unit, and the lines of one
  person add up to the rounded total. A full period is the stored amount.
- **Rules.** Every set with a published version applies to everyone, except one retired from
  a date on or before the period and one whose first version starts later. Earnings run
  first; base pay and each earning count in the gross and taxable base as their flags say;
  the other sets run on the base they declare. Rule amounts are not prorated.
- **Selection date.** `work_period`: the period. `due_date`: the planned pay date, the only
  due date recorded. `contribution_month`: the months of the start, the end and the pay date
  have to give the same answer.
- **Findings.** What is not settled is a finding, never a guess. A finding about a rule or a
  setting holds the whole run: `calculation_settings_missing`, `period_not_one_month`,
  `no_one_to_pay`, `rule_set_undeclared`, `rule_set_ended`,
  `rule_changes_inside_period`, `rule_set_retires_inside_period`,
  `contribution_month_ambiguous`, `rule_needs_base_on_earning`, `rule_base_missing`,
  `lookup_category_unknown`, `deduction_type_unusable`, `element_shared_by_sets`,
  `rule_unreadable`. A finding about a person holds that person: `processing_restricted`,
  `employment_deleted` (a soft-deleted employment with days in the period),
  `multiple_employments` (one profile has more than one employment in the period, whether
  they overlap or follow each other),
  `employment_status_undecided` (an `on_leave` or `suspended` term touches the period),
  `compensation_missing`, `compensation_gap`, `currency_mismatch`, `pay_basis_unsupported`
  (`daily`, `hourly`), `amount_out_of_range`, `deductions_exceed_earnings`,
  `deduction_limit_exceeded` (deductions above half of earnings less withholding).
- **Approval and finalization.** A regular run needs the record of its current calculation
  revision (409 `RUN_CALCULATION_RECORD_MISSING`, and a trigger). A run whose newest
  calculation has a finding is not approved (409 `RUN_FINDINGS_OPEN`, and a trigger).
  Approval and finalization are refused when the people, dates, terms, compensation versions
  or settings read differ from those of the calculation, by a digest in the record
  (409 `RUN_INPUTS_CHANGED`; owner decision), and when the rules that would apply now differ
  from those used: a publication, a new set, a confirmed retirement or a changed deduction
  type (409 `RUN_RULES_CHANGED`). A calculated run is calculated again; an approved one is
  cancelled and made again. The two comparisons are the application's, not the database's.
  Approval, finalization and payment ask whether the processing of a person in the run is
  restricted (ADR-0203).
- **A restriction set after the money was sent.** The payment is then not recorded
  (409 `RUN_PROCESSING_RESTRICTED`). **Do not reverse the finalized run to get past this**: a
  reversal can lead to paying twice. Owner decision: the audited "pay confirmed" step (a
  second factor, a second person, a critical audit row) is to cover this case. It is not
  built, and has to be before payroll is switched on.
- **The record.** Each calculation stores the settings, the period, the pay date and the
  rule versions with their selection dates (`awcms_hr_payroll_run_calculations`), and its
  findings (`awcms_hr_payroll_run_findings`), append-only. `GET /runs/{id}/calculation`
  returns the newest one and needs `run_lines.read`; the read is recorded. The lines carry
  the compensation and rule versions.
- **Refused:** a person the run pays (`OWN_PAY_FORBIDDEN`), a second calculated regular run
  of the period, a period with a reversed paid run (the replacement run is not built), and
  more than 1000 employees, 20000 lines or 50 calculations of one run.

**Open, not decided** (the calculation holds or refuses where it can):

1. **`off_cycle` runs.** (a) not calculated from sets, lines are entered by route
   (recommended); (b) the caller names the sets. Not calculated.
2. **Two sets with one element.** (a) allowed, two lines (recommended); (b) refused. Held as
   `element_shared_by_sets`.
3. **A rule other than `fixed` on an `earning` set.** Held as `rule_needs_base_on_earning`.
4. **The calculation settings are changed by one person.** Publishing a rule takes two.
5. **A period that starts on a day the next month does not have** (above). Held.
6. **`on_leave` and `suspended`,** and whether an employment without a compensation version
   should hold the run. Both hold.
7. **Two employments of one person in one period.** Held as `multiple_employments`.
8. **A soft-deleted employment with days in a period** holds every run that covers them.
9. **The due date and the contribution month** are not recorded; see the selection date
   above.

**Not settled elsewhere in the family (`terminated_on` as the last working day).** The
attendance event guard (`sql/198`) refuses an event that is not a correction once the
termination is recorded, also on the last working day. Readers of the terms see the
`terminated` status from that day. Readers that take `terminated_on IS NULL` as "employed"
treat the employment as ended from the moment it is recorded. None of these is changed here.

**Not built:** which lines must name a version for runs made otherwise; the audited "pay
confirmed" step before payment is switched on; a rate limit per person on calculations; the
replacement run and the netting of claims; a named reviewer of a version; and the screen with
its statement of responsibility. An erasure or subject export names the findings table as
withheld.

### 7.4 Finalization, immutability and correction

A finalized run is immutable **in the database**: a trigger permits only the
transitions in §8 and, per transition, only the stamp columns; `awcms_app` holds no
DELETE and the lines table is frozen from `approved`. **Correction is reversal:**
a `reversal` run posts lines negating the original's (referencing them), the
original is stamped `reversed`, and a fresh regular run recalculates. Nothing is
edited. A finalized run's numbers can be reproduced from its snapshot (rule
versions, compensation versions, attendance and commission inputs), and a
reconciliation read (§14) proves the lines sum to the run totals and the payslips
sum to the lines.

**Reversing a run that is already paid (finding PS-02(b); ADR-0136
Amendment A1, accepted 27 December 2026).** The reversal of
a **paid** run never "un-pays" money and never re-opens the commission accruals the
run consumed. It posts, in a `reversal` run, lines that negate the original and a
**recovery** line per affected employment (`element_kind = recovery`, a negative
amount) that is **netted in the next open period** only after a distinct approval of
that netting. The **replacement** regular run then pays only the **delta** between
the corrected and the originally paid amount, so the employee is never paid the
same money twice. A recovery that the law or the employer's policy does not allow
to be netted is handled outside the engine and recorded as an adjustment; the engine
does not decide that. A reversal of a run that is **finalized but not paid** needs
no recovery: the payment was never made, and the replacement run is the only
payment. Accruals of a reversed paid run stay `paid`; the recovery, not a re-opened
accrual, carries the difference (this is the control #962 must honour).

**The limit (L-C3, PP 36/2021 Pasal 63 and 65).** Netting needs no consent of the
employee, but all deductions of Pasal 63 together take **at most 50 percent of each
payment**. The rest is carried forward as `recovery_remaining`. The approval of the netting
names the clause of the contract or company rules. Every other deduction needs a
legal-ground field and a reference to its evidence.

**Built in the database (#957, third slice, `sql/1154`). A route asks for a reversal and
calculates and finalizes it (#960); the replacement and the netting have no route yet.**

- **The reversal** names the original in `reverses_run_id` and holds the exact negation of
  every line. For each employee who was paid it also holds one **claim**: a `recovery` line
  with the net amount they received, as a negative amount. Claims are shown as
  `claim_total` and are not part of the net total. A reversal moves no money, so it ends at
  `finalized`, and that step turns the original into `reversed`. The person who asked for
  it may take that step; somebody else calculates and somebody else approves (owner,
  28 December 2026). While a reversal is open the original cannot be paid. It needs an open
  period, the one of the original or a later one; without it the request is refused. The
  reason code of the request is kept in its audit row, because a run has no column for it.
- **The replacement** names the first original in `corrects_run_id`. It sets the claims of
  that chain off in full and is refused while it would still pay money the employee already
  has. This is no deduction from pay, so the limit does not count it. It has the kind of the
  original, or it is `off_cycle` in a later period when the period is locked. A plain
  regular run cannot pay the same person for the same period again.
- **Netting what is left** in any later run needs a row in
  `awcms_hr_payroll_recovery_approvals`: one approval per claim. The approver did not ask
  for or prepare the reversal, is not the employee, and does not write the netting line.
- **The payment the limit is taken from** is counted as earnings less withholding, the
  smaller of the two readings. The limit holds for every run that is not a reversal, also
  without a recovery. Every `earning` line enlarges it, so #958 decides which earning codes
  count as pay. A reimbursement does not.
- **The set-off in a replacement needs no approval and is outside the limit.** The database
  cannot tell whether the new earnings really belong to the pay of the original period. So
  the lines of a replacement are derived from the period of the original and are never taken
  as free input (acceptance criterion of #958 and #960).
- A cancelled or reversed run gives its part of a claim back. A line that no longer shows
  the right rest must be replaced before the run is calculated or approved.
- **`recovery_remaining` is a snapshot:** the rest at the moment the line was written. What is
  open today is the answer of `awcms_hr_payroll_claim_rest`, and that is what a payslip
  shows (`claimOpenNow`, section 7.6).
- **An `off_cycle` run can pay the same person for the same period again**, also while a
  claim on them is open. The database refuses this for regular runs only. Creating a run
  answers with the warning `OTHER_RUN_IN_PERIOD` when an `off_cycle` run is involved; it
  knows the runs of the period, not yet the people in them.
- **Not covered:** closing a claim that is settled outside payroll, for example when the
  employee has left. The claim stays open. That belongs to #960.

### 7.5 Segregation of duties (owner decision O7 — answered: configurable per tenant)

Duties are separate permissions: **C**alculate (`runs.calculate`), **A**pprove
(`runs.approve`), **F**inalize (`runs.finalise`), **P**ay (`runs.pay`), **R**everse
(`runs.reverse`), plus **K** compensation write (`compensation.create`, `compensation.approve`) and
**U** rule publish (`rules.publish`).

| Pair held by one person                             | Strict mode (default) | Relaxed mode  | Role-level mechanism                                                            |
| --------------------------------------------------- | --------------------- | ------------- | ------------------------------------------------------------------------------- |
| C × A (calculate and approve)                       | forbidden             | **forbidden** | SoD rule, `global_within_tenant`, `critical`, no exception; plus database CHECK |
| A × P (approve and pay)                             | forbidden             | **forbidden** | SoD rule, `critical`, no exception; plus database CHECK                         |
| C × P (calculate and pay)                           | forbidden             | allowed       | per-instance database CHECK only (see "Which rules are role-level" below)       |
| C × F, F × P                                        | forbidden             | allowed       | per-instance database CHECK only                                                |
| A × F (approve and finalize)                        | **allowed**           | **allowed**   | same duty tier, F freezes what A approved                                       |
| K × A (change salary and approve a run)             | forbidden             | **forbidden** | SoD rule, `critical`, no exception                                              |
| U × A (publish rules and approve a run)             | forbidden             | **forbidden** | SoD rule, `high`                                                                |
| `rules.retire` × A (retire rules and approve a run) | forbidden             | **forbidden** | SoD rule, `high`                                                                |
| R × P (reverse and pay)                             | forbidden             | **forbidden** | SoD rule, `high`                                                                |
| R × C (reverse and calculate the reversal run)      | forbidden             | **forbidden** | per-instance database CHECK (finding PS-02(a), Amendment A1)                    |
| R × A (reverse and approve the reversal run)        | forbidden             | **forbidden** | per-instance database CHECK (finding PS-02(a), Amendment A1)                    |
| R × F (reverse and finalize the reversal run)       | **allowed**           | **allowed**   | none; owner decision of 28 December 2026 (ADR-0136, third amendment)            |
| Payee × (C, A, F, P, R) on a run that includes them | forbidden             | **forbidden** | per-instance trigger and handler check (finding PS-01, below)                   |
| S × (C, A, F or P) (see below)                      | forbidden             | **forbidden** | SoD rule, `critical`, no exception                                              |

**Owner decision O7 (answered 2026-10-10, awcms-one DoR) and its decision record
ADR-0136: separation of duties is configurable per tenant.** The strict column
is the **default**: calculate ≠ approve ≠ pay. A tenant may **relax** it to
**prepare ≠ approve**, and **the relaxation is audited**. Built so far (#957, first
slice): the setting, where no row means `strict` in the database as well as in the
handlers, the permission S, and every role-level rule below. The second slice adds the
checks on a run in the database. They compare persons, not only logins, and count whoever
wrote or removed a line of the run as a preparer too, for the life of the run: removing the
line does not undo it. If nobody is left to approve, cancel the run and make a new one. The
routes of #960 ask the same questions first, so that a refusal is a `403` with its own code.

- **Modes.** A per-tenant setting `payroll_sod_mode` ∈ {`strict` (default),
  `relaxed`} in the module's settings. In `relaxed` mode the _preparer_ duties —
  C, F and P — may be held by one person, but the **approver (A) must remain a
  different person from whoever calculated and from whoever pays**; every other
  pair marked forbidden in the relaxed column is unchanged. A very small tenant
  therefore needs **two** distinct people for the run itself instead of three.
  Strict mode needs at least **three distinct people**. The former time-bound C × P
  exception is **withdrawn**: the per-instance check would refuse it anyway, and
  the sanctioned way to let one person calculate and pay is to relax the whole
  tenant, which is audited and stamped on every run.
- **The permission neither side holds (O7a, part 2).** Changing the mode is the
  permission **S = `hr_payroll.sod_policy.configure`** (resource `sod_policy`,
  the existing `configure` action, high-risk). A SoD rule forbids one person from
  holding S together with any of C, A, F or P, with no exception: the preparer must
  not be able to relax the check that binds them, and the approver must not be able
  to set the scope of the check on their own decisions. S is held by a tenant
  administrator who does no payroll duty. A two-person payroll tenant therefore
  needs a third principal **for configuration only, not per run**; a tenant with no
  such principal stays strict. Changing the mode also needs an `Idempotency-Key`, a reason
  code, the conditional step-up of ADR-0141 §4 on **relaxing** (tightening is
  audited but does not demand step-up), and writes an audit row at `critical`
  severity carrying the actor and the before/after mode and no free text. Each run
  records the mode in force when it was calculated (`sod_mode`, immutable after
  `calculate`), and every audit row of a relaxed-mode run carries
  `sodMode: "relaxed"`, so changing the setting later never alters a run already
  in flight.
- **A support session never reaches pay (owner decisions, 27 December 2026; built,
  #957).** A person of a partner or of the platform can enter a tenant through a support
  session that the tenant approved (ADR-0090). Such a session is refused on **every**
  `hr_payroll` permission, whatever role the tenant gave it: it sees no amount, proposes
  nothing, decides nothing, writes no period and changes no mode. The same holds for
  every `hr_commission` permission, because commission is pay too; commission is in use, so
  there this is a change of behavior. The refusal is one rule in the authorization
  chokepoint, over the modules that own payroll data and not over the go-live switch, so a
  route added later is closed from its first day. It also covers the page "My commission",
  and the subject export withholds the payroll and commission tables from such a session. A
  machine credential is refused on every route of `hr_payroll` as well. **What such a
  session can still see:** with the permission to read the audit trail it sees that a pay
  version or a commission changed, with the employment id and, for a pay version, its start
  date. An audit row never carries an amount. The page of domain events shows it the same
  trace for a voided commission, also without an amount.
- **Commission lists follow the office of the caller.** Pay is for tenant-wide holders only;
  commission is open to a caller limited to an office for the employees who belong to it, or
  to an office below it, today. What holds for every office, a rule or the intake switch, is
  read by such a caller and changed by a tenant-wide holder. The rules are in the README of
  `hr_commission`.
- **Per-instance rules in the database.** `approved_by <> calculated_by` and
  `approved_by <> paid_by` hold **in both modes, unconditionally**.
  `finalized_by <> calculated_by` and `paid_by` differing from `calculated_by` and
  `finalized_by` hold when the run's `sod_mode = 'strict'`; they are what
  relaxation lifts. The existing self-approval guard also applies to `approve` in
  both modes.
- **Which rules are role-level (a consequence to confirm in #957).** SoD rule
  descriptors are static code-only data (ADR-0031) and cannot read a tenant
  setting. A role-level rule on C × P, C × F or F × P would therefore refuse the
  assignment even in relaxed mode. Those three pairs are enforced **only per
  instance** in the database (conditional on `sod_mode`); the pairs that hold in
  both modes are role-level rules **and** unconditional CHECKs. The cost: in strict
  mode a person holding both C and P is refused when the second action is taken,
  not when the role is assigned.
- **O7a, decided (ADR-0136).** "Prepare ≠ approve" relaxes exactly C × P, C × F and
  F × P. It does **not** let the approver calculate or pay. Rejected: relaxing
  only C × A (the approver may pay, which removes the control on money leaving the
  business and re-creates the classic approve-and-pay fraud pair), and relaxing
  nothing but making the tenant add a person (does not meet the owner's
  small-tenant need). Full analysis in the ADR.
- **Amendment of ADR-0132, resolved.** ADR-0132 said the per-instance rule
  "cannot be configured away". ADR-0136 amends that: the A ≠ C and A ≠ P rules
  cannot be configured away; the C/F/P-among-themselves rules are lifted only by
  the audited `relaxed` mode.

- **The payee is never the actor (finding PS-01, blocking).** The matrix above
  separates duties but not the person from the pay. No actor may calculate,
  approve, finalize, pay or reverse a run that contains a line for the employment
  whose `tenant_user_id` is that actor's own, and no actor may propose or approve a
  compensation version for their own employment. The rule holds in **both** modes
  and has no exception. It is enforced twice: in the database path, where the
  trigger compares the transaction-local actor stamp with
  `awcms_hr_employments.tenant_user_id` of every line's employment (and of the
  compensation row's employment), and in the handler, which refuses with `403`
  before work. If two tenant users can map to one principal, the comparison uses
  the principal id as well (finding PS-05). The practical effect: a payroll
  administrator who is also an employee is paid by a run that someone else
  calculates, approves, finalizes and pays. A tenant whose only payroll people are
  all employees on the run cannot run payroll until it adds a person who is not.
- **Reversal is a run with its own chain (finding PS-02(a), blocking).** A `reversal`
  run follows the same calculate, approve and finalize chain; it has no pay step, because
  it moves no money. `reversed_by`
  (the actor who requested the reversal) and the reversal run's approver differ
  from the original run's `paid_by`; additionally the requester of the reversal
  differs from the reversal run's calculator (R × C) and from its approver (R × A).
  R × P is the existing role-level rule. R × C and R × A are per-instance database
  CHECKs in both modes, like A ≠ C and A ≠ P; they are not role-level rules because
  the person may legitimately hold R and C for different runs. Decision recorded in
  [ADR-0136](../adr/0136-configurable-payroll-segregation-of-duties-mode.md)
  Amendment A1 (**Accepted**, 27 December 2026).
- **Approval is bound to the calculation that was reviewed (finding PS-03,
  blocking).** Every `calculate` increments `calculation_revision` and rewrites
  `totals_digest`, both written by the database and never accepted from a client.
  `approve` and `finalize` must carry the `calculation_revision` the approver read
  and are refused with `409` when it differs from the row's; the run row is locked
  (`FOR UPDATE`) during every transition so a recalculation and an approval
  serialize. A replayed `approve` with the same `Idempotency-Key` returns the first
  result and cannot land on a later revision.

#### SoD test matrix (required tests for the phase 3 implementing issue, #957)

Each row is an integration test against a real database as the runtime role,
asserting both directions (the permitted actor can; every other actor cannot). C,
A, F, P, S as above; Alice, Bob and Carol are distinct tenant users of one tenant
unless stated.

| #     | Mode      | Scenario                                                                                                                  | Expected                                                                                                                                                                | Layer                    |
| ----- | --------- | ------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------ |
| SOD1  | strict    | Alice calculates, Bob approves, Carol pays                                                                                | each step succeeds                                                                                                                                                      | all                      |
| SOD2  | strict    | Alice calculates then approves the same run                                                                               | refused (`403`); no state change                                                                                                                                        | database + guard         |
| SOD3  | strict    | Bob approves, then Bob pays                                                                                               | pay refused                                                                                                                                                             | database                 |
| SOD4  | strict    | Alice calculates, Bob approves, Alice pays                                                                                | pay refused                                                                                                                                                             | database                 |
| SOD5  | strict    | Alice calculates, Bob approves, Alice finalizes; and Bob approves, Carol finalizes, Carol pays                            | the first finalize refused; the second pay refused (F × P)                                                                                                              | database                 |
| SOD6  | strict    | Alice calculates, Bob approves and finalizes, Carol pays                                                                  | succeeds (A × F allowed)                                                                                                                                                | database                 |
| SOD7  | relaxed   | Alice calculates, Bob approves, Alice finalizes and pays                                                                  | succeeds; every audit row carries `sodMode: "relaxed"`                                                                                                                  | database + audit         |
| SOD8  | relaxed   | Alice calculates, Alice approves                                                                                          | refused                                                                                                                                                                 | database                 |
| SOD9  | relaxed   | Alice calculates, Bob approves, Bob pays                                                                                  | pay refused                                                                                                                                                             | database                 |
| SOD10 | switch    | a run calculated in strict mode, then the tenant relaxes, then the run is finalized and paid by Alice                     | the run stays strict (finalize or pay by the calculator refused)                                                                                                        | database (run stamp)     |
| SOD11 | switch    | a run calculated in relaxed mode, then the tenant tightens                                                                | the run keeps `relaxed`; A ≠ C and A ≠ P still hold                                                                                                                     | database                 |
| SOD12 | switch    | update `sod_mode` of a run after `calculate`                                                                              | refused (immutable)                                                                                                                                                     | database trigger         |
| SOD13 | switch    | change the tenant mode without S                                                                                          | `403`; setting unchanged; no audit row of a change                                                                                                                      | authorization            |
| SOD14 | switch    | change the mode with S, once with and once without an `Idempotency-Key`; the same key replayed                            | missing key rejected; success writes exactly one `critical` audit row with before/after mode and no free text; replay returns the first result and writes no second row | idempotency + audit      |
| SOD15 | switch    | relax with S when the principal is enrolled in MFA and has no recent step-up; tighten in the same state                   | relax requires step-up; tighten does not                                                                                                                                | step-up (ADR-0141 §4)    |
| SOD16 | switch    | an invalid mode value, or a free-text note in the payload                                                                 | `400`; nothing stored                                                                                                                                                   | validation               |
| SOD17 | role      | assign S and any of C, A, F or P to one user (each of the four, and via two roles)                                        | refused at assignment (`sod_conflict`); at action time a pre-existing holder is denied                                                                                  | SoD assignment + action  |
| SOD18 | role      | assign C × A, A × P, K × A, U × A, R × P to one user                                                                      | each refused at assignment, in both modes; no exception accepted                                                                                                        | SoD assignment           |
| SOD19 | role      | assign C and P to one user in strict mode, in relaxed mode                                                                | assignment succeeds in both (these pairs are per-instance only); the strict second action is refused as in SOD4                                                         | assignment + database    |
| SOD20 | role      | attempt a time-bound C × P exception                                                                                      | no such exception exists (withdrawn); the request is rejected                                                                                                           | SoD exceptions           |
| SOD21 | isolation | tenant T1 relaxed, tenant T2 strict; T2 user acts on a T2 run                                                             | T2 stays strict; T1's setting and audit rows are invisible to T2 (RLS)                                                                                                  | RLS                      |
| SOD22 | machine   | an API token without the permission performs calculate, approve, pay or the mode change                                   | refused (`403`)                                                                                                                                                         | authorization            |
| SOD23 | payee     | an actor linked to an employment on the run calculates, approves, finalizes or pays it (each, both modes)                 | refused (`403`) before work; the database trigger refuses the same write issued directly; no state change                                                               | handler + database       |
| SOD24 | payee     | an actor proposes or approves a compensation version for their own employment                                             | refused (`403`); the trigger refuses it as well; another actor can approve                                                                                              | handler + database       |
| SOD25 | reversal  | the person who paid the original run requests its reversal or approves the reversal run                                   | refused (R × P, `reversed_by` and approver differ from `paid_by`)                                                                                                       | database + SoD rule      |
| SOD26 | reversal  | the requester of a reversal also calculates, then also approves, the reversal run                                         | each refused (R × C, R × A), in both modes                                                                                                                              | database                 |
| SOD27 | reversal  | a paid run is reversed and recalculated                                                                                   | the replacement run pays only the delta; the recovery line exists and is netted only after its own approval; no accrual is re-opened                                    | database + flow          |
| SOD28 | revision  | an approver reads revision N, the preparer recalculates (revision N+1), the approver approves with N                      | `409`; no state change; approving with N+1 succeeds                                                                                                                     | database + handler       |
| SOD29 | revision  | a replayed `approve` (same key) after a recalculation; a body that names `calculation_revision` or a total on `calculate` | the replay returns the first result; the body naming a revision or total on `calculate` is `400` naming the field                                                       | idempotency + validation |

Approve, finalize, pay and reverse require an enrolled factor and a recent step-up
(ADR-0141 §6), also for a replay of the same `Idempotency-Key`. A period lock requires a
recent step-up from a person who has an enrolled factor (ADR-0141 §4).

### 7.6 Payslips and correction notes (#961)

**Built (`sql/2000`, `sql/2001`): backend only.** There is no screen, and the module is
still off by default (ADR-0201).

**Derivation.** Finalizing a regular or off-cycle run writes one payslip for each employment
the run pays, in the same transaction. The database computes every total from the live lines
of the run; no caller writes a figure. A reversal pays nobody and derives none. A payslip also
records the payout account that was approved when it was derived (an id, never a number, and
no route returns it). Derivation is one set-based statement per run.

**Release.** Recording the payment stamps `released_at` with the payment time. There is no
release step and no release permission. A run finalized before `sql/2000` gets its payslips
when its payment is recorded. **A run that was already paid gets none:** nothing is
backfilled.

**Immutability.** Only `released_at` and `acknowledged_at` change, once each. The database
refuses every other update, every delete and a truncate.

**Reversal.** A payslip of a paid run stays visible after the run is reversed and says so
(`runReversed`). A run reversed before it was paid can no longer be paid, so its payslips are
never released.

**The employee's own view** (`GET /payslips?mine=true`, `GET /payslips/{id}`):

- needs no role: a login linked to a live employment reads through an ownership grant;
- holds only released payslips of the employments linked to that login **now**. Another
  person's, an unreleased one and an unknown id are the same `404`. After a re-link the
  history moves with the link, and the former login loses it;
- shows the totals (employer contributions included), every live line (kind, code, amount,
  basis, worked minutes, units, and what is still open of an overpayment it sets off) and the
  correction notes;
- does not show the payment evidence reference, the legal ground of a deduction, the payout
  account or the author of a note;
- is not recorded as a sensitive read.

**Reading another person's payslip** needs `payslips.read`, tenant-wide: a caller confined to
a business scope is refused. It shows totals and notes, never the lines (`run_lines.read`).
The list of a run (`GET /payslips?runId=`) and a single payslip are recorded as sensitive
reads (ids and counts) in the same transaction. These reads do not wait for the release, so
an operator with `payslips.read` can read their own unreleased payslip through them.

**Export** (`GET /payslips/export?runId=`, `payslips.export`): the totals of every payslip of
one run as JSON, without names, accounts or lines. Every export is audited at `warning`. The
permission needs an enrolled factor (`403 MFA_ENROLMENT_REQUIRED`, owner decision of
2027-01-02) and a recent step-up (`403 STEP_UP_REQUIRED`). More payslips than the cap of one
run (1000) is `409 RUN_TOO_LARGE`, never a short answer.

**Correction notes** (`POST /payslips/{id}/notes`, `payslip_notes.create`). A payslip is
never rewritten; the note is the correction (PP 33/2026 Pasal 71(4)). It is added to a
released payslip, by somebody it does not pay: 3 to 500 characters on one line, at most 20
per payslip, append-only. It needs an `Idempotency-Key`, and a recent step-up from a person
with an enrolled factor. The receipt and the audit row hold ids, not the text. The 72-hour
limit for a correction is not enforced by code.

**Acknowledgement** (`POST /payslips/{id}/acknowledge`,
`payslip_acknowledgements.create`): the employee confirms once; a repeat answers with the
first time and writes nothing.

**Nothing is sent.** There is no payslip event, notification or job, and no payslip content
in a log.

**The account link.** Any change of the login of an employment that has a payslip, released
or not, a first link included, is history: it needs the conditional step-up of ADR-0141
section 4, as attendance and unsettled commission do. Every link or unlink also needs an
enrolled factor on `hr_workforce.employments.assign` (ADR-0141 section 9).

**Limits and open points:**

- A restriction of processing (ADR-0203) is not asked by these reads, the export or a note.

## 8. State machines

```
Attendance correction:  pending ──approve──> approved (appends superseding event)
                           │ ──reject──> rejected      └─withdraw─> withdrawn

Shift assignment:       draft ──publish──> published ──cancel──> cancelled
                          └─────────────cancel──────────────────> cancelled

Commission accrual:     pending ──approve──> approved ──release──> payable ──pay──> paid
                           │                   │                     │             │
                           └────void───────────┘                     └──reverse────┴─> reversed
                                (no money moved)                       (new negative row)

Payroll period:         open ──lock──> locked              (no unlock)
                           └────void──> voided              (a typing mistake; final)

Payroll run:            draft ──calculate──> calculated ──approve──> approved
                          │  ^ recalc ┘          │                     │
                          │                      └──────cancel─────────┤
                          └────────cancel────────────────────────────> cancelled
                        approved ──finalize──> finalized ──pay──> paid
                        finalized|paid ──reverse──> reversed       (when its reversal run is finalized)

Payslip:                derived at finalize (immutable) ──release──> released
```

Every machine is enforced by a `BEFORE UPDATE` trigger that allows exactly those
transitions and, per transition, only the columns it may change (the ADR-0128 §4
pattern), so immutability is a property of the data, not of a handler. Attendance
events, transitions and run events are append-only (no UPDATE/DELETE privilege and
a trigger). Nothing in the family is hard-deleted by the application role.

## 9. ERD and data dictionary

```
awcms_profiles (profile_identity) <--(tenant_id,profile_id)-- awcms_hr_employments
awcms_tenant_users <--(0..1)-- awcms_hr_employments 1--n awcms_hr_employment_terms --> awcms_offices
                                       | 1--n  awcms_hr_attendance_events  1--n corrections
                                       | 1--n  awcms_hr_shift_assignments <-- awcms_hr_shift_templates
                                       | 1--n  awcms_hr_commission_accruals --> _commission_rules, _transitions
                                       | 1--n  awcms_hr_compensation, _payout_accounts
awcms_hr_payroll_periods 1--n awcms_hr_payroll_runs 1--n _run_lines, _payslips, _run_events
awcms_hr_payroll_deduction_types 1--n _run_lines
awcms_hr_pay_rule_sets 1--n awcms_hr_pay_rule_versions   (runs snapshot the version ids)
awcms_hr_pay_rule_versions 1--0..1 awcms_hr_payroll_rule_publications
                           1--n awcms_hr_payroll_rule_run_decisions n--1 awcms_hr_payroll_runs
```

### Phase 1 (`hr_workforce`)

| Table                             | Holds                                                                            | `awcms_app` privileges                   | Classification                               |
| --------------------------------- | -------------------------------------------------------------------------------- | ---------------------------------------- | -------------------------------------------- |
| `awcms_hr_workforce_settings`     | clock skew bound, correction workflow key; **no evidence setting**               | SELECT, INSERT, UPDATE                   | internal                                     |
| `awcms_hr_employments`            | `profile_id` FK, `employee_no`, `hired_on`, `tenant_user_id`, soft-delete stamps | SELECT, INSERT, UPDATE (no DELETE)       | confidential (links a person to an employer) |
| `awcms_hr_employment_terms`       | effective-dated office, manager, title, type, status                             | SELECT, INSERT, UPDATE (closing only)    | confidential                                 |
| `awcms_hr_attendance_events`      | append-only events                                                               | SELECT, INSERT                           | confidential (behavioural data)              |
| `awcms_hr_attendance_corrections` | proposed change, reason, workflow instance id, status, reason release            | SELECT, INSERT, UPDATE (status, release) | confidential; reason text sensitive          |
| `awcms_hr_shift_templates`        | patterns                                                                         | SELECT, INSERT, UPDATE (soft delete)     | internal                                     |
| `awcms_hr_shift_assignments`      | UTC intervals, kind, status                                                      | SELECT, INSERT, UPDATE (status, publish) | confidential                                 |

### Phase 2 (`hr_commission`)

| Table                                 | Holds                                                                                                            | `awcms_app` privileges                                                                                                                    | Classification                                                      |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| `awcms_hr_commission_rules`           | versioned rules                                                                                                  | SELECT, INSERT, UPDATE (draft only)                                                                                                       | confidential                                                        |
| `awcms_hr_commission_accruals`        | ledger; immutable facts + advancing status                                                                       | SELECT, INSERT, UPDATE (status only)                                                                                                      | confidential (earnings of a person)                                 |
| `awcms_hr_commission_transitions`     | append-only transition log                                                                                       | SELECT, INSERT                                                                                                                            | confidential                                                        |
| `awcms_hr_commission_intents`         | intake queue (ADR-0147, #1189): one row per submitted accrue/void request, status, outcome code, attempts, lease | SELECT, INSERT, UPDATE, DELETE (a trigger limits UPDATE to the state machine and DELETE to settled rows); `awcms_worker`: **INSERT only** | confidential (a sale's base amount and an employment id; transient) |
| `awcms_hr_commission_intake_settings` | the per-tenant switch `commission_intake_enabled` (default off)                                                  | SELECT, INSERT, UPDATE; `awcms_worker`: column SELECT (two columns)                                                                       | internal                                                            |

### Phase 3 (`hr_payroll`)

| Table                                 | Holds                                                             | `awcms_app` privileges                                                                                                                  | Classification |
| ------------------------------------- | ----------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | -------------- |
| `awcms_hr_compensation`               | effective-dated salary versions                                   | SELECT, INSERT, UPDATE (status only)                                                                                                    | **sensitive**  |
| `awcms_hr_payout_accounts`            | ciphertext, keyed hash and mask of the account, bank code, holder | SELECT, INSERT, UPDATE (state, or key rotation); never DELETE                                                                           | **sensitive**  |
| `awcms_hr_payroll_settings`           | segregation mode of the tenant                                    | SELECT, INSERT, UPDATE                                                                                                                  | internal       |
| `awcms_hr_payroll_periods`            | period and lock                                                   | SELECT, INSERT, UPDATE (lock or void)                                                                                                   | confidential   |
| `awcms_hr_payroll_runs`               | run header, snapshot ids, totals, actor stamps                    | SELECT, INSERT, UPDATE (trigger-limited)                                                                                                | **sensitive**  |
| `awcms_hr_payroll_run_lines`          | per employee per element amounts                                  | SELECT, INSERT (`sql/1460`), UPDATE (`sql/1530`; the trigger lets it only mark a line removed, while draft or calculated); never DELETE | **sensitive**  |
| `awcms_hr_payroll_deduction_types`    | kinds of deduction with their legal ground                        | SELECT, INSERT, UPDATE (publish or withdraw)                                                                                            | internal       |
| `awcms_hr_payslips`                   | derived immutable payslip                                         | SELECT, INSERT, UPDATE (`released_at`, `acknowledged_at`)                                                                               | **sensitive**  |
| `awcms_hr_payslip_notes`              | append-only correction note of a payslip                          | SELECT, INSERT                                                                                                                          | **sensitive**  |
| `awcms_hr_payroll_run_events`         | append-only run event log                                         | SELECT, INSERT (by the trigger of a run)                                                                                                | confidential   |
| `awcms_hr_payroll_recovery_approvals` | who allowed a claim to be netted, under which clause              | SELECT; a later slice of #960 adds INSERT                                                                                               | **sensitive**  |
| `awcms_hr_pay_rule_sets`              | rule set identity and declared element                            | SELECT, INSERT                                                                                                                          | internal       |
| `awcms_hr_pay_rule_versions`          | immutable effective-dated rules + citation                        | SELECT, INSERT, UPDATE (draft only)                                                                                                     | internal       |
| `awcms_hr_payroll_rule_publications`  | which revision of a version was published                         | SELECT, INSERT                                                                                                                          | internal       |
| `awcms_hr_payroll_rule_run_decisions` | the decision on each affected run finalized by then               | SELECT, INSERT (only from a trigger, section 7.3)                                                                                       | internal       |

Money and quantity are `numeric`, decimal **strings** on the wire, never floats.
Every cross-table reference, including to `awcms_profiles`, `awcms_offices`,
`awcms_tenant_users` and between HR tables, is a
composite `(tenant_id, id)` foreign key, so RLS is not the only wall between an
employment and another tenant's data. Every foreign key is indexed
(`db:fk-index:check`). Phase 3 totals are computed by the database in exact
`numeric`; a client can never assert a state, total or snapshot (a body naming one
is a `400` that names the field).

**Columns and constraints fixed by the blocking review findings (PS-01 to PS-03;
Issue #957 must not fix the schema without them).** These are design statements for
the migration, not an implementation.

| Table                                                 | Column or constraint                                                                                                   | Finding | Rule                                                                                                                                                                                                                                                     |
| ----------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `awcms_hr_payroll_runs`                               | `calculation_revision bigint not null default 0`                                                                       | PS-03   | incremented by the database trigger on every `calculate`; never set by a client; `approve` and `finalize` transitions require the matching value                                                                                                         |
| `awcms_hr_payroll_runs`                               | `totals_digest text not null` once calculated                                                                          | PS-03   | digest of the ordered lines and totals written in the same statement as the revision; the approval audit row and the payslip derivation record the digest they used                                                                                      |
| `awcms_hr_payroll_runs`                               | `reverses_run_id`, `corrects_run_id`, `reverses_paid_by`, `reversed_by` (actor stamp), `recovery_total`, `claim_total` | PS-02   | composite FKs; CHECKs: `approved_by <> paid_by`, `reversed_by <> paid_by` of the original; on the reversal its requester (`created_by`) and its approver `<> reverses_paid_by`, and the requester `<> calculated_by` and `<> approved_by` (Amendment A1) |
| `awcms_hr_payroll_run_lines`                          | `element_kind` gains `recovery`; `reverses_line_id`, `recovers_line_id`, `recovery_remaining`                          | PS-02   | a `recovery` amount is negative; it is a claim in a `reversal` run, or a netted part that references the claim; `recovery_remaining` carries what the 50 percent cap leaves (§7.4)                                                                       |
| `awcms_hr_payroll_run_lines`, `awcms_hr_compensation` | row trigger comparing the actor stamp with `awcms_hr_employments.tenant_user_id`                                       | PS-01   | a write whose actor is the linked login of the line's (or compensation's) employment is refused for calculate, approve, finalize, pay, reverse, propose and approve                                                                                      |
| all payroll transitions                               | actor stamps read from a transaction-local setting by the trigger                                                      | PS-05   | never from the request body or the handler's argument                                                                                                                                                                                                    |

The same statements are the acceptance additions to #957 (columns, CHECKs and
triggers), #960 (flows and tests) and #962 (the commission accrual must not be
re-opened by a reversal). They are stated here so that a reader sees the design as it will be built.

## 10. Provisional events

Defined here only. The AsyncAPI channels, `ModuleDescriptor.events.publishes`
entries and producers land with the phase that owns them. The family namespace is
`awcms.hr.*`, following `awcms.<area>.<entity>.<verb>` (compare
`awcms.procurement.document.finalised`); the exact producer-module mapping is
confirmed when the first channel is added. All go through the domain-event outbox
**in the producing transaction**; a refused or replayed call publishes nothing.

| Event                          | Phase | When                                                                 | Payload (ids, kinds, counts only)                                                               |
| ------------------------------ | ----- | -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `awcms.hr.attendance.recorded` | 1     | a new (non-replayed) attendance event is stored                      | `eventId`, `employmentId`, `kind`, `occurredAt`, `source`, `officeId`                           |
| `awcms.hr.shift.assigned`      | 1     | an assignment becomes `published` (and on cancel, `cancelled: true`) | `assignmentId`, `employmentId`, `kind`, `startsAt`, `endsAt`, `cancelled`                       |
| `awcms.hr.commission.accrued`  | 2     | a new accrual is posted (not a replay)                               | `accrualId`, `employmentId`, `sourceType`, `ruleKey`, `ruleVersion`, `operation`                |
| `awcms.hr.commission.approved` | 2     | an accrual is approved                                               | `accrualId`, `employmentId`                                                                     |
| `awcms.hr.commission.voided`   | 2     | an accrual is voided (HTTP or port; **emitted since #1109**)         | `accrualId`, `employmentId`, `sourceType`, `ruleKey`, `ruleVersion`, `fromStatus`, `reasonCode` |
| `awcms.hr.payroll.finalized`   | 3     | a run is finalized                                                   | `runId`, `periodKey`, `kind`, `employeeCount`, `currencyCode`                                   |
| `awcms.hr.payroll.reversed`    | 3     | a run is reversed                                                    | `runId`, `reversalRunId`, `periodKey`, `employeeCount`                                          |

**No event carries an amount, a name, an identifier, a note or a reason.** A
finance consumer that needs totals reads them through an authorized read in its own
transaction. A single-employee tenant would otherwise leak a salary through an
"aggregate". Envelope: the `DomainEvent` message of
[`asyncapi/awcms-domain-events.asyncapi.yaml`](../../asyncapi/awcms-domain-events.asyncapi.yaml).
Consumers are in-tenant adapters; none is registered by this family.

## 11. Permissions, RLS, masking, audit and idempotency

### 11.1 Permissions and RLS matrix

All routes are `defineTenantRoute`, authorize through `authorizeInTransaction`
(ADR-0063), are default-deny, and every permission is seeded by its phase's
migration, granted to **no** role, and delivered to existing tenants by
`identity-access:permissions:backfill`. Keys are `<module>.<activity>.<action>`.
"**own**" = also reachable through an `ownershipGrant` on the persisted
`tenant_user_id` (§12). "scope" = the `office` business scope may bound it.

| Module · activity            | Actions (risk)                                                                                                                                                      | Notes                                                |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| `hr_workforce` · employments | read (scope), create, update, delete, restore, **assign** (link account, high)                                                                                      | `assign` is the self-service basis                   |
| · attendance                 | read (**own**, scope), create (**own** = clock; others for supervisor/kiosk)                                                                                        | replay-safe by `client_event_key`                    |
| · corrections                | read (**own**, scope), create (**own**), cancel (withdraw); decision via `workflow.*` permissions                                                                   | approval required, fail-closed                       |
| · shifts                     | read (**own**, scope), create, update, **publish** (high), cancel                                                                                                   | `shifts.*` never implies `compensation.*`            |
| · templates                  | read, create, update, delete                                                                                                                                        |                                                      |
| · settings                   | read, **configure** (high)                                                                                                                                          |                                                      |
| `hr_commission` · rules      | read, create, update, **publish** (high), **retire** (high)                                                                                                         |                                                      |
| · accruals                   | read (**own**, scope), create (port/adapter), **approve** (high), **cancel**=void (high), **release** (high), **pay** (high, new action), **reverse** (high)        | beneficiary cannot approve own (self-approval guard) |
| `hr_payroll` · compensation  | read, create, **approve** (high)                                                                                                                                    | salary; no list shows amounts without `read`         |
| · payout_accounts            | read (masked), update (add, retire, rekey), **approve** (high), **reveal** (high)                                                                                   | two persons; reveal `no-store`, step-up, limit       |
| · periods                    | read, create (also voids), **lock** (high)                                                                                                                          | no unlock                                            |
| · runs                       | read (tenant-wide holders only), create, **calculate** (high, new), **approve** (high), **finalise** (high), **pay** (high, new), **reverse** (high), cancel (high) | §7.5; header and totals, no person                   |
| · run_lines                  | read (tenant-wide holders only)                                                                                                                                     | the pay of each employee; its own permission (PS-06) |
| · deduction_types            | read, create, **publish** (high, also withdraws)                                                                                                                    | legal ground; two persons                            |
| · payslips                   | read (**own** by ownership, no role), **export** (high)                                                                                                             | employee sees own after payment only; no release     |
| · payslip_notes              | create                                                                                                                                                              | never on own payslip                                 |
| · payslip_acknowledgements   | create                                                                                                                                                              | own released payslip only                            |
| · rules                      | read, create (also edits a draft), **publish** (high, needs a decision per affected run); **retire** (high) is not built                                            | two persons                                          |
| · sod_policy                 | read, **configure** (high, new resource; never held with C, A, F or P)                                                                                              | §7.5, ADR-0136                                       |

Tables: every one has `tenant_id`, RLS `ENABLE` + `FORCE`, a policy with `USING`
and `WITH CHECK`, tested as the runtime role (`awcms_app`) including that it
cannot read or write another tenant's rows. `awcms_worker` is granted `SELECT` only
on a projection source it reads. `awcms_app` holds **no DELETE** on any table except
the intake queue `awcms_hr_commission_intents`. **RLS separates tenants, not duties**: the separation
between a scheduler and salary is the permission and the separate tables, which is
why the availability adapter's SQL is tested not to name a payroll table.

### 11.2 Masking and sensitive data

| Datum                                | Where it lives                 | Shown                                                                                     | Never in                                   |
| ------------------------------------ | ------------------------------ | ----------------------------------------------------------------------------------------- | ------------------------------------------ |
| Name, contact, address               | `profile_identity` only        | per `profile_identity` rules                                                              | any HR table, event, log                   |
| NIK, NPWP                            | `profile_identity` identifiers | masked; resolved server-side by a run when needed, never copied to a payslip as plaintext | HR tables, logs, audit, events, exports    |
| Salary / base amount                 | `awcms_hr_compensation`        | only to `compensation.read`; absent from list views                                       | logs, audit, events, other responses       |
| Bank/wallet account                  | `awcms_hr_payout_accounts`     | mask only; clear via one audited `reveal`                                                 | logs, audit, events, exports               |
| Payslip amounts                      | run lines, payslips            | owner (after release) and `payslips.read` / `run_lines.read`                              | notifications (a notice carries no amount) |
| Attendance reason, correction reason | corrections                    | requester, approver, `corrections.read`                                                   | audit rows, events                         |
| Time-off kind                        | assignments                    | coarse kind only; no reason ever                                                          | —                                          |

`account_ciphertext`, `account_hash` and `account_mask` of payout accounts are `redactedColumns` and
never ride in an export. Money in a response is a decimal string; in a log it is
absent.

### 11.3 Audit and idempotency

| Action                                    | `Idempotency-Key`             | Audit level                                                                      | Replay                                                                     |
| ----------------------------------------- | ----------------------------- | -------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| employment create / terms change          | yes                           | info                                                                             | unique `employee_no`                                                       |
| link or change `tenant_user_id`           | yes                           | warning                                                                          | state check                                                                |
| attendance event                          | yes + `client_event_key`      | none (high volume; the event IS the record)                                      | returns the original                                                       |
| correction request / decision             | yes                           | info                                                                             | state check; workflow decision is audited by `workflow_approval`           |
| shift publish / cancel                    | yes                           | info                                                                             | state check                                                                |
| commission accrue (adapter)               | yes                           | info                                                                             | source identity returns the original                                       |
| accrual approve / release / pay / reverse | yes                           | warning (reverse: critical)                                                      | state check + unique reversal                                              |
| compensation propose / approve            | yes                           | warning                                                                          | state check                                                                |
| payout account add / approve / retire     | yes                           | warning                                                                          | uniform acknowledgement (no oracle)                                        |
| payout account **reveal**                 | no (a read)                   | warning, records THAT a disclosure happened, never what                          | —                                                                          |
| payout account key rotation (`rekey`)     | no (repeating it is harmless) | warning, counts only                                                             | rows already moved are not found again                                     |
| sensitive **read** (§13.3)                | no (a read)                   | info once per actor, kind and window; warning at each decade of reads or records | —                                                                          |
| **export** and export download (§13.3)    | no (a read)                   | warning, every time, never coalesced                                             | —                                                                          |
| period add / void                         | yes                           | info / warning                                                                   | state check                                                                |
| period lock                               | yes                           | critical                                                                         | state check                                                                |
| run create / **calculate**                | yes                           | info / warning                                                                   | unique `(period, run_no)`; state check                                     |
| run cancel                                | yes                           | warning (a reversal: critical)                                                   | state check                                                                |
| run **approve**                           | yes                           | warning                                                                          | state check                                                                |
| run **finalize**                          | yes                           | warning                                                                          | state check; the same key returns the first answer, another one gets `409` |
| run **pay**                               | yes                           | warning                                                                          | state check; unique payment per run                                        |
| payslip correction note                   | yes                           | warning, ids only                                                                | the same key returns the first receipt                                     |
| payslip acknowledgement                   | no (idempotent itself)        | info, once                                                                       | answers with the first time                                                |
| run **reverse**                           | yes                           | critical for the request, and for the original when the reversal is finalized    | once per run (partial unique index)                                        |
| rule version publish                      | yes                           | warning                                                                          | state check                                                                |
| rule set create, version draft / edit     | yes                           | info                                                                             | state check on the revision                                                |
| deduction type draft / publish / withdraw | yes                           | info / warning / warning                                                         | state check                                                                |

No audit row carries an amount, a name, an identifier, a note or a reason text; the
correlation id joins the audit row, the outbox event and any ledger row. Replays
audit nothing.

## 12. RBAC/ABAC acceptance scenarios (testable statements)

Each statement is an integration test the implementing issue must write against a
real database as the runtime role, passing both ways (the named actor can; every
other actor cannot). "Mechanism" is what already exists in this repository.

_Columns:_ # — Statement — Mechanism

- **S1**
  - Statement: An employee with only the base role reads **their own** attendance events and **cannot** read another employee's (both `403`).
  - Mechanism: `ownershipGrant` for `attendance.read`, computed server-side from `employment.tenant_user_id === ctx.tenantUserId`; widens only, ABAC/tenant/SoD still deny; the decision log records `ownership_grant:<reason>`.
- **S2**
  - Statement: An employee reads **their own released payslip** and cannot read it before release, nor anyone else's.
  - Mechanism: `ownershipGrant` on `payslips.read` plus a state predicate (`released_at IS NOT NULL`) in the handler's query, which is also bound to the caller's login; no new attribute. Built by #961 (section 7.6).
- **S3**
  - Statement: An employee clocks in for themself; the same employee cannot record attendance for a colleague.
  - Mechanism: `ownershipGrant` on `attendance.create` limited to the own employment; recording for others needs the unmodified `attendance.create` key.
- **S4**
  - Statement: A supervisor assigned to office O reads attendance and corrections for employments **in O and its descendants**, not for another office.
  - Mechanism: `office` business scope with `requiredScopeType=office`, `requiredScopeId=<employment office>`, `requiredScopeRelations=["exact","descendant"]` and the existing hierarchy adapter (ADR-0060); unresolved scope denies a high-risk action.
- **S5**
  - Statement: A supervisor can approve a correction for a report but **cannot approve their own** correction.
  - Mechanism: `workflow_approval` decision + the existing self-approval guard (`approve` with `requestedByTenantUserId`).
- **S6**
  - Statement: A manager sees their direct reports even where they hold no scope on the reports' office.
  - Mechanism: a server-computed `ownershipGrant` reason (`manager_of`) from the persisted manager chain; **not** an ABAC attribute (`resource.managerTenantUserId` would need its own admission and is not assumed).
- **S7**
  - Statement: A scheduler holding `shifts.*` creates and publishes assignments and **receives `403` on every `compensation.*`, `payout_accounts.*`, `runs.*` and `payslips.*` route.**
  - Mechanism: RBAC default-deny: separate permissions, none granted by the scheduler role; separate tables.
- **S8**
  - Statement: The availability adapter, run with a tenant-scoped `tx`, returns working intervals and **nothing else**; its SQL never names a compensation or payroll table.
  - Mechanism: `StaffAvailabilityPort` allow-list DTO; a source-text test over the adapter (the same style as `access:chokepoint:check`).
- **S9**
  - Statement: The user who calculated a run **cannot approve it**; the approver **cannot pay** it; a user holding both permissions is refused at role assignment (C × A, A × P) or at action time, in both SoD modes.
  - Mechanism: DB CHECKs on the run row (`approved_by <> calculated_by`, `paid_by` distinct) **and** `sodRules` over the permission keys (`global_within_tenant`, `critical`); self-approval guard on `approve`.
- **S9a**
  - Statement: In `relaxed` SoD mode one person may calculate and pay a run, but the approver still **cannot** be the calculator or the payer (both refused by the database); switching a tenant to `relaxed` without the configure permission (`hr_payroll.sod_policy.configure`) is `403`, and with it writes a `critical` audit row with the before/after mode and no free text; a run calculated in `strict` mode stays strict if the tenant relaxes afterwards.
  - Mechanism: DB CHECKs conditional on the run's immutable `sod_mode`; settings permission; audit row.
- **S10**
  - Statement: A user who changes an employee's compensation cannot approve a payroll run that includes them; compensation proposed by A cannot be approved by A.
  - Mechanism: SoD rule K × A; `approved_by <> proposed_by` CHECK; self-approval guard.
- **S10a**
  - Statement: No actor can calculate, approve, finalize, pay or reverse a run that includes a line for the employment linked to their own login, nor propose or approve compensation for their own employment, in either SoD mode (`403`, and the database refuses the same write).
  - Mechanism: handler guard; actor-stamp trigger against `employments.tenant_user_id` (PS-01); SOD23, SOD24
- **S10b**
  - Statement: The person who paid a run cannot request its reversal or approve the reversal run; the requester of a reversal cannot also calculate or approve the reversal run; reversing a paid run never pays the same money twice.
  - Mechanism: R × P rule; R × C, R × A CHECKs; recovery line (PS-02, Amendment A1); SOD25 to SOD27
- **S10c**
  - Statement: An approval or finalization that carries a stale `calculation_revision` is refused with `409`, and a client can never assert a revision, total or state.
  - Mechanism: `calculation_revision` and `totals_digest` written by the database; row lock (PS-03); SOD28, SOD29
- **S11**
  - Statement: A CRM marketer (holding `crm.*` and `profile_identity.profile_management.read`) and a receptionist (holding booking and shift-read only) receive `403` on every `compensation`, `payout_accounts`, `runs`, `payslips` and `commission.accruals` route and see **no salary or national id** through the profile list (names only; identifiers masked).
  - Mechanism: RBAC default-deny: no `hr_*` payroll permission; `profile_identity` masking is unchanged; payroll tables are unreachable without their own keys.
- **S12**
  - Statement: Revealing a payout account without `payout_accounts.reveal` is `403`; with it the response is `no-store`, an audit row at `warning` records that it happened and by whom but never the value.
  - Mechanism: `reveal` high-risk action; the procurement reveal pattern.
- **S13**
  - Statement: With the module disabled for tenant T, every route of that module is denied for T and T's tables are untouched; T2's payroll is unaffected.
  - Mechanism: module enable/disable (`awcms_tenant_modules`); FORCE RLS.
- **S14**
  - Statement: A machine credential (API token) cannot exercise an `ownershipGrant`.
  - Mechanism: ADR-0063 §A excludes machine credentials.
- **S15**
  - Statement: A request supplying another tenant's `employment_id`, `profile_id` or `office_id` is rejected, even if the id exists.
  - Mechanism: composite `(tenant_id, id)` FKs plus FORCE RLS; the handler re-reads inside `withTenant`.

**What needs a new admission, said plainly.** Per-report scoping through an ABAC
_policy_ (rather than a server-computed ownership reason), a payroll-grade or
cost-centre scope, and an HR org-unit tree (§4.1 follow-up) each need either a new
ABAC allow-list attribute or a new business-scope type with an adapter extension.
None is assumed; the scenarios above are satisfiable without them.

## 13. Threat and privacy analysis

### 13.1 Threats

| Threat                                                                                                                              | Control                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ----------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Cross-tenant read or write of employment or pay data                                                                                | FORCE RLS + composite FKs + `defineTenantRoute`; RLS tested as `awcms_app`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Scheduler or marketer reading salary (horizontal in-tenant)                                                                         | separate permissions and tables; S7, S11; the availability port is an allow-list                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Self-service abuse: employee reading another's payslip/attendance                                                                   | `ownershipGrant` computed from the persisted link, never from the request; machine credentials excluded                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Account-link hijack: linking my login to a colleague's employment                                                                   | `assign` is high-risk, audited, SoD-able; changing it is an event                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Payroll fraud: insider alters salary, runs and pays                                                                                 | propose/approve compensation; C/A/P per-instance DB CHECKs; immutable finalized runs; period lock; reversal-only correction                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Double payment (double click, retry, replay)                                                                                        | state check + `Idempotency-Key` + unique payslip per period/employee + unique payment per run                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Attendance tampering (back-dating, ghost clock-ins)                                                                                 | append-only events, server `recorded_at`, supersession by approved correction, skew bound; no editing                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Time-theft by a colleague clocking in for another                                                                                   | clocking for another requires the unmodified key, audited by `source` and actor; geolocation evidence, if ever built, is §4.3 (O6)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Ledger inflation by forged commission source                                                                                        | unique source identity; the adapter's duty to verify (documented); `approve` by a third party                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Sabotage: a holder of `hr_commission.accruals.cancel` voids a colleague's `pending` or `approved` accrual (residual risk, accepted) | `void` is deliberate and moves no money: it is allowed only from `pending` or `approved` (state machine and database trigger; `payable` and `paid` have no `void` edge; their correction is a reversal, a later phase not yet built), cannot be undone (`voided` has no outgoing edge), and does not free the source identity for a second accrual. Compensating controls: `void` is high-risk and its permission `hr_commission.accruals.cancel` is grantable separately from `approve`, `Idempotency-Key` is mandatory, every `void` is audited and written to the append-only transition log with the actor, and it emits `awcms.hr.commission.voided`. `reasonCode` stays optional; no beneficiary notification exists on this path. Review the transition log and that event for unexpected voids |
| Leakage through events, logs, exports, notifications                                                                                | ids/counts only; money absent from logs; `redactedColumns`; payslip notices carry no amount                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Plaintext payout accounts at rest                                                                                                   | ciphertext only, keyed HMAC for lookup, key ring with rotation, fail-closed on a missing key: [ADR-0137](../adr/0137-payout-account-encryption-at-rest-and-keyed-hashing.md) (**built, #959**)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Brute-forcing a payout account from the hash column or a dump                                                                       | HMAC under a separate tenant-bound key (never an unkeyed hash); keys outside the database and its backups; restore without the key cannot reveal (ADR-0137 §3, §6)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Bulk harvesting of accounts through `reveal`                                                                                        | `reveal` is HIGH-RISK, `no-store`, audited at `warning`, conditional step-up, per-actor rate limit, `403` without the permission (ADR-0137 §4)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Existence oracle (is X an employee? is X scheduled?)                                                                                | `unknown` is indistinguishable; uniform acknowledgements for identifier adds                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Rule tampering (a tax rate changed to under-withhold)                                                                               | rule versions immutable once published, published by maker/checker, citation required, audit at `warning`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Backdated pay change after a period closed                                                                                          | period lock; `backdate` high-risk; no unlock                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Provider call inside a transaction                                                                                                  | none; any bank/provider integration goes through the outbox in a later issue                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Offline replay of attendance forging time                                                                                           | `client_event_key` uniqueness; `late` flag for review; correction needs approval                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |

### 13.2 Privacy (UU PDP 27/2022)

This is the project's reading of the law, not legal advice; quotes are in
[`legal-basis-and-retention.md`](legal-basis-and-retention.md). The addendum of each
deployment records what differs there.

- **Data subjects and categories.** Employees and workers. General personal data:
  identity (via `profile_identity`), employment, attendance and schedule.
  **Specific personal data** (UU PDP Pasal 4(2)): personal financial
  data, which this project reads as including pay, payslips and payout accounts
  (inference); health (sick-leave reasons: hence no time-off reason is stored);
  biometric data; data of children. **Geolocation is not in that list.** The project
  still treats it as high risk: it is off by default and verdict-only (ADR-0138, O6).
  Photo, biometric and device evidence are excluded for good. NIK and NPWP are general
  data in the law and handled with the same care.
- **Lawful basis and purpose.** Legal obligation for wages, payslips, tax and BPJS;
  contract for the payout account and benefits; no consent. From 16 January 2027 the
  employment contract must contain nine listed items to serve as a basis (PP 33/2026
  Pasal 43); an annex is enough. Each column has
  a stated purpose through its `subjectData` rationale; data beyond that purpose
  (photo, precise location) is not collected.
- **Controller / processor (O5, decided on 27 December 2026).** The tenant is the
  controller and the operator its processor. The tenant answers requests and gives the
  breach notices; both sign the processing terms. The addendum of a deployment records
  this or a joint role. What is designed regardless: per-tenant isolation, subject-data coverage
  for every table (ADR-0094), and an export that carries masked values.
- **Minimisation.** No copy of identity fields; no evidence; coarse time-off kind;
  events without amounts; payslip notices without amounts; NIK and NPWP stay in
  `profile_identity`.
- **Subject rights.** Access and portability: the `subject-data` export covers every table
  with masked values. Rectification: effective-dated history is corrected by appending,
  not editing, so the audit trail stays valid. Erasure: **limited by legal retention**:
  employment, attendance, payroll and tax records stay for the period below, and the
  person is told why. The identity fields that these records need stay with them; the rest
  of the profile is erased at once. **Today the code anonymizes the whole profile** (the
  ADR-0128 §7 posture); keeping those fields is decided, not built (#1447). A payslip is a
  snapshot that does not rewrite; an additional note answers a request for correction
  (#961, section 7.6). A correction is made, access is given and a restriction is applied within 72
  hours (UU PDP Pasal 30, 32, 41); the same limit for the answer to other requests is a
  project rule.
- **Retention.** Payroll, tax and commission records are kept until 10 years
  after the end of the financial year in which the employment ended, then purged with a
  record of destruction (ADR-0201). The quantities a run used are stored in its lines and
  follow them. Raw attendance rows are kept for 10 years after the end of their own
  financial year. The `financial_tax` descriptors carry a floor of 4,018 days (#1447).
  **Decided, not built:** the period counted from the end of the employment, the purge and
  the record of destruction. The written period must exist before the first real run; the purge itself may
  follow later, because no row is due for about ten years.
- **Security safeguards.** Encryption in transit; access control above; payout
  accounts encrypted at rest (ADR-0137, §7.1); audit of reveals; backup handling
  follows the existing runbooks, and a restore requires the reconciliations in §14.
- **Breach readiness.** The controller notifies within 72 hours and the operator tells it
  at once, at the latest 24 hours after T0
  ([runbook](payroll-breach-notification-runbook.md)). Audit and the decision log answer
  "who read what": the payout-account reveal has its own audit row, and reads of
  compensation, of per-employee run lines and of other employees' payslips, and every
  export, are recorded by the sensitive-read audit (§13.3, PS-18). They show only reads
  through the application.
- **Impact assessment.** Phase 1 (no evidence) is a routine employment-data
  processing; phase 3 and any evidence feature require an impact assessment by the
  controller **before personal data is processed**. The DPIA for phase 3 is
  [`dpia-hr-payroll-phase-3.md`](dpia-hr-payroll-phase-3.md) (Issue #976). **No
  controller has adopted it yet**, so payroll must stay off. Code with the module off and
  no real data is not processing. The go-live gate (Issue
  #1449) keeps payroll off until the deployment records that the controller adopted
  the current version of that DPIA and its
  [addendum](dpia-addendum-hr-payroll-template.md); a counsel review is optional.

### 13.3 Reads, derived copies and exports (PS-18, Issue #978)

Finding PS-18 had two halves: a read of salary left no trace, and nothing stopped
a projection, a search index or an export from becoming a second, wider copy of
payroll. Both controls are **generic and already in the repository**, so the first
payroll route cannot be written without them. Since #957 `hr_payroll` is registered, so
both gates now apply to real routes.

**A. Audit of sensitive reads.** `recordSensitiveRead(tx, { permission, actorTenantUserId,
itemCount, resourceIds })` (`src/modules/logging/application/sensitive-read-audit.ts`)
is called by the route on the **same transaction** as the read, after
authorisation and before data is returned. It records the actor, the kind, UUID
record ids (20 per row; a longer list is split across rows, none dropped) and counts, **never an amount, a name or free
text**: a non-UUID id is refused, the message is a constant, and the input type has
no field for a value. It is **fail-closed**: if the counter or the audit insert
fails, the read's transaction aborts.

| Permission                                            | Kind (audit action)              | Opening severity | Window                 |
| ----------------------------------------------------- | -------------------------------- | ---------------- | ---------------------- |
| `hr_payroll.compensation.read`                        | `sensitive_read.compensation`    | info             | 300 s                  |
| `hr_payroll.runs.read` (header and totals)            | `sensitive_read.payroll_run`     | info             | 300 s                  |
| `hr_payroll.run_lines.read`                           | `sensitive_read.run_lines`       | info             | 300 s                  |
| `hr_payroll.payslips.read` (not the owner's own read) | `sensitive_read.payslip`         | info             | 300 s                  |
| `hr_payroll.<any>.export`                             | `sensitive_read.export`          | warning          | none: every call a row |
| `hr_payroll.<any>.download` (a stored export file)    | `sensitive_read.export_download` | warning          | none: every call a row |

_Rate-aware._ Browsing is coalesced per `(tenant, actor, module, kind)` in a fixed
window: the first read opens it and writes one row; later reads only increment the
counter in `awcms_sensitive_read_windows` (`sql/224`, one row per actor and kind,
overwritten in place, so it is bounded and needs no purge); a further row at
`warning` is written when the window's read count reaches 10, 100, 1000 ... or its
record count reaches 100, 1000 ..., carrying the running totals; a single call that
returns 100 records or more opens its window at `warning`. A reader who pages a
thousand times costs three rows. The audit trail stays append-only: the counter
lives in its own table. An employee reading their **own** released payslip (an
ownership grant) is not recorded; the handler decides that, and the audit is for
every other read. The payout-account `reveal` keeps its own warning row (§11.3).

_Enforced._ `bun run sensitive-reads:check` (in `bun run check`) fails when (1) a
file builds an `authorizeInTransaction` guard for a permission in
`src/modules/_shared/sensitive-reads.ts` and does not call `recordSensitiveRead` with
that permission; (2) `hr_payroll` declares a `read`, `list`, `export` or `download`
permission with neither a policy nor an entry (with a reason) in
`NOT_SENSITIVE_READS`: default-deny, so a NEW read permission cannot be unaudited by
omission; (3) a policy or exemption names a permission the module does not declare.
The module arrives in slices, so `PENDING_PAYROLL_READS` names the one read that a later
issue declares. It delays finding (3) only, for those keys only. An entry is refused when
it is not an `hr_payroll` permission, names no issue, or is no longer needed.
Today the exemptions are `periods.read`, `rules.read`, `deduction_types.read`, `sod_policy.read`, the
masked `payout_accounts.read` and `payout_accounts.reveal` (its own warning row). The check is syntactic (the call is in the file that
guards the permission, not proven on every path); the helper itself is proven by
`tests/integration/sensitive-read-audit.integration.test.ts`.

_Fail-closed shape (Issue #1014 L6)._ The same gate also refuses a `recordSensitiveRead` call
that is not `await`ed or `return`ed, is chained with `.catch`/`.then`/`.finally`, or sits
inside a `try` whose `catch` never rethrows: each would return the data even though the audit
failed. It is syntactic, so the routes of #957 and #961 must **also** prove it by behaviour:
call `expectAuditFailureYieldsNoData` (`tests/fixtures/sensitive-read-fail-closed.ts`) with the
handler body; it injects a failing audit write and requires a rejection or a non-2xx response
without data. **That route test is an acceptance criterion for #957 and #961.**

**B. Payroll data never leaves through a derived surface.**
`src/modules/_shared/payroll-data-boundary.ts` is the single list of forbidden table
names (`awcms_hr_payroll_*`, `awcms_hr_compensation`, `awcms_hr_payout_accounts`,
`awcms_hr_payslips`, singular and plural, any schema or quoting) plus the owner
module `hr_payroll`. Every registry that can name a table enforces it, and each also
refuses at the point SQL is built: the reporting projection registry and its three
engines, the site-search source registry, the comments resource registry,
`edge-cache:surfaces:check` (by owner, payroll vocabulary in the key or pattern, and
overlap with a route a payroll module serves, the pattern tested as a regex against concrete payroll paths, and the HR URL namespaces - Issue #1014 L5), and report exports (an export is made
from a projection, and `generateProjectionExport` refuses again at write time). A
reporting projection with a `domain_event` source may not consume a payroll event type
(`awcms.hr.payroll.*`, `awcms.hr.commission.*`; same vocabulary as the paths). A
test reads `module-contract.ts` and fails when a **new** descriptor type that names
a table appears, so the next registry has to decide. Two registries are exempt on
purpose, each with its own control: `subjectData` (a subject's own rows, with
`redactedColumns`; PS-17 requires every payroll table to have one) and
`dataLifecycle` (retention and legal hold; PS-17 requires one too).

_The route to a payroll report._ There is none today. A report over payroll data
needs **all** of: its own permission (never `reporting.*` alone), a minimum cohort
size below which a figure is withheld (an aggregate over a one-person cohort is that
person's salary), its own ADR deciding both, the sensitive-read audit on every read
and export, and a change to `payroll-data-boundary.ts` in the same PR, which makes
`tests/payroll-data-boundary.test.ts` fail until the ADR exists.

**C. Formula-neutral CSV.** Every CSV writer goes through
`src/lib/security/csv-formula.ts`: a cell starting with `=`, `+`, `-`, `@`, TAB or CR
gets a leading single quote (OWASP). The reporting export is lossy by design; the
`data_lifecycle` archive is _reversible_ (a value that already starts with `'` plus
a leader is prefixed too, and `read()` strips exactly one quote), so a restore
returns the original bytes. A typed number is written as a number; a numeric
string is not trusted. `tests/csv-formula-neutralisation.test.ts` scans `src/` and
fails when a CSV writer does not use the helper. Since Issue #1014 L4 the scan is
structural (`scripts/lib/csv-writer-scan.ts`): a writer is any file that joins cells with
`.join(",")` and lines with a newline, whatever it is called (arrow functions included),
and EVERY joined cell must be a helper call or a fixed header literal; importing the
helper proves nothing, and an exemption covers only the name/`text/csv` heuristic, never a
file that really joins cells.

**D. Hardening after the security audit (Issue #978).** The first version of A to
C passed review with conditions; the following are fixed and are part of the
design above.

- _Coalescing drops repeats, never identities._ The window row keeps the bounded
  set (500) of record ids already audited in the window; a call that names an id
  not in it writes an audit row listing exactly the new ids (`reason: new_ids`),
  whatever the counts say. One decoy read followed by eight targeted
  single-record reads leaves nine id-bearing rows. Only a repeat read of an
  already-audited id and the counters are coalesced. A new window forgets the set:
  the trail is per window. Past the bound an id is re-audited (more rows, never
  fewer).
- _The window comes from the database clock_ (`clock_timestamp()`), not the
  application's; a test-only `now` input is honoured only when `NODE_ENV` is
  `test`.
- _The gate reads guards the way routes are written._ About 160 routes use
  `authorize: GUARDS.x.y`, not an inline literal; the gate resolves those through
  the guard definitions. Classification is default-deny over **all** actions of a
  sensitive module: any action not on `WRITE_SHAPED_ACTIONS` (create, update,
  approve, finalise, pay, ...) must have a policy or a reasoned exemption, so a
  new `view`, `print` or `reveal` cannot slip past a list of read verbs. A file
  that mentions a sensitive module and has an `authorize:` reference that
  resolves to nothing, or a non-literal `activityCode`, fails. A source file that
  names a payroll-boundary table must call `recordSensitiveRead` with a
  permission that covers THAT table (`PAYROLL_TABLE_READ_PERMISSIONS`: auditing
  `compensation.read` no longer clears a file that also reads `payslips`; an
  export or download audit of the same module counts) or be listed with a reason
  in `PAYROLL_TABLE_SOURCE_EXEMPTIONS` (a `module.ts` is descriptor-only and
  exempt). The exempt ledger is trusted only because its callers audit, so that is
  now checked rather than written down: its read functions (`listAccruals`,
  `getAccrual`, `reconcileAccruals`) can be imported (named, namespace, default,
  re-exported or dynamic) only by the files in `PAYROLL_READ_FUNCTION_IMPORTS`,
  and each of those must call `recordSensitiveRead` for
  `hr_commission.accruals.read` itself (Issue #1015). **Known syntactic limits:**
  a table name assembled from string pieces is not a token the scan can see
  (the SQL side of that evasion is closed by the catalog layer below; the
  application side is held by review and by rule 5); import resolution is by
  file name, not the module graph; and the call is proven to be
  in the file, not on every path of the handler; a call in a dead branch, after an
  early return, or under an always-false condition passes. The route-level tests
  the #957 and #961 acceptance wording requires are what cover the next layer.
- _Boundary patterns._ One pattern now matches any table with a whole pay-word
  segment (`payroll`, `compensation`, `salary`, `wage`, `payslip`, `payout`,
  singular or plural, any prefix), so `awcms_hr_compensations`, `awcms_hr_salary_history`
  and `awcms_hr_employee_compensation` are inside. `bun run payroll:sql-boundary:check`
  reads `sql/` and fails a view, materialised view, `CREATE TABLE ... AS`,
  `SELECT ... INTO` or `INSERT ... SELECT` over a forbidden table, a rule that
  crosses the boundary, a function (`SETOF <payroll table>` included) that reads
  one or calls one that does, and a trigger that crosses it in either direction,
  unless the new object is itself named in the payroll family (then every
  registry gate refuses it). **The catalog layer (Issue #1015).** A text scan can
  be written around (a name built in a `DO` block, a `;` in a literal, a view
  renamed afterwards, a function chain, a trigger body in single quotes), so the
  static layer is quote-aware, case-insensitive, folds `'a' || 'b'`, follows
  renames and call chains, and looks inside `DO` blocks and `EXECUTE` literals;
  and the same rule is enforced on the MIGRATED CATALOG by
  `tests/integration/payroll-catalog-boundary.integration.test.ts` (the CI
  integration job) and `bun run payroll:catalog-boundary:check` (any database):
  `pg_rewrite`/`pg_depend` for views and rules, `pg_proc` for functions that
  return, take, name or call payroll (and any `EXECUTE` outside the family),
  `pg_trigger` for triggers, and the ACLs, so a payroll table (or one of its columns)
  granted to anything but `awcms_app` (`PAYROLL_ALLOWED_GRANTEES`; `PUBLIC` and
  `awcms_worker` fail) and a payroll SECURITY DEFINER function executable by
  `PUBLIC` or another role fail. The unattended worker may run a payroll
  function only if it is named in `PAYROLL_WORKER_EXECUTE_ALLOWLIST` (empty
  today), does not return a set, returns `smallint`/`integer`/`bigint`/`boolean`
  and has no payroll row type in its signature: a count, never a row. Calls are
  recognised quoted and schema-qualified (`public."awcms_x"()`). The static
  layer also follows `WITH ... INSERT ... SELECT`, `WITH ... SELECT ... INTO`
  and `CREATE TABLE ... AS WITH`, and fails any migration `DO` block that runs
  `EXECUTE` unless the migration is in `PAYROLL_DO_EXECUTE_ALLOWLIST` with a
  reason (two entries today, neither payroll-adjacent). A one-shot data copy
  that leaves no object behind is invisible to the catalog and is held by the
  static layer for the names it can resolve; a name that exists only at run time
  is held by the catalog the moment it becomes a relation or function.
  **Gaps closed by Issue #1077** (the #1015 security review's remaining
  Mediums, each proved by a probe in `tests/payroll-catalog-boundary-1077.test.ts`
  and, against a real catalog, in the integration test):
  _M1_, the family is a name, so a table renamed out of it left both layers
  silent: the two ledger tables now carry `COMMENT ON TABLE ... IS
'payroll-boundary: ...'` (`sql/311`), the catalog layer fails a marked relation
  with no family name, a family table with no marker, and a table in
  `PAYROLL_REQUIRED_TABLES` that is not in `public` (so a rename that also drops
  the comment is still caught); the static layer fails `ALTER ... RENAME TO` and
  `SET SCHEMA` that leave the family (tables, views, foreign tables, functions),
  a new table with the `awcms_hr_commission_` / `awcms_hr_payroll_` prefix whose
  name is not a family name, and every table a payroll-owner module writes or
  declares that is neither a family name nor a reasoned entry of
  `PAYROLL_OWNED_NON_PAYROLL_TABLES` (today `awcms_hr_commission_rules`), so a
  phase-3 table (run lines, periods, rules) cannot fall outside by being named
  unluckily. _M2_, a non-family SECURITY DEFINER function may not use
  `schema_to_xml`, `query_to_xml`, `table_to_xml`, `regclass`, `format()`,
  `ts_stat`, `dblink` or a `U&"..."` identifier (catalog: `function-indirect-read`,
  exempt only through `PAYROLL_CATALOG_EXEMPTIONS`; static: the same tokens in a
  migration, and `U&"..."` anywhere). _M4_, the catalog layer now reads relation
  and function ownership (a runtime role may not own payroll), `pg_auth_members`
  (no role may inherit `awcms_app` or a payroll owner, transitively),
  publications (`FOR ALL TABLES`, a payroll table, or the `public` schema),
  and foreign tables (a payroll name or a payroll remote table in the options);
  the static layer fails `COPY <payroll> TO` and `COPY (SELECT ... payroll) TO`.
  _M5_ is NARROWED for migrations, not closed: a `DO` block that runs `EXECUTE`,
  EVERY function judged where it is created (body statements run through the
  same analysers as a `DO` block, so create-call-drop of a `LANGUAGE sql` or
  plpgsql function that renames, copies or reads payroll is caught), any
  `UPDATE ... SET (SELECT ... payroll)` / `UPDATE ... FROM payroll` /
  `MERGE ... USING payroll`, and any use of a helper that runs a query text or
  reads outside the SQL (`query_to_xml` and its siblings, `ts_stat`,
  `ts_rewrite`, `crosstab`, `connectby`, `dblink`, `lo_from_bytea`, `lo_import`,
  `lo_export`, `lo_put`, `pg_read_file`, `pg_read_binary_file`; quoted or not,
  with or without a `(`) fail unless the migration is in
  `PAYROLL_DO_EXECUTE_ALLOWLIST`. The list of helpers is a list: a helper that
  runs a query text and is not on it is a hole until it is added.
  _M6_, a generic `pg_depend` sweep (`dependent-on-payroll`) fails any policy,
  CHECK or FOREIGN KEY constraint, column default, index expression, extended
  statistic or column of a payroll row type that sits on a non-family table and
  depends on a payroll relation, function or row type. _M7_, `scripts/` is now
  scanned by `sensitive-reads:check` (the readiness report's id-only query and
  the lifecycle registry are listed in `PAYROLL_TABLE_SOURCE_EXEMPTIONS` with
  reasons), and `accrueCommission` / `transitionAccrual` are guarded imports, so
  a NEW caller must be named. Info: a function in any language other than
  `sql`/`plpgsql` is a finding (`function-opaque-language`), and
  `payroll:catalog-boundary:check` now runs in the CI and release jobs against
  their migrated database.
  **Hardening after the security audit of #1077** (each with a probe in
  `tests/fixtures/payroll-boundary-probes.ts`): _H1_, the rename trick is caught at
  more entry points than `ALTER TABLE`: `ALTER INDEX|SEQUENCE|VIEW|
MATERIALIZED VIEW|FOREIGN TABLE|TYPE ... RENAME TO / SET SCHEMA`, the last
  `COMMENT ON TABLE` of a family table must carry the `payroll-boundary` marker,
  `DROP TRIGGER` on a payroll table is refused and `DISABLE TRIGGER` must be
  re-enabled in the same migration, and the catalog layer asserts that each
  required table carries its expected triggers (`PAYROLL_REQUIRED_TRIGGERS`) and
  that no index, constraint, policy or trigger with a family name sits on a
  non-family relation. _M3_, the indirect-read pattern matches quoted and
  schema-qualified names (`pg_catalog."format"(...)`) and `ts_rewrite`,
  `crosstab`, `connectby`, `lo_*`, `pg_read_*file`. _M4_, members of
  `pg_read_all_data`, `pg_write_all_data`, `pg_maintain` and of any superuser or
  `BYPASSRLS` role are findings, and so is a runtime role with `BYPASSRLS`.
  _M5_ (owners), the owner of a payroll relation or family function must be the
  owner of the migration ledger (`awcms_schema_migrations`, discovered from the
  catalog) or in `PAYROLL_EXPECTED_OWNERS`; `ALTER ... OWNER TO` on a family
  object and `REASSIGN OWNED` are refused statically. _M6_, the in-process
  commission port (`createCommissionAccrualPort`) is its own guarded import with
  no allowed importer. _L1_, `ALTER EXTENSION ... ADD` is refused. _L2_, domain
  CHECK constraints are in the dependency sweep. _L3_, the sensitive-read scan
  also reads `.mts`, `.cts`, `.jsx` and `.cjs`.
  **The model, stated honestly.** The static scan and the catalog check are
  defence in depth against ACCIDENTAL and OBVIOUS leaks. A determined author of
  a reviewed migration can still evade a text scanner, so **review of every
  `sql/` change that touches payroll (CODEOWNERS and the security review
  AGENTS.md requires for sensitive modules) remains the primary control**;
  nothing here replaces it. Second audit hardening: an escaped literal
  (`E'...'`, `U&'...'`) used as a `DO` or function body is refused outright (its
  escapes can spell a payroll name no scan decodes); `DISABLE TRIGGER` is paired
  per trigger (`ALL`/`USER` expand to every required trigger) and the catalog
  fails any required trigger whose `tgenabled` is not `O`; the catalog fails a
  required foreign key that disappeared (the transition log must still reference
  the ledger) and any non-family relation that shares 70% of a required table's
  columns (the ledger renamed away or copied); a missing migration ledger with no
  configured owner is a finding (fail closed); `session_replication_role`, a
  quoted look-alike rename target (`"AWCMS_..."`, trailing space), an `ALTER
TRIGGER ... RENAME` on a payroll table and a direct write to `pg_class` /
  `pg_trigger` are refused statically; the marker is accepted in plain and
  dollar-quoted form. **Operators:** the expected owner of the payroll objects is
  the owner of the migration ledger. In a SPLIT-ROLE deployment (migrations run
  as one role, objects owned by another) set `PAYROLL_EXPECTED_OWNERS=role1,role2`
  for `bun run payroll:catalog-boundary:check` (`.env.example`), or the check
  reports `payroll-owner`.
  **Look-alike exceptions (#1354).** The look-alike comparison flags a non-family
  relation sharing 70% or more of a required table's columns. An append-only
  history table of an unrelated domain shares generic columns (actor, reason,
  from-state, to-state, created-at, tenant, subject id) and can trip it without
  holding pay data. `NON_PAYROLL_LOOKALIKE_EXCEPTIONS` in
  `src/modules/_shared/payroll-data-boundary.ts` is the registry for that case:
  exact, lower-case, schema-qualified table names (`public.awcms_x`), each with a
  reason of at least 20 characters; never a pattern, prefix or wildcard, so a
  copy under any other name is still flagged. It is validated when the module
  loads (an empty reason, a wildcard, a malformed name or a payroll-family table
  throws), and it is EMPTY by default. It skips only the column-overlap loop in
  `scripts/lib/payroll-catalog-boundary.ts`: the excepted table stays subject to
  every other rule (grants, owner, RLS, named objects, functions, publications),
  and the overlap threshold is unchanged. It is the sibling of
  `NON_PAYROLL_TABLE_NAME_EXCEPTIONS` (#1276), which changes payroll-FAMILY
  membership by NAME; this one does not. **Security review required:** an entry
  is the maintainer asserting "this table is not a copy of pay data", so every
  addition needs security review in the PR that adds it, stating why the overlap
  is generic (`.github/CODEOWNERS` routes the file to the maintainer).
  **Residuals (narrowed, not closed):** a reviewed migration can rebuild a
  payroll table behind constructs the scanner does not model, after which the
  catalog layer DETECTS (missing trigger, missing foreign key, look-alike columns,
  leftover family-named objects) but does not prevent; the helper list above is
  finite; a non-family table with RLS off that is granted to `awcms_worker` or
  `PUBLIC` is not flagged in general (too many legitimate global tables), only
  when it looks like a required payroll table; a column-for-column rebuild that
  changes more than 30% of the ledger's column NAMES evades the 70% look-alike check, but no longer the name-free fingerprint unless the copy also lacks more than two of the ledger's column TYPES (extra columns and domains do not help; ADR-0175, below); PostgreSQL logical
  replication SLOTS are not read (a slot with a decoding plugin reads WAL, so
  every payroll row, without a publication or an ACL entry; the slots belong to
  the operator and are not in the catalog layer); and a superuser is trusted by
  definition. Also: the catalog does not read extension objects,
  superusers or `BYPASSRLS` roles (they bypass every grant by definition);
  `NO FORCE` / `DISABLE ROW LEVEL SECURITY` on a payroll table are other RLS
  gates' business; the check runs daily against the DEPLOYED database as the job
  `payroll:catalog-boundary:job` (Issue #1095, see "Scheduled catalog check"
  below), so a drift between two releases is found within a day, not at the next
  manual run; the mutation routes (`approve`, `release`, `pay`, `void`) and the
  port adapter return a MASKED shape instead of a read audit (Issue #1095, see
  "Masked mutation results" below), and the gate refuses a write path that
  imports the ledger's write functions and stops calling its mask; an uncalled function that contains
  `recordSensitiveRead` still satisfies the sensitive-read gate (the dead-branch
  limit); a dynamic `import(ident)` whose specifier shows no part of the
  ledger's file name; the literal masking treats `${ ... }` inside a template
  literal as text and does not understand regex literals; and the gate proves
  the audit call is in the file, not on every handler path.
  Exemptions are `PAYROLL_CATALOG_EXEMPTIONS` (empty; the way out is the payroll
  family name).
- _Allow-lists instead of deny-list scanning (Issue #1436, ADR-0175, Accepted
  2026-11-24)._ Three catalog rules no longer depend on proving a body
  harmless. (1) A non-family `SECURITY DEFINER` function, extension members
  included, whose OWNER reaches payroll (the owner of a payroll relation or
  family function, the migration-ledger owner, `PAYROLL_EXPECTED_OWNERS`, a
  grantee on a payroll relation, an EXECUTE grantee of a family SECURITY
  DEFINER function, `pg_read_all_data`, `pg_write_all_data`, `pg_maintain`,
  `pg_execute_server_program`, `pg_read_server_files`, `pg_write_server_files`,
  a superuser, `BYPASSRLS` or `REPLICATION` role, or a member of any of these,
  transitively) is a finding (`security-definer-not-allow-listed`) unless it
  is an entry of `PAYROLL_SECURITY_DEFINER_ALLOWLIST`, keyed
  `schema.name(identity args)` and pinned to its owner, the digest of its whole
  definition (`functionDefinitionSha256`: body, language, kind, volatility,
  strictness, leakproofness, SECURITY DEFINER, return type, arguments and every
  `SET` clause) and its exact EXECUTE grantees; any difference
  (`RESET search_path`, `GRANT EXECUTE ... TO PUBLIC`, a new body or owner) is
  `security-definer-allowlist-drift`, a vanished function a stale entry.
  `PAYROLL_CATALOG_EXEMPTIONS` does not silence these codes. The list is EMPTY:
  every SECURITY DEFINER function in `sql/` is owned by a dedicated `NOLOGIN`
  role that holds no payroll privilege, which is the way out that needs no
  entry. An entry is added in a PR approved by one maintainer under the
  security review, naming the issue in `approvedIn` (owner decision Q1 = A).
  (2) A SQL-standard body (`BEGIN ATOMIC`, or `RETURN expr`) is read from
  `pg_get_function_sqlbody` (its `prosrc` is empty) and its `pg_depend` edges
  to other functions count as calls, so the body, family-call and chain rules
  see it; an atomic body that comes back empty is `function-body-unreadable`.
  (3) Each required payroll table is pinned by
  `PAYROLL_REQUIRED_TABLE_FINGERPRINTS`: every column with its type; each
  required trigger with its function, `tgtype` and the definition digest of
  its trigger function, and with no `WHEN`, no `UPDATE OF`, no arguments, not
  deferrable and not a constraint trigger; the functions its rules call, by signature and
  definition digest (`calledFunctions`, #957); each foreign key with its
  referencing and referenced columns and actions, enforced, validated and not
  deferrable. A difference is `payroll-fingerprint-drift`, so a schema change
  to a required table, or a replaced trigger or called function, updates the fingerprint
  in the same PR. A non-family relation that lacks at most the fingerprint's
  `nameFreeTolerance` of the ledger's column TYPES (names ignored, extra
  columns not counted, a domain counted as its base type) is
  `payroll-fingerprint-match` (tolerance 2; the nearest ordinary table in the
  migrated catalog lacks 5, and an integration test keeps the margin above
  twice the tolerance). The transition log's nine generic columns are
  contained in ordinary event tables, so it has no name-free tolerance and
  stays held by its foreign key to the ledger and its trigger. The static
  layer also refuses `CREATE OR REPLACE TRIGGER` on a payroll table or a
  required trigger. Known gaps are listed in ADR-0175.
- _Masked mutation results (Issue #1095, owner decision K3 of 2026-11-22)._
  `POST /api/v1/hr-commission/accruals/{id}/approve|release|pay|void` and the
  in-process `CommissionAccrualPort` (contract `commission_accrual` **2.0.0**, a
  MAJOR break) no longer return the accrual. They return a **masked receipt**
  built field by field: the status edge (`id`, `status`, rule key and version,
  currency, `sourceType`, `calculation`, `occurredOn` and the transition
  timestamps, plus `masked: true`) and **never** the amount, base, units, rate,
  fixed amount, `employmentId`, `sourceRef`, `sourceLine`, `paymentReference` or
  `ruleId`. The full values are readable only through
  `GET /api/v1/hr-commission/accruals[/{id}]`, which records a sensitive read
  (`hr_commission.accruals.read`). This means a mutation needs **no read audit**
  and no extra audit write per mutation. The `auditExemptImporters` exemption
  for the four routes and the adapter is **gone**: they are listed in
  `maskedResultImporters` instead, and `sensitive-reads:check` fails when such a
  file imports `accrueCommission`, `transitionAccrual` or `voidCommissionBySource`
  and does not call its mask (`toMutationReceipt`, or `maskAccrueOutcome` and
  `maskVoidOutcome`) outside comments and literals, unless it records the read
  audit itself. **The same applies to `POST /accruals`** (it now returns the
  receipt, on a first accrual and on a replay, and stores the receipt for its
  Idempotency-Key, so a replay needs no read audit either), and a replay of a body
  stored before the masking is projected onto the receipt keys (`pickReceipt`)
  instead of returned as stored. The projection is fail-closed: the replayed
  body is REBUILT as `{ success: true, data, meta: {} }` with `data` reduced to
  the receipt keys (and, for `POST /accruals`, to `replayed` and `accrual`), so
  a stored body of any shape this code never wrote (no envelope, no `data`, an
  extra top-level or `data` key, a string or an array) projects to the bare
  `{ masked: true }` marker instead of being returned verbatim. The gate's own limit: it proves the mask is
  _called_ in the file, not that its result is the one returned; a handler that
  calls the mask and then returns the full accrual (a mask "called and thrown
  away") passes the text scan, and only the response-contract tests (the
  `HrCommissionAccrualMutationReceipt` schema is `additionalProperties: false`,
  validated with `ajv` against the real response bodies) catch it. The only remaining `auditExemptImporters` entries are the
  own-only readers (the employee's own earnings) and the intake poster, which
  discards the accrual it posts. **Residual:** the gate proves the mask is called
  in the file, not on every handler path (the dead-branch limit). A replay of a
  body stored BEFORE the masking is NOT a residual: every replay passes through
  the projection above.
- _Scheduled catalog check (Issue #1095, owner decision K3)._
  `bun run payroll:catalog-boundary:job` runs daily (03:17, the `hr_commission`
  job registry entry, so `ops/awcms-jobs.crontab` carries it) against the
  deployed database as its own role `awcms_catalog_boundary_audit` (`sql/420`,
  shipped `NOLOGIN`): CONNECT and the catalog views and **no privilege on any
  application table**, so a leaked login reads no data row. It is a
  dedicated-role job like `social-publishing:dispatch`: its only login is
  `PAYROLL_CATALOG_AUDIT_DATABASE_URL` (job-scoped, no fallback), the runner
  withholds `DATABASE_URL`, `WORKER_DATABASE_URL` and `SETUP_DATABASE_URL`, and
  the job refuses to start unless the server says it is that role.
  `security:readiness` pins the role (no table or column privilege, no
  membership, owns nothing). It fails loudly (exit 1, each finding on stderr):
  on a finding, on a refused connection, and, on a split-role deployment, when
  `PAYROLL_EXPECTED_OWNERS` is empty (the message names the variable). Every
  outcome is a structured `error`-level log line from the repo logger, not a bare
  `console.error`. **Not activated** (`PAYROLL_CATALOG_AUDIT_DATABASE_URL` unset)
  logs `SKIPPED (not activated)` and exits 0, and a `security:readiness` WARNING
  says there is no drift alarm until the role has a LOGIN; a URL that is set but
  wrong is a refusal (exit 1). The
  operator form `payroll:catalog-boundary:check` (`DATABASE_URL`) stays for
  restored databases. Setup and the alarm are in
  [`payroll-catalog-boundary-job.md`](payroll-catalog-boundary-job.md).
- _Commission is inside the boundary (owner decision)._ `awcms_hr_commission_accruals`
  (with its transition log) and the module `hr_commission` are forbidden as
  projection, search, comment, cache and export sources, and `hr_commission` is a
  sensitive-read module: `accruals.read` is audited (both existing GET routes now
  call `recordSensitiveRead`), `rules.read` is exempt (published rule terms, no
  person). **Trade-off:** personal earnings carry the same small-cohort risk as
  salary, which outweighs losing ad-hoc projections over accruals. Nothing
  existing registered one, so nothing broke.
- _A replay is a read._ An idempotent POST that returns a stored resource on a
  replay (`POST /api/v1/hr-commission/accruals`, both the "replayed" outcome and an
  `Idempotency-Key` replay that never runs the producer) calls the read audit
  too; the gate also reports any `authorize:` value it cannot parse (ternary,
  parentheses, bracket access, shorthand) in a sensitive file, and matches table
  names case-insensitively.
- _CSV._ Triggers also include leading whitespace or zero-width characters before
  the ASCII trigger, and the full-width look-alikes (the formula characters
  U+FF1D, U+FF0B, U+FF0D, U+FF20). A reversible archive starts with the marker line
  `#awcms-csv-neutralised:v1`; `read()` strips a quote only from a file that
  carries it, so an archive written before this change restores byte for byte.

**Acceptance wording added to the implementing issues.**

- **#957:** every `hr_payroll` read-shaped permission is classified in
  `_shared/sensitive-reads.ts`; `compensation.read`, `runs.read` and `run_lines.read` routes call
  `recordSensitiveRead` on the read transaction; tests prove a read leaves one audit
  row with ids and counts and no amount, that a salary amount never appears in a log
  line or an error body (the canary extended from account numbers to salary), and
  that `sensitive-reads:check` and the payroll-boundary gates stay green.
- **#961:** a payslip read by anyone other than its owner calls
  `recordSensitiveRead({ permission: "hr_payroll.payslips.read" })`; the owner's
  read of their own released payslip does not; every export and export download
  calls it with the exact `<activity>.export` / `.download` permission; any CSV is
  written through `csvCellForWrite`.

## 14. Rollout, rollback and operations

**Operating the commission intake queue (ADR-0147, #1189).** Switch a tenant's intake on with `PUT /api/v1/hr-commission/intake/settings` (`hr_commission.intake.configure`); schedule `hr-commission:intents:post` (generated into `ops/awcms-jobs.crontab`, every minute; it runs as `awcms_app`, so the host's `DATABASE_URL` must reach it, which `ops/run-job.sh` arranges from the job's import closure); watch `GET /api/v1/hr-commission/intake/exceptions` (`summary.oldestLiveAgeSeconds` growing means the poster is not running, and the job logs `hr_commission.intake.stalled` past 15 minutes). Rollback is forward-only: switch intake off and stop the job; the table is inert. After a restore, queued rows are claimed again and the ledger's unique key answers any request already posted as `replayed`.

Each phase ships as ordinary issues: migration (forward-only), OpenAPI, AsyncAPI,
tests (RLS as `awcms_app`, every high-risk guard both ways, the state-machine
triggers, concurrency on the conflict rule and on idempotent finalize), a security
review (the family is a "sensitive module" under AGENTS.md), and module registration
`experimental` until its admin screens land. To stop using a module: stop calling
it and disable it per tenant; the tables are inert. Dropping them is a
restore-class decision. After any restore, run the workforce reconciliation and,
for phase 3, the payroll reconciliation (lines sum to run totals, payslips sum to
lines, no payslip without a finalized run), together: attendance, commission and
payroll must come back from the same point in time.

**Do not disable the triggers of `awcms_hr_payroll_runs`.** A step taken while
`awcms_hr_payroll_runs_log` is disabled has no event, and the run stays stuck: the next step
is refused until the missing event is inserted by hand, exactly as the run records it. A
reversal that is finalized while `awcms_hr_payroll_runs_reverse` is disabled leaves its
original `paid` (or `finalized`), although its claims can already be netted; set the original
to `reversed` by hand at once, which the database accepts because the reversal is final.

## 15. Known limits and follow-ups

- Leave balances and accrual, loans, benefits, overtime _policy_ negotiation, and
  accounting posting are non-goals.
- One payroll calendar per tenant: weekly and monthly staff in one tenant are not
  supported yet (§7.2).
- No HR org-unit hierarchy (office is the unit); no manager-line ABAC attribute.
- Reveal of a payout account: step-up conditional on an enrolled factor and a
  per-actor rate limit, decided in ADR-0137 §4 (not unconditionally, ADR-0141 §4);
  built by #959 (§7.1).
- Merge guard between two actively-employed profiles (landed, #945), the
  `btree_gist` question (decided: advisory-lock trigger, #946) and the `AccessAction` additions (`calculate`, `pay`) are implementation-time.
- Archive-then-purge for financial rows, admin screens, and bank-file output are
  later issues.
- `awcms_profile_entity_links` may additionally be written for discovery ("which
  module links this profile"); optional, follow-up.
- Owner answers recorded 2026-10-10 that need their own work before any
  implementation: an ADR amending ADR-0132 for the configurable SoD mode (§7.5)
  and its open sub-question O7a; geolocation attendance evidence is now
  decided in ADR-0138 (verdict-only, off by default; §4.3) and needs only its
  follow-up implementation issue, with a per-tenant DPIA before enabling.
  implementation: the configurable SoD mode and its sub-question O7a are decided by
  ADR-0136 (§7.5; enforcement lands in #957); an ADR for geolocation attendance evidence,
  after a data-protection impact assessment (§4.3).
- Delivery channels (O10, O11): the owner admitted a Telegram adapter (optional,
  off by default) and wants notification orchestration. Neither changes this
  pack: payslip notices carry no amount (ADR-0132) and, per ADR-0133 §7, must
  never reach Telegram or any fallback channel. Telegram is admitted by ADR-0140
  for operational and staff alerts only (implementation #965), so payroll,
  payslip and personal-data messages are refused by its registry. O11 is resolved by ADR-0139:
  notification orchestration is not admitted for now, so payroll notices have
  no cross-channel fallback or preference engine to depend on.

## 16. Open questions (owner decisions — answered ones marked, the remainder open)

Tracked downstream in `ahliweb/awcms-one` `docs/aw-business-platform-dor.md`. The owner answered O1–O12 on 2026-10-10; the rows below record the answers that bind this pack (O4, O6, O7). O1 was answered the same day and is not yet reconciled into this pack. O5 was decided on
27 December 2026. ADR-0132 itself closes none of them.

| Id  | Question                                                                                                                                      | Why it matters here                                                                          | Blocks                                            | This pack's stance                                                                                                                                                                                                              |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- | ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| O1  | Scope and sequencing of the platform epic as tracked downstream (whether the phases ship together, in order, or per consumer)                 | The three phases are designed to ship one by one; a consumer may want payroll with workforce | the order of implementing issues                  | Designed to ship in order; payroll never ships before its gate                                                                                                                                                                  |
| O4  | Indonesian payroll profile: PPh 21 only, or BPJS, overtime, holiday allowance as well; and whether it is upstream seed data or consumer-owned | Regulatory content must be effective-dated and traceable; scope drives size and legal review | nothing (was: phase 3 gate)                       | **Answered 2026-10-10:** owned by each consumer; upstream ships only the engine and effective-dating, no Indonesian rates (§7.3)                                                                                                |
| O5  | Legal role of the platform operator per deployment: controller, processor or both                                                             | Decides subject-request ownership, processing terms, breach notification                     | nothing                                           | **Decided 2026-12-27 (ADR-0201):** tenant = controller, operator = processor by default; each addendum records it (§13.2)                                                                                                       |
| O6  | Whether attendance may ever use geolocation, photo or device evidence                                                                         | Specific/biometric personal data; decides whether it is in any design at all                 | ADR-0138                                          | **Answered 2026-10-10:** geolocation only (no photo, biometric or device fingerprint), off by default per tenant; **decided in ADR-0138 (2026-10-12)**, built only by a follow-up issue, DPIA per tenant before enabling (§4.3) |
| O7  | Segregation of duties for payroll: who may calculate, approve, finalize, pay                                                                  | Authorization matrix and minimum ABAC scenarios; small-tenant impact                         | nothing (was: phase 3 gate; ADR-0136 decided O7a) | **Answered 2026-10-10:** configurable per tenant; default calculate != approve != pay; may relax to prepare != approve, the relaxation audited (§7.5, ADR-0136)                                                                 |

## 17. Phase-3 review record (Issue #956)

> **Status: security review recorded; legal questions answered by the project from the
> text of the law (§17.3), without a lawyer.** This section is
> the evidence required by the phase 3 gate (§1). It records a **desk review of
> the design as written** (this pack, ADR-0132, ADR-0136, ADR-0137, ADR-0138)
> against the security review prompt of doc 12 (secrets, auth, tenant context,
> ABAC default-deny, RLS, audit, idempotency, masking, safe errors) and the
> threat table of §13.1. **No payroll code exists (phase 1 employment link excepted, PS-14), so nothing here is a test result. PS-14 is the one finding with code: the phase 1 link now refuses a self-link to another person's employment, requires the login's profile to match, and treats a re-link as `critical` with a conditional step-up when history exists (#979), and every link or unlink requires an enrolled factor ([ADR-0141](../adr/0141-permissions-may-require-an-enrolled-mfa-factor.md) section 9); its payslip half (revoking the former owner, `404` on another user's payslip) was built by #961 (section 7.6).**
> **#957 and the later payroll issues may be built with the module off and no real data
> (owner, 27 December 2026).** No tenant may use payroll before the points of §17.4 that
> concern it are done. Control C-24 (regulatory review of a deployment's own
> rule data) is per deployment and is not replaced by this review.

### 17.1 Method and severity scale

Each area the issue names was read against the pack text and ADRs, and against
what the repository already enforces (`authorizeInTransaction`, FORCE RLS,
composite FKs, SoD descriptors, `requireStepUp`, idempotency, audit redaction).
Severity: **Blocking** = the design as written is unsafe or ambiguous in a way
that changes the schema or the SoD model, so the control must be amended into
the design before **#957** starts; **Required** = a control the named issue must
implement and test (added to that issue's acceptance by comment); **Low** =
hygiene. "OK" means the design, if implemented as written, meets the checklist
for that area; it is not a claim about code.

### 17.2 Results by area

_Columns:_ Area — Verdict — Findings

- **Authorization matrix, default-deny, seeds granted to no role (§11.1)**
  - Verdict: OK, with one split
  - Findings: PS-06
- **SoD: role-level rules, per-instance database CHECKs, strict and relaxed modes (§7.5, ADR-0136)**
  - Verdict: OK for the C/A/F/P pairs; gaps for payee-as-actor, reversal and stamp provenance
  - Findings: PS-01, PS-02, PS-05
- **RLS and composite FKs (§9, §11.1)**
  - Verdict: OK (FORCE, `USING` + `WITH CHECK`, every reference composite, runtime-role tests required)
  - Findings: PS-20 (test scope)
- **Immutability of finalized runs (§7.4, §8)**
  - Verdict: OK (trigger per transition and column; no DELETE)
  - Findings: PS-20 (test scope), PS-03
- **Immutability of published rule versions (§7.3)**
  - Verdict: Finding
  - Findings: PS-07
- **Rule engine: no code execution, bounded evaluation (§7.3)**
  - Verdict: No code execution OK (closed kinds, no expression engine); bounds not specified
  - Findings: PS-08
- **Decimal money handling (§9)**
  - Verdict: Finding
  - Findings: PS-09
- **Idempotency on calculate, approve, finalize, reverse (§11.3)**
  - Verdict: Keys and state checks OK; binding and concurrency unspecified
  - Findings: PS-03, PS-10
- **Audit and redaction: salary, payout account (§11.2, §11.3)**
  - Verdict: OK for writes and reveal; reads are not audited
  - Findings: PS-18
- **Payout encryption, reveal, step-up (ADR-0137)**
  - Verdict: OK (AES-256-GCM v2 with key id and AAD, separate HMAC key ring, fail-closed, conditional step-up, rate limit); issue text diverges; removal and swap gaps; step-up has no teeth without enrolment
  - Findings: PS-11, PS-12, PS-13
- **Payslip access and ownership (§12 S2, #961)**
  - Verdict: OK in principle; the ownership link is the weak point
  - Findings: PS-14
- **Period lock (§7.2)**
  - Verdict: Finding (preconditions)
  - Findings: PS-15
- **Reversal semantics (§7.4, §8)**
  - Verdict: Finding
  - Findings: PS-02
- **Backup and restore with keys (ADR-0137 §6, §14, #968)**
  - Verdict: OK (keys outside the database and its backups; restore with and without the ring both rehearsed)
  - Findings: note for #968 below
- **Subject rights and retention for payroll data (§13.2)**
  - Verdict: Finding (privacy process and descriptors)
  - Findings: PS-04, PS-17
- **Reporting projections leakage (§10, §11)**
  - Verdict: Events OK (ids and counts only); projections and exports ungated
  - Findings: PS-18
- **Denial of service by large runs**
  - Verdict: Finding
  - Findings: PS-16
- **Commission port into a run (#962)**
  - Verdict: Finding
  - Findings: PS-19
- **Offline/LAN profile and sync**
  - Verdict: Finding (low)
  - Findings: PS-20
- **Documentation hygiene**
  - Verdict: Finding (low)
  - Findings: PS-21
- **Checklist items with no finding: no secrets in repo (keys are env-only, `secret: true`, no default); safe errors (a body naming a client-asserted state is a `400` that names the field; the canary test of #959 covers account numbers); provider calls (none; outbox later); AI read-only (no AI path in the pack)**
  - Verdict: OK
  - Findings: extend the canary to salary: PS-18

#### Findings

_Columns:_ Id — Severity — Finding — Required control — Implemented by

- **PS-01**
  - Severity: **Blocking**
  - Finding: **The payee can be the actor.** The SoD matrix separates duties but never says that the person acting on a run or on a compensation version may be the person it pays. An approver whose own login is linked to an employment in the run approves their own pay; the same holds for `compensation.create/approve` on their own employment (S10 covers only K × A).
  - Required control: No actor may calculate, approve, finalize or pay a run that contains a line for the employment linked to their own `tenant_user_id`, and none may propose or approve compensation for their own employment. Enforced in the database path (trigger comparing the stamp with `employment.tenant_user_id`) and in the handler; refusal is `403`. Add SoD tests SOD23–SOD24 (own line in run; own compensation).
  - Implemented by: #957 (+ #960 tests)
- **PS-02**
  - Severity: **Blocking**
  - Finding: **Reversal has no SoD and a paid-run reversal can pay twice.** (a) `reverse` (R) is constrained only against P; nothing stops the person who calculated, approved or finalized the original from reversing it, nor requires a second person to approve the reversal run. (b) §7.4 reverses a finalized or **paid** run and then "a fresh regular run recalculates"; money already recorded as paid is not recovered by the reversal, so the replacement run pays the employee again. #962 compounds it ("reversal re-opens" the accruals).
  - Required control: (a) A reversal run follows the same calculate/approve chain; `reversed_by` and the reversal run's approver differ from the original run's `paid_by`, and R is added to the per-instance rules (decision recorded in an ADR amendment: R × C, R × A). (b) Decide and record before #957 fixes the columns: reversal of a **paid** run produces a recovery (receivable/netting) line or is refused in favour of adjustment lines in the next open period. Legal input §17.3 Q-L9.
  - Implemented by: #957 (columns, CHECKs), #960 (flow), #962
- **PS-03**
  - Severity: **Blocking**
  - Finding: **Approval is not bound to what the approver saw.** `calculated` can recalculate; an approver who opened a screen can approve numbers the preparer has since changed (a time-of-check/time-of-use hole), or a replayed approve can land on a recomputed run.
  - Required control: The run carries a monotonically increasing `calculation_revision` and a totals digest, both written by the database on every calculate; `approve` and `finalize` must carry the revision they read and are refused (`409`) when it differs; the run row is locked (`FOR UPDATE`) during any transition.
  - Implemented by: #957 (columns), #960 (routes)
- **PS-04**
  - Severity: **Blocking**
  - Finding: **The documented impact assessment does not exist.** §13.2 says phase 3 requires a documented impact assessment before implementation. No issue tracked it.
  - Required control: A documented DPIA for phase 3 processing, linked from the gate row, adopted by the controller before a tenant enables payroll (first text: "before #957"; changed by ADR-0201).
  - Implemented by: **#976** (new)
- **PS-05**
  - Severity: Required
  - Finding: **Stamp provenance and SoD identity.** CHECKs compare stamp columns; if a handler writes them, a bug or crafted path forges the comparison. SoD is also per `tenant_user`; if one human can hold two logins in a tenant, the CHECKs compare two ids for one person.
  - Required control: Actor stamps are set from the authenticated session (a transaction-local setting read by the trigger), never from the request or handler parameters; a test proves a handler-supplied stamp is ignored or refused. Confirm and test whether two tenant users can map to one principal in a tenant; if so, compare principal ids. Strict-mode late refusal (the second action, not the role assignment) is accepted and must be documented in the admin screen.
  - Implemented by: #957
- **PS-06**
  - Severity: Required
  - Finding: **One read permission exposes every salary.** `runs.read` covers header, totals and per-employee lines; a finance reader who needs totals can see every employee's pay.
  - Required control: Split `runs.read` (header, totals, counts) from `run_lines.read` (per-employee amounts, office-scoped), both granted to no role by the migration; `payslips.read` for other employees likewise separate from own-payslip ownership.
  - Implemented by: #957 (catalog, seeds)
- **PS-07**
  - Severity: Required
  - Finding: **Rule versions: overlap, selection date, tamper evidence, retire.** "Draft-only editing" and "maker/checker" are stated, but not: non-overlapping effective ranges per rule set (two published versions in force on one date is ambiguous); which date selects a version for a period (start, end, pay date); a per-instance `published_by <> authored_by`; a content hash proving the published parameters were not altered by a privileged database role; and that `retire` is a stamp-only transition, not an edit. A version published with an effective date inside a finalized period is silent.
  - Required control: Exclusion/uniqueness so at most one published version per rule set is in force per date (the `btree_gist` question, §15, is resolved here); the selection date fixed in the design and recorded on the run; CHECK `published_by <> authored_by`; `content_digest` over canonical parameters computed at publish and verified at calculate; `retire` limited to its stamp columns by trigger; the citation, effective date and named reviewer NOT NULL and non-blank at publish.
  - Implemented by: #958, in parts; §7.3 says what is built and what is not
- **PS-08**
  - Severity: Required
  - Finding: **Rule evaluation is closed but not bounded.** No `eval` (good) but no limits: bracket count, lookup size, parameter size, component dependency order or cycles, numeric range, `NaN`/`Infinity` (PostgreSQL `numeric` accepts `NaN`).
  - Required control: Strict schema validation at draft and again at publish (unknown keys rejected); caps on tiers, lookup rows, parameter bytes and rules per set; components evaluated in a topological order validated acyclic at publish; percent and amount ranges bounded; finite values only (CHECK `amount = amount` style guard); the rounding mode and rounding point recorded on the version.
  - Implemented by: #958, in parts; §7.3 says what is built and what is not
- **PS-09**
  - Severity: Required
  - Finding: **Decimal discipline is stated for the wire and totals, not for line computation.** A percent of a base computed with a JavaScript `Number` loses cents silently; currency mismatch between compensation and run is unaddressed.
  - Required control: Money columns declared `numeric(p,s)` with explicit scale; line amounts computed in SQL `numeric` or with scaled-integer arithmetic and the recorded rounding mode, never `Number`; a source test forbids `Number`/`parseFloat` on money identifiers; one `currency_code` per run and any mismatch refused.
  - Implemented by: #957, #960
- **PS-10**
  - Severity: Required
  - Finding: **Idempotency binding and concurrency.** A key must bind to the payload hash (same key, different body is an error), and `calculate` racing `calculate`, or `approve` racing recalculation, needs a defined winner. "Unique payment per run" must hold under two concurrent `pay` calls.
  - Required control: Payload-hash binding on every high-risk mutation (the repository's idempotency helper); run row `FOR UPDATE` on every transition; unique `(period, run_no)` with retry; partial unique index for payment and reversal; concurrency tests for double calculate, double approve, double finalize, double pay.
  - Implemented by: #960
- **PS-11**
  - Severity: Required
  - Finding: **#959 acceptance contradicts ADR-0137.** #959 asks for a **critical** reveal audit and "reveal without step-up refused"; ADR-0137 §4 and §11.3 decide **warning** and a step-up **conditional** on an enrolled factor (ADR-0141 §4: unconditional is the trap).
  - Required control: Align #959 to the ADR (or amend the ADR); a missing step-up where required is `403 STEP_UP_REQUIRED`, and the unenrolled case is recorded in the audit row. The per-actor rate limit's window and count are chosen and tested in #959.
  - Implemented by: #959, **built**: `warning`; `MFA_ENROLMENT_REQUIRED` without a factor, `STEP_UP_REQUIRED` with a stale session; 10 reveals per login in a rolling hour
- **PS-12**
  - Severity: Required
  - Finding: **Account removal and swap.** The privilege table gives `awcms_app` DELETE on payout accounts: an insider adds an account, gets paid, deletes it, and only an audit row remains. Changing an account just before payment is the standard payroll fraud and has no control beyond a `warning` row.
  - Required control: Removal is a `retired_at` stamp (soft retire), physical removal only through `data_lifecycle`; a payslip/line stores the `payout_account_id` it was calculated against; `pay` and finalize refuse (or flag for review) a run whose employment changed its account after the approved calculation; changing another person's account is proposed/confirmed by two actors or notifies the employee out of band (no account details in the notice).
  - Implemented by: #959, **built**: `retired_at`, two actors, no DELETE except the purge of a retired account that never paid anybody (`sql/1600`). #960, **built** (`sql/1470`): finalize and pay refuse a run whose employment changed its account after the approval (§7.2). #961, **built**: a payslip records the account approved when it was derived (section 7.6); a line records none
- **PS-13**
  - Severity: Required
  - Finding: **Conditional step-up has no teeth without enrolment.** A holder with no MFA factor performs reveal, relax-SoD, approve, finalize, pay, reverse with no second factor; "enforceable through the tenant MFA policy" is unbuilt.
  - Required control: **Built generically by #977 / [ADR-0141](../adr/0141-permissions-may-require-an-enrolled-mfa-factor.md)**, enforced at exercise (not at grant): a permission declaring `requiresMfaEnrolment: true` in its module descriptor is refused `403 MFA_ENROLMENT_REQUIRED` (with the way to enrol) to a holder with no active factor, at the `authorizeInTransaction` chokepoint; a bootstrap path (enrolment needs no permission) and `security:readiness` reports; never an unconditional step-up. **`hr_payroll` must set the flag on exactly:** `payout_accounts.reveal`, `runs.approve`, `runs.finalise`, `runs.pay`, `runs.reverse`, `compensation.approve`, `sod_policy.configure`, `rules.publish` (and, added by #959, `payout_accounts.approve`, and, added by #961 on the owner's decision of 2027-01-02, `payslips.export`), keep calling the conditional step-up, and carry per permission one test that an unenrolled holder receives `403 MFA_ENROLMENT_REQUIRED` and an enrolled holder with a stale session `403 STEP_UP_REQUIRED`. **#959 and #960 acceptance wording:** add "every flagged permission refuses an unenrolled holder with `MFA_ENROLMENT_REQUIRED` and an enrolled holder with a stale session with `STEP_UP_REQUIRED`"; #959 replaces "reveal without step-up refused" with "reveal without an enrolled factor refused; reveal by an enrolled holder without a fresh step-up refused".
  - Implemented by: **#977** (ADR-0141; generic mechanism built) → #957, #959, #960 set and test the flag
- **PS-14**
  - Severity: Required
  - Finding: **The ownership link is the payslip key.** Whoever holds `employments.assign` can link their own login to a colleague's employment and read that person's payslips; a re-link later hands historical payslips to the new login. The phase 1 link as landed (#945) does not refuse a self-link, does not check that the login's profile matches, and treats a re-link like a first link.
  - Required control: Refuse a link to the assigner's own login; validate that the linked tenant user belongs to the same profile as the employment; re-linking after any payslip release needs step-up and a `critical` audit row with before/after ids and revokes the former owner; a payslip another user asks for returns `404` (not `403`: no existence oracle, #961). The holder of `employments.assign` must have an enrolled factor for every link or unlink ([ADR-0141](../adr/0141-permissions-may-require-an-enrolled-mfa-factor.md) section 9).
  - Implemented by: #961, **#979** (new, phase 1 link)
- **PS-15**
  - Severity: Required
  - Finding: **Period lock preconditions are unspecified.** What happens to a locked period with a `draft`/`calculated` run; and where a reversal's adjustment lines go when no next open period exists; who may lock.
  - Required control: Lock refused while any run in the period is non-terminal; a defined behaviour when no open period exists (the next period must be created first, else the reversal is refused); `lock` stays `critical`, idempotent and never combined with C, A, F or P in one actor under strict mode.
  - Implemented by: #960 (built; the strict-mode rule is checked by the route, not by the database)
- **PS-16**
  - Severity: Required
  - Finding: **Large runs are unbounded.** Calculate over every employee and finalize creating one payslip per employee inside one request transaction hold locks and memory proportionally to headcount; list reads are not stated as paginated.
  - Required control: Bounded batches or a lease-guarded job for calculate and payslip generation (resumable, idempotent, one active calculation per tenant), statement timeout, a maximum employees-per-run, keyset-paginated lists, per-actor rate limit on calculate.
  - Implemented by: #960, #961
- **PS-17**
  - Severity: Required
  - Finding: **Retention and subject-data coverage must exist when each table does.** The data-lifecycle doc still lists a different table (`awcms_payroll_records`) with retention "not yet set"; ADR-0094 coverage gates will fail late otherwise, and "retain for the life of the tenant" (§13.2, first text) named no period.
  - Required control: Every phase-3 table ships with its `subjectData` entry and `data_lifecycle` descriptor in the same migration (retention class explicit, legal hold overrides; the retention value is in ADR-0201, section 3); correct the stale row in `data-lifecycle.md`.
  - Implemented by: #957 and each table issue
- **PS-18**
  - Severity: Required
  - Finding: **Reads and aggregates are invisible.** §13.2 claims the audit answers "who read what", but only reveal is audited; nothing forbids a reporting projection or export over payroll tables; the canary test covers account numbers, not salary.
  - Required control: Audit rows (ids, counts, never amounts) for compensation, line-level and other-employee payslip reads and for every export, rate-aware; a gate forbidding payroll tables as projection, search, comments, cache or export sources; canary tests for salary amounts in logs and error bodies; formula-neutral CSV. **Built generically by #978 (§13.3):** `recordSensitiveRead` + `sensitive-reads:check` (default-deny over `hr_payroll` read, list, export, download permissions), `payroll-data-boundary.ts` enforced by every registry, `csv-formula.ts`. The future route to a payroll report (own permission, minimum cohort, own ADR) and the **#957 / #961 acceptance wording** are in §13.3.
  - Implemented by: **#978** (built); #957/#961 call it
- **PS-19**
  - Severity: Required
  - Finding: **An accrual must be paid by exactly one run, including after reversal.** Two runs (regular and off-cycle) can select the same payable accrual concurrently; a reversal that re-opens accruals while the first payment was real pays them again.
  - Required control: A claim table or partial unique index `(accrual_id) WHERE not reversed` taken atomically at calculate or finalize (`FOR UPDATE SKIP LOCKED`); reopening tied to PS-02's recovery decision.
  - Implemented by: #962
- **PS-20**
  - Severity: Low
  - Finding: **Scope of tests and sync.** Immutability and RLS proofs must run as `awcms_app` (an owner role bypasses triggers and policies); payroll tables must be explicitly excluded from the sync registry so they never replicate to an offline node.
  - Required control: Frozen-run, RLS and SoD tests as the runtime role; a registry assertion that no `awcms_hr_*` payroll table is a sync resource.
  - Implemented by: #957
- **PS-21**
  - Severity: Low
  - Finding: **Duplicated and contradictory text in this pack.** §16 repeats its question table, the second copy carrying superseded stances (O6 "still needs its own ADR"; O7 "blocks phase 3 gate"), and §15 repeats a bullet about the same follow-ups.
  - Required control: Remove the stale duplicates in a follow-up docs change (not done here to keep this review record atomic); the first §16 table and the ADRs are authoritative.
  - Implemented by: docs follow-up

**Blocking findings, stated plainly:** PS-01 (payee as actor), PS-02 (reversal
SoD and the paid-run double payment), PS-03 (approve not bound to the calculation
that was reviewed) and PS-04 (no documented impact assessment). The first three
change the schema or the SoD model of #957 and must be written into §7.5, §9 and
the issue acceptance before it starts; PS-04 needs people, not code.

**Note for #968 (restore drill).** In addition to its scope: keep every key id any
restorable backup still needs in both rings (encryption and hash); drill the
payroll reconciliation of §14 after restoring attendance, commission and payroll
together; drill restore **without** the ring (reveal and re-encryption fail
closed, masked reads work).

### 17.3 Legal questions, answered from the text of the law

Read on 27 December 2026. **This is the project's reading of the law, not legal
advice**; no lawyer reviewed it. Articles and quotes are in
[`legal-basis-and-retention.md`](legal-basis-and-retention.md), decisions in
[ADR-0201](../adr/0201-the-project-reads-the-applicable-law-itself-and-payroll-records-are-kept-until-ten-years-after-the-employment-ends.md).
"Decided, not built" means that the code does not do it yet. The engine still ships no
rate and no ceiling (O4).

| #     | Question                                           | Answer                                                                                                                                                                                                                | Status                                                            | Apply in                                          |
| ----- | -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- | ------------------------------------------------- |
| L-A1  | Which date selects the rule version?               | Not one date for every kind: the due date for tax, the work period for wage and overtime, the contribution month for BPJS. Stored as `selection_basis` per rule kind                                                  | Partly built                                                      | #958                                              |
| L-A2  | Is `effective_from` enough?                        | No. A nullable `effective_to` and a `transition_note` are added; a gap makes the run fail closed                                                                                                                      | Partly built                                                      | #958                                              |
| L-A3  | Correct a retroactive rule by reversal?            | Yes. The employer corrects the tax return itself                                                                                                                                                                      | Answered                                                          | §7.4                                              |
| L-A4  | Publish a version dated inside a finalized period? | Yes, but publishing lists the affected finalized runs and requires a recorded decision for each: correct, or not affected                                                                                             | Built, for runs finalized before the publication                  | #958                                              |
| L-A5  | Is rounding on the version enough?                 | Yes, when the point can also be an intermediate base: tax income is rounded down to full thousands. Point "base" and unit 1,000 are added                                                                             | Partly built                                                      | #958, PS-08                                       |
| L-B1  | Citation, or a copy of the source?                 | The citation with the effective date is enough. A digest of the source is an optional extra                                                                                                                           | Answered                                                          | §7.3                                              |
| L-B2  | Must the reviewer have a qualification?            | No text read demands one; a named user of the tenant is enough. An outside person paid for tax work may fall under tax-consultant rules, which we did not read                                                        | Answered                                                          | §7.3                                              |
| L-B3  | How long is a rule version kept?                   | As long as the longest-kept run that used it                                                                                                                                                                          | Answered                                                          | #1447                                             |
| L-B4  | Rule and citation on the payslip?                  | The breakdown of the wage is mandatory at payment time; the citation is optional                                                                                                                                      | Decided, not built                                                | #961                                              |
| L-C1  | Is "never edit a published version" enough?        | Yes. Keep the wrong version, publish a new one, correct the runs                                                                                                                                                      | Answered                                                          | §7.3                                              |
| L-C2  | Unchangeable payslip and the right to correction?  | Consistent. The correction is made within 72 hours; an additional note on the payslip is that correction                                                                                                              | Decided, not built                                                | #961                                              |
| L-C3  | May an overpayment be netted against later pay?    | Yes, without consent, but all such deductions together take at most 50 percent of each payment; the rest is carried forward                                                                                           | Built in the database (#957); no route for the netting yet (#960) | #957, #960                                        |
| L-C4  | Other deductions and late payment?                 | Each deduction needs a legal ground and evidence. A calculation for late payment is missing                                                                                                                           | Ground and evidence built (#957); late payment decided, not built | #957, #960                                        |
| L-D1  | Is two-person publication enough?                  | Yes, as an internal control                                                                                                                                                                                           | Answered                                                          | §7.3                                              |
| L-D2  | May the operator publish a rule for a tenant?      | Only users of the tenant publish. The operator may prepare a draft                                                                                                                                                    | Decided by the owner                                              | #958                                              |
| L-D3  | Is a disclaimer needed?                            | A plain statement in the product and the terms: no rates are shipped; the employer checks, publishes and stays responsible                                                                                            | Decided, not built                                                | #958                                              |
| L-D4  | Who answers for a wrong calculation?               | The employer. The operator answers to the tenant under their contract                                                                                                                                                 | Answered                                                          | terms §11                                         |
| L-P1  | Role of the operator (O5)?                         | Processor by default; each addendum records it                                                                                                                                                                        | Decided by the owner                                              | #1449                                             |
| L-P2  | Lawful basis?                                      | Legal duty for wage, payslip, tax and BPJS; contract for the payout account. No consent. From 16 January 2027 the contract needs nine listed items                                                                    | Answered                                                          | §13.2                                             |
| L-P3  | Is the payout account specific data?               | Read as yes (inference). The design of ADR-0137 (built by #959) aims at UU PDP Pasal 35; the text sets no technical standard                                                                                          | Answered                                                          | §11.2                                             |
| L-P4  | Is a DPIA required?                                | Yes, by the controller, before personal data is processed. Building with the module off may start                                                                                                                     | Decided by the owner                                              | #976                                              |
| L-P5  | Retention periods?                                 | Payroll: 10 years after the end of the financial year in which the employment ended. Raw attendance rows: 10 years after their own financial year. Audit of a reveal or export: 5 years. The full list is in ADR-0201 | Decided, not built                                                | #1447                                             |
| L-P6  | "For the life of the tenant"?                      | Not a period, so not allowed as a rule. A written period must exist before the first run; the purge can follow later                                                                                                  | Decided, not built                                                | #1447                                             |
| L-P7  | Rows after an erasure request?                     | They stay, and the person is told why. The identity fields that they need stay too; the rest of the profile is erased                                                                                                 | Decided, not built                                                | #1447                                             |
| L-P8  | Backups?                                           | They age out; erasures are replayed after a restore                                                                                                                                                                   | Decided, not built                                                | #2404                                             |
| L-P9  | Breach duty?                                       | The controller, within 72 hours, for every confirmed failure. The operator tells it at once, at the latest 24 hours after T0                                                                                          | Answered                                                          | [runbook](payroll-breach-notification-runbook.md) |
| L-P10 | Hosting abroad? Officer?                           | Stay in Indonesia. A public body must. The addendum has the three questions about the officer                                                                                                                         | Decided by the owner                                              | #1449                                             |
| L-P11 | Is a notice to employees required?                 | Yes, before the first run and always easy to reach. An acknowledgment is not required                                                                                                                                 | Decided, not built                                                | #1449                                             |

### 17.4 What still needs a person

A lawyer's review is optional (ADR-0201). These points are not:

| Point                                                                    | Who                                    |
| ------------------------------------------------------------------------ | -------------------------------------- |
| Adoption of the DPIA and of the addendum                                 | Controller (#976, #1449)               |
| Signature under the processing terms                                     | Controller and operator (#1449)        |
| Adoption of the breach runbook, first exercise, channel to the authority | Controller and operator (#1448, #1635) |
| Name of the data protection officer or contact                           | Controller and operator                |
| Real location of host, backups and support staff                         | Operator, per deployment               |

### 17.5 Status of the blocking findings (design statements written 28 October 2026)

It records where each blocking finding is now stated **as design** (Issue #956, decision-support comment of
24 October 2026).

| Finding | Written into the design                                                                                             | Still open                                                                                                                                                           |
| ------- | ------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PS-01   | §7.5 ("The payee is never the actor"), §9 (trigger row), §12 S10a, SOD23 and SOD24                                  | Built for approve, finalize, pay and reverse (#957, #960); the only calculation route is that of a reversal (#960)                                                   |
| PS-02   | §7.4 (paid-run reversal), §7.5 (R × C, R × A, reversal chain), §9 (columns, `recovery`), §12 S10b, SOD25 to SOD27   | Database half built in #957 under ADR-0136 Amendment A1; request, lines and finalization built in #960, the netting is a later slice; the commission accrual in #962 |
| PS-03   | §7.5 ("Approval is bound to the calculation"), §9 (`calculation_revision`, `totals_digest`), §12 S10c, SOD28, SOD29 | Built (#957, #960); only a reversal has a calculation route                                                                                                          |
| PS-04   | [DPIA draft 2.1](dpia-hr-payroll-phase-3.md)                                                                        | Adoption by the controller (#976), before a tenant enables payroll                                                                                                   |

Amendment A1 is accepted, so #957 may fix its reversal columns. What remains before go-live: §17.4.
