---
"awcms": patch
---

chore(runtime): pin Bun 1.5.0 (latest stable) everywhere ADR-0002 requires one pin: `package.json` `packageManager`, every `setup-bun` current cell in the workflows (the 1.4.0 `engines` floor cell is unchanged), the `Dockerfile.production` base and distroless runtime images (index digests re-resolved with `docker buildx imagetools inspect`; `perl-base` in the 1.5.0 base is still 5.40.1-6+deb13u1), the worker crontab image `oven/bun:1.5.0-alpine`, `CI_BUN_CURRENT`, the family compatibility manifest and the operator commands in the docs. `@types/bun` stays at `^1.4.5`. Historical measurements taken on earlier Bun versions keep their version. No API, schema or event contract change; a running deployment changes only when the image is rebuilt and redeployed.

Bun 1.5.0 now rejects the non-canonical small-order Ed25519 identity point in `crypto.verify`, which every earlier Bun accepted with the constant signature `R = B, S = 1`. `tests/webauthn-verifier.test.ts` (H1) pinned the old behaviour as a hazard; it now expects acceptance below 1.5.0 (the `engines` floor cell runs 1.4.0) and refusal from 1.5.0. The verifier itself is unchanged: its parser already refuses the key before any signature is checked.
