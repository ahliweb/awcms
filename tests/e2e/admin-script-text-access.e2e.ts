// @e2e-wave: write
/**
 * The texts the browser scripts of the identity and access screens write
 * (Issue #2232): busy labels, failure notices, the question before a delete
 * and the verdict of a policy simulation, in English and Indonesian.
 *
 * WRITE wave because the roles case creates one role to have a row to act on.
 * Every other request that would change something is answered by the spec, so
 * no invitation is sent and no role is deleted.
 */
import { expect, test, type Page } from "@playwright/test";

import { LOCALES, say } from "./support/catalogue-text";

const seeded = Boolean(
  process.env.E2E_TENANT_ID &&
  process.env.E2E_LOGIN_IDENTIFIER &&
  process.env.E2E_PASSWORD
);

/** The page's own module is deferred; before this, its forms do nothing. */
async function open(page: Page, url: string): Promise<void> {
  await page.goto(url);
  await expect(page.locator("html[data-admin-delegation-ready]")).toBeAttached({
    timeout: 15_000
  });
}

/** Holds the answer back until the caller has seen the busy label. */
function heldAnswer(): { held: Promise<void>; answer: () => void } {
  let answer = (): void => {};
  const held = new Promise<void>((resolve) => {
    answer = resolve;
  });

  return { held, answer };
}

for (const locale of LOCALES) {
  test.describe(`text the access screens' scripts write, in ${locale}`, () => {
    test.skip(
      !seeded,
      "requires a seeded tenant: CI e2e-smoke provisions one via POST /api/v1/setup/initialize"
    );

    test.beforeEach(async ({ context, baseURL }) => {
      await context.addCookies([
        { name: "awcms_locale", value: locale, url: baseURL! }
      ]);
    });

    test("/admin/roles: the question with the role code, and failures", async ({
      page
    }) => {
      const roleCode = `script-text-${crypto.randomUUID().slice(0, 8)}`;
      const created = await page.request.post("/api/v1/roles", {
        data: { roleCode, roleName: "Script text role" }
      });
      expect(created.ok(), await created.text()).toBe(true);

      await open(page, `/admin/roles?q=${roleCode}`);
      await page.route(
        (url) => url.pathname.startsWith("/api/v1/roles"),
        (route) => route.fulfill({ status: 500, json: { success: false } })
      );

      await page.locator("#role-code").fill("not-sent");
      await page.locator("#role-name").fill("Not sent");
      await page.locator("#role-create-submit").click();
      await expect(page.locator("#role-create-error")).toHaveText(
        say(
          locale,
          "Could not create the role. Check the code is unique and valid."
        )
      );

      let reasonQuestion = "";
      page.once("dialog", (dialog) => {
        reasonQuestion = dialog.message();
        void dialog.dismiss();
      });
      await page
        .locator(
          `button[data-role-action="delete"][data-role-code="${roleCode}"]`
        )
        .click();
      await expect(page.locator("#confirm-dialog-message")).toHaveText(
        say(locale, 'Soft-delete role "{code}"?', { code: roleCode })
      );
      await page.locator("#confirm-dialog-confirm").click();
      await expect(page.locator("#roles-action-error")).toHaveText(
        say(
          locale,
          "Could not delete the role. System roles cannot be deleted."
        )
      );
      expect(reasonQuestion).toBe(
        say(locale, "Reason for deleting (optional)?")
      );
    });

    test("/admin/invitations: busy label, failure and nothing sent", async ({
      page
    }) => {
      await open(page, "/admin/invitations");

      const first = heldAnswer();
      let calls = 0;
      await page.route(
        (url) => url.pathname === "/api/v1/invitations",
        async (route) => {
          calls += 1;

          if (calls === 1) {
            await first.held;
            await route.fulfill({ status: 500, json: { success: false } });
            return;
          }

          await route.fulfill({
            status: 201,
            json: { success: true, data: { delivery: "unavailable" } }
          });
        }
      );

      await page
        .locator("#create-invitation-address")
        .fill("not-sent@example.com");
      await page.locator("#create-invitation-name").fill("Not Sent");
      const submit = page.locator("#create-invitation-submit");
      await submit.click();
      await expect(submit).toHaveText(say(locale, "Please wait…"));
      first.answer();

      await expect(page.locator("#invitations-action-error")).toHaveText(
        say(locale, "Could not send that invitation. Please try again.")
      );

      await submit.click();
      await expect(page.locator("#invitations-notice")).toHaveText(
        say(
          locale,
          "Invitation created, but NOT sent — email delivery is not configured for this tenant. There is no way to retrieve the link, so configure delivery and invite again."
        )
      );
    });

    test("/admin/access-policies: busy label, failure and verdict", async ({
      page
    }) => {
      // Not `open`: this page delegates no click, so it never marks itself
      // ready. Its module has run by the time the page has loaded.
      await page.goto("/admin/access-policies");

      const first = heldAnswer();
      let calls = 0;
      await page.route(
        (url) => url.pathname === "/api/v1/access/policies/simulate",
        async (route) => {
          calls += 1;

          if (calls === 1) {
            await first.held;
            await route.fulfill({ status: 500, json: { success: false } });
            return;
          }

          await route.fulfill({
            status: 200,
            json: {
              success: true,
              data: {
                decision: {
                  allowed: false,
                  reason: null,
                  matchedPolicy: null
                }
              }
            }
          });
        }
      );

      await page.locator("#simulate-module").fill("identity_access");
      await page.locator("#simulate-activity").fill("access_control");
      await page.locator("#simulate-action").fill("read");
      const submit = page.locator(
        '#policy-simulate-form button[type="submit"]'
      );
      await submit.click();
      await expect(submit).toHaveText(say(locale, "Simulating…"));
      first.answer();

      await expect(page.locator("#simulate-error")).toHaveText(
        say(
          locale,
          "The simulation could not be run. Check the module, activity and action and try again."
        )
      );

      await submit.click();
      await expect(page.locator("#simulate-result")).toHaveText(
        `${say(locale, "Deny")} — ${say(locale, "no policy matched")}`
      );
    });
  });
}
