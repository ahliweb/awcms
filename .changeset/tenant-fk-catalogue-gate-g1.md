---
"awcms": patch
---

ci(db): tenant foreign-key catalogue gate G1 (#1747, from the #1544 research). `tests/integration/tenant-fk-catalogue.integration.test.ts` reads `pg_class` and `pg_constraint` of a migrated database and fails for a table with no module owner in the new `scripts/lib/table-ownership-registry.ts` (all 286 tables declared, including the 17 with no literal writer), a registry owner that contradicts the module that writes the table, a foreign key between tenant-scoped tables that is neither tenant-paired composite nor in the #1640 ledger, a new module-to-module owner pair outside `CROSS_OWNER_FK_PAIRS` (37 today), and an `ON DELETE CASCADE` across owners without a reasoned `CASCADE_EXCEPTIONS` entry (the 16 deliberate OMES cascades to `awcms_tenants` are recorded there). A database-free unit file proves every rule by planted mutation. No schema or runtime behaviour change.
