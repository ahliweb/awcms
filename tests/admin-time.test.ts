/**
 * The words of a stored time on an admin screen (Issue #2261). `AdminTime.astro`
 * renders `formatUtcDateTime()`; `tests/astro-template-times.test.ts` keeps raw
 * times out of the templates and the page scripts.
 */
import { afterEach, describe, expect, test } from "bun:test";

import { formatUtcDateTime, SUPPORTED_LOCALES } from "../src/lib/i18n";
import { utcDateTime } from "../src/lib/ui/admin-form-client";

const STORED = "2026-12-23T03:41:44.498Z";

describe("formatUtcDateTime", () => {
  test("writes a date in the reader's language, with its zone", () => {
    expect(formatUtcDateTime("en", STORED)).toBe("23 Dec 2026, 03:41 UTC");
    expect(formatUtcDateTime("id", STORED)).toBe("23 Des 2026, 03.41 UTC");
  });

  test("also reads the text form that PostgreSQL gives", () => {
    expect(formatUtcDateTime("en", "2026-12-23 10:41:44.498123+07")).toBe(
      "23 Dec 2026, 03:41 UTC"
    );
  });

  test("shows a dash without a zone when there is no time", () => {
    expect(formatUtcDateTime("en", "")).toBe("—");
  });
});

describe("utcDateTime, for a list that a page script redraws", () => {
  const page = globalThis as { document?: unknown };
  const before = page.document;

  afterEach(() => {
    page.document = before;
  });

  test.each(SUPPORTED_LOCALES)(
    "keeps the words that the server wrote (%s)",
    (locale) => {
      page.document = { documentElement: { lang: locale } };

      expect(utcDateTime(STORED)).toBe(
        formatUtcDateTime(locale, STORED, { timeStyle: "medium" })
      );
    }
  );
});
