---
"awcms": patch
---

hardening(auth): `hashPassword` now passes its argon2id cost parameters explicitly (`PASSWORD_HASH_OPTIONS`: `m=65536,t=2,p=1`) instead of inheriting Bun's defaults. The values equal the defaults of the pinned Bun, so new hashes cost the same and every stored hash keeps verifying (the parameters are read from each hash). `tests/password-hash-parameters.test.ts` fails if the options and Bun's defaults diverge, or if the login dummy hash stops carrying the same parameters. Issue #2004.
