---
"awcms": patch
---

chore(edge-cache): pin `varnish:9.1.1` (9.1 LTS, supported until 2028-04-30) instead of 7.5, which no longer receives security fixes (ADR-0199, Issue #2220). The VCL and the cache rules do not change. A running deployment keeps its image until the operator recreates the Varnish container; its cache starts empty after that.
