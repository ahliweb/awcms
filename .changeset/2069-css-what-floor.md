---
"awcms": patch
---

fix(deps): `css-what` resolves to `>=8.1.0` for every dependent (new `overrides` entry), closing three moderate advisories reached through `astro > svgo > css-select`, and `scripts/dependency-minimum-patched.ts` lists `css-what` at 8.1.0 so a lockfile copy below it fails `deps:audit:check` (#2069).
