import { expect, test } from "bun:test";

import { isRealDate } from "../src/modules/_shared/calendar-date";

test.each(["2026-02-28", "2028-02-29", "0001-01-01", "9999-12-31"])(
  "%s is a real date",
  (date) => {
    expect(isRealDate(date)).toBe(true);
  }
);

test.each([
  ["a day that month does not have", "2026-02-30"],
  ["a day 45", "2026-12-45"],
  ["a day 0", "2026-01-00"],
  ["a month 13", "2026-13-01"],
  ["a month 0", "2026-00-10"],
  ["the year 0", "0000-01-01"],
  ["another way to write it", "2026-1-1"],
  ["a date with a time", "2026-01-01T00:00:00Z"],
  ["an empty text", ""],
  ["a number", 20260101],
  ["nothing", undefined]
])("%s is not", (_name, value) => {
  expect(isRealDate(value)).toBe(false);
});
