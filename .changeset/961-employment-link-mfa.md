---
"awcms": minor
---

security: `hr_workforce.employments.assign` (linking or unlinking the login that is an employee) now requires an enrolled multi-factor authentication factor (ADR-0141 section 9, #961). A holder without one gets `403 MFA_ENROLMENT_REQUIRED`, and a machine credential is refused.

**Operator action before deploying:** have every holder of this permission, the tenant `owner` included, enrol a factor at `/admin/account`, and keep `AUTH_MFA_ENABLED=true`. `bun run security:readiness` lists the holders who have not enrolled. No migration.
