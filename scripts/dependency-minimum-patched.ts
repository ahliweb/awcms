/**
 * Minimum patched versions for `bun run deps:audit:check` (Issue #1998).
 *
 * `bun audit` can miss an advisory that is published at repository level (the
 * advisory is not in the global database it reads), so a vulnerable copy can sit
 * in `bun.lock`, including as a NESTED copy a dependent pinned to an older range,
 * while the audit stays green. This list closes that gap for the packages named
 * here: `deps:audit:check` fails when the lockfile resolves ANY copy of one of
 * them below the minimum, whichever dependent asks for it.
 *
 * Maintained by hand. Add an entry when an advisory is fixed in a release, and
 * remove it when the package is dropped from the lockfile. The usual repair for a
 * failing entry is an `overrides` entry in `package.json` that replaces only the
 * unsafe versions (`"name@<1.2.3": "^1.2.3"`), not an edit here. A package absent
 * from the lockfile is fine.
 */
export const MINIMUM_PATCHED_VERSIONS: Readonly<Record<string, string>> = {
  // Fixed in 0.13.3; `@astrojs/markdown-satteri` asked for `^0.13.2` and kept a
  // nested 0.13.2 copy until the override (Issue #1998).
  "@astrojs/internal-helpers": "0.13.3",
  // Fixed in 8.1.0 (three moderate advisories); `svgo` and `css-select` asked for
  // `^7.0.0` until the override (Issue #2069).
  "css-what": "8.1.0",
  // Fixed in 4.1.0 (two high and four moderate advisories); `css-select` asked for
  // `^3.2.2` until the override (Issue #2242).
  domutils: "4.1.0",
  // Their overrides carry a version condition (Issue #2276). These entries fail
  // the gate if an unsafe copy still gets through.
  devalue: "5.9.4",
  postcss: "8.5.23",
  "source-map-js": "1.2.2"
};
