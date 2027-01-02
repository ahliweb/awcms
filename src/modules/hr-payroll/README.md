🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](README.id.md)

# `hr_payroll`

The payroll foundation (Issue #957), phase 3 of the `hr_*` family
([ADR-0132](../../../docs/adr/0132-hr-payroll-module-family-admission.md)). The design
is [`docs/awcms/hr-payroll.md`](../../../docs/awcms/hr-payroll.md), sections 7, 9 and 11;
this file is the map of the code.

## It is switched off

Every route answers `403 PAYROLL_DPIA_ADDENDUM_REQUIRED` until the deployment records
that the controller adopted the DPIA and its addendum (Issue #1449,
`src/modules/_shared/payroll-dpia-addendum-gate.ts`).
**Do not enter real pay data before that.** The module declares no job and no event
consumer, so nothing runs behind the switch; a test keeps it that way.

## What is here

| Table                                 | Holds                                                                           |
| ------------------------------------- | ------------------------------------------------------------------------------- |
| `awcms_hr_payroll_settings`           | the segregation-of-duties mode of the tenant (`strict` or `relaxed`)            |
| `awcms_hr_compensation`               | pay versions of an employment, each with its own start date                     |
| `awcms_hr_payout_accounts`            | the bank or wallet account a person is paid to: ciphertext, keyed hash and mask |
| `awcms_hr_payroll_periods`            | the payroll calendar of the tenant                                              |
| `awcms_hr_payroll_deduction_types`    | kinds of deduction, each with the legal ground the tenant wrote                 |
| `awcms_hr_payroll_runs`               | the header of a payroll run: state, totals and who did which step               |
| `awcms_hr_payroll_run_lines`          | what each employee is paid or charged in a run                                  |
| `awcms_hr_payroll_run_events`         | every step of a run, written by a trigger, without an amount                    |
| `awcms_hr_payroll_recovery_approvals` | who allowed an overpayment to be netted, under which clause                     |
| `awcms_hr_pay_rule_sets`              | a pay rule of the tenant: code, version date and the element of its line        |
| `awcms_hr_pay_rule_versions`          | the terms of a rule, each version with its own start date                       |
| `awcms_hr_payroll_rule_publications`  | which revision of a version was published                                       |
| `awcms_hr_payroll_rule_run_decisions` | what was decided about each affected run finalized by then                      |
| `awcms_hr_payslips`                   | one payslip per employment per run, derived by the database; immutable          |
| `awcms_hr_payslip_notes`              | correction notes appended to a payslip                                          |

| Route (under `/api/v1/hr-payroll`)                               | Permission                                                |
| ---------------------------------------------------------------- | --------------------------------------------------------- |
| `GET`, `POST /compensation`                                      | `compensation.read`, `compensation.create`                |
| `GET /compensation/{id}`                                         | `compensation.read` (with the agreed amount)              |
| `POST /compensation/{id}/approve`, `/reject`                     | `compensation.approve`                                    |
| `GET`, `POST /payout-accounts`                                   | `payout_accounts.read` (masked), `payout_accounts.update` |
| `POST /payout-accounts/{id}/approve`                             | `payout_accounts.approve`                                 |
| `POST /payout-accounts/{id}/retire`, `/payout-accounts/rekey`    | `payout_accounts.update`                                  |
| `POST /payout-accounts/{id}/reveal`                              | `payout_accounts.reveal` (one number in clear)            |
| `GET`, `POST /periods`                                           | `periods.read`, `periods.create`                          |
| `POST /periods/{id}/void`                                        | `periods.create`                                          |
| `POST /periods/{id}/lock`                                        | `periods.lock`                                            |
| `GET`, `PUT /sod-policy`                                         | `sod_policy.read`, `sod_policy.configure`                 |
| `GET`, `POST /deduction-types`                                   | `deduction_types.read`, `deduction_types.create`          |
| `POST /deduction-types/{id}/publish`, `/retire`                  | `deduction_types.publish`                                 |
| `POST /pay-rule-sets/{id}/retirement`, `/confirm`, `/withdraw`   | `rules.retire`                                            |
| `GET`, `PUT /pay-calculation-settings`                           | `rules.read`, `rules.publish`                             |
| `GET`, `POST /pay-rule-sets`                                     | `rules.read`, `rules.create`                              |
| `GET`, `POST /pay-rule-sets/{id}/versions`                       | `rules.read`, `rules.create`                              |
| `GET`, `PUT /pay-rule-sets/{id}/versions/{versionId}`            | `rules.read`, `rules.create` (its author only)            |
| `GET .../versions/{versionId}/affected-runs`, `POST .../publish` | `rules.publish`                                           |
| `GET /runs`, `/runs/{id}`                                        | `runs.read` (totals, no person)                           |
| `GET /runs/{id}/lines`                                           | `run_lines.read` (the pay of each employee)               |
| `GET /runs/{id}/events`                                          | `runs.read` (who took which step)                         |
| `POST /runs`, `/runs/{id}/cancel`                                | `runs.create`, `runs.cancel`                              |
| `POST /runs/{id}/calculate` (regular, reversal)                  | `runs.calculate`                                          |
| `GET /runs/{id}/calculation`                                     | `run_lines.read` (what it used and found)                 |
| `POST /runs/{id}/approve`, `/finalize`, `/pay`                   | `runs.approve`, `runs.finalise`, `runs.pay`               |
| `POST /runs/{id}/reversal`                                       | `runs.reverse`                                            |
| `GET /payslips?mine=true`, `GET /payslips/{id}` (own)            | none: ownership of a released payslip                     |
| `GET /payslips?runId=`, `/payslips/{id}` (others)                | `payslips.read` (totals and notes, audited)               |
| `GET /payslips/export?runId=`                                    | `payslips.export` (audited, enrolled factor, step-up)     |
| `POST /payslips/{id}/acknowledge`                                | `payslip_acknowledgements.create`                         |
| `POST /payslips/{id}/notes`                                      | `payslip_notes.create`                                    |

**Pay rules (#958).** `awcms_hr_pay_rule_sets` and `awcms_hr_pay_rule_versions`
hold effective-dated terms a tenant wrote: drafted by one person, published by another,
never changed. `domain/hr-payroll-pay-rules.ts` selects a version and computes one amount,
and stops when it cannot be certain (section 7.3 of the design). A run line can name the
published version it used (`sql/1350`); publishing writes a digest of the terms, checked
when a line names the version. A set declares the element kind and code of its line, and such
a line has to carry them (`sql/1490`).

An `earning` set states whether its line counts in the gross and the taxable base; another set can name the base its rules use. The tenant states the same for base pay and the unit of a prorated amount, and a set is retired from a date by two people (`sql/1510`). The calculation of a regular run reads them.

Whoever publishes names the revision that was read and decides, with a reason, on every
affected run that is finalized by then: `no_correction` or `correct_by_reversal`. Which
runs those are is in section 7.3 of the design; an end of the version does not shorten the
list. The database compares the decisions with the runs (`sql/1381`). A decision is a record; it
starts no reversal. **Do not name a person in a reason or a citation.**

The platform ships no rates: the employer checks and publishes every rule and stays
responsible for it.

**The steps of a run (#960, first slice, `sql/1400`).** The routes create a draft, cancel,
approve, finalize, record a payment, ask for a reversal and lock a period.
`application/hr-payroll-run-lifecycle-store.ts` asks the functions of the triggers first, so
that a refusal has its own status and code; the trigger decides.

**The calculation of a reversal (#960, second slice, `sql/1460`).**
`POST /runs/{id}/calculate` writes the negation of every line of the original and the claims,
inside the database.
**The calculation of a regular run (#960, `sql/1530`).** The same route calculates a draft or
calculated regular run: `domain/hr-payroll-run-calculation.ts` (pure, exact decimals) and
`application/hr-payroll-run-calculation-store.ts`. Base pay, then the earnings rules, then the
rest. What is not settled becomes a finding instead of a line, and a run with a finding is not
approved. Section 7.3 of the design lists the findings and the open questions. **Not here
yet:** off-cycle runs, the netting of claims, the replacement of a reversed run (later slices
of #960). There is no admin screen. The module contains no tax rate and no
rule of any country.

## The rules that make it safe

The database holds them in triggers and constraints (`sql/1151`, `sql/1153`, `sql/1154`, `sql/1240`, `sql/1381`, `sql/1391`); a handler only turns a
refusal into the right status.

- **The database writes who acted.** A stamp sent by a client is refused. The trigger
  reads a transaction-local setting that the handler fills from the session.
- **Two people per pay change.** Whoever proposes a version cannot approve it.
  Approving needs a recent step-up.
- **Nobody decides their own pay.** This includes another login of the same person, found
  by login, profile or principal.
- **A decided version never changes.** A correction is a new version. If several approved
  versions share a start date, the one with the highest version number is in force.
- **An account number is never stored readable.** Two people put an account in force, never
  the person it pays. One reveal opens one number, with a step-up, a reason, an audit row and
  a limit of 10 per login and hour. Without the two key rings nothing is stored or opened
  (`src/lib/security/payout-account-rings.ts`; rotation in section 7.1 of the design).
- **A locked period is closed.** A version that starts on or before the last day of any
  locked period is refused. Both writers take the same lock per tenant, so they cannot
  pass each other.
- **A run is checked by the database, not by its caller.** The approver neither calculated
  it, nor wrote or removed a line, nor pays it, in both modes. `strict` also separates the calculation,
  the finalization and the payment. Nobody moves a run that pays them, except to cancel it.
- **Cancelling a reversal is not open to whoever it takes money from, nor to who paid the
  original.** Who cancelled a reversal does not pay that run. The original payer may finalize
  the reversal of their own payment.
- **An approval counts for one calculation.** It names the revision it read. If a line or a
  total changed since, the approval, the finalization and the payment are refused.
- **From the approval on the lines are frozen.** Before it a line is removed
  and written again, never edited, and a removed line stays with the name of who removed it.
- **A run is corrected by a reversal, never edited.** The reversal negates every line and
  records what each person was paid. The replacement pays only the difference. What is left is
  netted later, after an approval of its own.
- **At most half of a payment is taken back**, all deductions together. The rest waits.
- **A deduction needs a legal ground.** It names a type that one person drafted and another
  published. Publishing and retiring a type need a recent step-up. No type is shipped.
- **A pay rule is published by a second person**, never by its author or last editor. Every
  affected run that is finalized by then gets a recorded decision. Publishing needs a recent
  step-up.
- **Tenant-wide holders only.** A caller confined to an office or another business scope is
  refused on every route, writes included, and the subject export withholds pay from them.
- **No support session, no machine.** A support session of a partner or of the platform is
  refused on every payroll permission, whatever role it holds, and so is a machine
  credential on every route.
- **Strict by default.** Without a row in the settings table the mode is `strict`, for
  the trigger as well as the handler. Relaxing needs a fresh step-up; tightening does not.
- **Reads leave a trace.** A read of compensation is recorded in the same transaction. If
  that fails, nothing is returned.
- **Approving, finalizing, paying and reversing a run need a recent step-up**, and an enrolled
  factor. Locking a period needs a recent step-up from a person who has a factor.
- **Changes return a receipt.** It names no amount and no employee, also on a replayed
  `Idempotency-Key`. Audit rows carry no amount either.
- **The worker has no access.** The retention job reports these tables as not counted.

**Payslips (#961, `sql/2000`, `sql/2001`).** The database derives them when a run is finalized
and releases them when the payment is recorded; there is no release step. Only the release and
the acknowledgement stamps ever change. A run already paid before `sql/2000` has none. An
employee reads their own through the login linked to the employment now; anybody else's is
`404` without `payslips.read`. Rules, limits and the open `employments.assign` question are in
section 7.6 of the design.

## Limits to know before you use it

- **Two conditions are held by a route only, not by the database.** That a payment names the
  calculation that was read, and most of what a lock of a period needs: that it is over, that
  the earlier ones are closed, that no finalized run waits for its payment, and that in strict
  mode the person took no step in its runs.
- **SQL as `awcms_app` chooses the actor.** The triggers stop a handler mistake, not a
  compromised application role. That session can also overwrite a stored account ciphertext.
- **An approver of a payout account types its number again** and sees only the last four characters. Whoever has revealed the number, under any login, may not approve it, and an account the proposer or the approver is paid to is not approved for another employee (`docs/awcms/hr-payroll.md` section 7.1). Wrong numbers are limited per login, not per account. An account another employee has is allowed after `acknowledgeSharedAccount`.
- **A payslip records the payout account approved when it was derived; a run line records none.** Finalize and pay are refused when the
  account of an employee the run pays changed after the approval (`sql/1470`,
  `docs/awcms/hr-payroll.md` section 7.2); a new run is the way out only if no money
  was sent (same section).
- **Retention of a retired account: one half is built.** The owner decided (31 December 2026): as long as the payroll records that used it, else 180 days. `hr-payroll:payout-accounts:purge` (`sql/1600`) deletes a retired account that never paid anybody after 180 days, and does nothing while payroll is switched off; one that paid, or might have, is kept, and no purge of it exists (#1447).
- **Pay rules have limits.** 200 sets per tenant, 500 versions per set, 200 affected runs
  per publication, 250 characters per reason. A draft cannot be discarded and a published
  version not withdrawn.
- **A run finalized after a publication has no decision.** Checking its rules again is part of
  finalizing a run (#960) and is not built yet.
- **The decisions and the second person are enforced for what the application sends.** Whoever
  sends SQL of their own with its database login also chooses the name they act under, and can
  publish a version without decisions (section 7.3).
- **An operator with an ordinary login of the tenant cannot be told apart.** Only a support
  session is refused. Do not give an operator `rules.publish`.
- **One calendar per tenant.** A tenant with both weekly and monthly staff is not
  supported yet: a month key is used once and periods never overlap.
- **A period cannot be edited or deleted.** Void a mistyped one while it is still open and
  add it again. A locked period, or one that any run refers to, cannot be voided. There is no
  unlock.
- **Whoever approves pay needs `compensation.read` too.** With `compensation.approve` alone
  they decide without seeing the amount.
- **In `strict` mode a person who holds two of the duties is refused at the second step**,
  not when the role is assigned. The pairs that are forbidden in both modes are refused at
  the assignment as well.
