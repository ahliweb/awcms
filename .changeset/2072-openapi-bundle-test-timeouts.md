---
"awcms": patch
---

test(openapi): the eleven bundle-building tests in `tests/openapi-bundle.test.ts` get an explicit 30 s timeout, so a loaded CI host no longer fails them at bun:test's 5 s default; no assertion changes (#2072).
