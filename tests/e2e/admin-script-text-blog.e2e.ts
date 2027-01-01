// @e2e-wave: write
/**
 * The texts the browser scripts of the blog screens write (Issue #2232), in
 * English and Indonesian.
 *
 * Every request that would change something is answered by the spec or never
 * sent, so nothing is written.
 */
import { expect, test, type Page } from "@playwright/test";

import { LOCALES, say } from "./support/catalogue-text";

const seeded = Boolean(
  process.env.E2E_TENANT_ID &&
  process.env.E2E_LOGIN_IDENTIFIER &&
  process.env.E2E_PASSWORD
);

/** Fails every call to `pathname` that is not a read. */
async function failWrites(page: Page, pathname: string): Promise<void> {
  await page.route(
    (url) => url.pathname === pathname,
    (route) =>
      route.request().method() === "GET"
        ? route.continue()
        : route.fulfill({ status: 500, json: { success: false } })
  );
}

for (const locale of LOCALES) {
  test.describe(`text the blog screens' scripts write, in ${locale}`, () => {
    test.skip(
      !seeded,
      "requires a seeded tenant: CI e2e-smoke provisions one via POST /api/v1/setup/initialize"
    );

    test.beforeEach(async ({ context, baseURL }) => {
      await context.addCookies([
        { name: "awcms_locale", value: locale, url: baseURL! }
      ]);
    });

    for (const [path, prefix] of [
      ["/admin/blog", "post"],
      ["/admin/blog-pages", "page"]
    ] as const) {
      test(`${path}: a body holding only spaces`, async ({ page }) => {
        await page.goto(path);
        const form = page.locator(`#${prefix}-create-form`);
        await form.locator('input[name="title"]').fill("Script text");
        await form.locator('input[name="slug"]').fill("script-text");
        await form.locator('textarea[name="body"]').fill("   ");
        await page.locator(`#${prefix}-create-submit`).click();

        await expect(page.locator(`#${prefix}-create-error`)).toHaveText(
          say(
            locale,
            "The body cannot be empty — write at least one paragraph."
          )
        );
      });
    }

    test("/admin/blog-taxonomy: a refused create", async ({ page }) => {
      await page.goto("/admin/blog-taxonomy");
      await failWrites(page, "/api/v1/blog/terms");
      await page.locator("#create-name").fill("Script text");
      await page.locator("#create-slug").fill("script-text");
      await page.locator("#term-create-submit").click();

      await expect(page.locator("#term-create-error")).toHaveText(
        say(
          locale,
          "Could not create the term. Check the name and slug, then try again."
        )
      );
    });

    test("/admin/blog-institutions: a refused create", async ({ page }) => {
      await page.goto("/admin/blog-institutions");
      await failWrites(page, "/api/v1/blog/institutions");
      await page.locator("#create-name").fill("Script text");
      await page.locator("#create-slug").fill("script-text");
      await page
        .locator('#institution-create-form button[type="submit"]')
        .click();

      await expect(page.locator("#institution-create-error")).toHaveText(
        say(
          locale,
          "Could not create the institution. Check the name, slug and region code, then try again."
        )
      );
    });

    test("/admin/blog-presentation: a refused theme save", async ({ page }) => {
      await page.goto("/admin/blog-presentation?section=theme");
      await failWrites(page, "/api/v1/blog/theme");
      await page.locator("#theme-submit").click();

      await expect(page.locator("#theme-error")).toHaveText(
        say(locale, "Could not save the theme. Please try again.")
      );
    });

    test("/admin/blog-settings: a refused save", async ({ page }) => {
      await page.goto("/admin/blog-settings");
      await failWrites(page, "/api/v1/blog/settings");
      await page.locator("#blog-settings-form").evaluate((form) => {
        (form as HTMLFormElement).requestSubmit();
      });

      await expect(page.locator("#settings-error")).toHaveText(
        say(locale, "Could not save these settings. Please try again.")
      );
    });
  });
}
