---
"awcms": minor
---

feat(admin-ui): `RowActions` on eleven more System tables (also blog posts/pages/taxonomy/homepage/presentation/institutions and website-engagement sources), and the three shared admin components documented (Issue #1796). ABAC policies (Edit; Disable/Enable), booking resources and resource pools (Edit/Save; Delete), booking offerings (Edit; Delete) and blog ad placements (Edit; Delete) now show one primary action and a "More" menu with the destructive item last; the items keep their class hooks, so the existing handlers and confirmation dialogs are unchanged. `docs/awcms/14_ui_ux_design_system` (en/id) and the `awcms-ui-screen` skill now describe `AdminFormCard`, `RowActions` and the field/section hint pattern. No API change.
