---
"awcms": minor
---

feat(modules): reasoned refusals on the module descriptor (#1467, epic #1356). New optional `ModuleDescriptor.exemptions` (`boundedByDesign`, `noSubjectData`, `grantReaders`; module contract 4.16.0). `data-lifecycle:table-coverage:check`, `subject-data:coverage:check` and `access:grant-readers:check` read the central list plus the declaration. Central ceiling (`scripts/lib/module-exemptions.ts`): the table must exist in `sql/` and be named by the module's own source, a grant reader must be an existing file inside the module's own directory, the reason must meet the central bar (120/60/60 characters), an entry appears once and never repeats a central entry or ledger line, and `identity_access` cannot declare grant readers. The grant-table lists, retired tables and the descriptor-`tableName` allowance stay central. `crm_leads` moved five bounded and two no-subject entries; the merged lists are identical to before. Nothing declared = behaviour as before.
