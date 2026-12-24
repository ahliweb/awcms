import { expect, test } from "bun:test";

import {
  isRealDate,
  parseRealInstant
} from "../src/modules/_shared/calendar-date";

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

test.each([
  ["2026-03-01T00:30:00+07:00", "2026-02-28T17:30:00.000Z"],
  ["2026-02-28T23:30:00-05:00", "2026-03-01T04:30:00.000Z"],
  ["2028-02-29T12:00:00.250Z", "2028-02-29T12:00:00.250Z"],
  ["2026-02-28", "2026-02-28T00:00:00.000Z"]
])("%s is %s", (text, instant) => {
  expect(parseRealInstant(text).toISOString()).toBe(instant);
});

test.each([
  ["a day that month does not have", "2026-02-30T01:00:00Z"],
  ["such a day that is a real one in UTC", "2026-02-29T00:30:00+07:00"],
  ["such a day without a time", "2026-02-30"],
  ["such a day after a space", " 2026-02-30T01:00:00Z"],
  ["the year 0", "0000-01-01T00:00:00Z"],
  ["an hour 25", "2026-02-28T25:00:00Z"],
  ["a text that is no time", "tomorrow"],
  ["an empty text", ""]
])("%s is an invalid date", (_name, text) => {
  expect(parseRealInstant(text).getTime()).toBeNaN();
});
