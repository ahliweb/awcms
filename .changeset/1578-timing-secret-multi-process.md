---
"awcms": patch
---

fix(config): `COMMENTS_TIMING_SECRET` is required when the effective instance count (`APP_INSTANCE_COUNT` x `APP_PROCESS_COUNT`) is above 1 (Issue #1578, ADR-0172 Decision 3.2). Without it each process signs the comment-form timing token with its own ephemeral key, so a token minted by one process is rejected by another. `config:validate` now fails closed for an empty or placeholder secret (including `replace-me`, matching the runtime) at count above 1; count 1 behaves exactly as before. Docs: `.env.example`.
