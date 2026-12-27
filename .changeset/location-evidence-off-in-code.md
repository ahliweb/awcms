---
"awcms": patch
---

Location attendance evidence cannot run until a granted erasure request reaches it (#2401, ADR-0138).

- Switching it on answers `409 GEOLOCATION_ERASURE_NOT_LINKED`. Switching it off works as before.
- A tenant whose switch is already on stops producing verdicts at this upgrade. Attendance is still recorded, the employee's notice answers "off", and no acknowledgment is taken. Stored verdicts keep their retention, and legal holds are not touched.
- `security:readiness` warns with the number of such tenants, or says "Not checked" when it cannot read them.

#2402 lifts the block.

The payroll line of `security:readiness` counts per tenant, and says "Not checked" when a tenant cannot be read.
