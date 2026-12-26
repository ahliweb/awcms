---
"awcms": patch
---

perf(scripts): `sensitive-reads:check` removes the comments of each source file once per run instead of about ten times. What it reports does not change. The unit test that runs the same scan had grown past its limit of 5 seconds on one machine; it now has its own limit of 30 seconds.
