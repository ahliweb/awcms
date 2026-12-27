// @e2e-wave: read
/**
 * Names, option lists and two public forms read Indonesian (Issues #2237 and
 * #2247).
 *
 * The unit test reads the templates. This one reads what the server renders,
 * for the screens a freshly set up tenant already fills.
 *
 * Read wave: nothing is submitted.
 */
import { test, expect } from "./support/e2e-read-wave";

const tenantId = process.env.E2E_TENANT_ID;
const seeded = Boolean(
  tenantId && process.env.E2E_LOGIN_IDENTIFIER && process.env.E2E_PASSWORD
);

test.describe("Indonesian names and options (Issues #2237, #2247)", () => {
  test.skip(
    !seeded,
    "requires a seeded tenant and a signed-in owner — CI e2e-smoke provides both"
  );

  test.beforeEach(async ({ context, baseURL }) => {
    await context.addCookies([
      { name: "awcms_locale", value: "id", url: baseURL! }
    ]);
  });

  test("/admin/sidebar-menu names menus and sections", async ({ page }) => {
    await page.goto("/admin/sidebar-menu");

    const table = page.locator("main");

    await expect(table).toContainText("Akun saya");
    await expect(table).not.toContainText("My account");
    await expect(
      page.locator('input[aria-label^="Label override"]')
    ).toHaveCount(0);
  });

  test("/admin/security states the deployment posture", async ({ page }) => {
    await page.goto("/admin/security");

    const main = page.locator("main");

    await expect(main).toContainText("Gerbang keamanan daring");
    await expect(main).not.toContainText("Online security gate");
    await expect(main).not.toContainText("Required for everyone");
  });

  test("option lists show words, their values unchanged", async ({ page }) => {
    await page.goto("/admin/blog-pages");

    await expect(
      page.locator('#create-page-type option[value="legal"]')
    ).toHaveText("Hukum");
    await expect(
      page.locator('#create-visibility option[value="private"]')
    ).toHaveText("Privat");

    await page.goto("/admin/sync");
    await expect(page.locator('option[value="resolved"]').first()).toHaveText(
      "Terselesaikan"
    );
  });

  for (const path of ["/register", "/accept-invitation"]) {
    test(`${path} is Indonesian and stays out of shared caches`, async ({
      page
    }) => {
      const response = await page.goto(path);

      expect(response!.headers()["cache-control"]).toBe("private, no-store");
      await expect(page.locator("html")).toHaveAttribute("lang", "id");
      await expect(page.locator("main")).not.toContainText("Back to sign in");
      await expect(page.locator("main")).toContainText("Kembali ke halaman");
    });
  }
});
