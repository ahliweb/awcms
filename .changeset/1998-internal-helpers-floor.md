---
"awcms": patch
---

fix(deps): `@astrojs/internal-helpers` resolves to `>=0.13.3` for every dependent (new `overrides` entry; the nested `0.13.2` copy under `@astrojs/markdown-satteri` is gone from `bun.lock`), and `deps:audit:check` now fails when the lockfile holds any copy of a listed package below its minimum patched version (`scripts/dependency-minimum-patched.ts`, starting with this package) (#1998).
