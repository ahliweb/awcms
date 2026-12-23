/**
 * `--color-danger-strong` and its siblings are fills that carry white text. As
 * a text colour they drop to 3.23-3.82:1 on a card in the dark theme, below the
 * 4.5:1 that WCAG asks for.
 *
 * `design:token-contrast:check` cannot see that, because it measures the pairs
 * it is told about: it listed `.admin-error` under `--color-danger` while the
 * stylesheet used `--color-danger-strong`, and error messages shipped at 3.81:1
 * (Issue #2241).
 *
 * Text and icons take `--color-X` on a card and `--color-X-on-soft` on a tint
 * (`docs/awcms/14_ui_ux_design_system.md`, the three colour roles).
 */
import { Glob } from "bun";
import { describe, expect, test } from "bun:test";

import { stripComments } from "../scripts/lib/source-text";

/** The `color` property itself, not `background-color` or `accent-color`. */
const FILL_AS_TEXT =
  /(?<![\w-])color\s*:[^;}]*var\(\s*--color-(?:primary|success|danger|info)-strong\b/g;

/** Line numbers where a fill colour is set as the text colour. */
function fillsUsedAsText(source: string): number[] {
  const css = stripComments(source);

  return [...css.matchAll(FILL_AS_TEXT)].map(
    (match) => css.slice(0, match.index).split("\n").length
  );
}

describe("the solid colours are fills, never text (Issue #2241)", () => {
  test("no stylesheet sets one as the text colour", async () => {
    const found: string[] = [];
    let files = 0;

    for await (const file of new Glob("src/**/*.{css,astro}").scan(".")) {
      files += 1;
      const lines = fillsUsedAsText(await Bun.file(file).text());
      found.push(...lines.map((line) => `${file}:${line}`));
    }

    expect(files).toBeGreaterThan(50);
    expect(found.sort()).toEqual([]);
  });

  test("the scan sees text, and leaves fills and comments alone", () => {
    expect(
      fillsUsedAsText(".a {\n  color: var(--color-danger-strong);\n}")
    ).toEqual([2]);
    expect(
      fillsUsedAsText(".a:hover{color:var( --color-info-strong)}")
    ).toEqual([1]);
    expect(
      fillsUsedAsText(
        ".a { background: var(--color-danger-strong); accent-color: var(--color-primary-strong); color: var(--color-danger); }"
      )
    ).toEqual([]);
    expect(
      fillsUsedAsText("/* color: var(--color-danger-strong) */ .a {}")
    ).toEqual([]);
  });
});
