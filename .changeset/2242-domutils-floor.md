---
"awcms": patch
---

fix(deps): `domutils` resolves to `>=4.1.0` for every dependent (new `overrides` entry), closing two high and four moderate advisories reached through `astro > svgo > css-select`, and `scripts/dependency-minimum-patched.ts` lists `domutils` at 4.1.0 so a lockfile copy below it fails `deps:audit:check` (#2242).
