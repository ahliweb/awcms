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

| Table                       | Holds                                                                |
| --------------------------- | -------------------------------------------------------------------- |
| `awcms_hr_payroll_settings` | the segregation-of-duties mode of the tenant (`strict` or `relaxed`) |
| `awcms_hr_compensation`     | pay versions of an employment, each with its own start date          |
| `awcms_hr_payroll_periods`  | the payroll calendar of the tenant                                   |

| Route (under `/api/v1/hr-payroll`)           | Permission                                        |
| -------------------------------------------- | ------------------------------------------------- |
| `GET`, `POST /compensation`                  | `compensation.read`, `compensation.create`        |
| `GET /compensation/{id}`                     | `compensation.read` (the only one with an amount) |
| `POST /compensation/{id}/approve`, `/reject` | `compensation.approve`                            |
| `GET`, `POST /periods`                       | `periods.read`, `periods.create`                  |
| `POST /periods/{id}/void`                    | `periods.create`                                  |
| `GET`, `PUT /sod-policy`                     | `sod_policy.read`, `sod_policy.configure`         |

**Not here yet:** runs and lines (the next pull request of #957), calculation (#958),
payout accounts (#959), approval and payment of a run (#960), payslips (#961) and any
admin screen. The module contains no tax rate and no rule of any country.

## The rules that make it safe

The database holds them in triggers and constraints (`sql/1151`); a handler only turns a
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
- **No support session, no machine.** A support session of a partner or of the platform is
  refused on every payroll permission, whatever role it holds, and so is a machine
  credential on every route.
- **Strict by default.** Without a row in the settings table the mode is `strict`, for
  the trigger as well as the handler. Relaxing needs a fresh step-up; tightening does not.
- **Reads leave a trace.** A read of compensation is recorded in the same transaction. If
  that fails, nothing is returned.
- **Changes return a receipt.** It names no amount and no employee, also on a replayed
  `Idempotency-Key`. Audit rows carry no amount either.
- **The worker has no access.** The retention job reports these tables as not counted.

## Limits to know before you use it

- **One calendar per tenant.** A tenant with both weekly and monthly staff is not
  supported yet: a month key is used once and periods never overlap.
- **A period cannot be edited or deleted.** Void a mistyped one while it is still open and
  add it again. A locked period cannot be voided.
- **Whoever approves pay needs `compensation.read` too.** With `compensation.approve` alone
  they decide without seeing the amount.
- The mode does not bind anything yet, because there is no run to check. The conflicting
  permissions are already refused when roles are assigned.
