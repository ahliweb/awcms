---
"awcms": patch
---

chore(runtime): pin Bun 1.4.5 (latest stable, released 2026-11-19) everywhere ADR-0002 requires one pin: `package.json` `packageManager`, every `setup-bun` current cell in the workflows (the 1.3.0 `engines` floor cell is unchanged), the `Dockerfile.production` base image `oven/bun:1.4.5` (index digest `sha256:3aa040e5445e...`; the image reports `bun --version` 1.4.5 and the already-patched perl-base 5.40.1-6+deb13u1, so the `apt-get upgrade` step stays as it is), the worker crontab image `oven/bun:1.4.5-alpine`, `CI_BUN_CURRENT` in `scripts/ci-local.ts`, and the family compatibility manifest and its docs. Historical measurements taken on Bun 1.4.4 keep their version. No API, schema, or event contract change; a running deployment changes only when the image is rebuilt and redeployed.
