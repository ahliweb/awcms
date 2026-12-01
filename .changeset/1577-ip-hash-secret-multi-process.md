---
"awcms": patch
---

fix(config): `AUTH_IP_HASH_SECRET` is required when the effective instance count (`APP_INSTANCE_COUNT` x `APP_PROCESS_COUNT`) is above 1 (Issue #1577, ADR-0172 Decision 3.2). Without it each process generates its own ephemeral IP-hash key, so the same address hashes differently per process. `config:validate` now fails closed for an empty or placeholder secret at count above 1; count 1 (the default) behaves exactly as before. Docs: `.env.example`, configuration reference (en/id).
