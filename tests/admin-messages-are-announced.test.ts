/**
 * A message that a script shows is announced by a screen reader (Issue #2257).
 *
 * `messageBox().show()` writes the text and removes `hidden`, nothing more.
 * Whether anyone hears it is up to the element: `role="alert"` for an error,
 * `role="status"` for any other result, or `aria-live` (WCAG 2.2 SC 4.1.3). Axe
 * has no rule for this, and eleven messages on six admin screens were silent.
 *
 * A message is an element whose id a script gives to `messageBox()`, or a hidden
 * element with an error class. The second finds the boxes whose id is put
 * together at run time and the ones that a script reaches in another way.
 */
import { Glob } from "bun";
import { describe, expect, test } from "bun:test";

import {
  childrenOf,
  nameOf,
  parseTemplate,
  type TemplateNode
} from "../scripts/lib/astro-template-text";
import { stripComments } from "../scripts/lib/source-text";

const BOX_ID = /\bmessageBox\(\s*"([^"]+)"/g;
const ERROR_CLASS = /(?:^|[\s-])error(?:\s|$)/;

/** Where the palette and the menu filter say that nothing matches. */
const OTHER_IDS = ["admin-palette-status", "admin-sidebar-status"];

/** The attributes of an element; the value of an expression reads as "". */
function attributesOf(element: TemplateNode): Map<string, string> {
  return new Map(
    childrenOf(element)
      .filter((node) => node.type === "JSXAttribute")
      .map((node) => {
        const value = (node.value as TemplateNode | null)?.value;
        return [nameOf(node), typeof value === "string" ? value : ""];
      })
  );
}

/** The messages of a template, and whether each of them is announced. */
function messagesOf(
  source: string,
  boxIds: ReadonlySet<string>
): { id: string; isAnnounced: boolean }[] {
  const messages: { id: string; isAnnounced: boolean }[] = [];

  const visit = (node: TemplateNode): void => {
    if (node.openingElement) {
      const attributes = attributesOf(node.openingElement);
      const id = attributes.get("id") ?? "";
      const className = attributes.get("class") ?? "";

      if (
        boxIds.has(id) ||
        (attributes.has("hidden") && ERROR_CLASS.test(className))
      ) {
        messages.push({
          id: id || `.${className}`,
          isAnnounced:
            ["alert", "status"].includes(attributes.get("role") ?? "") ||
            attributes.has("aria-live")
        });
      }
    }

    childrenOf(node).forEach(visit);
  };

  visit(parseTemplate(source));

  return messages;
}

const silentIn = (source: string, ...boxIds: string[]): string[] =>
  messagesOf(source, new Set(boxIds))
    .filter(({ isAnnounced }) => !isAnnounced)
    .map(({ id }) => id);

describe("a message that a script shows", () => {
  test("is announced through a role or a live region on the element", () => {
    const page = `<div>
      <p id="a" hidden />
      <p id="b" role="alert" hidden />
      <p id="c" role="status" hidden />
      <p id="d" aria-live="polite" />
      <p id="e" role="note" hidden />
      {canEdit && <p id="f" class="admin-note" hidden></p>}
    </div>`;

    expect(silentIn(page, "a", "b", "c", "d", "e", "f")).toEqual([
      "a",
      "e",
      "f"
    ]);
  });

  test("is found by its error class when no script names the id", () => {
    const page = `<div>
      <p class="form-error" id="x" hidden />
      <p class="reason-panel-error" data-hook hidden></p>
      <p class="admin-create-error" role="alert" id={name} hidden />
      <p class="admin-error">{loadError}</p>
      <p class="error-list-heading" hidden />
    </div>`;

    expect(silentIn(page)).toEqual(["x", ".reason-panel-error"]);
  });

  test("is announced on every page of this repository", async () => {
    const boxIds = new Set(OTHER_IDS);
    const templates = new Map<string, string>();

    for await (const file of new Glob("src/**/*.{astro,ts}").scan(".")) {
      const source = await Bun.file(file).text();
      if (file.endsWith(".astro")) templates.set(file, source);
      for (const [, id] of stripComments(source).matchAll(BOX_ID))
        boxIds.add(id!);
    }

    const silent: string[] = [];
    const found = new Set<string>();

    for (const [file, source] of templates) {
      for (const { id, isAnnounced } of messagesOf(source, boxIds)) {
        found.add(id);
        if (!isAnnounced) silent.push(`${file} ${id}`);
      }
    }

    expect(silent.sort()).toEqual([]);
    // An id without an element is a message that nobody sees or hears.
    expect([...boxIds].filter((id) => !found.has(id))).toEqual([]);
    expect(boxIds.size).toBeGreaterThan(100);
  });
});
