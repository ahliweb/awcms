---
"awcms": patch
---

Approving a pay proposal asks for a recent step-up, as ADR-0141 section 6 requires.
Publishing and retiring a payroll deduction type ask for it too. A session whose last
second-factor check is too old gets 403 `STEP_UP_REQUIRED` and nothing is decided.
Rejecting a pay proposal needs the enrolled factor only, as before. Payroll stays switched off.
