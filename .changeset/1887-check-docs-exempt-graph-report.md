---
"awcms": patch
---

chore(docs-check): `scripts/check-docs.mjs` exempts the generated `graphify-out/GRAPH_REPORT.md` from the markdown link checks (Issue #1887). The report copies node labels verbatim from source document headings, including relative links that are relative to the SOURCE file, so checking them in the report only produced false positives; the report's content stays guarded by `graph:artifacts:check`. The knowledge graph is rebuilt for the current corpus with every community labelled.
