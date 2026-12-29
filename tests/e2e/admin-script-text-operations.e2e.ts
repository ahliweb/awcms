// @e2e-wave: write
/**
 * The texts the browser scripts of the operations and platform screens write
 * (Issue #2232): busy labels, failure notices, a refusal made in the browser
 * and the question before a delete, in English and Indonesian.
 *
 * Every request that would change something is answered by the spec, and the
 * delete question is cancelled, so nothing is written.
 */
import { expect, test } from "@playwright/test";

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

for (const locale of LOCALES) {
  test.describe(`text the operations screens' scripts write, in ${locale}`, () => {
    test.skip(
      !seeded,
      "requires a seeded tenant: CI e2e-smoke provisions one via POST /api/v1/setup/initialize"
    );

    test.beforeEach(async ({ context, baseURL }) => {
      await context.addCookies([
        { name: "awcms_locale", value: locale, url: baseURL! }
      ]);
    });

    test("/admin/profiles: busy label and failure", async ({ page }) => {
      // This page delegates no click, so it never marks itself ready. Its
      // module has run by the time the page has loaded.
      await page.goto("/admin/profiles");

      const first = heldAnswer();
      await page.route(
        (url) => url.pathname === "/api/v1/profiles",
        async (route) => {
          await first.held;
          await route.fulfill({ status: 500, json: { success: false } });
        }
      );

      await page.locator("#profile-display-name").fill("Not Sent");
      const submit = page.locator("#profile-create-submit");
      await submit.click();
      await expect(submit).toHaveText(say(locale, "Creating…"));
      first.answer();

      await expect(page.locator("#profile-create-error")).toHaveText(
        say(
          locale,
          "Could not create the profile. Check your details and try again."
        )
      );
    });

    test("/admin/offices: the delete question and a failure", async ({
      page
    }) => {
      await page.goto("/admin/offices");
      await expect(
        page.locator("html[data-admin-delegation-ready]")
      ).toBeAttached({ timeout: 15_000 });
      await page.route(
        (url) => url.pathname.startsWith("/api/v1/offices"),
        (route) => route.fulfill({ status: 500, json: { success: false } })
      );

      await page.locator("#office-code").fill("not-sent");
      await page.locator("#office-name").fill("Not sent");
      await page.locator("#office-create-submit").click();
      await expect(page.locator("#office-create-error")).toHaveText(
        say(
          locale,
          "Could not create the office. Check the code is unique and try again."
        )
      );

      // The item sits in a closed row menu; the listener is on the document.
      const remove = page.locator(".office-delete-btn").first();
      const code = (await remove.getAttribute("data-office-code")) ?? "";
      await remove.dispatchEvent("click");
      await expect(page.locator("#confirm-dialog-message")).toHaveText(
        say(locale, "Delete {code}? It can be restored later.", { code })
      );
      await page.locator("#confirm-dialog-cancel").click();
    });

    test("/admin/modules/[moduleKey]: refusals made in the browser", async ({
      page
    }) => {
      await page.goto("/admin/modules/identity_access");

      const patch = page.locator("#module-settings-patch");
      const submit = page.locator("#module-settings-submit");
      const error = page.locator("#module-settings-action-error");

      await patch.fill("{");
      await submit.click();
      await expect(error).toHaveText(
        say(locale, "That is not valid JSON. Check for a trailing comma.")
      );

      await patch.fill("[1]");
      await submit.click();
      await expect(error).toHaveText(
        say(locale, "Settings must be a JSON object, not an array or a value.")
      );
    });
  });
}
