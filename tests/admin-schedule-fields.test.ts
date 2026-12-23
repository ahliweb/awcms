/**
 * A schedule field shows the reader's own time and gives back the stored one
 * (Issue #2278). Two forms filled it with the time in UTC and read it back as
 * local time, so every save moved the schedule by the reader's offset.
 *
 * `tests/e2e/admin-schedule-fields.e2e.ts` saves both forms in a browser.
 */
import { readFileSync } from "node:fs";

import { describe, expect, test } from "bun:test";

import {
  childrenOf,
  nameOf,
  parseTemplate,
  type TemplateNode
} from "../scripts/lib/astro-template-text";

/** The attributes of every `datetime-local` control, by name. */
function dateTimeControls(source: string): Map<string, unknown>[] {
  const read = (node: TemplateNode): Map<string, unknown>[] => {
    const inside = childrenOf(node).flatMap(read);
    if (nameOf(node.openingElement?.name) !== "input") return inside;

    const attributes = new Map(
      childrenOf(node.openingElement!)
        .filter((child) => child.type === "JSXAttribute")
        .map((attribute) => [
          nameOf(attribute.name),
          (attribute.value as TemplateNode | null)?.value
        ])
    );

    return attributes.get("type") === "datetime-local"
      ? [attributes, ...inside]
      : inside;
  };

  return read(parseTemplate(source));
}

describe("a datetime-local control", () => {
  const controls = [...new Bun.Glob("src/**/*.astro").scanSync()]
    .sort()
    .flatMap((file) => {
      const source = readFileSync(file, "utf8");

      return dateTimeControls(source).map((attributes) => ({
        name: `${file} #${attributes.get("id")}`,
        attributes,
        source
      }));
    });

  test("exists, so that the scan below cannot pass on nothing", () => {
    expect(controls.length).toBeGreaterThan(4);
  });

  test("is never filled by the server, which does not know the reader's timezone", () => {
    expect(
      controls
        .filter(({ attributes }) => attributes.has("value"))
        .map(({ name }) => name)
    ).toEqual([]);
  });

  test("is filled by the page script when it holds a stored time", () => {
    expect(
      controls
        .filter(
          ({ attributes, source }) =>
            attributes.has("data-instant") &&
            !source.includes("showStoredDateTimes();")
        )
        .map(({ name }) => name)
    ).toEqual([]);
  });
});
