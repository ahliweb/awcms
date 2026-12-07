---
"awcms": minor
---

feat(admin-ui): sidebar sections declared by module descriptors (Issue #1779, module contract 4.20.0). `ModuleNavigationEntry` gains `sectionLabelKey`, `sectionLabel` (English text, also the gettext msgid) and `sectionScope: "shared"`. The shell renders one `<details>` fold per section through the new `AdminSidebarGroup.astro`, with no product-specific code; a module that declares no section renders exactly as before. Presentation only: no `requiredPermission`, route, guard or tenant-module filter changes, and `tests/sidebar-sections.test.ts` proves the visible paths are identical before and after grouping for a spread of permission sets. `APP_BUDGET_BYTES` +573 B and `PER_FILE_CSS_BUDGET_BYTES` +465 B for the six `.admin-sidebar-subgroup*` rules. No migration, no API change.
