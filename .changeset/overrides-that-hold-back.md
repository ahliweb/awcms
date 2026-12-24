---
"awcms": patch
---

fix(deps): three security overrides no longer keep a package below the version that Astro and Vite ask for (#2276)

`devalue` stayed on version 5 although Astro 7 asks for version 6. A link in an Astro content collection would then come out broken, without an error. `postcss` and `source-map-js` have the same correction. These three overrides now name the unsafe versions in their key (`"devalue@<5.9.4"`), and `bun run deps:held-back:check` fails when `bun.lock` installs a package below what is asked for.
