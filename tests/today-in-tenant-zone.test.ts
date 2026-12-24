/**
 * "Today" is a date in a place. In UTC it is still yesterday in Jakarta until
 * 07:00, and a document made then would get the wrong date (Issue #2290).
 */
import { expect, test } from "bun:test";

import { dateInZone } from "../src/lib/time/zoned-formatter";

test.each([
  ["Asia/Jakarta", "2026-12-23T22:00:00Z", "2026-12-24"], // 05:00
  ["Asia/Jakarta", "2026-12-24T16:59:59Z", "2026-12-24"], // 23:59:59
  ["Asia/Jakarta", "2026-12-24T17:00:00Z", "2026-12-25"], // 00:00
  ["Asia/Jakarta", "2026-12-31T17:00:00Z", "2027-01-01"],
  ["Asia/Jakarta", "2028-02-28T17:00:00Z", "2028-02-29"],
  ["America/New_York", "2026-12-25T01:00:00Z", "2026-12-24"], // 20:00
  ["UTC", "2026-12-23T22:00:00Z", "2026-12-23"]
])("in %s, %s is on %s", (zone, instant, date) => {
  expect(dateInZone(new Date(instant), zone)).toBe(date);
});

test("no page takes today's date from UTC", async () => {
  const wrong: string[] = [];

  for (const file of new Bun.Glob("src/pages/**/*.{astro,ts}").scanSync(".")) {
    const code = await Bun.file(file).text();

    if (/new Date\(\)\s*\.toISOString\(\)\s*\.slice\(0, 10\)/.test(code)) {
      wrong.push(file);
    }
  }

  // Use `fetchTenantToday()` of the tenant_admin module.
  expect(wrong).toEqual([]);
}, 60_000);
