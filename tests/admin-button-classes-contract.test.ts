/**
 * Source contract for Issue #1723: every `<button>` on a System admin screen
 * carries a button class.
 *
 * A bare `<button>` is styled ONLY inside `.admin-create-form`
 * (`.admin-create-form button`), `.pt-toolbar` and `.login-form`. Anywhere else
 * it renders as the browser's grey default control, and as a direct child of
 * the `.admin-form` flex column it stretches to the full form width. The fix is
 * a class from the vocabulary below, with the `js-*` hook kept beside it.
 *
 * Pure source-text assertions: no database, no rendering. A new button without
 * a class turns this red.
 */
import { Glob } from "bun";

import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";

/** Classes that give a button its look (admin.css / admin-screens.css). */
const STYLED_CLASS =
  /(^|[\s"'`])(btn|btn-primary|btn-secondary|btn-danger|btn-inline|module-toggle|link-button|admin-row-menu-item|omes-mc-obj|pt-[a-z]+)($|[\s"'`])/;

/** Ancestors that style every descendant button on their own. */
const STYLING_ANCESTOR = /admin-create-form|pt-toolbar|login-form/;

const VOID = new Set([
  "input",
  "br",
  "hr",
  "img",
  "meta",
  "link",
  "source",
  "area",
  "base",
  "col",
  "embed",
  "param",
  "track",
  "wbr"
]);

const TAG =
  /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)\b((?:"[^"]*"|'[^']*'|\{[^}]*\}|[^>"'{])*)(\/?)>/g;

/** Frontmatter, <script> and <style> blanked, offsets and newlines kept. */
function markupOnly(source: string): string {
  return source
    .replace(/^---[\s\S]*?\n---/, (m) => m.replace(/[^\n]/g, " "))
    .replace(/<(script|style)\b[\s\S]*?<\/\1>/g, (m) =>
      m.replace(/[^\n]/g, " ")
    );
}

/** `file:line` of every markup `<button>` with neither a button class nor a styling ancestor. */
export function unclassedButtons(source: string, file: string): string[] {
  const markup = markupOnly(source);
  const stack: { tag: string; cls: string }[] = [];
  const found: string[] = [];

  for (const m of markup.matchAll(TAG)) {
    const [, close, tag, attrs = "", selfClosing] = m;
    const name = (tag ?? "").toLowerCase();

    if (close) {
      for (let i = stack.length - 1; i >= 0; i--) {
        if (stack[i]?.tag === name) {
          stack.length = i;
          break;
        }
      }
      continue;
    }

    const cm = /class=(?:"([^"]*)"|'([^']*)'|\{([^}]*)\})/.exec(attrs);
    const cls = cm ? (cm[1] ?? cm[2] ?? cm[3] ?? "") : "";

    if (
      name === "button" &&
      !STYLED_CLASS.test(cls) &&
      !stack.some((entry) => STYLING_ANCESTOR.test(entry.cls))
    ) {
      const line = markup.slice(0, m.index).split("\n").length;
      found.push(`${file}:${line}`);
    }

    if (!VOID.has(name) && !selfClosing) stack.push({ tag: name, cls });
  }

  return found;
}

describe("Issue #1723: admin buttons carry a button class", () => {
  test("the detector flags a bare button and accepts classed / styled-ancestor ones", () => {
    expect(
      unclassedButtons(
        `<form class="admin-form"><button type="submit">x</button></form>`,
        "a"
      )
    ).toHaveLength(1);
    expect(
      unclassedButtons(`<button class="js-x" type="button">x</button>`, "a")
    ).toHaveLength(1);
    expect(
      unclassedButtons(`<button class="js-x btn-inline">x</button>`, "a")
    ).toHaveLength(0);
    expect(
      unclassedButtons(
        `<button class={a ? "btn-inline" : "btn-inline btn-inline--danger"}>x</button>`,
        "a"
      )
    ).toHaveLength(0);
    expect(
      unclassedButtons(
        `<form class="admin-create-form"><button type="submit">x</button></form>`,
        "a"
      )
    ).toHaveLength(0);
  });

  test("no <button> under src/pages/admin/** is left without a button class", async () => {
    const offenders: string[] = [];
    let scanned = 0;

    for await (const file of new Glob("src/pages/admin/**/*.astro").scan(".")) {
      scanned++;
      offenders.push(...unclassedButtons(await readFile(file, "utf8"), file));
    }

    expect(scanned).toBeGreaterThan(50);
    expect(offenders).toEqual([]);
  });

  test("a card of actions has one main button (Issue #2264)", async () => {
    for (const [file, title] of [
      ["src/pages/admin/crm-leads/[id].astro", "crm-lead-actions-title"],
      [
        "src/pages/admin/social-publishing/[id].astro",
        "social-publication-actions-title"
      ]
    ] as const) {
      const source = await readFile(file, "utf8");
      const start = source.indexOf(`aria-labelledby="${title}"`);
      expect(start).toBeGreaterThan(0);
      const card = source.slice(start, source.indexOf("</section>", start));

      expect(card.match(/btn-primary/g), file).toHaveLength(1);
    }
  });

  test("the vocabulary classes the screens rely on are defined", async () => {
    const css =
      (await readFile("src/styles/admin.css", "utf8")) +
      (await readFile("src/styles/admin-screens.css", "utf8"));

    for (const cls of [
      "btn-primary",
      "btn-secondary",
      "btn-danger",
      "btn-inline",
      "btn-inline--danger"
    ]) {
      expect(css).toContain(`.${cls}`);
    }
  });

  test("a direct-child button in .admin-form does not stretch full width", async () => {
    const css = await readFile("src/styles/admin.css", "utf8");
    expect(css).toMatch(
      /\.admin-form > \.btn-primary[\s\S]*?align-self:\s*flex-end/
    );
    expect(css).toMatch(
      /\.admin-form\s*>\s*button\[type="submit"\]:not\(\[class\*="btn"\]\)/
    );
  });
});
