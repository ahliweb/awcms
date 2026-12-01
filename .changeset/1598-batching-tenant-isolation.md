---
"awcms": patch
---

fix(jobs): `iterateTenantsInBatches` now isolates a thrown error per tenant (#1598). A tenant whose pass throws is recorded in the new `failedTenants` result (error class only, no message) and logged as `jobs.tenant_pass_failed`; the loop continues with the next tenant and abort semantics are unchanged. Every caller job (audit purge, workflow escalations, domain events, delegated access expiry, business scope expiry, subscription lifecycle, booking holds expiry, booking reminders, CRM follow-up) now reports the run as `partial` (non-zero exit) when any tenant failed, instead of a false success.
