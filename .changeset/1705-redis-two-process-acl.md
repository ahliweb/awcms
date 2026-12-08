---
"awcms": patch
---

test(rate-limit): the two-process effective-instances case now runs against the ACL-restricted Redis in CI shard 1 (Issue #1705). Root cause was the test environment, not production: the test set its own `REDIS_KEY_PREFIX`, so `buildRedisKey` produced keys outside the shipped ACL pattern `~awcms:*`, Redis denied them and the limiter failed open (by design, ADR-0066) without printing verdicts. The test now uses the production prefix `awcms` (isolation via a unique key), and under `REQUIRE_REDIS_TEST=1` a missing `REDIS_TEST_URL` fails instead of skipping.
