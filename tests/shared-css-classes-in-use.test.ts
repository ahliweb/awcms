/**
 * Every class in `src/styles/` has a user (Issue #2318).
 *
 * A rule whose class nothing names any more still goes to every screen that
 * loads the stylesheet, and takes room in the client size budget. Such rules
 * had piled up before this test existed. It names the class, so that a rule
 * goes away together with its last user.
 *
 * A class is in use when a template or a script names it in quotes. The same
 * word in a comment, as an `id`, as the name of a slot, or as a variable is not
 * a use, and neither is a rule in a `<style>` block. A class name built from
 * parts (`status-${tone}`) is not found: write the whole names in a map.
 */
import { readFileSync } from "node:fs";

import { Glob } from "bun";
import { describe, expect, test } from "bun:test";

import { stripComments } from "../scripts/lib/source-text";

/**
 * Classes without a user in this repository that stay, because screens of
 * derived repositories, which copy these stylesheets, use them. Take a class
 * off this list, and delete its rules, when no derived repository needs it.
 */
const KEPT_FOR_DERIVED_REPOSITORIES = new Set([
  "admin-chip",
  "admin-dl",
  "admin-stat-card-head",
  "admin-tile",
  "admin-toggle",
  "admin-toggle-thumb",
  "admin-toggle-track",
  "admin-toolbar-row",
  "admin-two-pane",
  "admin-two-pane-detail",
  "admin-two-pane-list",
  "skeleton"
]);

/** Where a quoted word is an id, a slot, a field name, or a link target. */
const NOT_A_CLASS =
  /\b(?:id|for|slot|name|href)=(?:"[^"\n]*"|'[^'\n]*'|\{`[^`]*`\})|\b(?:getElementById|onSubmit|onSubmitAll|slots\.has)\(\s*["'`][^"'`\n]*["'`]|#[\w-]+/g;

const QUOTED = /"[^"\n]*"|'[^'\n]*'|`[^`]*`/g;
const WORD = /(?<![\w-])[A-Za-z_][\w-]*/g;

/** The words that stand in quotes in a template or a script. */
function quotedWords(source: string): Set<string> {
  const markup = source
    .replace(/<style[\s\S]*?<\/style>/g, "")
    .replace(/<!--[\s\S]*?-->/g, "");
  const code = stripComments(markup).replace(NOT_A_CLASS, "");
  const words = new Set<string>();

  for (const [quoted] of code.matchAll(QUOTED)) {
    for (const [word] of quoted.matchAll(WORD)) words.add(word);
  }
  return words;
}

/** The classes that the selectors of a stylesheet name. */
function classesIn(css: string): Set<string> {
  const classes = new Set<string>();

  for (const [prelude] of css
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .matchAll(/[^{};]+\{/g)) {
    if (prelude.trimStart().startsWith("@")) continue;
    for (const [name] of prelude.matchAll(/(?<=\.)[A-Za-z_][\w-]*/g)) {
      classes.add(name);
    }
  }
  return classes;
}

// Read while the file loads, not inside a test: a busy machine needs more than
// the five seconds that a test may take.
const used = new Set<string>();
let sources = 0;

for (const [root, pattern] of [
  ["src", "**/*.{astro,ts,tsx}"],
  ["public", "**/*.js"]
] as const) {
  for (const path of new Glob(pattern).scanSync(root)) {
    if (path.endsWith(".generated.ts")) continue;
    sources += 1;
    for (const word of quotedWords(readFileSync(`${root}/${path}`, "utf8"))) {
      used.add(word);
    }
  }
}

const stylesheets = [...new Glob("*.css").scanSync("src/styles")]
  .sort()
  .map((name) => ({
    name,
    classes: classesIn(readFileSync(`src/styles/${name}`, "utf8"))
  }));

describe("the shared stylesheets hold no class without a user (#2318)", () => {
  test("every class is used by a template or a script, or kept for a derived repository", () => {
    // An empty search would find no unused class either.
    expect(sources).toBeGreaterThan(1500);
    expect(stylesheets.map(({ name }) => name)).toContain("admin.css");

    const unused = stylesheets.flatMap(({ name, classes }) =>
      [...classes]
        .filter((c) => !used.has(c) && !KEPT_FOR_DERIVED_REPOSITORIES.has(c))
        .sort()
        .map((c) => `${name}: .${c}`)
    );

    expect(unused).toEqual([]);
  });

  test("a class kept for a derived repository still has a rule and no user here", () => {
    const styled = new Set(stylesheets.flatMap(({ classes }) => [...classes]));
    const kept = [...KEPT_FOR_DERIVED_REPOSITORIES];

    expect(kept.filter((c) => !styled.has(c))).toEqual([]);
    expect(kept.filter((c) => used.has(c))).toEqual([]);
  });

  test("what counts as a use", () => {
    for (const source of [
      `<p class="card x">`,
      `<p class:list={["x", { "is-open": open }]}>`,
      `<Panel labelClass="x" />`,
      `row.classList.toggle("x", open);`,
      "row.className = `card x`;",
      `const TONE = { late: "x" };`
    ]) {
      expect([source, quotedWords(source).has("x")]).toEqual([source, true]);
    }
  });

  test("what does not count as a use", () => {
    for (const source of [
      `<form id="x" class="card">`,
      `<label for="x">`,
      `<a href="#x">`,
      `document.querySelector("#x");`,
      `document.getElementById("x");`,
      `onSubmit("x", async () => {});`,
      `<slot name="x" />`,
      `Astro.slots.has("x");`,
      `// the old "x" class`,
      `<!-- class="x" -->`,
      `{/* class="x" */}`,
      `<style>\n  .x { color: "x"; }\n</style>`,
      `const x = 1;`,
      `<p class="x-large">`,
      "row.className = `x-${tone}`;"
    ]) {
      expect([source, quotedWords(source).has("x")]).toEqual([source, false]);
    }
  });

  test("which classes a stylesheet names", () => {
    expect([
      ...classesIn(`
        /* .old { } */
        .a, .b:hover > .c[data-tone="d"] { margin: 0.5em; }
        @media (max-width: 47.98em) { .e { color: red; } }
        @keyframes f { 12.5% { opacity: 0.5; } }
      `)
    ]).toEqual(["a", "b", "c", "e"]);
  });
});
