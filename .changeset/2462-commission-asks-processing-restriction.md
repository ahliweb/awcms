---
"awcms": minor
---

Commission now asks whether the processing of a person is restricted (#2462, ADR-0203).

- Posting, approving, releasing and paying a commission wait for a restricted person: the
  request answers `409 PROCESSING_RESTRICTED`, and a queued intake request stays pending and is
  marked as waiting.
- New routes `GET /api/v1/hr-commission/restriction-holds` and
  `POST /api/v1/hr-commission/restriction-holds/{id}/decide` let an approver decide one waiting
  step with a reason and a legal ground. When the restriction ends the step no longer waits: a queued request
  is posted by the next run, and an approve, release or pay is requested again.
- The subject export carries these steps with the decision and the legal ground. The free text
  of the reason is withheld. The audit row of a step taken under a decision names it
  (`restrictionHoldId`).
- Migration `sql/1260` adds `awcms_hr_commission_restriction_holds` and the column
  `waiting_reason` of the intake queue.
- Contract `processing_restriction` 2.0.0 (the port returns the restriction id per person) and
  `commission_accrual` 2.1.0 (new outcomes `processing_restricted` and `restriction_unknown`).
  `createCommissionAccrualPort` now takes the restriction port.
- Payroll cannot be switched on while the coverage list says commission does not ask.
