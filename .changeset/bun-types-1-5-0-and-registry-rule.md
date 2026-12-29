---
"awcms": patch
---

chore(runtime): move `@types/bun` to `^1.5.0`, the last 1.4.x pin left after the Bun 1.5.0 bump, and record in ADR-0002 (amendment) and `AGENTS.md` that the npm registry is only a reference for versions and requirements and the source of package files, and that pins follow the latest stable Bun release together in one pull request. The `engines.bun` floor (1.4.0) is unchanged. Five test helpers now handle the nullable `exitCode` that the 1.5.0 types declare. No API, schema or event contract change.
