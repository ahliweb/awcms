---
"awcms": patch
---

security(rate-limit): the shared Redis counter now always carries a bounded lifetime and refunds can no longer mint allowance (Issue #1540). The charge sends `INCR` and `PEXPIRE <window> NX` in the same batch (previously a separate, swallowed `PEXPIRE` could fail and leave a counter that never expired; keys left that way heal on their next hit, no flush). `refundSharedRateLimit` now only decrements an existing counter above zero (a bare `DECR` created a TTL-less -1 key after expiry and could go below zero), and its four callers pass the instant they charged so a refund cannot land in the next window. No Lua/MULTI: the shipped Redis ACL (`+@read +@write -@dangerous`) denies both. Fail-open, 429 shape, local mode and auth anti-oracle are unchanged. New real-Redis test file is skipped unless `REDIS_TEST_URL` is set.
