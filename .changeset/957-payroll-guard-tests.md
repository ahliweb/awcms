---
"awcms": patch
---

`hr_payroll`: two structural tests pin controls from the security review of Issue #957: no `Number` or `parseFloat` conversion of money in the module, and no payroll event type in the sync replication registry. No behavior changes.
