---
"awcms": patch
---

chore(scripts): `scripts:inventory:generate` now runs prettier on the two scripts README copies after rewriting the inventory block, so a regeneration is lint-clean on its own. Three PRs failed the `lint` step on an unpadded table after regenerating; no runtime change.
