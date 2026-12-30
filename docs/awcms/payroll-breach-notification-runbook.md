🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](payroll-breach-notification-runbook.id.md)

# Payroll data breach notification procedure (runbook)

> **STATUS: DRAFT, not adopted yet.** An agent prepared this procedure (owner decision
> K13, 22 November 2026). It takes effect when the data controller adopts it in
> section 16. A lawyer's review is optional.
>
> **It follows the project's reading of the law, which is not legal advice.** The
> articles and quotes are in
> [`legal-basis-and-retention.md`](legal-basis-and-retention.md); the decisions of
> 27 December 2026 are in
> [ADR-0201](../adr/0201-the-project-reads-the-applicable-law-itself-and-payroll-records-are-kept-until-ten-years-after-the-employment-ends.md).
>
> Two kinds of deadline appear here. The **72 hours** of the controller are law. The
> other deadlines in section 5 are targets of this project.

- **Issue:** #1448. It treats residual risk **R-12** of the
  [draft DPIA](dpia-hr-payroll-phase-3.md) and legal question
  **L-P9** of [`hr-payroll.md`](hr-payroll.md) section 17.
- **Role of the operator (O5):** processor by default (variant A, decided on
  27 December 2026). Section 2 also covers a joint controller. Each deployment records
  its outcome in the DPIA addendum.
- **Related:** [`privacy-analysis.md`](privacy-analysis.md) section 5 (what only the
  operator can answer), [`../../SECURITY.md`](../../SECURITY.md) (vulnerability
  reports, a different channel), [`data-lifecycle.md`](data-lifecycle.md) (legal
  hold), [`hr-payroll.md`](hr-payroll.md) 13.2 and 13.3 (breach readiness, sensitive
  reads).

## 1. Scope and what "payroll data" means here

In scope: a confirmed or suspected **unauthorised access, disclosure, alteration,
loss or unavailability** of personal data held for the payroll family of modules
(`hr_payroll`, and the compensation-related data of `hr_commission` and
`hr_workforce`): compensation (pay basis and amounts), payout accounts (bank or
wallet references), payroll run lines (earnings, deductions, withholding), payslips,
commission accruals, attendance and metrics facts, and any export file of these.

Out of scope: a vulnerability report with no evidence of exposure (use
`SECURITY.md`), and an outage with no confidentiality or integrity impact (use the
normal operations runbooks, such as
[`database-capacity-runbook.md`](database-capacity-runbook.md)). An outage that
loses payroll data **is** in scope: the elucidation of UU PDP Pasal 46(1) counts loss
and damage as a failure of data protection.

**Implementation state, said plainly.** The `hr_payroll` module is a **design**
(see `hr-payroll.md`): no payroll table exists in `sql/` and no payroll route
exists in `src/modules/` at the time of writing. What does exist and is used
below: the audit trail (`awcms_audit_events`), the sensitive-read audit and its
policy registry (`src/modules/_shared/sensitive-reads.ts`, which already names the
payroll kinds), the authorization decision log, sessions, the legal-hold engine,
the security readiness gate, and the payroll catalog-boundary check. Where a step
refers to an audit action that the payroll module will write (for example the
payout-account reveal row), the text says so. **Before phase 3 goes live, the
queries in section 8 must be re-run against a database that has the payroll module
enabled and its output compared with this document** (a go-live item, section 15.4).

## 2. Who is controller and who is processor

### 2.1 The parties in an AWCMS deployment

| Party                     | Who it is                                                                                                                                                                  |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Operator**              | AhliWeb (or whoever runs the AWCMS deployment): application, database, hosting account, backups, platform administration.                                                  |
| **Tenant**                | The organisation whose employees are paid through the deployment. Each tenant is isolated by RLS; the audit trail is per tenant.                                           |
| **Data subjects**         | The tenant's employees (and, for commission, any beneficiary the tenant records).                                                                                          |
| **Sub-processors**        | Hosting and backup providers, email or messaging providers where enabled. Listed in the per-deployment addendum (DPIA document B, tracked in #1449).                       |
| **Supervisory authority** | The data-protection authority under UU PDP ("Lembaga"). On 27 December 2026 we found no confirmation that it exists. The operator checks the current channel (section 14). |

### 2.2 Default role, and what changes for a joint controller

By default each **tenant is the controller** of its employees' data and the operator is
its **processor** (assumption A). The operator is the controller of its own accounts,
security logs and platform billing. Assumption B applies only when the operator sets a
purpose of its own. The technical steps are the same in every case; only the "who
notifies whom" column changes.

| Event                                               | If tenant = controller, operator = processor (assumption A)                                                                                                                                                                                                           | If the operator is also a controller of the affected data (assumption B)                                                                                                                              |
| --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Operator detects an exposure of tenant payroll data | Operator **notifies the tenant** (controller) and gives it the evidence; **the tenant sends** the notices to data subjects and the authority. The operator does not contact data subjects or the authority on the tenant's behalf unless the processing terms say so. | The operator is **also** a notifier for the part it controls (for example the operator's own administrators' audit data, operator accounts, operator-held backups). Both parties run their own clock. |
| A tenant user (insider) causes it                   | Tenant is the controller of the insider's act; the operator supplies the audit evidence on request.                                                                                                                                                                   | Same.                                                                                                                                                                                                 |
| A platform operator staff member causes it          | The operator is the actor: it notifies the tenant at once and is the first-named party in the notice. Operator staff access to tenant payroll data is open risk R-11 (#1449).                                                                                         | Same, and the operator's own duty as controller is also triggered.                                                                                                                                    |
| Sub-processor reports an incident to the operator   | Operator relays to the tenant; the operator's contract with the sub-processor sets its own clock to the operator.                                                                                                                                                     | Same.                                                                                                                                                                                                 |

**To be written into the processing terms (#1449):** how fast the operator must tell the
tenant (section 5: at once, at the latest 24 hours after T0), what evidence the operator
hands over, who pays for notices, whether the operator may send notices on the tenant's
instruction, and who is the named contact on each side (section 14).

## 3. Legal frame (UU 27/2022, Personal Data Protection Law)

Short answers; the quotes are in
[`legal-basis-and-retention.md`](legal-basis-and-retention.md). "PP" is PP 33/2026, in
force from 16 January 2027. Check this table again after that date and whenever the law
changes.

| Topic                                          | Rule                                                                                                                                                                       | Source                              |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------- |
| Who notifies whom, and when                    | The **controller**, in writing, the data subjects **and** the authority, within **3 x 24 hours**. These are clock hours, weekends included                                 | UU PDP Pasal 46(1)                  |
| When the clock starts                          | When the failure is known "with certainty, properly and reasonably" (PP). Before that date the text names no start. Do not wait for confirmation: plan from T0 (section 5) | PP Pasal 114(2)                     |
| Content                                        | The data disclosed; when and how; the handling and recovery. From 16 January 2027 also the contact of the officer or contact person                                        | UU PDP Pasal 46(2); PP Pasal 114(4) |
| Which incidents                                | **Every confirmed failure.** No text names a risk threshold                                                                                                                | UU PDP Pasal 46                     |
| Notice to the public                           | When a public service is disrupted or the public interest is seriously affected                                                                                            | UU PDP Pasal 46(3); PP Pasal 115    |
| Duty of the processor                          | Tells the controller at the first opportunity (PP). Until then it is a duty by contract; this runbook sets: at once, at the latest 24 hours after T0                       | PP Pasal 118                        |
| Records                                        | Every failure is documented, notified or not. The documentation is submitted to the authority                                                                              | PP Pasal 116(2)                     |
| Written policy                                 | Roles, handling, documentation and a regular review. This runbook is that policy once adopted                                                                              | PP Pasal 117                        |
| Security and confidentiality                   | Protect by risk; keep confidential; prevent unlawful access                                                                                                                | UU PDP Pasal 35, 36, 39             |
| Consequences                                   | Warning, suspension, erasure, a fine up to 2 percent of yearly revenue; crimes have their own articles                                                                     | UU PDP Pasal 57, 65, 67, 70         |
| Serious system failure caused by another party | A separate report to law enforcement and the ministry                                                                                                                      | PP 71/2019 Pasal 24(3)              |
| Tax, labour, social security                   | No separate breach clock found. Wage information is confidential                                                                                                           | PP 36/2021 Pasal 52(3)              |
| Sector regulators, foreign law                 | **Not read.** The controller states whether one applies                                                                                                                    | Addendum, section 10                |

**Design consequence.** The controller has 72 hours for everything. The operator's
knowledge may already start that clock; the text does not settle it, so this runbook
assumes that it does (the cautious reading). That is why the operator tells the tenant
at once, at the latest 24 hours after T0 (section 5).

## 4. Roles and responsibilities

Names and contact details are **not** in this repository (no personal data in
docs). Section 14 is the template each deployment fills in its own, access-controlled
copy.

| Role                                             | Side        | Responsibility                                                                                                                                              |
| ------------------------------------------------ | ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Incident commander (IC)**                      | Operator    | Owns the incident from triage to closure; keeps the timeline; makes containment calls; is the single voice to the tenant.                                   |
| **Security lead**                                | Operator    | Runs the investigation and the queries in section 8; preserves evidence; confirms or rules out exposure.                                                    |
| **Platform on-call engineer**                    | Operator    | Executes containment (section 7): session revocation, account deactivation, key rotation, module disable, legal hold.                                       |
| **Operator contact for legal and contracts**     | Operator    | Checks the processing terms, sub-processor contracts and the third-party register (section 12).                                                             |
| **Tenant incident contact**                      | Tenant      | Receives the operator's notice; speaks for the controller.                                                                                                  |
| **Tenant data-protection officer or equivalent** | Tenant      | Where one is appointed; addendum section 8 has the three questions that decide whether it is a duty. Prepares the notices and is the contact named in them. |
| **Tenant management**                            | Tenant      | Approves and sends the notices to data subjects and the authority.                                                                                          |
| **Tenant legal counsel (optional)**              | Tenant      | Advises, when the tenant has one. The clock does not wait for the advice.                                                                                   |
| **Tenant HR/payroll lead**                       | Tenant      | Knows which employees and which pay periods are affected; supports the notice and the employees' questions; freezes payroll operations if told.             |
| **Sub-processor contacts**                       | Third party | Hosting, backup, email or messaging provider: supply logs and confirm scope.                                                                                |

An individual may hold more than one role in a small deployment, **except** that the
person whose conduct is under investigation holds none of them for this incident
(declare it and replace them).

## 5. Clocks

Two kinds of clock exist and they must not be confused.

- **Statutory clock** (section 3): **S = 72 clock hours**, on the **controller**.
- **Operational clocks** (below): **internal targets proposed by this runbook.**
  They are not law. The processing terms (O5) turn them into commitments or replace
  them.

Definitions: **T0** = the moment anyone at the operator first has a credible
indication (alert, report, finding). **T1** = the moment the security lead
records "exposure confirmed" (or "exposure cannot be ruled out after the
first-pass queries"). **T1 is never later than 24 hours after T0**; if the
queries cannot settle it, the answer on that day is "cannot be ruled out" and the
tenant is told so. The tenant's notice does **not** wait for T1.

| Step                                                        | Proposed operational target                                                                | Who                                    |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------ | -------------------------------------- |
| Acknowledge and assign an IC                                | within 1 hour of T0, around the clock for critical alerts                                  | On-call engineer                       |
| Containment decision (section 7)                            | within 4 hours of T0                                                                       | IC                                     |
| First-pass scoping (queries Q1 to Q6)                       | within 24 hours of T0 (this fixes T1)                                                      | Security lead                          |
| **Operator notice to the tenant (controller)**              | **at once when exposure is plausible, and never later than 24 hours after T0**             | IC                                     |
| Tenant sends the notices to data subjects and the authority | within **S = 72 hours**. Plan with T0 as the start                                         | Tenant                                 |
| Third-party obligation (section 12), for example LinkedIn   | **24 hours** where the third party's terms say so, counted as that third party's terms say | Operator (or tenant, per the register) |
| Full scoping and root cause                                 | within 10 working days of T1 (proposal)                                                    | Security lead                          |
| Post-incident review                                        | within 15 working days of closure                                                          | IC                                     |

The longest route is 24 hours at the operator and 48 hours at the tenant. If the facts
are not complete, the tenant sends an initial notice (section 11.3).

## 6. Procedure overview

```
Detect -> Triage -> Contain -> Assess risk -> Notify -> Recover -> Review
 (6)       (7.1)     (7.2)       (10)        (11,12)     (7.3)      (13)
```

Each step writes one line in the incident timeline (time in UTC, who, what,
evidence reference). The timeline is the record that the controller and the authority
can ask for; keep it in an access-controlled location outside the repository.

### 6.1 Detect: where an exposure shows up

All of the following exist in the repository today unless a row says "will exist
with the payroll module".

| Signal                                     | What it tells you                                                                                                                                                       | Source (verified in code)                                                                                                                                                                                                                                                                                                                                                                            |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Sensitive-read audit rows** at `warning` | An actor reached a decade of reads or records in one window (10, 100, 1000 and so on), or ran an **export** or **export download** (always `warning`, never coalesced). | `awcms_audit_events` rows with `action` `sensitive_read.*`; written by `recordSensitiveRead` (`src/modules/logging/application/sensitive-read-audit.ts`); policy per permission in `src/modules/_shared/sensitive-reads.ts`                                                                                                                                                                          |
| **Payout-account reveal row** (`warning`)  | A disclosure of a payout account happened and by whom, never the value.                                                                                                 | `awcms_audit_events`, action `hr_payroll.payout_account.revealed`; also `.reveal_failed` (a stored value did not open) and `.reveal_refused` (the limit was reached). Q4 lists them                                                                                                                                                                                                                  |
| **Critical audit rows** on `hr_payroll`    | A period lock or a reversal of a paid accrual.                                                                                                                          | `hr-payroll.md` section 11.3 table.                                                                                                                                                                                                                                                                                                                                                                  |
| **Authorization denials** from one actor   | Probing: many `deny` decisions on payroll permissions.                                                                                                                  | `awcms_abac_decision_logs` (`decision = 'deny'`)                                                                                                                                                                                                                                                                                                                                                     |
| **Authentication anomalies**               | `login_failed` bursts, `login_succeeded` from unexpected context, session handoff rejections.                                                                           | `awcms_audit_events` actions `login_failed`, `login_succeeded`, `auth.session_handoff.*` (`src/modules/identity-access`)                                                                                                                                                                                                                                                                             |
| **Readiness finding** `critical` / `fail`  | A control that keeps payroll data inside its tenant or role boundary has been weakened (RLS, role privilege, policy expression).                                        | `bun run security:readiness` (`scripts/security-readiness.ts`); a critical failure exits non-zero                                                                                                                                                                                                                                                                                                    |
| **Catalog boundary finding**               | A view, rule, function, trigger or grant reaches a payroll table from outside the payroll family, or an owner other than expected.                                      | `bun run payroll:catalog-boundary:check` (`scripts/payroll-catalog-boundary-check.ts`). Owner decision K3 schedules it **daily** against the deployed database under a minimal dedicated role (connect plus catalog, no table `SELECT`); the **operator provides the credential and the schedule**: it is not a job in this repository, and a deployment that has not set it up has no daily signal. |
| Report from a person                       | An employee, a tenant admin, a sub-processor, a researcher.                                                                                                             | The operator's published contact for security reports; `SECURITY.md` for vulnerability reports.                                                                                                                                                                                                                                                                                                      |
| Sub-processor notice                       | Hosting or backup provider reports an incident.                                                                                                                         | Sub-processor contract channel.                                                                                                                                                                                                                                                                                                                                                                      |

**What the signals cannot see (limits to say out loud in every assessment):**

- A read by an employee of **their own** released payslip arrives through an
  ownership grant and is intentionally not in the sensitive-read audit
  (`sensitive-reads.ts`, payslip policy rationale). Exposure of an account that
  belongs to such an employee shows in session and login rows, not in read rows.
- Reads are **coalesced**: in a window, the first read writes a row and later reads
  only increment a counter. Identities of records are **not** dropped (a read
  naming a record not already audited writes a row listing it), but the **count of
  reads** between rows lives in the running totals on the row, and the working
  counter table (`awcms_sensitive_read_windows`) is overwritten by the next window.
  Evidence is the audit row, never the counter table.
- The audit trail records **what the application did**. Theft of a **database dump
  or a backup**, a **direct database login**, or **hosting-level access** leaves no
  application audit row. Those need the database server log, the hosting access
  log and the backup provider's records, which are outside this repository.
- Audit retention is finite: the default for `awcms_audit_events` is **730 days**
  (minimum 365) and for `awcms_abac_decision_logs` **365 days** (minimum 90),
  governed by `data_lifecycle` descriptors and `AUDIT_LOG_RETENTION_DAYS`. An
  investigation of an old exposure may find the rows already purged: **place a legal
  hold first** (section 7.1).
- If `recordSensitiveRead` fails, the read **does not happen** (fail-closed). So
  an absence of read rows is meaningful for the audited permissions; it says
  nothing about data reached by a route that was never classified (the
  `sensitive-reads:check` gate exists to prevent that, and a gap is itself a
  finding).

## 7. Triage, containment, recovery

### 7.1 Triage (first hour)

1. Open the incident timeline. Record T0, the signal, and who reported it.
2. Assign the IC and the security lead. Declare any conflict of interest (an
   investigator who is a suspect is replaced).
3. Classify the **affected tenants**. In a multi-tenant deployment, scope **per
   tenant**: one run of the queries per tenant, with that tenant's id. Never
   merge tenants in a query result that leaves the operator.
4. **Preserve evidence before anything changes.**
   - Place a **legal hold** on the audit trail and the decision log for each
     affected tenant so the purge job cannot remove rows. Use
     `POST /api/v1/data-lifecycle/legal-holds` (permission
     `data_lifecycle.legal_hold.create`; an `Idempotency-Key` header and a reason of
     at least 10 characters are required; the hold is audited at `critical`; creating a
     hold does not grant the ability to release one). Descriptor keys:
     `logging.audit_events`, `identity_access.abac_decision_logs`, and
     `identity_access.sessions` if the hold surface accepts it (check the response;
     do not assume).
   - Export the result of the section 8 queries to the evidence location (read-only,
     with the query text, run time and the operator who ran it).
   - Pause `bun run logs:audit:purge` for the incident period if it is scheduled
     outside the data-lifecycle engine (the legal hold is the control; pausing is a
     belt and braces step, not a replacement).
   - Ask the hosting and backup providers to preserve their logs.
5. Do **not** delete or edit anything to "clean up". `awcms_audit_events` is
   append-only to the application role by design (migration 408); a tool that
   rewrites evidence is a finding.

### 7.2 Containment (within 4 hours)

Choose the least action that stops the exposure, record why, and prefer reversible
actions. All of these exist today.

| Situation                                                   | Action                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Reversible?                          |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| A tenant user's account is suspected                        | `POST /api/v1/users/{id}/sessions/revoke-all` (permission `identity_access.user_sessions.revoke`, audited; "the incident control", effective on the next request); then `PATCH /api/v1/users/{id}` to set the status inactive.                                                                                                                                                                                                                                                                          | Yes: status can be set active again. |
| The user's own devices are suspected                        | `POST /api/v1/auth/sessions/revoke-all` by the user (self-service) and a password reset; if MFA is on, review the factors.                                                                                                                                                                                                                                                                                                                                                                              | Yes.                                 |
| A role or ABAC policy is too wide                           | Narrow it through the access admin surface; ABAC is default-deny, so removing a grant takes effect immediately for new requests.                                                                                                                                                                                                                                                                                                                                                                        | Yes.                                 |
| The payroll module itself must stop for a tenant            | `POST /api/v1/tenant/modules/hr_payroll/disable` (tenant module lifecycle; not for core modules). If the payout-account keys must change too, do the next row first: a disabled module refuses the rotation.                                                                                                                                                                                                                                                                                            | Yes: enable.                         |
| Payout-account key material may be exposed (ADR-0137)       | Put a new key first in `HR_PAYOUT_ENCRYPTION_KEYS` and in `HR_PAYOUT_HASH_KEYS`, deploy, and run the rotation in **every tenant** (`hr-payroll.md` section 7.1). **Disable the module only after that**: the rotation is refused where the module is disabled and in a suspended tenant. Keep the old key in the rings for those until they are active again and moved; `security:readiness` counts them. It protects what is stored from then on; a copy taken before stays readable with the old key. | n/a                                  |
| A secret or credential leaked (database URL, worker secret) | Rotate through the deployment's secret store; restart. Follow `deploy-coolify.md` and `production-preflight-runbook.md` for the sequence.                                                                                                                                                                                                                                                                                                                                                               | Yes.                                 |
| A leaked export file                                        | Disable the export configuration (`POST /api/v1/reports/exports/{id}/disable`) where the export came from the reporting module; for a payroll export, per the module once it exists.                                                                                                                                                                                                                                                                                                                    | Yes.                                 |
| Suspected database-level compromise                         | Escalate to the hosting provider; isolate the instance; rotate all database role credentials; do not restore over the evidence. Run `bun run security:readiness` as the **application role** (not a privileged one) on the recovered instance.                                                                                                                                                                                                                                                          | Case by case.                        |

### 7.3 Recovery

- Restore from backup only on a **new** target and after the evidence is preserved
  (`deploy/backup/restore-postgres.sh`, `deploy/backup/README.md`). A restore of
  payroll data requires the reconciliations of `hr-payroll.md` section 14.
- Re-run `bun run security:readiness` (application role) and
  `bun run payroll:catalog-boundary:check` on the restored or remediated database.
  The recovery is not complete until both are clean or every finding is accepted in
  writing by the IC.
- Re-enable the module (`POST /api/v1/tenant/modules/hr_payroll/enable`) only when
  the IC records the root cause as closed or contained. If the payout-account keys changed
  while it was disabled, run the rotation in that tenant right after, and only then remove the
  old key.

## 8. Evidence: "who read what" for a tenant and a window

These queries are **read-only** and were run against a freshly migrated database
(all migrations applied, a seeded tenant with synthetic audit rows) to check syntax,
tenant filtering and the JSON paths. They were **not** run against production data.
They answer the question the DPIA asks (PS-18): who read what, and how much, for one
tenant and one time window.

**How to run them.**

- Connect as the **application role** (`awcms_app`), through the operator's access
  path, **not** as a superuser: RLS is `FORCE`d and keys on
  `app.current_tenant_id`; a superuser bypasses RLS and could read across tenants.
  Every query below **also** carries `tenant_id = :'tenant'` so that a privileged
  session cannot accidentally widen it.
- Set the variables once, then run inside one **read-only transaction**.
- Never paste query output with record ids or user ids into a chat or an email.
  The ids are references, not values (no amount, name or account is stored in
  these rows), but they identify people to anyone who can join them.

```sql
-- psql
\set ON_ERROR_STOP on
\set tenant '<tenant uuid>'
\set from   '<window start, ISO 8601 UTC, e.g. 2026-11-01T00:00:00Z>'
\set to     '<window end, exclusive>'

BEGIN READ ONLY;
SELECT set_config('app.current_tenant_id', :'tenant', true);
```

**Q1 - Every sensitive read in the window (one row per audit row).**

```sql
SELECT created_at, actor_tenant_user_id, module_key, action, resource_type, severity,
       (attributes ->> 'callItemCount')::int AS call_item_count,
       attributes ->> 'reason'               AS reason,
       attributes ->> 'mode'                 AS mode,
       correlation_id
  FROM awcms_audit_events
 WHERE tenant_id = :'tenant'::uuid
   AND created_at >= :'from'::timestamptz AND created_at < :'to'::timestamptz
   AND module_key IN ('hr_payroll', 'hr_commission', 'hr_workforce')
   AND action LIKE 'sensitive\_read.%'
 ORDER BY created_at;
```

**Q2 - Who read how much (per actor and kind).** Rank to find the outlier.

```sql
SELECT actor_tenant_user_id, action,
       count(*)                                                AS audit_rows,
       count(*) FILTER (WHERE severity <> 'info')              AS warning_rows,
       sum((attributes ->> 'callItemCount')::bigint)           AS records_in_rows,
       max((attributes ->> 'windowItemCount')::bigint)         AS peak_window_items,
       max((attributes ->> 'windowReadCount')::bigint)         AS peak_window_reads,
       min(created_at) AS first_seen, max(created_at) AS last_seen
  FROM awcms_audit_events
 WHERE tenant_id = :'tenant'::uuid
   AND created_at >= :'from'::timestamptz AND created_at < :'to'::timestamptz
   AND module_key IN ('hr_payroll', 'hr_commission', 'hr_workforce')
   AND action LIKE 'sensitive\_read.%'
 GROUP BY actor_tenant_user_id, action
 ORDER BY records_in_rows DESC NULLS LAST;
```

`records_in_rows` counts records returned by the calls that wrote a row;
`peak_window_items` and `peak_window_reads` are the running totals of the window at
its last row, and are the better measure of volume for a coalesced window.

**Q3 - Which records were reached (the affected set).** This is the list that
becomes the list of affected employees: the ids are record ids (employment,
compensation, payslip); map them to people **inside the tenant's own system**, not in
the query. It is complete by design: the writer lists every record id it audits.

```sql
SELECT DISTINCT e.action, e.actor_tenant_user_id, rid AS record_id
  FROM awcms_audit_events e
  CROSS JOIN LATERAL jsonb_array_elements_text(
         CASE WHEN jsonb_typeof(e.attributes -> 'resourceIds') = 'array'
              THEN e.attributes -> 'resourceIds' ELSE '[]'::jsonb END) AS rid
 WHERE e.tenant_id = :'tenant'::uuid
   AND e.created_at >= :'from'::timestamptz AND e.created_at < :'to'::timestamptz
   AND e.module_key IN ('hr_payroll', 'hr_commission', 'hr_workforce')
   AND e.action LIKE 'sensitive\_read.%'
 ORDER BY e.action, rid;
```

An **export** row carries a row count and the ids of the records it contained
(`hr-payroll.md` 13.3): an export with a large `callItemCount` and few ids in
`resourceIds` means ids were truncated by the per-row cap and the export spans
several rows sharing the call (`idsChunk`, `idsChunks`); read all chunks.

**Q4 - Payroll actions at `warning` or `critical` (exports, reveals, reversals, locks).**

```sql
SELECT created_at, actor_tenant_user_id, module_key, action, resource_type, resource_id,
       severity, attributes, correlation_id
  FROM awcms_audit_events
 WHERE tenant_id = :'tenant'::uuid
   AND created_at >= :'from'::timestamptz AND created_at < :'to'::timestamptz
   AND module_key = 'hr_payroll'
   AND severity IN ('warning', 'critical')
 ORDER BY created_at;
```

**Q5 - Authorization decisions on the payroll family (allow and deny).**

```sql
SELECT tenant_user_id, module_key, activity_code, action, decision,
       count(*) AS decisions, min(created_at) AS first_seen, max(created_at) AS last_seen
  FROM awcms_abac_decision_logs
 WHERE tenant_id = :'tenant'::uuid
   AND created_at >= :'from'::timestamptz AND created_at < :'to'::timestamptz
   AND module_key IN ('hr_payroll', 'hr_commission', 'hr_workforce')
 GROUP BY tenant_user_id, module_key, activity_code, action, decision
 ORDER BY decisions DESC;
```

A high count of `deny` for one `tenant_user_id` is probing; a high count of `allow`
for one actor on a read action should match Q2.

**Q6 - Identity events in the window (logins, handoffs, access changes).**

```sql
SELECT created_at, actor_tenant_user_id, action, severity, correlation_id
  FROM awcms_audit_events
 WHERE tenant_id = :'tenant'::uuid
   AND created_at >= :'from'::timestamptz AND created_at < :'to'::timestamptz
   AND module_key = 'identity_access'
 ORDER BY created_at;
```

**Q7 - Sessions issued in the window, and which are still live.** Sessions are keyed
by identity; map a `tenant_user_id` to its identity with Q8.

```sql
SELECT s.id, s.identity_id, s.issued_at, s.expires_at, s.revoked_at
  FROM awcms_sessions s
 WHERE s.tenant_id = :'tenant'::uuid
   AND s.issued_at >= :'from'::timestamptz AND s.issued_at < :'to'::timestamptz
 ORDER BY s.issued_at;
```

**Q8 - Map suspect actor ids to identities.**

```sql
SELECT tu.id AS tenant_user_id, tu.identity_id
  FROM awcms_tenant_users tu
 WHERE tu.tenant_id = :'tenant'::uuid
   AND tu.id = ANY (ARRAY['<tenant_user uuid>']::uuid[]);

ROLLBACK;
```

**Cross-checks with other tools.** The same `resourceType` filter is available through
`GET /api/v1/logs/audit` (permission `logging.audit_trail.read`, up to 100 items per
call, newest first, current tenant only) and the admin screen `/admin/audit-trail`;
neither filters by actor or time window, which is why the SQL above is the
investigation path.

**Answering "was it read" negatively.** A negative finding ("no read rows for actor X")
is only as strong as the limits in section 6.1. Write the limits into the finding.

## 9. Triage record (what to capture)

Per incident, in the incident timeline (never in this repository):

- T0, T1, IC, security lead, affected tenant(s), sub-processors involved.
- The signal, the first-pass query results (exported), the containment actions with
  times, and whether a legal hold was placed (hold ids).
- Categories of data in the affected set (compensation, payout account, payslip,
  commission, attendance), the **number of data subjects** (distinct employees
  after mapping Q3 in the tenant's system), the period covered, and whether payout
  account **values** (not only masks) could have been exposed (only a reveal or
  a database-level compromise could).
- What is **not known**, said explicitly.

## 10. Risk assessment worksheet (factual input for the controller)

The operator fills the factual columns. **The law has no risk threshold: every confirmed
failure is notified.** The worksheet does not decide whether to notify. It helps the
controller to write the notice, to advise the people, and to decide on a public notice.

| Question                                                                                              | Answer source                                                                                                          |
| ----------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Was a human or system outside the tenant's authorised staff able to read the data?                    | Q1 to Q7; hosting and database logs                                                                                    |
| Was the data readable (clear) or protected (masked, encrypted)?                                       | Payout accounts: ciphertext plus mask unless revealed (ADR-0137); amounts are readable to a reader with the permission |
| Which categories, how many subjects, which period?                                                    | Q3 mapped inside the tenant system                                                                                     |
| Could the data support fraud (payout accounts with names), discrimination, extortion, identity theft? | Controller's judgement                                                                                                 |
| Was the exposure contained, and is it ongoing?                                                        | Section 7 actions and re-run of Q1 after containment                                                                   |
| Were the affected individuals vulnerable (a small team, an easily identified person)?                 | Controller                                                                                                             |
| Any cross-border element?                                                                             | Addendum, section 6                                                                                                    |
| Any other regime triggered (section 3)?                                                               | Controller                                                                                                             |
| Is a public service disrupted, or the public interest seriously affected?                             | Controller; if yes, also a public notice                                                                               |

Classify, for the internal record only: **Confirmed exposure**, **Possible exposure
(cannot be ruled out)**, **Ruled out** (with the reason and the limits). A "ruled out"
finding is also reported to the tenant if the tenant was told of the suspicion.

## 11. Notification content and templates

Templates are drafts for the controller. Placeholders are in angle brackets. Never put
an amount, an account number, a name or a national identifier in any notice. Say
what categories were affected, never the values. Send over a channel the tenant has
named in section 14, not over a channel that may be the compromised one.

### 11.1 Operator to tenant (controller)

> **Subject:** [Security incident - payroll data] <deployment> - <tenant> - ref <incident id>
>
> To: <tenant incident contact>, <tenant data-protection contact, if any>
>
> This is a notice from <operator>, as processor of <tenant>'s payroll data, under
> <reference to processing terms, clause>.
>
> 1. **What happened (facts known at <UTC time>):** <short description>.
> 2. **When:** first indication <T0, UTC>; exposure confirmed or not ruled out
>    <T1, UTC>; period of possible exposure <from> to <to>; ongoing: <yes/no>.
> 3. **Data affected (categories only):** <compensation / payout accounts (masked or
>    clear) / payslips / run lines / commission / attendance>. Approximate number of
>    employees: <n, or "being determined">. Evidence reference: <file ids>.
> 4. **How it was detected and how it was reached:** <audit rows / report / provider>.
> 5. **What we have done:** <containment actions with times>; evidence preserved
>    (legal hold placed: <yes/no>).
> 6. **What we do not yet know:** <list>.
> 7. **What we need from you:** the notices to data subjects and the authority. The
>    duty is yours as controller and the period is 72 hours; a named contact; <other>.
> 8. **What we will provide:** the query results for your tenant (Q1 to Q8), a
>    timeline, and a written update at <time, at least every 24 hours until closed>.
>
> Contact: <incident commander, channel>. This notice is a statement of facts known at
> the time given and is not legal advice.

### 11.2 Controller (tenant) to data subjects

For the tenant to finalize, in Indonesian for its employees. The first three points are
the content that UU PDP Pasal 46(2) demands: what data, when and how, what was done.
The advice and the contact are added for the person.

> **Subject:** Notice about your personal data held by <organisation>
>
> We are writing to tell you about an incident that may involve your payroll
> information.
>
> - **What happened:** <plain-language description>, discovered on <date>.
> - **What information:** <categories, for example "your pay level and your payslips";
>   state plainly whether bank or wallet details were involved and whether they were
>   readable or protected>.
> - **When and how:** <period; how the access happened>.
> - **What we have done:** <actions>; <actions to prevent recurrence>.
> - **What you can do:** <watch your account for unusual transactions; contact your
>   bank if your account details were involved; be careful with messages that cite
>   your pay; change your password>.
> - **Who to ask:** <contact, channel, hours>.

### 11.3 Controller (tenant) to the authority

No form or channel of the authority was found on 27 December 2026. The operator checks
it with the ministry before go-live and again after 16 January 2027 (section 14). The
notice to the data subjects does not wait for this. Prepare the facts in this order; it
holds more than the law asks for: controller identity and contact; description and timeline; categories and
approximate number of subjects; likely consequences; measures taken and planned;
whether data subjects have been or will be told, and when; whether other authorities
or third parties were told. **Not all facts known at 72 hours?** Send what is known, cover the three points of
Pasal 46(2), mark it **"initial notice, to be supplemented"**, and supplement it later.
No text read allows or forbids this; sending late is the larger risk (ADR-0201).

### 11.4 Operator to a third party that has its own incident clause

Use the third party's required channel and wording (section 12). Keep it factual:
account or credential involved, time of discovery, containment, contact.

## 12. Obligations to third parties (register pattern)

Some integrations carry their own incident clauses, separate from the law and from
the tenant relationship. The pattern, set by owner decision K15 (22 November
2026), is to keep a **register** of them, to put the clock of each in the incident
timeline at T0, and to name who sends the notice.

| Third party | Clause (verified verbatim by the orchestrator on 22 Nov 2026)                                                                                                                                                                         | Clock    | Contact in the term                    | Who sends                                                   | Triggered by payroll data?                                                                                                  |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- | -------------------------------------- | ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| LinkedIn    | API Terms of Use (revision 13 December 2022), section 7.1(d): report a security incident to LinkedIn within 24 hours.                                                                                                                 | 24 hours | the security address given in the term | The operator, as holder of the application credential (U15) | **No**, unless a LinkedIn access token or LinkedIn-sourced data is in the exposed set (check Q6 and the connector accounts) |
| Others      | The operator completes this row per enabled connector (payment, messaging, email, marketplace): clause, clock, channel, owner. A connector with **no** clause found is recorded as "none found, checked on <date>", never left blank. | -        | -                                      | -                                                           | -                                                                                                                           |

Rule: the LinkedIn clock and the payroll clock run **independently**. A single
incident can start both. A contract clock runs beside the 72 hours and never replaces them. LinkedIn notice
content (K15): what was exposed of LinkedIn's data and
tokens, time of discovery, containment, contact. Payroll data is **not** shared
with LinkedIn and must never be included in a LinkedIn notice.

## 13. Closure and review

An incident closes when containment is verified (Q1 re-run shows no further
unauthorised reads), recovery is verified (section 7.3), notices are sent or the controller records why there was no failure, and the third-party register shows each
clause handled.

Within the proposed 15 working days, hold a **blameless review**: timeline, what
the signals showed and when, what they did not show (section 6.1 limits), whether
the clocks in section 5 were met, and the follow-ups as issues. Record it in the
post-incident log of the deployment. A release that carried a relevant change also
gets its line in [`post-release-reviews.md`](post-release-reviews.md), pointing to
the incident note rather than copying it.

## 14. Contact points (per-deployment template, kept outside the repository)

| Role                            | Name | Channel (primary and fallback)             | Hours/escalation | Verified on |
| ------------------------------- | ---- | ------------------------------------------ | ---------------- | ----------- |
| Operator incident commander     |      |                                            |                  |             |
| Operator security lead          |      |                                            |                  |             |
| Operator on-call engineer       |      |                                            |                  |             |
| Operator legal and contracts    |      |                                            |                  |             |
| Tenant incident contact         |      |                                            |                  |             |
| Tenant DPO or equivalent        |      |                                            |                  |             |
| Tenant legal counsel (optional) |      |                                            |                  |             |
| Tenant HR/payroll lead          |      |                                            |                  |             |
| Authority notification channel  |      | (the operator checks it with the ministry) |                  |             |
| Hosting provider security       |      |                                            |                  |             |
| Backup provider                 |      |                                            |                  |             |

Verify the table at least every six months and after every staff change: a
contact that has not been tried is not a contact. Use a channel that does not
depend on the deployment itself (an outage or compromise of AWCMS must not cut the
line to the tenant).

## 15. Exercises and acceptance

### 15.1 Cadence

- A **tabletop exercise** at least **once a year** and **before payroll phase 3 goes
  live** (proposal; the controller may require more).
- A **technical drill** of section 8 (run Q1 to Q8 against a copy, not production)
  after any migration that touches the audit tables, the decision log, sessions
  or the payroll family, and as part of the go-live check of section 1.
- Review the contact table (section 14) every six months. Review the legal frame
  (section 3) after 16 January 2027 and whenever the law changes.

### 15.2 Tabletop scenario (first exercise)

**Scenario "the export that should not have left".** A tenant's payroll clerk account
runs two `sensitive_read.export` actions at 02:10 and 02:14 UTC on a Sunday, each with
several hundred records, then reads other employees' payslips through
`hr_payroll.payslips.read` (opening a window and reaching the 100-record milestone).
The account's owner says they were asleep. The security lead's first query (Q2) shows
the account at the top; Q6 shows a `login_succeeded` from an unfamiliar network
shortly before. A staff member of the operator also reports that the tenant's HR
director asked yesterday why "the system is slow".

Inject cards, in order, with the questions each must answer:

1. **Detection.** Which signal fired, and who saw it? How long until someone
   acknowledged? (Section 6.1.)
2. **Triage and preservation.** Who is IC? Is a legal hold placed before anything
   else? Whose queries, run as which role? (Section 7.1, 8.)
3. **Containment.** Which action first: revoke all sessions of the user, then set it
   inactive? Does it also stop an attacker already holding a session? (Section 7.2.)
4. **Scope.** Q3 lists 640 record ids. How do they map to employees, and who does
   the mapping? Which of the limits in section 6.1 apply (is the owner's own payslip
   read covered)?
5. **Roles.** Assumption A or B? Who tells whom, and how fast? Who approves the text of
   the notices to employees and the authority, and who sends them? (Sections 2, 11.)
6. **Clocks.** Fill the section 5 table with the times from the exercise. Which
   clock is the tightest?
7. **Third parties.** Does the exposed set include a connector credential
   (section 12)? What would be sent, to whom?
8. **Communication.** Draft the section 11.1 notice in 15 minutes; a second person
   reviews it for amounts, names and identifiers (there must be none).
9. **Close.** What would count as closure? What follow-ups would you file?

Observers record: time to each decision, any step that needed a document that does
not exist, any query that did not run, any contact that could not be reached.

### 15.3 Exercise record

| Field                                 | Entry                                                              |
| ------------------------------------- | ------------------------------------------------------------------ |
| Date, duration, facilitator           | **NOT YET HELD.** No exercise has been performed as of this draft. |
| Participants (roles, not names here)  |                                                                    |
| Scenario used                         | 15.2 (first exercise)                                              |
| Times achieved vs section 5 proposals |                                                                    |
| Gaps found (issue numbers)            |                                                                    |
| Changes made to this document         |                                                                    |
| Next exercise due                     |                                                                    |

The acceptance item "a tabletop exercise recorded" of #1448 is satisfied **only
when this table is filled for a real exercise.** The scenario and the record format are
here; the exercise needs the operator and the tenant's people in a room, which an
agent cannot hold.

### 15.4 Go-live checklist items this runbook adds

- [ ] The addendum records the role of the operator; the signed processing terms carry the
      operator clock of section 5 (#1449).
- [ ] The controller has adopted this runbook (section 16) and stated whether a sector
      regulator or foreign law applies.
- [ ] The current channel to the authority is known, or its absence is recorded with a date.
- [ ] Section 14 filled for the deployment, tried, and dated.
- [ ] Section 8 queries re-run on a database with the payroll module enabled, output compared with this
      document.
- [ ] `payroll:catalog-boundary:check` scheduled by the operator (K3) with its dedicated role, and
      `security:readiness` run as the application role on a schedule.
- [ ] First tabletop exercise held and recorded (section 15.3).

## 16. Sign-off (owner decision K13)

The duty under UU PDP cannot be delegated to an agent. This document has no effect until
the controller adopts it here. This repository is public: keep the completed copy in the
place that the controller chooses.

| Field                                                 | Entry |
| ----------------------------------------------------- | ----- |
| Name of the controller's representative               |       |
| Name of a lawyer who reviewed (optional)              |       |
| Date of review                                        |       |
| Decision (approve / approve with conditions / reject) |       |
| Conditions                                            |       |
| Platform operator representative (for section 5)      |       |

## 17. Former open legal items, and where they stand

| No. | Item                                                | Answer                                                                                           |
| --- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| 1   | Article 46, the period, its start, the content      | Answered: section 3                                                                              |
| 2   | Public notice                                       | Answered: section 3                                                                              |
| 3   | Direct duty of a processor                          | From 16 January 2027 at the first opportunity; before that by contract                           |
| 4   | The authority and its channel                       | **Open, operator:** check with the ministry (section 14)                                         |
| 5   | Staged notices                                      | Decided by the owner: initial notice within 72 hours, then supplement                            |
| 6   | Data protection officer                             | Three questions in the addendum, section 8                                                       |
| 7   | Articles on security, confidentiality, consequences | Answered: section 3                                                                              |
| 8   | Other regimes                                       | Tax, labour and social security: none found. **Open, controller:** sector regulator, foreign law |
| 9   | Risk threshold                                      | Answered: there is none                                                                          |
| 10  | Clauses of third parties                            | They are contract clocks and run beside the 72 hours                                             |

## 18. References

[`legal-basis-and-retention.md`](legal-basis-and-retention.md);
[`dpia-hr-payroll-phase-3.md`](dpia-hr-payroll-phase-3.md) (draft, R-12);
[`hr-payroll.md`](hr-payroll.md) 11.3, 13.2, 13.3, 14, 17 (L-P9, O5, PS-18);
[`privacy-analysis.md`](privacy-analysis.md); [`data-lifecycle.md`](data-lifecycle.md);
[`../adr/0137-payout-account-encryption-at-rest-and-keyed-hashing.md`](../adr/0137-payout-account-encryption-at-rest-and-keyed-hashing.md);
`src/modules/logging/application/sensitive-read-audit.ts`;
`src/modules/_shared/sensitive-reads.ts`; `sql/007`, `sql/005`, `sql/224`, `sql/408`;
owner decisions K3, K13, K15 (22 November 2026); issue #1448.
