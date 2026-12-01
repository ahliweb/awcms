---
"awcms": patch
---

docs(adr): the Indonesian ADR index (`docs/adr/README.id.md`) now links each ADR's Indonesian mirror (`.id.md`) instead of the English source, for every ADR that has one (Issue #1519). `tests/adr-index-integrity.test.ts` gains an assertion that fails when the Indonesian index links an English file whose mirror exists.
