---
"awcms": patch
---

security(hr_commission): the replay projection of the masked accrual mutations is fail-closed (Issue #1095 follow-up to #1439). A replayed `Idempotency-Key` body of `POST /api/v1/hr-commission/accruals` and `.../{id}/approve|release|pay|void` is now REBUILT as `{ success: true, data, meta: {} }`, with `data` reduced to the receipt keys (and, for `POST /accruals`, to `replayed` and `accrual`). Before, a stored body that was not an object, had no `data` key or a non-object `data`, or carried extra top-level or `data` keys was returned as stored, so the full accrual could leave in a shape the projection did not recognise. Those shapes now project to the bare `{ masked: true }` marker. No change for bodies this code writes. `docs/awcms/hr-payroll.md` (en/id) no longer lists "a replay stored before the masking returns the old full body" as a residual; the projection removed that in #1439.
