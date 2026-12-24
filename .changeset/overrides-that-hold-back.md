---
"awcms": patch
---

fix(deps): security overrides no longer keep a package below the version that Astro and Vite ask for (#2276)

`devalue` stayed on version 5 although Astro 7 asks for version 6. A link in an Astro content collection then came out broken, without an error. `postcss` and `source-map-js` have the same correction. An override for a security fix now names the unsafe versions in its key (`"devalue@<5.9.4"`), and `bun run deps:held-back:check` fails when `bun.lock` installs a package below what is asked for.
