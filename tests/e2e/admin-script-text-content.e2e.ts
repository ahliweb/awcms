// @e2e-wave: write
/**
 * The texts the browser scripts of the SEO, theming and data lifecycle screens
 * write (Issue #2232), in English and Indonesian, and the shared default busy
 * label the admin layout hands to scripts.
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

/** Holds the answer back until the caller has seen the busy label. */
function heldAnswer(): { held: Promise<void>; answer: () => void } {
  let answer = (): void => {};
  const held = new Promise<void>((resolve) => {
    answer = resolve;
  });

  return { held, answer };
}

async function openDelegating(page: Page, path: string): Promise<void> {
  await page.goto(path);
  await expect(page.locator("html[data-admin-delegation-ready]")).toBeAttached({
    timeout: 15_000
  });
}

for (const locale of LOCALES) {
  test.describe(`text the content screens' scripts write, in ${locale}`, () => {
    test.skip(
      !seeded,
      "requires a seeded tenant: CI e2e-smoke provisions one via POST /api/v1/setup/initialize"
    );

    test.beforeEach(async ({ context, baseURL }) => {
      await context.addCookies([
        { name: "awcms_locale", value: locale, url: baseURL! }
      ]);
    });

    test("/admin/seo: dry run, recovery refusal and purge question", async ({
      page
    }) => {
      await openDelegating(page, "/admin/seo");
      await expect(page.locator("body")).toHaveAttribute(
        "data-msg-busy",
        say(locale, "Please wait…")
      );

      const first = heldAnswer();
      await page.route(
        (url) => url.pathname === "/api/v1/seo/redirects/validate",
        async (route) => {
          await first.held;
          await route.fulfill({ status: 500, json: { success: false } });
        }
      );

      const dryRun = page.locator("#redirect-validate-btn");
      await dryRun.click();
      await expect(dryRun).toHaveText(say(locale, "Checking…"));
      first.answer();
      await expect(page.locator("#redirect-validate-result")).toHaveText(
        say(locale, "Could not check the rule right now. Please try again.")
      );

      await page.locator("#redirect-restore-btn").click();
      await expect(page.locator("#redirect-recover-error")).toHaveText(
        say(locale, "Enter the deleted rule's id first.")
      );

      await page.locator("#redirect-purge-btn").click();
      await expect(page.locator("#confirm-dialog-message")).toHaveText(
        say(
          locale,
          "Purge this rule permanently? A purged rule cannot be restored."
        )
      );
      await page.locator("#confirm-dialog-cancel").click();
    });

    test("/admin/theming: the retire question and a preview failure", async ({
      page
    }) => {
      await openDelegating(page, "/admin/theming");

      await page.locator("#theming-retire").click();
      await expect(page.locator("#confirm-dialog-message")).toHaveText(
        say(
          locale,
          "Retire the live theme? The site falls back to the default theme until you publish or roll back."
        )
      );
      await page.locator("#confirm-dialog-cancel").click();

      await page.route(
        (url) => url.pathname === "/api/v1/theming/preview",
        (route) =>
          route.fulfill({
            status: 409,
            json: { success: false, error: { code: "NO_DRAFT" } }
          })
      );
      await page.locator("#theming-preview").click();
      await expect(page.locator("#theming-action-error")).toHaveText(
        say(locale, "There is no saved draft to preview. Save the draft first.")
      );
    });

    test("/admin/data-lifecycle: busy label and a refused hold", async ({
      page
    }) => {
      await page.goto("/admin/data-lifecycle");

      const first = heldAnswer();
      await page.route(
        (url) => url.pathname === "/api/v1/data-lifecycle/legal-holds",
        async (route) => {
          await first.held;
          await route.fulfill({ status: 500, json: { success: false } });
        }
      );

      await page.locator("#hold-scope-description").fill("Not sent");
      await page.locator("#hold-reason").fill("This request is never sent on");
      await page.locator("#hold-authority-reference").fill("NOT-SENT");

      const submit = page.locator("#data-lifecycle-hold-submit");
      await submit.click();
      await expect(submit).toHaveText(say(locale, "Placing…"));
      first.answer();
      await expect(page.locator("#data-lifecycle-hold-error")).toHaveText(
        say(locale, "Could not place the hold. Please try again.")
      );
    });
  });
}
