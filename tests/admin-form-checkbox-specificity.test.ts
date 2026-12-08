/**
 * Source-contract test for Issue #1722: a `<label class="admin-checkbox">`
 * inside `.admin-form` stacked its input above its text.
 *
 * `.admin-form label` (specificity 0,1,1) sets `flex-direction: column`; the
 * bare `.admin-checkbox` rule (0,1,0) lost that fight for the direction while
 * its `align-items: center` still applied. The checkbox rule must therefore
 * be scoped under `.admin-form` / `.admin-field` so it outranks the label rule.
 *
 * Pure source-text assertions: no database, no rendering.
 */
import { readFile } from "node:fs/promises";

import { describe, expect, test } from "bun:test";

const css = await readFile("src/styles/admin.css", "utf8");

/** Body of the first rule whose selector list contains `selector` exactly. */
function ruleBody(selector: string): string | null {
  const re = /([^{}]+)\{([^{}]*)\}/g;
  for (const m of css.matchAll(re)) {
    const selectors = (m[1] ?? "")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .split(",")
      .map((s) => s.trim());
    if (selectors.includes(selector)) return m[2] ?? "";
  }
  return null;
}

describe("Issue #1722: .admin-checkbox outranks `.admin-form label`", () => {
  for (const scope of [".admin-form", ".admin-field"]) {
    test(`${scope} .admin-checkbox lays the row out horizontally`, () => {
      const body = ruleBody(`${scope} .admin-checkbox`);
      expect(body).not.toBeNull();
      expect(body).toMatch(/flex-direction:\s*row/);
      expect(body).toMatch(/align-items:\s*flex-start/);
    });
  }

  test("the checkbox input is not stretched by the generic input rule", () => {
    const body = ruleBody(".admin-form .admin-checkbox input");
    expect(body).not.toBeNull();
    expect(body).toMatch(/width:\s*auto/);
    expect(body).toMatch(/min-height:\s*0/);
  });
});
