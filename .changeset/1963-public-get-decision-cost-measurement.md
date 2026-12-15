---
"awcms": patch
---

test(seo-distribution): measure the cost of the public GET decision path (#1963, #1983).

Adds an integration test that records how many database round trips the public GET middleware decision costs per request, plus a research note (English and Indonesian) with the numbers. Test and documentation only; no runtime behavior change.
