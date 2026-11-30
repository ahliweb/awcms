---
"awcms": minor
---

feat(admin): sidebar label and icon declared on descriptor navigation entries (#1462, epic #1356). New optional `ModuleNavigationEntry.label` (the English text and msgid; module contract 4.12.0); `icon` was already honoured and now must name a glyph the icon set has. `sidebar-menu.ts` reads the declared label with the central `SIDEBAR_LABELS` table winning when it has the key; `tests/admin-navigation-registry.test.ts` and `tests/i18n-sidebar-labels.test.ts` read both sources and fail on a contradiction, a blank label, an entry with no label, an unknown glyph, or an undeclared msgid. `form_drafts`, `site_search`, `newsletter` and `site_profile` moved their label and icon onto their own descriptors; the rendered sidebar is byte-identical (verified against main). Nothing declared = central tables decide, as before.
