---
"awcms": patch
---

ci(db): gate new single-column foreign keys between tenant-scoped tables. A catalog test reads `pg_constraint` after migrating and fails for any new `child(col) -> parent(id)` key where both tables carry `tenant_id`, unless it is in the shrink-only ledger `scripts/lib/tenant-scoped-fk-ledger.ts` (62 existing keys, two deliberate cross-tenant entries with reasons). New keys must be composite `(tenant_id, id)` or use a same-tenant trigger. Adds regression tests that a parent id from another tenant is answered exactly like a missing id on the comments, blog, theming, workflow and role paths. No schema or runtime behaviour change.
