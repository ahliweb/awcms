---
"awcms": minor
---

feat(admin-ui): sidebar tools — menu filter, "Show all", "Collapse all" and closed folds remembered per browser (Issue #1780, amends ADR-0120). New browser module `src/lib/ui/admin-sidebar-tools.ts`, loaded by the layout's existing script; the tools ship `hidden` and are revealed by it, so without script the menu is unchanged. The filter opens every fold holding a match and shows an empty message; only folds a person CLOSED are kept, in `localStorage` (key `awcms:admin-sidebar:closed:v1`, closed keys only, never sent to the server, no personal data, every access guarded); the fold holding the current page always opens and "Collapse all" never closes it. Section and type folds carry `data-sidebar-key` (`ComposedModuleGroup.sectionKey`). ADR-0120 is amended in the same change (en/id). `APP_BUDGET_BYTES` +3,661 B and `PER_FILE_CSS_BUDGET_BYTES` +923 B. Four new msgids in `locales/en.po`/`id.po`. No migration, no API change.
