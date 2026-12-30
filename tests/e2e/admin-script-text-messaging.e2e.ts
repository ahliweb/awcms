// @e2e-wave: write
/**
 * The texts the browser scripts of the site search, email templates and email
 * suppression screens write (Issue #2232), in English and Indonesian.
 *
 * Every request that would change something is answered by the spec, and each
 * question is cancelled, so nothing is written.
 */
import { expect, test, type Page } from "@playwright/test";

import { LOCALES, say } from "./support/catalogue-text";

const seeded = Boolean(
  process.env.E2E_TENANT_ID &&
  process.env.E2E_LOGIN_IDENTIFIER &&
  process.env.E2E_PASSWORD
);

/** Answers every call to `pathname` that is not a read. */
async function answerWrites(
  page: Page,
  pathname: string,
  response: { status: number; json: unknown }
): Promise<void> {
  await page.route(
    (url) => url.pathname === pathname,
    (route) =>
      route.request().method() === "GET"
        ? route.continue()
        : route.fulfill(response)
  );
}

const FAILED = { status: 500, json: { success: false } };

async function openDelegating(page: Page, path: string): Promise<void> {
  await page.goto(path);
  await expect(page.locator("html[data-admin-delegation-ready]")).toBeAttached({
    timeout: 15_000
  });
}

for (const locale of LOCALES) {
  test.describe(`text the messaging screens' scripts write, in ${locale}`, () => {
    test.skip(
      !seeded,
      "requires a seeded tenant: CI e2e-smoke provisions one via POST /api/v1/setup/initialize"
    );

    test.beforeEach(async ({ context, baseURL }) => {
      await context.addCookies([
        { name: "awcms_locale", value: locale, url: baseURL! }
      ]);
    });

    test("/admin/site-search: rebuild question and a refused save", async ({
      page
    }) => {
      await openDelegating(page, "/admin/site-search");

      await page.locator("#site-search-rebuild").click();
      await expect(page.locator("#confirm-dialog-message")).toHaveText(
        say(
          locale,
          "Rebuild the whole search index? Public search results will be incomplete until it finishes."
        )
      );
      await page.locator("#confirm-dialog-cancel").click();

      await answerWrites(page, "/api/v1/site-search/settings", FAILED);
      await page.locator("#site-search-settings-submit").click();
      await expect(page.locator("#site-search-settings-error")).toHaveText(
        say(locale, "Could not save the configuration. Please try again.")
      );
    });

    test("/admin/email-templates: a refused create", async ({ page }) => {
      // No delegated click handler here, so the page never marks itself ready.
      await page.goto("/admin/email-templates");
      await answerWrites(page, "/api/v1/email/templates", FAILED);

      await page.locator("#email-template-name").fill("Not sent");
      await page.locator("#email-template-subject").fill("Not sent");
      await page.locator("#email-template-body").fill("Not sent");
      await page.locator("#email-template-create-submit").click();

      await expect(page.locator("#email-template-create-error")).toHaveText(
        say(
          locale,
          "Could not create the template. Check the key is not already in use and try again."
        )
      );
    });

    test("/admin/email-suppression: already suppressed, then a failure", async ({
      page
    }) => {
      await openDelegating(page, "/admin/email-suppression");
      await answerWrites(page, "/api/v1/email/suppressions", {
        status: 200,
        json: { success: true, data: { alreadySuppressed: true } }
      });

      await page
        .locator("#add-suppression-recipient")
        .fill("not-sent@example.com");
      const submit = page.locator("#add-suppression-submit");
      await submit.click();
      await expect(page.locator("#email-suppression-notice")).toHaveText(
        say(
          locale,
          "That address is already suppressed — nothing was changed. It is in the list below, masked."
        )
      );

      await page.unrouteAll();
      await answerWrites(page, "/api/v1/email/suppressions", FAILED);
      await submit.click();
      await expect(page.locator("#email-suppression-action-error")).toHaveText(
        say(locale, "Could not suppress that address. Please try again.")
      );
    });
  });
}
