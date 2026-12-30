---
"awcms": patch
---

`bun run idn-regions:import -- --commit` records a dump that fails validation as a `rejected` dataset, with the reasons, as its documentation already said. Until now the command only printed them, so the admin screen could not show a failed import (#768).
