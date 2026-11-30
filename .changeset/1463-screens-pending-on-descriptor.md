---
"awcms": minor
---

feat(admin): `screensPending` on the module descriptor replaces the need to edit the central screen-coverage ledger (#1463, epic #1356). New optional `ModuleDescriptor.screensPending` (`{ permission, reason }[]`, module contract 4.13.0). `admin:screen-coverage:check` reads it together with `NOT_YET_SCREENED` and applies the same shrink-only rule (a screen that claims the permission turns the gate red). Central ceiling: a descriptor may name only its own declared permissions, must give a reason, cannot repeat a key, cannot duplicate a central ledger line and cannot reclassify a `DELIBERATELY_UNSCREENED` decision. `comments` and `form_drafts` moved their five entries onto their descriptors; the gate's counts are unchanged. A deployment that declares nothing behaves exactly as before.
