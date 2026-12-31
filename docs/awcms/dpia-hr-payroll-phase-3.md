🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](dpia-hr-payroll-phase-3.id.md)

# DPIA (DRAFT) — HR payroll phase 3 (`hr_payroll`)

> **STATUS: DRAFT. It waits for one thing: a controller that reads it, adopts it
> and completes section 7.** It was prepared by an AI agent (owner decision K13).
> The duty stays with the controller and cannot be delegated to an agent, so the
> document has no effect before that. No lawyer reviewed it; a lawyer's review is
> optional.
>
> **It is the project's reading of the law, not legal advice.** Articles and quotes
> are in [`legal-basis-and-retention.md`](legal-basis-and-retention.md); the
> decisions of 27 December 2026 are in
> [ADR-0201](../adr/0201-the-project-reads-the-applicable-law-itself-and-payroll-records-are-kept-until-ten-years-after-the-employment-ends.md).
>
> **Building is allowed, processing is not.** Issues #957 to #961 may be built with
> the module off and without real data. No real payroll data may be processed before
> the controller has adopted this DPIA and its addendum. Issue #976 stays open until
> then.

| Field               | Entry                                                                                                                                            |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Document            | Platform-level DPIA, **document A**, of the phase 3 design (Issue #976)                                                                          |
| Version             | **2.1**, 28 December 2026 (2.0 was of 27 December 2026, 1.0 the draft of 22 November 2026). Changed: requests to restrict processing (2.4, R-16) |
| Method              | UU PDP Pasal 34; from 16 January 2027 also PP 33/2026 Pasal 121. Structure after ISO/IEC 29134                                                   |
| Document B          | The [addendum per deployment](dpia-addendum-hr-payroll-template.md). The two together form the assessment; the controller adopts **both**        |
| Scope               | Compensation, payout accounts, payslips, withholding and contribution data, read paths, retention                                                |
| What exists in code | **`hr_payroll` has no table, route or migration yet.** A control is marked _in code_ only when it is on `main`                                   |

**The four parts the law asks for** (PP 33/2026 Pasal 121(2)). Every rule of PP 33/2026
in this document binds from 16 January 2027; the design already follows it.

| Part                                                        | Where            |
| ----------------------------------------------------------- | ---------------- |
| (a) Description, purpose and the interest of the controller | Section 1        |
| (b) Necessity and proportionality                           | Section 2        |
| (c) Risks to the rights of the persons                      | Section 3        |
| (d) Measures that protect them, and what remains            | Sections 4 and 5 |

**Reading rule.** "In code" means a file, test or gate in this repository that a
reader can run. "Designed" and "decided, not built" mean that no protection exists
yet.

## 1. Description of the processing

### 1.1 Purpose, interest and lawful basis

| Item                       | Statement                                                                                                                                                       |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Purpose                    | Pay workers correctly and on time; compute and record tax and contributions; give each person a payslip; keep a record that can be checked and corrected        |
| Interest of the controller | To meet its duties as an employer and taxpayer, to pay the right amount, and to defend itself against claims and audits                                         |
| Basis: legal obligation    | Wages, payslip, tax withholding, BPJS contributions (UU PDP Pasal 20(2)(c))                                                                                     |
| Basis: contract            | Payout account and agreed benefits (Pasal 20(2)(b)). From 16 January 2027 the contract must contain the items of PP 33/2026 Pasal 43(1); the addendum checks it |
| Consent                    | **Not used.** An employee cannot refuse freely, and the law does not need it here                                                                               |
| Not purposes               | Scoring, profiling, marketing, AI training, sale or sharing with third parties. No AI context receives payroll data                                             |

### 1.2 Data subjects and data categories

Subjects: employees and workers of a tenant (users linked to an employment,
ADR-0094 decision 1). Sources: the tenant's HR staff, phase 1 (`hr_workforce`) and
phase 2 (`hr_commission`) data. "Specific" is explained in 1.3.

| Category                           | Examples                                         | Where it lives                                               | Class                                                                    |
| ---------------------------------- | ------------------------------------------------ | ------------------------------------------------------------ | ------------------------------------------------------------------------ |
| Identity reference                 | opaque `profile_id`                              | `awcms_hr_employments`                                       | General. **No name, NIK, NPWP, contact or address in any HR table**      |
| Employment and attendance          | employee number, terms, minutes                  | `hr_workforce` tables (in code)                              | General                                                                  |
| Compensation                       | pay basis, amount, effective dates               | `awcms_hr_compensation` (designed)                           | **Specific** (personal financial data)                                   |
| Payout account                     | bank or wallet reference                         | `awcms_hr_payout_accounts` (in code, `sql/1391`)             | **Specific**; ciphertext, keyed hash and mask                            |
| Run lines, payslips                | earnings, deductions, withholding, contributions | `awcms_hr_payroll_run_lines`, `awcms_hr_payslips` (designed) | **Specific**                                                             |
| Tax identifiers                    | NIK, NPWP                                        | `profile_identity` only, resolved on the server              | General in the law's list; treated with the same care                    |
| Commission accruals                | amount, rule version, source                     | `awcms_hr_commission_accruals` (in code)                     | **Specific**; `payroll-boundary` marker (`sql/311`)                      |
| Audit rows                         | actor, permission, ids, counts                   | audit log, `awcms_sensitive_read_windows` (`sql/224`)        | General. Ids and counts only                                             |
| Health, biometric, photo, location | none                                             | not in phase 3                                               | Out of scope. Attendance location has its own DPIA per tenant (ADR-0138) |

### 1.3 Specific personal data

UU PDP Pasal 4(2) lists "data keuangan pribadi" among the specific data. Its
elucidation names bank deposits and credit cards as examples, not as a full list. Salary
is not named. This project reads pay, payslips and payout accounts as personal financial
data (**inference**; the careful reading). Location, NIK and NPWP are not in the
list.

### 1.4 Is an assessment required?

| Indicator (UU PDP Pasal 34(2))             | Phase 3               | Note                                                             |
| ------------------------------------------ | --------------------- | ---------------------------------------------------------------- |
| (a) Automated decision with a heavy effect | No                    | The calculation is fixed by rules and approved by a person       |
| (b) Specific personal data                 | **Yes**               | See 1.3                                                          |
| (c) Large scale                            | Depends on the tenant | Addendum section 3; "large scale" is not defined yet             |
| (d) Systematic evaluation or monitoring    | Partly                | Attendance minutes feed pay; no scoring (`workforce-metrics.md`) |
| (e) Matching or combining data             | **Yes**               | HR, commission and payroll are linked by the employment          |
| (f) New technology                         | No                    | Standard components                                              |
| (g) Restricts rights of the person         | Partly                | Erasure is limited by the retention duty (2.4)                   |

**A DPIA is required.** One indicator would be enough.

### 1.5 Roles

Default: the **tenant is controller, the operator is processor** (variant A,
decided on 27 December 2026). For its own accounts, security logs and platform
billing the operator is controller. Variant B, joint controllers, applies only when
the operator sets a purpose of its own. One legal entity that runs the system for
its own staff is controller without a processor. The addendum records the outcome
per deployment (owner decision O5, Issue #1449).

| Question                       | Variant A                                                                                               |
| ------------------------------ | ------------------------------------------------------------------------------------------------------- |
| Who answers a person's request | The tenant, within 72 hours (2.4); the operator helps                                                   |
| Who notifies a breach          | The tenant; the operator tells the tenant at once, at the latest 24 hours after T0 (runbook, section 5) |
| Who signs                      | Both sign the processing terms; the tenant signs the addendum                                           |
| Who approves sub-processors    | The tenant, in writing and before use (UU PDP Pasal 51(5))                                              |

Other parties: hosting and backup providers are sub-processors (addendum sections 5
and 6). No payment provider, no bank file and no outbound transfer of an account
number exists or is decided (ADR-0137 section 7).

### 1.6 Data flow (text diagram)

```
Employee / HR staff  --TLS-->  Astro + API (awcms_app role, tenant context set)
                                   |  authorizeInTransaction (RBAC+ABAC default-deny, step-up where enrolled)
                                   v
                       PostgreSQL (FORCE RLS per tenant; payroll tables granted to awcms_app only)
                         |            |                     |
                         |            |                     +--> backups (encrypted, ADR-0123; payout keys held outside DB and backups)
                         |            +--> audit log: ids, counts, permission names (no amounts)
                         +--> domain-event outbox: ids/kinds/counts (no amounts, no names)
                                   |
                                   +--> payslip NOTICE by email/push: no amount (hr-payroll.md 11)
FORBIDDEN derived paths: reporting projections, site search, comments, edge cache,
report exports, AI/Hermes context, sync to offline nodes, worker role (awcms_worker).
```

Payout account numbers are decrypted only in memory by an audited reveal
(ADR-0137 section 4); no bank file or provider call exists.

## 2. Necessity and proportionality

### 2.1 Is each part needed, and is there a lighter way?

| Processing                           | Why it is needed                        | Lighter way considered                                                       | Result                                               |
| ------------------------------------ | --------------------------------------- | ---------------------------------------------------------------------------- | ---------------------------------------------------- |
| Pay basis and amount per person      | No wage can be computed without it      | Totals only: impossible, the payslip must show the details                   | Kept, behind its own permission                      |
| Attendance minutes and overtime      | Overtime and deductions depend on hours | Fixed pay without hours: possible for some tenants, then no minutes are read | Read as a snapshot for the period                    |
| NIK and NPWP                         | Tax and BPJS reports name the person    | A copy in payroll: rejected                                                  | Resolved from the profile only when a run needs them |
| Payout account                       | Wages are paid to it                    | Cash or a list outside the system: the tenant may choose it                  | Encrypted; shown masked; each reveal is audited      |
| Lines and payslip for 10 years       | Tax and company law require the records | Shorter: not allowed. Longer: decided for people who still work there        | See 2.3                                              |
| Read audit                           | Shows who saw pay                       | No audit: rejected, the law requires an audit trail                          | Ids and counts only                                  |
| Name, health reason, photo, location | Not needed for pay                      | Leave them out                                                               | **Not collected**                                    |

The effect on a person is strong, because pay shows their financial position. It is
kept proportionate by four rules: only the data a payslip or a tax form needs, few
readers, no second copy (reports, search, export, AI), and an end date.

### 2.2 Minimization and accuracy

- No identity fields in any HR table (ADR-0132 section 2; phase 1 in code).
- Time off is coarse and carries no health reason. No photo, biometric or device
  evidence.
- Events, audit rows and payslip notices carry ids, kinds and counts, never an amount.
- The payroll boundary stops a second copy: no projection, search index, comment,
  cache entry or export of payroll tables (`payroll-data-boundary.ts`, in code).
- Compensation versions are dated and append-only. Published rules and finalized runs
  do not change; a mistake is corrected by reversal (designed). A wrong rule remains a
  risk (R-15).

### 2.3 Retention

| Record                                                       | Period                                                                                               |
| ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------- |
| Compensation, runs, lines, payslips, tax and commission data | **10 years after the end of the financial year in which the employment ended**                       |
| Raw attendance rows, used for pay or not                     | 10 years after the end of the financial year of the row. The quantities a run used stay in its lines |
| Payout accounts after retirement                             | Not decided; the controller sets it in the addendum, section 4                                       |
| Identity fields the rows need (name, NIK or NPWP, number)    | Until the payroll period ends; the rest of the profile is erased at once                             |
| Rule versions                                                | As long as the longest-kept run that used them                                                       |
| Audit rows of a reveal or export of pay                      | 5 years                                                                                              |
| Backups                                                      | They age out; erasures are replayed after a restore                                                  |

Then the rows are purged with a **record of destruction**. A legal hold stops the purge.
Reason: the legal minimum is 10 years from the end of the financial year (KUP Pasal
28(11), UU 8/1997 Pasal 11(1)). The rest is an owner decision, because a wage claim has no
time limit (UU 27/2026 Pasal 152) while personal data needs an end. An overtime claim
older than the attendance rows rests on the quantities in the run lines.

**Decided, not built (#1447).** The descriptors of phase 1 carry a floor of
4,018 days; the period counted from the end of the employment is not built. Commission rows have no
descriptor. No purge route exists. The first payroll row would be due about ten years
after the first run, so the route does not block that run, but the written policy
does (PP 33/2026 Pasal 75).

### 2.4 Rights of the person

| Right                  | How phase 3 answers it                                                                                                                                          | State                                                                                                                                                                     |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Access and copy        | `subject-data` export per tenant. Access is **given** within 72 hours (UU PDP Pasal 32). Payroll tables have their own gate; the stored report keeps ids only   | Framework in code (`tests/subject-export-payroll.test.ts`); phase 3 descriptors designed                                                                                  |
| Correction             | A new dated version or a reversal. The payslip stays and gets an **additional note** (PP 33/2026 Pasal 71(4)). It is **made** within 72 hours (UU PDP Pasal 30) | Designed; the note is decided, not built (#961)                                                                                                                           |
| Erasure                | Refused for rows under the retention duty, with the reason (UU PDP Pasal 16(2)(g)). The rest of the profile is erased                                           | Today the **whole** profile is made anonymous; keeping the needed fields is not built                                                                                     |
| Restriction            | **Done** within 72 hours (UU PDP Pasal 41), or refused with the reason within 72 hours of a verified request, only for the exceptions of PP 33/2026 Pasal 99(2) | In code per person: request, decision, clock and lift (#2403). Commission asks (#2462). **Payroll (#960) does not ask yet**, so it is stopped by hand, as in the addendum |
| Objection, portability | The controller answers within 72 hours: a project rule, no such limit was found in the law                                                                      | A manual process                                                                                                                                                          |
| Notice                 | Before the first run, in Indonesian, always reachable, with the content of PP 33/2026 Pasal 62(1)                                                               | Template in the addendum; the page is not built (#1449)                                                                                                                   |
| Human decision         | A person approves every run                                                                                                                                     | Designed (ADR-0136)                                                                                                                                                       |

## 3. Risks to the persons

### 3.1 Scale

Likelihood L and impact I each run from 1 (rare, minor) to 5 (almost certain, severe
harm: fraud, discrimination, loss of livelihood, exposure of a financial position).
**Score = L x I.** 1 to 5 low, 6 to 11 medium, 12 to 19 high, 20 to 25 critical. The
scores are a **proposal of the author**; the controller or its data protection officer
may change each one. "Inherent" means the design without any control. "Residual" means
the controls in code **plus** the designed ones, built as written.

### 3.2 Risk register

| Id   | Risk to the person                                                                                       | Inherent   | Residual   | Treatment and real state on 28 December 2026                                                                                                                                                                                           |
| ---- | -------------------------------------------------------------------------------------------------------- | ---------- | ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| R-01 | Somebody with a wide read permission sees pay they do not need (PS-06, PS-18)                            | 4 x 5 = 20 | 2 x 5 = 10 | Reduce. Read audit in code; the split of the read permission (PS-06) is not designed yet (#957, #961)                                                                                                                                  |
| R-02 | Another tenant sees pay data                                                                             | 2 x 5 = 10 | 1 x 5 = 5  | Reduce. RLS in code for phases 1 and 2; phase 3 tables must follow                                                                                                                                                                     |
| R-03 | Fraud: a person approves their own pay, pays alone, or swaps an account (PS-01, PS-02, PS-03, PS-12)     | 3 x 5 = 15 | 2 x 5 = 10 | Reduce. Separation of duties is in code for pay versions and for the steps of a run (#957, #960); only a reversal is calculated, from the lines of the run it undoes. A run whose account changed after its approval is refused (#960) |
| R-04 | The audit trail is incomplete, or pay is harvested page by page                                          | 3 x 4 = 12 | 2 x 4 = 8  | Reduce. Framework in code; phase 3 routes must use it                                                                                                                                                                                  |
| R-05 | A background job reaches payroll data                                                                    | 3 x 5 = 15 | 1 x 5 = 5  | Reduce. In code: only the request role may be granted                                                                                                                                                                                  |
| R-06 | Pay is copied to a report, search index, comment, cache or CSV                                           | 3 x 5 = 15 | 2 x 5 = 10 | Reduce. In code, with the limits of 5.2                                                                                                                                                                                                |
| R-07 | Pay data is kept too long, or destroyed too early                                                        | 4 x 3 = 12 | 4 x 3 = 12 | **Open.** Periods decided; descriptor, purge and record of destruction not built (#1447)                                                                                                                                               |
| R-08 | A stored response in `awcms_idempotency_keys` contains earnings                                          | 3 x 4 = 12 | 3 x 4 = 12 | **Open** for payroll (#1450). Commission is masked in code (PR #1439, merged 24 November 2026)                                                                                                                                         |
| R-09 | Amounts or account numbers appear in logs, errors, audit rows or events                                  | 3 x 4 = 12 | 3 x 4 = 12 | **Open** (#1450): a canary test for phase 3                                                                                                                                                                                            |
| R-10 | A mutation returns earnings to somebody who only needed a receipt                                        | 3 x 4 = 12 | 3 x 4 = 12 | **Open** for payroll (#1450). Commission returns a receipt in code                                                                                                                                                                     |
| R-11 | Staff of the operator or host look at payroll data without agreed terms                                  | 3 x 5 = 15 | 3 x 5 = 15 | **Open** per deployment (#1449). The go-live gate and the terms template are in code; the signatures are missing                                                                                                                       |
| R-12 | A breach is not detected, or the people are not told within 72 hours                                     | 3 x 5 = 15 | 3 x 5 = 15 | **Open** (#1635). Runbook drafted (#1448); not adopted and never exercised; channel to the authority unknown                                                                                                                           |
| R-13 | Data goes abroad without a lawful basis                                                                  | 3 x 4 = 12 | 3 x 4 = 12 | **Open** per deployment (#1449). Rule: hosting, backup and support in Indonesia                                                                                                                                                        |
| R-14 | A backup with payout accounts is lost or stolen; keys are lost; an erased person returns after a restore | 3 x 5 = 15 | 2 x 5 = 10 | Reduce. Generic drill in code; payroll half #1633, production drill #1635; replay of erasures not built                                                                                                                                |
| R-15 | A wrong calculation costs a person money (rule, rounding, currency; PS-07 to PS-09)                      | 3 x 4 = 12 | 2 x 4 = 8  | Reduce. Two people per rule, reversal, cap of 50 percent on recovery: designed (#957, #958, #960)                                                                                                                                      |
| R-16 | A request is answered late or wrongly (erasure against retention, unchanged payslip)                     | 3 x 3 = 9  | 2 x 3 = 6  | Reduce. Rules in 2.4. Requests to restrict have a clock and a history in code. Commission asks (#2462). Not built: payroll that asks (#960), the note, the kept identity fields                                                        |
| R-17 | A change to the database slips past the payroll boundary                                                 | 2 x 5 = 10 | 2 x 5 = 10 | **Accept with review** (5.2)                                                                                                                                                                                                           |

A residual score that rests on a _designed_ control is conditional: until the control
is built, the inherent score applies. R-07 to R-13 have **no reduction yet**. The
controller accepts or treats them before go-live.

## 4. Controls

### 4.1 Controls in code today (verified on `main`, 27 December 2026; the row on requests to restrict processing was added on 28 December 2026 with #2403)

| Control                                                                                                                                                                                                                                                                                                                                      | Evidence                                                                                                                                                                                                                                                                                                               | Risks                      |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------- |
| Forbidden derived surfaces for payroll tables and events                                                                                                                                                                                                                                                                                     | `src/modules/_shared/payroll-data-boundary.ts` (single list; enforced by the reporting, site-search, comments, edge-cache registries and report export); `tests/payroll-data-boundary.test.ts`                                                                                                                         | R-06, R-01                 |
| Only the request role may touch payroll-family tables                                                                                                                                                                                                                                                                                        | `PAYROLL_ALLOWED_GRANTEES = ["awcms_app"]` in `payroll-data-boundary.ts`; checked by `bun run payroll:sql-boundary:check` (migrations) and `bun run payroll:catalog-boundary:check` (catalog); `sql/311` boundary markers                                                                                              | R-05, R-17                 |
| Payroll tables forced to the boundary by name and by marker                                                                                                                                                                                                                                                                                  | `scripts/lib/payroll-catalog-boundary.ts`; `tests/payroll-catalog-boundary.test.ts`, `tests/payroll-catalog-boundary-1077.test.ts`, `tests/payroll-name-exceptions-1276.test.ts`                                                                                                                                       | R-17                       |
| Sensitive-read audit, fail-closed, rate-aware, ids and counts only                                                                                                                                                                                                                                                                           | `src/modules/logging/application/sensitive-read-audit.ts`, window counter `sql/224`, `tests/integration/sensitive-read-audit.integration.test.ts`; fail-closed route fixture `tests/fixtures/sensitive-read-fail-closed.ts` (`expectAuditFailureYieldsNoData`)                                                         | R-01, R-04                 |
| Gate that a guard on a sensitive permission calls the audit                                                                                                                                                                                                                                                                                  | `bun run sensitive-reads:check` (`src/modules/_shared/sensitive-reads.ts`, default-deny over every non-write action of a sensitive module, with `NOT_SENSITIVE_READS` reasons)                                                                                                                                         | R-01, R-04                 |
| Subject export never stores earnings in the replay cache                                                                                                                                                                                                                                                                                     | `tests/subject-export-payroll.test.ts` (Issue #1018)                                                                                                                                                                                                                                                                   | R-08, R-16                 |
| Commission mutations return a receipt without earnings, and the replay cache stores that receipt                                                                                                                                                                                                                                             | `src/modules/hr-commission/application/hr-commission-accrual-receipt.ts` (PR #1439). **Commission only**                                                                                                                                                                                                               | R-08, R-10                 |
| Go-live gate: payroll cannot be enabled without an approved addendum                                                                                                                                                                                                                                                                         | `src/modules/_shared/payroll-dpia-addendum-gate.ts`, `tests/payroll-dpia-addendum-gate.test.ts`. It also requires the recorded adoption of the current version of this DPIA                                                                                                                                            | R-11, R-13                 |
| Daily check of the database catalog against the payroll boundary                                                                                                                                                                                                                                                                             | `bun run payroll:catalog-boundary:job` (`sql/420`). It runs only where the operator activated its role; otherwise it reports SKIPPED                                                                                                                                                                                   | R-05, R-17                 |
| Idempotency keys purged on a schedule                                                                                                                                                                                                                                                                                                        | `domain_event_runtime.idempotency_keys` descriptor in `src/modules/domain-event-runtime/module.ts` (30 days default, floor 7, ceiling 90), grant in `sql/276`                                                                                                                                                          | R-08 (bounds it)           |
| CSV formula neutralisation for every CSV writer                                                                                                                                                                                                                                                                                              | `src/lib/security/csv-formula.ts`, structural scan `tests/csv-formula-neutralisation.test.ts`                                                                                                                                                                                                                          | R-06                       |
| Field encryption primitive for payout accounts                                                                                                                                                                                                                                                                                               | `src/lib/security/field-encryption.ts` (AES-256-GCM, key ring, length-prefixed AAD over purpose, tenant and row id; separate keyed hash ring; ADR-0137 implementation note). Used by `awcms_hr_payout_accounts`                                                                                                        | R-14 (partial)             |
| Payout account: ciphertext, keyed hash and mask, adding and approving take two people, retiring one; the approver types the number again (limited, audited without it) and acknowledges an account another employee has; audited reveal with step-up and a limit                                                                             | `sql/1391`, `src/modules/hr-payroll/application/hr-payroll-payout-store.ts`, `tests/integration/hr-payroll-foundation-api.integration.test.ts` (#959). **Switched off with payroll; no run or payslip uses an account yet, and #960 refuses finalize and pay when an account changed after the approval (`sql/1470`)** | R-01, R-03, R-14 (partial) |
| Tenant isolation: FORCE RLS, composite FKs, role separation                                                                                                                                                                                                                                                                                  | the `sql/` RLS policies and `bun run security:readiness` (readiness pins policies and roles by canonical expression); `tests/security-readiness-rls.test.ts`. Applies to the phase 1 and 2 tables in code                                                                                                              | R-02                       |
| Subject-data and lifecycle coverage per table, gated                                                                                                                                                                                                                                                                                         | `subjectData` and `dataLifecycle` descriptors (for example `src/modules/hr-commission/module.ts`), `bun run data-lifecycle:*` coverage gates (ADR-0094; PS-17 requires one per phase 3 table in its migration)                                                                                                         | R-16, R-07                 |
| Requests to restrict the processing of one person: 72-hour clock, history that no application role can delete, a list of what does not stop by itself                                                                                                                                                                                        | `sql/1233`, `src/modules/data-lifecycle/application/processing-restriction-service.ts`, `tests/integration/processing-restrictions.integration.test.ts` (#2403). Commission asks (#2462). **Payroll (#960) does not ask yet**                                                                                          | R-16 (partly)              |
| Geolocation evidence off by default, verdict-only, own per-tenant DPIA                                                                                                                                                                                                                                                                       | ADR-0138, `sql/306` (not duplicated here)                                                                                                                                                                                                                                                                              | scope                      |
| Step-up where an MFA factor is enrolled                                                                                                                                                                                                                                                                                                      | `requireStepUp` (`mfa-session-assurance.ts`), applied to sensitive actions by ADR-0141 section 4. Not unconditional: a holder without an enrolled factor is not stopped (PS-13)                                                                                                                                        | R-03, R-04                 |
| Steps of a payroll run: calculate, approve and pay by different people, configurable per tenant; the payee takes no step but cancelling a run that is not a reversal, and neither the payee nor the original payer cancels a reversal (PS-01); an approval counts for one calculation (PS-03); a finalized run and a locked period are final | `sql/1151`, `sql/1153`, `sql/1154`, `src/modules/hr-payroll/application/hr-payroll-run-lifecycle-store.ts`, `tests/integration/hr-payroll-foundation-api.integration.test.ts` (#957, #960). **Switched off with payroll; only a reversal has a calculation route (`sql/1460`)**                                        | R-03, R-15                 |

### 4.2 Controls designed, not built (do not count as protection yet)

| Control                                                                                                                                                             | Where decided                                                                                                                            | Needed for   | Risks            |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | ------------ | ---------------- |
| Paid-run reversal and recovery without double payment (PS-02)                                                                                                       | ADR-0136 Amendment A1 (**Proposed**; cap of 50 percent per payment, L-C3 answered)                                                       | #957         | R-03, R-15       |
| Split read permissions: totals without per-employee lines (PS-06). **Finding only: 11.1 still lists one `runs.read`; the split is not yet written into the design** | `hr-payroll.md` 17.2 (PS-06)                                                                                                             | #957, #961   | R-01             |
| Rule versions immutable, maker/checker, citation required (PS-07 to PS-09)                                                                                          | `hr-payroll.md` 7.3                                                                                                                      | #958         | R-15             |
| Payslip owner link guarded (self-link refused, re-link audited; PS-14)                                                                                              | `hr-payroll.md` 7.5, 9                                                                                                                   | #957, #961   | R-01             |
| Large-run bounds, pagination (PS-16)                                                                                                                                | `hr-payroll.md` 14                                                                                                                       | #960         | availability     |
| Backup and restore drill including restore without the key ring                                                                                                     | #1633 (payroll half), #1635 (production); ADR-0137 section 6; ADR-0123                                                                   | #957, #959   | R-14             |
| Retention descriptors, purge after the period, record of destruction                                                                                                | ADR-0201 section 3; 2.3                                                                                                                  | #1447        | R-07             |
| Identity fields kept under the retention duty, the rest erased                                                                                                      | ADR-0201 section 3                                                                                                                       | #1447        | R-07, R-16       |
| Replay of erasures after a restore                                                                                                                                  | ADR-0201 section 3                                                                                                                       | #2404        | R-14             |
| Masked receipts, clean replay cache and a canary test for payroll                                                                                                   | #1450                                                                                                                                    | #957 to #961 | R-08, R-09, R-10 |
| A payroll run asks whether a person is restricted, and an approver decides per run                                                                                  | [ADR-0203](../adr/0203-processing-of-one-persons-data-can-be-restricted-and-the-system-names-what-does-not-stop.md) section 5 (accepted) | #960         | R-16             |

## 5. What remains

### 5.1 Open treatments and who acts

| Risk                                 | What is missing                                                                     | Who                     | Issue                  |
| ------------------------------------ | ----------------------------------------------------------------------------------- | ----------------------- | ---------------------- |
| R-07 retention                       | Descriptors, purge route, record of destruction, written policy                     | Developers; controller  | #1447                  |
| R-08, R-09, R-10 leaks               | Masked receipts, clean replay cache, canary test, before any route is merged        | Developers              | #1450                  |
| R-11 operator access, R-13 transfers | Signed terms, completed addendum, real locations                                    | Controller and operator | #1449, #1635           |
| R-12 breach                          | Adoption of the runbook, tabletop exercise, channel to the authority                | Controller and operator | #1635                  |
| R-14 backups                         | Payroll drill, production drill, replay of erasures                                 | Developers; operator    | #1633, #1635, new      |
| R-01, R-03 access and fraud          | Read split, separation of duties, acceptance of ADR-0136 A1                         | Developers; maintainer  | #957, #959 to #961     |
| R-15 calculation                     | Basis per rule kind, rounding point, list of affected runs, two users of the tenant | Developers; controller  | #958                   |
| R-16 requests                        | Additional note, payroll that asks for a restriction, kept identity fields          | Developers              | #961, #960, #1447, new |
| R-17 boundary                        | Nothing is planned; each payroll migration is reviewed                              | Maintainer              | see 5.2                |

The controller **may** consult the authority when the processing causes material or
immaterial loss to a person, or when no operational technical measure is available
(PP 33/2026 Pasal 122(1)). It is a choice, not a duty.

### 5.2 Limits of the payroll boundary, as a privacy risk

The boundary checks (migration text and database catalog) catch accidental and obvious
leaks. **Review of every `sql/` change that touches payroll is the main control.** Since
ADR-0175 the checks use allow-lists and pinned fingerprints; Issues #1095 and #1436 are
closed. These limits remain and are **accepted with review**:

1. A reviewed migration can still rebuild a payroll table in a form the checks do not
   model. The catalog check finds leftovers; it does not prevent them.
2. A function outside the family that runs text built elsewhere is only stopped by its
   owner: it must be pinned, or owned by a role without payroll rights.
3. A copy that lacks more than two column types of the ledger, or a renamed copy of the
   transition log without its foreign key, is found only by heuristics.
4. Switched-off RLS on a payroll table is found by other gates, not by this check.
5. Logical replication slots and objects of extensions are not read, except definer
   functions.
6. A superuser and the database owner are trusted by definition.
7. A read-audit call in a branch that never runs is not recognized as missing.

Points 5 and 6 cannot be closed by a check. They belong to the operator access of R-11.

## 6. Consultation

| Who                                          | Purpose                                                            | State                                        |
| -------------------------------------------- | ------------------------------------------------------------------ | -------------------------------------------- |
| Data protection officer, if one is appointed | Confirm the scale, the scores and 1.4. The advice must be recorded | **Not consulted.** The name is still missing |
| Employees or their representatives           | Where the controller finds it appropriate                          | Decision of the controller                   |
| Security                                     | Independent check of the register against the code                 | Recommended before adoption                  |
| Lawyer (optional)                            | Only if the controller wants it; no law that was read requires it  | Not consulted                                |

## 7. Decision and adoption (left blank on purpose)

**Not completed, not adopted.** Only a representative of the controller fills this in. The
law asks for a documented assessment by the controller, not for a signature; this project
asks for one as proof of adoption. An adopted copy names a person, so keep it in a place
the controller chooses and record its reference in the addendum. This repository is
public.

**Before you sign.** Know what the signature covers:

- It adopts a **design**. No phase 3 table or route is built. When a version is
  installed, assess again against that version; a change of risk demands a review
  (PP 33/2026 Pasal 121(5)).
- No lawyer read this document. PP 33/2026 was read from an unofficial scan.
- The periods in 2.3 bind nobody until they are in **your own written retention policy**.
- The contract basis for the payout account needs an employment contract or annex with
  the nine items of PP 33/2026 Pasal 43(1), from 16 January 2027.
- Today an erasure makes the **whole** profile anonymous. It can remove identity that your
  tax records still need (#1447).
- The go-live gate checks the addendum and the recorded adoption of this version. It
  cannot check who signed, or whether the assessment is adequate.
- The scores in section 3 are **proposals**. Those of R-07 to R-13 have no reduction yet:
  the controls that would lower them are not built or not signed.
- Reports and payments to the tax office, BPJS and the bank are **outside** this DPIA. You
  assess them yourself.

Review: when a data category, a processor, a country or a rule profile changes, after a
breach, when PP 33/2026 takes effect (16 January 2027), and at least once a year.

| Field                                                      | Entry |
| ---------------------------------------------------------- | ----- |
| Controller (organization)                                  |       |
| Name of its representative                                 |       |
| Position                                                   |       |
| Version of this document that is adopted                   |       |
| Date                                                       |       |
| Decision (adopted / adopted with conditions / not adopted) |       |
| Conditions or required changes (each becomes an issue)     |       |
| Residual risks accepted (list the ids)                     |       |
| Data protection officer or contact consulted, and advice   |       |
| Signature                                                  |       |
| Lawyer who reviewed (optional)                             |       |

**Answered on 27 December 2026** (the controller still checks that it fits):

- [x] Role of the operator: variant A by default (1.5).
- [x] Legal basis per purpose (1.1); financial data is specific data (1.3).
- [x] Retention period per record (2.3).
- [x] Erasure, backups and correction (2.3, 2.4).
- [x] Breach: 72 hours, by the controller (1.5, R-12).
- [x] Platform DPIA plus addendum is enough if the controller adopts both.

**Still to be done by the controller:**

- [ ] Read section 3.2 and accept or treat each open risk of 5.1.
- [ ] Confirm that the purposes in 1.1 are its own, and add its own interest if it differs.
- [ ] Complete the [addendum](dpia-addendum-hr-payroll-template.md): headcount, locations, officer, notice.
- [ ] Sign the [processing terms](payroll-processing-terms-template.md) with the operator.
- [ ] Adopt the [breach runbook](payroll-breach-notification-runbook.md) and take part in the exercise.
- [ ] Complete the table above.

## 8. Sources

[`legal-basis-and-retention.md`](legal-basis-and-retention.md) (law, articles, what was not
read); [`hr-payroll.md`](hr-payroll.md) (2.3, 7, 10, 11, 13.2, 13.3, 17); ADR-0094,
ADR-0123, ADR-0132, ADR-0136, ADR-0137, ADR-0138, ADR-0141, ADR-0175, ADR-0201; Issues
#976, #1095, #1436 and #1447 to #1450; PR #1439.
