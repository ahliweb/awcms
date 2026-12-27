// @e2e-wave: read
/**
 * The social link rows of the site profile have names (Issue #2234).
 *
 * The rows are built by the page's script. Each held two inputs named only by
 * their placeholder and a button called "Remove", the same in every row.
 *
 * Read wave: rows are added and removed in the page; nothing is saved.
 */
import { test, expect, type Page } from "./support/e2e-read-wave";

const seeded = Boolean(
  process.env.E2E_TENANT_ID &&
  process.env.E2E_LOGIN_IDENTIFIER &&
  process.env.E2E_PASSWORD
);

const TEXTS = {
  en: {
    platform: "Platform",
    url: "Link (URL)",
    remove: (n: number) => `Remove social profile ${n}`
  },
  id: {
    platform: "Platform",
    url: "Tautan (URL)",
    remove: (n: number) => `Hapus profil sosial ${n}`
  }
} as const;

async function addRows(page: Page, count: number): Promise<void> {
  const rows = page.locator("#profile-social-links .social-link-row");
  const before = await rows.count();

  // "Add" is wired by the page's deferred module: a click before it has run is
  // discarded, so it is repeated until the first new row exists.
  await expect(async () => {
    await page.locator("#profile-add-social").click();
    expect(await rows.count()).toBeGreaterThan(before);
  }).toPass({ timeout: 15_000 });

  while ((await rows.count()) < before + count) {
    await page.locator("#profile-add-social").click();
  }
}

test.describe("social link rows are labelled (Issue #2234)", () => {
  test.skip(
    !seeded,
    "requires a seeded tenant and a signed-in owner — CI e2e-smoke provides both"
  );

  for (const locale of ["en", "id"] as const) {
    const text = TEXTS[locale];

    test(`each input has a visible label (${locale})`, async ({
      page,
      context,
      baseURL
    }) => {
      await context.addCookies([
        { name: "awcms_locale", value: locale, url: baseURL! }
      ]);
      await page.setViewportSize({ width: 320, height: 640 });
      await page.goto("/admin/site-profile");
      await addRows(page, 2);

      const rows = page.locator("#profile-social-links .social-link-row");
      const count = await rows.count();

      for (let index = 0; index < count; index += 1) {
        const row = rows.nth(index);

        for (const name of [text.platform, text.url]) {
          await expect(row.getByText(name, { exact: true })).toBeVisible();
          await expect(row.getByLabel(name, { exact: true })).toBeVisible();
        }

        await expect(
          page.getByRole("button", {
            name: text.remove(index + 1),
            exact: true
          })
        ).toHaveCount(1);
      }

      // Clicking a label focuses its input, so the two are connected.
      await rows.nth(1).getByText(text.url, { exact: true }).click();
      await expect(rows.nth(1).locator(".social-url")).toBeFocused();

      expect(
        await page.evaluate(
          () =>
            document.documentElement.scrollWidth -
            document.documentElement.clientWidth
        )
      ).toBeLessThanOrEqual(0);

      // On a phone the button of one row is above the label of the next.
      const above = (await rows.nth(0).boundingBox())!;
      const below = (await rows.nth(1).boundingBox())!;
      expect(below.y - (above.y + above.height)).toBeGreaterThanOrEqual(12);

      // Removing a row renumbers the ones after it.
      await page
        .getByRole("button", { name: text.remove(1), exact: true })
        .click();
      await expect(rows).toHaveCount(count - 1);
      await expect(
        page.getByRole("button", { name: text.remove(count), exact: true })
      ).toHaveCount(0);
    });
  }
});
