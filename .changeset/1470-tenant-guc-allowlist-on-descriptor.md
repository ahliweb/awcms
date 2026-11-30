---
"awcms": minor
---

test(migrations): non-tenant GUC allow-list entries declared by the module (#1470, epic #1356). New optional `ModuleDescriptor.migrationSettings` (`{ name, reason }[]`; module contract 4.18.0). `tests/migration-tenant-guc-consistency.test.ts` allows the central list (moved verbatim to `scripts/lib/module-migration-settings.ts`) plus every valid declaration. Central ceiling: the name is `awcms.<this_module_key>.<setting>` (one lowercase segment, so a module only adds settings bound to itself), never the tenant GUC, `app.*` or a `tenant` look-alike; a migration in `sql/` must really read it (stale declarations fail); no repeat of a central entry; a real reason. The tenant GUC and the central entries (`transaction_isolation`, `awcms.realtime_wake`) stay central. Nothing declared = behaviour as before.
