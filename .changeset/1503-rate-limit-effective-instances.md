---
"awcms": minor
---

feat(rate-limit): the effective instance count is replicas x `APP_PROCESS_COUNT`, and above 1 `config:validate` requires Redis (Issue #1503, ADR-0172 Decision 3.2).

- `APP_INSTANCE_COUNT` keeps meaning replicas; `src/lib/server/app-process-count.ts` gains `effectiveInstanceCount` (replicas x processes, malformed reads as 1), used by `declaredInstanceCount` in `src/lib/security/rate-limit.ts` (the runtime `multi_instance_without_redis` error) and by the Redis rule in `scripts/validate-env.ts`.
- Behaviour change: `APP_PROCESS_COUNT` of 2 or more now makes `config:validate` fail without `REDIS_ENABLED=true` and `REDIS_URL`, exactly as `APP_INSTANCE_COUNT` above 1 already did. Count 1 (the default) never needs Redis, and an above-cap `APP_PROCESS_COUNT` without Redis reports both problems. The offline-LAN profile therefore stays at one process unless a local Redis is provisioned.
- Docs: `.env.example`, deployment profiles (en/id).
