// @e2e-wave: write
/**
 * A field that offers "today" offers the date in the tenant's time zone, not in
 * UTC (Issue #2290). In Jakarta the two differ every day until 07:00.
 *
 * The test gives the tenant a zone in which it is another day than in UTC, so
 * it does not depend on the hour of the run. Only these two screens read the
 * tenant's zone, so the change does not disturb other tests.
 */
import { test, expect } from "@playwright/test";

const seeded = Boolean(
  process.env.E2E_TENANT_ID &&
  process.env.E2E_LOGIN_IDENTIFIER &&
  process.env.E2E_PASSWORD
);

const SETTINGS = "/api/v1/settings";

function isoDate(day: number): string {
  return new Date(day * 86_400_000).toISOString().slice(0, 10);
}

test("the date fields of a new document and of the tax report offer today in the tenant's zone", async ({
  page
}) => {
  test.skip(!seeded, "requires a seeded tenant");

  // Kiritimati (UTC+14) is a day ahead from 10:00 UTC, Pago Pago (UTC-11) is a
  // day behind until 11:00 UTC. The switch at 10:30 leaves half an hour, so the
  // expected date cannot change while the test runs.
  const days = Date.now() / 86_400_000;
  const utcToday = Math.floor(days);
  const ahead = days - utcToday >= 10.5 / 24;
  const zone = ahead ? "Pacific/Kiritimati" : "Pacific/Pago_Pago";
  const today = utcToday + (ahead ? 1 : -1);

  const before = await page.request.get(SETTINGS);
  expect(before.status()).toBe(200);
  const { timezone } = (await before.json()).data;

  const changed = await page.request.patch(SETTINGS, {
    data: { timezone: zone }
  });
  expect(changed.status()).toBe(200);

  try {
    await page.goto("/admin/procurement?view=documents");
    await expect(page.locator("#document-date")).toHaveValue(isoDate(today));

    await page.goto("/admin/tax?view=report");
    await expect(page.locator("#report-to")).toHaveValue(isoDate(today));
    await expect(page.locator("#report-from")).toHaveValue(isoDate(today - 29));
  } finally {
    await page.request.patch(SETTINGS, { data: { timezone } });
  }
});
