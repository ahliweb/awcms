/**
 * The time window and the time budget of a text search (Issue #1966): the range
 * parser the two list endpoints share, the refusal of an unbounded search at the
 * data layer, and the screen default. No database; the statement budget itself is
 * exercised in `tests/integration/audit-events-search-paging.integration.test.ts`.
 */
import { describe, expect, test } from "bun:test";

import {
  SEARCH_DEFAULT_WINDOW_DAYS,
  SEARCH_STATEMENT_TIMEOUT_MS,
  SearchWindowRequiredError,
  assertSearchWindow,
  defaultSearchWindowStart,
  parseSearchTimeRange,
  searchTimeRangeMessage
} from "../src/modules/_shared/search-window";

describe("parseSearchTimeRange", () => {
  test("without q, absent bounds are fine and both are optional", () => {
    expect(parseSearchTimeRange(null, null, false)).toEqual({
      ok: true,
      range: { from: null, to: null }
    });
    expect(parseSearchTimeRange("", "  ", false)).toEqual({
      ok: true,
      range: { from: null, to: null }
    });
  });

  test("with q, `from` is required, and `to` stays optional", () => {
    expect(parseSearchTimeRange(null, null, true)).toEqual({
      ok: false,
      reason: "from_required"
    });
    expect(parseSearchTimeRange("", "2026-07-01", true)).toEqual({
      ok: false,
      reason: "from_required"
    });

    const result = parseSearchTimeRange("2026-07-01T00:00:00Z", null, true);

    expect(result).toEqual({
      ok: true,
      range: { from: new Date("2026-07-01T00:00:00Z"), to: null }
    });
  });

  test("accepts a date and a date-time with a zone, never a local time", () => {
    for (const good of [
      "2026-07-01",
      "2026-07-01T10:30Z",
      "2026-07-01T10:30:15Z",
      "2026-07-01T10:30:15.123456Z",
      "2026-07-01T10:30:15+07:00"
    ]) {
      expect(parseSearchTimeRange(good, null, true).ok).toBe(true);
    }

    for (const bad of [
      "yesterday",
      "2026-07-01T10:30:15",
      "2026-07-01 10:30:15Z",
      "01/07/2026",
      "2026-13-01",
      "2026-07-32",
      "2026-06-31",
      "2026-06-31T00:00:00Z",
      "1782864000"
    ]) {
      expect(parseSearchTimeRange(bad, null, true)).toEqual({
        ok: false,
        reason: "invalid_from"
      });
    }

    expect(parseSearchTimeRange("2026-07-01", "tomorrow", true)).toEqual({
      ok: false,
      reason: "invalid_to"
    });
  });

  test("a range that ends before it starts is refused; equal bounds are allowed", () => {
    expect(
      parseSearchTimeRange("2026-07-02T00:00:00Z", "2026-07-01T00:00:00Z", true)
    ).toEqual({ ok: false, reason: "from_after_to" });
    expect(
      parseSearchTimeRange("2026-07-01T00:00:00Z", "2026-07-01T00:00:00Z", true)
        .ok
    ).toBe(true);
  });

  test("every failure has a message that names the parameter", () => {
    expect(searchTimeRangeMessage("from_required")).toContain("from");
    expect(searchTimeRangeMessage("invalid_from")).toContain("from");
    expect(searchTimeRangeMessage("invalid_to")).toContain("to");
    expect(searchTimeRangeMessage("from_after_to")).toContain("after");
  });
});

describe("the data-layer guard and the screen default", () => {
  test("a search without a lower bound throws; a list, or a bounded search, does not", () => {
    expect(() => assertSearchWindow(true, null)).toThrow(
      SearchWindowRequiredError
    );
    expect(() => assertSearchWindow(true, undefined)).toThrow(
      SearchWindowRequiredError
    );
    expect(() => assertSearchWindow(false, null)).not.toThrow();
    expect(() => assertSearchWindow(true, new Date())).not.toThrow();
  });

  test("a screen searches the last SEARCH_DEFAULT_WINDOW_DAYS days", () => {
    const now = new Date("2026-12-11T00:00:00Z");

    expect(defaultSearchWindowStart(now).toISOString()).toBe(
      "2026-11-11T00:00:00.000Z"
    );
    expect(SEARCH_DEFAULT_WINDOW_DAYS).toBe(30);
  });

  test("the search statement budget is tighter than the 15 s connection default", () => {
    expect(SEARCH_STATEMENT_TIMEOUT_MS).toBe(3000);
  });
});
