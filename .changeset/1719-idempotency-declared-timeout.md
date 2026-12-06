---
"awcms": patch
---

test(openapi): the Idempotency-Key reachability test no longer risks bun's 5 s default timeout on slow hosts. `reaches` now memoises its top-level answers per (pattern, file, handler), so the call-graph walk done for `reading` is not repeated by "an operation that declares the header has a handler that reads it" (about 1.46 s to under 1 ms locally). What the gate checks is unchanged (Issue #1719).
