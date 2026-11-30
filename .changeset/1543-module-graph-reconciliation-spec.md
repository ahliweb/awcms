---
"awcms": patch
---

docs(architecture): specification for reconciling declared and actual module dependency graphs (Refs #1543). Continues the merged research proposal with a verified reading of the eight existing gates, a measured reconciliation on one commit (88 actual module edges, 3 missed by the boundary test's regex, one hidden source cycle covered by an exception, three mutation runs), six targeted gaps, an exception register shape, labeled-fixture, precision/recall, mutation and CI-overhead design. Documentation only: no code, fixture, dependency or gate change.
