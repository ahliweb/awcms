/**
 * "Today" is a date in a place. In UTC it is still yesterday in Jakarta until
 * 07:00, and a document made then would get the wrong date (Issue #2290).
 */
import { expect, test } from "bun:test";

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
