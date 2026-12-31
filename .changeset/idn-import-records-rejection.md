---
"awcms": patch
---

`bun run idn-regions:import -- --commit` records a dump that fails validation as a `rejected` dataset, with the reasons, as its documentation already said. Until now the command only printed them, so the admin screen could not show a failed import. The rejected row has its own code (`…-rejected`), so the same dump can still be imported once the cause is fixed, and a region code with an unknown shape is listed as a problem instead of ending the command with an error (#768).
