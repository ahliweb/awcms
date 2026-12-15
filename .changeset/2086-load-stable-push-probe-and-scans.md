---
"awcms": patch
---

test: the half-open push probe test waits for the probe to reach the push service instead of a fixed 20 ms, and it plus the consumer-contract and transaction-swallow scan tests get an explicit 30 s timeout, so a loaded CI host no longer fails them; no assertion or runtime changes (#2086).
