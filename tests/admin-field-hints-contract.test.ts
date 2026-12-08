/**
 * Source contract for Issue #1725: a hint for a field is `.admin-field-hint`
 * tied to that field with `aria-describedby`, never a `.page-description`.
 *
 * `.page-description` is the paragraph under the page title. Used inside a form
 * it reads like page prose and is not announced with the control. A hint for a
 * field needs an id that the field (or its `<fieldset>`) names in
 * `aria-describedby`, so a screen reader reads it with the field.
 *
 * Pure source-text assertions: no database, no rendering.
 */
import { Glob } from "bun";

import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";

const VOID = new Set(["input", "br", "hr", "img", "meta", "link", "source"]);

const TAG =
  /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)\b((?:"[^"]*"|'[^']*'|\{(?:[^{}]|\{(?:[^{}]|\{[^{}]*\})*\})*\}|[^>"'{])*)(\/?)>/g;

function markupOnly(source: string): string {
  return source
    .replace(/^---[\s\S]*?\n---/, (m) => m.replace(/[^\n]/g, " "))
    .replace(/<(script|style)\b[\s\S]*?<\/\1>/g, (m) =>
      m.replace(/[^\n]/g, " ")
    );
}

function attr(attrs: string, name: string): string {
  const m = new RegExp(`${name}=(?:"([^"]*)"|'([^']*)'|\\{([^}]*)\\})`).exec(
    attrs
  );
  return m ? (m[1] ?? m[2] ?? m[3] ?? "") : "";
}

/** `file:line` of every `.page-description` element inside a `<form>`. */
export function pageDescriptionInForms(source: string, file: string): string[] {
  const markup = markupOnly(source);
  const stack: string[] = [];
  const found: string[] = [];

  for (const m of markup.matchAll(TAG)) {
    const [, close, tag, attrs = "", selfClosing] = m;
    const name = (tag ?? "").toLowerCase();

    if (close) {
      for (let i = stack.length - 1; i >= 0; i--) {
        if (stack[i] === name) {
          stack.length = i;
          break;
        }
      }
      continue;
    }

    if (
      /(^|\s)page-description($|\s)/.test(attr(attrs, "class")) &&
      stack.includes("form")
    ) {
      found.push(`${file}:${markup.slice(0, m.index).split("\n").length}`);
    }

    if (!VOID.has(name) && !selfClosing) stack.push(name);
  }

  return found;
}

/** `file:line` of every `.admin-field-hint` whose id no `aria-describedby` names. */
export function untiedFieldHints(source: string, file: string): string[] {
  const markup = markupOnly(source);
  const describedBy: string[] = [];
  const hints: { id: string; line: number }[] = [];

  for (const m of markup.matchAll(TAG)) {
    const [, close, tag, attrs = ""] = m;
    if (close) continue;
    // `describedby` is the prop CheckboxChoiceList forwards to its fieldset.
    const by =
      attr(attrs, "aria-describedby") ||
      (/^[A-Z]/.test(tag ?? "") ? attr(attrs, "describedby") : "");
    if (by) describedBy.push(by);
    if (/(^|\s)admin-field-hint($|\s)/.test(attr(attrs, "class"))) {
      hints.push({
        id: attr(attrs, "id"),
        line: markup.slice(0, m.index).split("\n").length
      });
    }
  }

  return hints
    .filter(
      ({ id }) => id === "" || !describedBy.some((value) => value.includes(id))
    )
    .map(({ line }) => `${file}:${line}`);
}

describe("Issue #1725: field hints are tied to their fields", () => {
  test("the detectors flag the bad shapes and accept the good ones", () => {
    expect(
      pageDescriptionInForms(
        `<form class="admin-form"><input id="a" /><p class="page-description">x</p></form>`,
        "a"
      )
    ).toHaveLength(1);
    expect(
      pageDescriptionInForms(
        `<section><p class="page-description">x</p></section>`,
        "a"
      )
    ).toHaveLength(0);
    expect(
      untiedFieldHints(`<p class="admin-field-hint">x</p>`, "a")
    ).toHaveLength(1);
    expect(
      untiedFieldHints(
        `<input id="a" /><p class="admin-field-hint" id="a-hint">x</p>`,
        "a"
      )
    ).toHaveLength(1);
    expect(
      untiedFieldHints(
        `<input id="a" aria-describedby="a-hint" /><p class="admin-field-hint" id="a-hint">x</p>`,
        "a"
      )
    ).toHaveLength(0);
  });

  test("no .page-description sits inside a form on a System screen", async () => {
    const offenders: string[] = [];
    let scanned = 0;
    for await (const file of new Glob("src/pages/admin/**/*.astro").scan(".")) {
      scanned++;
      offenders.push(
        ...pageDescriptionInForms(await readFile(file, "utf8"), file)
      );
    }
    expect(scanned).toBeGreaterThan(50);
    expect(offenders).toEqual([]);
  });

  test("every .admin-field-hint has an id that an aria-describedby names", async () => {
    const offenders: string[] = [];
    for await (const file of new Glob("src/pages/admin/**/*.astro").scan(".")) {
      offenders.push(...untiedFieldHints(await readFile(file, "utf8"), file));
    }
    expect(offenders).toEqual([]);
  });

  test("the choice list accepts aria-describedby for its fieldset", async () => {
    const source = await readFile(
      "src/components/CheckboxChoiceList.astro",
      "utf8"
    );
    expect(source).toContain("aria-describedby={describedby}");
  });
});
