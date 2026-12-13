---
"awcms": patch
---

fix(data-lifecycle): retention sweeps now cover suspended and inactive tenants (Issue #1939, epic #1397). The audit-log, comments, email/form-draft/object/push queue, visitor-analytics, archive, media-registry and anonymisation jobs enumerated only `status = 'active'` tenants, so a tenant nobody was looking at kept personal data past its window. They now walk every tenant through the new `fetchRetentionTenants` helper; retention predicates, the database retention floor and legal holds still bound what is deleted. Dispatch and expiry jobs keep the active-only list. `tests/retention-tenant-coverage.test.ts` classifies every retention entrypoint so a new one cannot silently filter by status.
