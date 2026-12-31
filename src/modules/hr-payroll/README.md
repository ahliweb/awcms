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

| Table                                 | Holds                                                                |
| ------------------------------------- | -------------------------------------------------------------------- |
| `awcms_hr_payroll_settings`           | the segregation-of-duties mode of the tenant (`strict` or `relaxed`) |
| `awcms_hr_compensation`               | pay versions of an employment, each with its own start date          |
| `awcms_hr_payroll_periods`            | the payroll calendar of the tenant                                   |
| `awcms_hr_payroll_deduction_types`    | kinds of deduction, each with the legal ground the tenant wrote      |
| `awcms_hr_payroll_runs`               | the header of a payroll run: state, totals and who did which step    |
| `awcms_hr_payroll_run_lines`          | what each employee is paid or charged in a run                       |
| `awcms_hr_payroll_run_events`         | every step of a run, written by a trigger, without an amount         |
| `awcms_hr_payroll_recovery_approvals` | who allowed an overpayment to be netted, under which clause          |

| Route (under `/api/v1/hr-payroll`)              | Permission                                       |
| ----------------------------------------------- | ------------------------------------------------ |
| `GET`, `POST /compensation`                     | `compensation.read`, `compensation.create`       |
| `GET /compensation/{id}`                        | `compensation.read` (with the agreed amount)     |
| `POST /compensation/{id}/approve`, `/reject`    | `compensation.approve`                           |
| `GET`, `POST /periods`                          | `periods.read`, `periods.create`                 |
| `POST /periods/{id}/void`                       | `periods.create`                                 |
| `POST /periods/{id}/lock`                       | `periods.lock`                                   |
| `GET`, `PUT /sod-policy`                        | `sod_policy.read`, `sod_policy.configure`        |
| `GET`, `POST /deduction-types`                  | `deduction_types.read`, `deduction_types.create` |
| `POST /deduction-types/{id}/publish`, `/retire` | `deduction_types.publish`                        |
| `GET /runs`, `/runs/{id}`                       | `runs.read` (totals, no person)                  |
| `GET /runs/{id}/lines`                          | `run_lines.read` (the pay of each employee)      |
| `GET /runs/{id}/events`                         | `runs.read` (who took which step)                |
| `POST /runs`, `/runs/{id}/cancel`               | `runs.create`, `runs.cancel`                     |
| `POST /runs/{id}/approve`, `/finalize`, `/pay`  | `runs.approve`, `runs.finalise`, `runs.pay`      |
| `POST /runs/{id}/reversal`                      | `runs.reverse`                                   |

**Pay rules (#958, first part).** `awcms_hr_pay_rule_sets` and `awcms_hr_pay_rule_versions`
hold effective-dated terms a tenant wrote: drafted by one person, published by another,
never changed. `domain/hr-payroll-pay-rules.ts` selects a version and computes one amount,
and stops when it cannot be certain (section 7.3 of the design). A run line can name the
published version it used (`sql/1350`); publishing writes a digest of the terms, checked
when a line names the version. No route writes them yet.
The platform ships no rates: the employer checks and publishes every rule and stays
responsible for it.

**The steps of a run (#960, first slice, `sql/1400`).** The routes create a draft, cancel,
approve, finalize, record a payment, ask for a reversal and lock a period.
`application/hr-payroll-run-lifecycle-store.ts` asks the functions of the triggers first, so
that a refusal has its own status and code; the trigger decides.

**Not here yet:** a route that calculates a run, writes a line or a rule. So today a run made
by a route can only be cancelled. The calculation, the lines, the netting of claims and the
replacement of a reversed run are later slices of #960, payout accounts #959, payslips #961. There is no admin screen. The module contains no tax rate and no rule of any country.

## The rules that make it safe

The database holds them in triggers and constraints (`sql/1151`, `sql/1153`, `sql/1154`); a handler only turns a
refusal into the right status.

- **The database writes who acted.** A stamp sent by a client is refused. The trigger
  reads a transaction-local setting that the handler fills from the session.
- **Two people per pay change.** Whoever proposes a version cannot approve it.
- **Nobody decides their own pay.** This includes another login of the same person, found
  by login, profile or principal.
- **A decided version never changes.** A correction is a new version. If several approved
  versions share a start date, the one with the highest version number is in force.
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
  published. No type is shipped.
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

## Limits to know before you use it

- **Two conditions are held by a route only, not by the database.** That a payment names the
  calculation that was read, and most of what a lock of a period needs: that it is over, that
  the earlier ones are closed, that no finalized run waits for its payment, and that in strict
  mode the person took no step in its runs.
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
