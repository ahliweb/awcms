---
"awcms": patch
---

Approving a pay proposal and publishing a payroll deduction type ask for a recent step-up,
as ADR-0141 section 6 requires: a session whose last second-factor check is too old gets
403 `STEP_UP_REQUIRED` and nothing is decided. Rejecting a proposal and retiring a type
need the enrolled factor only, as before. Payroll stays switched off.
