---
"awcms": patch
---

ci(integration): the real-Redis rate-limit suites now run in every PR (Issue #1540). Shard 1 of the Integration job starts an ACL-restricted Redis (`default` off, `awcms_app` with `+@read +@write -@dangerous`, the same ACL as `deploy/redis/docker-compose.yml`, password generated per run) and runs `tests/shared-rate-limit-redis.test.ts` with `REQUIRE_REDIS_TEST=1`, which makes a missing `REDIS_TEST_URL` a failure instead of a silent skip. Local runs without Redis still skip.
