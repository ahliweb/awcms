/**
 * A schedule field shows the reader's own time and gives back the stored one
 * (Issue #2278). Two forms filled it with the time in UTC and read it back as
 * local time, so every save moved the schedule by the reader's offset.
 *
 * `tests/e2e/admin-schedule-fields.e2e.ts` saves both forms in a browser.
 */
import { readFileSync } from "node:fs";

import { afterEach, describe, expect, test } from "bun:test";

import {
  childrenOf,
  nameOf,
  parseTemplate,
  type TemplateNode
} from "../scripts/lib/astro-template-text";
import {
  localDateTimeToInstant,
  showStoredDateTimes
} from "../src/lib/ui/admin-form-client";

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

describe("a stored time in a form, in the reader's timezone", () => {
  const page = globalThis as { document?: unknown };
  const before = { document: page.document, timezone: process.env.TZ };

  afterEach(() => {
    page.document = before.document;
    // `bun test` runs in UTC when nothing else is set.
    process.env.TZ = before.timezone ?? "UTC";
  });

  /** The control `starts-at` of an open form. */
  function open(timezone: string, instant?: string) {
    const control = { dataset: { instant }, defaultValue: "", value: "" };

    process.env.TZ = timezone;
    page.document = {
      querySelectorAll: () => (instant ? [control] : []),
      getElementById: () => control
    };
    showStoredDateTimes();
    // What a browser does while nobody has touched the control.
    control.value = control.defaultValue;

    return control;
  }

  test.each([
    ["Asia/Jakarta", "2031-03-05T02:15:49.988Z", "2031-03-05T09:15"],
    ["Asia/Jakarta", "2031-03-09T17:00:00.000Z", "2031-03-10T00:00"],
    ["UTC", "2031-03-05T02:15:49.988Z", "2031-03-05T02:15"],
    // The clocks go back, so 01:30 comes twice in one night.
    ["America/New_York", "2026-11-01T05:30:00.000Z", "2026-11-01T01:30"],
    ["America/New_York", "2026-11-01T06:30:00.000Z", "2026-11-01T01:30"]
  ])("%s: %s is shown as %s and saved as it was", (timezone, stored, shown) => {
    expect(open(timezone, stored).value).toBe(shown);
    expect(localDateTimeToInstant("starts-at")).toBe(stored);
  });

  test("a changed time is read in the reader's timezone", () => {
    open("Asia/Jakarta", "2031-03-05T02:15:49.988Z").value = "2031-03-06T08:00";

    expect(localDateTimeToInstant("starts-at")).toBe(
      "2031-03-06T01:00:00.000Z"
    );
  });

  test("a cleared time is no time", () => {
    open("Asia/Jakarta", "2031-03-05T02:15:49.988Z").value = "";

    expect(localDateTimeToInstant("starts-at")).toBeNull();
  });

  test("a new item has no time until the reader enters one", () => {
    const control = open("Asia/Jakarta");

    expect(localDateTimeToInstant("starts-at")).toBeNull();

    control.value = "2031-03-06T08:00";

    expect(localDateTimeToInstant("starts-at")).toBe(
      "2031-03-06T01:00:00.000Z"
    );
  });
});
