// @e2e-wave: write
/**
 * The script-written texts that only appear after a POST (Issue #2223): the
 * result of "Validate" on `/admin/theming` and the one-time token of
 * `/admin/machine-credentials`. `admin-script-text.e2e.ts` covers the others.
 *
 * WRITE wave by what it sends, not by what it changes. The theme validation is
 * a dry run that stores nothing. The request that would issue a credential is
 * answered by the spec, so no credential exists afterwards and the token on the
 * page is a made-up word.
 *
 * The token test also measures the notice at phone widths: a real token is 83
 * characters with nowhere to break, and the notice used to let it run out of
 * the screen.
 */
import { expect, test } from "@playwright/test";

import { LOCALES, oneOf, say } from "./support/catalogue-text";

const seeded = Boolean(
  process.env.E2E_TENANT_ID &&
  process.env.E2E_LOGIN_IDENTIFIER &&
  process.env.E2E_PASSWORD
);

const isValidateRequest = (url: URL): boolean =>
  url.pathname === "/api/v1/theming/validate";
const isCredentialRequest = (url: URL): boolean =>
  url.pathname === "/api/v1/access/machine-credentials";

/**
 * Not a credential: the spec answers the request, so nothing issues one.
 *
 * It is as long as a real token (83 characters: prefix, tenant id, secret) and,
 * like a real one, has nowhere a line can break. A short word fits the notice
 * at any width and says nothing about the screen a person gets. One repeated
 * letter, so that no secret scanner reads it as a credential.
 */
const MADE_UP_TOKEN = "t".repeat(83);
/** Phone widths at which the notice must still hold the token. */
const TOKEN_NOTICE_WIDTHS = [320, 375];

for (const locale of LOCALES) {
  test.describe(`text a browser script writes after a POST, in ${locale}`, () => {
    test.skip(
      !seeded,
      "requires a seeded tenant: CI e2e-smoke provisions one via POST /api/v1/setup/initialize"
    );

    test.beforeEach(async ({ context, baseURL }) => {
      await context.addCookies([
        { name: "awcms_locale", value: locale, url: baseURL! }
      ]);
    });

    test("/admin/theming: the result of Validate", async ({ page }) => {
      await page.goto("/admin/theming");
      // The button is wired by the page's own module, which is deferred.
      await expect(
        page.locator("html[data-admin-delegation-ready]")
      ).toBeAttached({ timeout: 15_000 });

      const validate = page.locator("#theming-validate");
      const summary = page.locator("#theming-validate-summary");
      const invalid = (count: number | string): string =>
        say(locale, "Not valid — {count} problem(s) to fix:", { count });

      // The real dry run of what the form holds: either verdict, in this language.
      await validate.click();
      await expect(summary).toHaveText(
        oneOf(
          say(
            locale,
            "Valid — this configuration would produce a clean stylesheet."
          ),
          invalid("#")
        )
      );

      // The check itself failed.
      await page.route(isValidateRequest, (route) =>
        route.fulfill({ status: 500, json: { success: false } })
      );
      await validate.click();
      await expect(summary).toHaveText(
        say(locale, "The configuration could not be checked. Please try again.")
      );

      // Two problems, counted in the sentence and listed under it.
      await page.unrouteAll();
      await page.route(isValidateRequest, (route) =>
        route.fulfill({
          json: {
            success: true,
            data: {
              valid: false,
              errors: [
                { field: "sectionOrder", message: "first" },
                { field: "navPlacement", message: "second" }
              ]
            }
          }
        })
      );
      await validate.click();
      await expect(summary).toHaveText(invalid(2));
      await expect(page.locator("#theming-validate-errors li")).toHaveCount(2);
    });

    test("/admin/machine-credentials: the token that is shown once", async ({
      page
    }) => {
      await page.route(isCredentialRequest, (route) =>
        route.request().method() === "POST"
          ? route.fulfill({
              status: 201,
              json: { success: true, data: { token: MADE_UP_TOKEN } }
            })
          : route.fallback()
      );

      await page.goto("/admin/machine-credentials");
      // The form is wired by the page's own module, which is deferred. Before
      // that, a submit would be the browser's own and reload the page.
      await expect(
        page.locator("html[data-admin-delegation-ready]")
      ).toBeAttached({ timeout: 15_000 });

      await page.locator("#issue-credential-name").fill("E2E script text");
      await page
        .locator("#issue-credential-account")
        .selectOption({ index: 1 });
      await page
        .locator('#issue-credential-keys-list input[type="checkbox"]')
        .first()
        .check();
      await page.locator("#issue-credential-submit").click();

      const box = page.locator("#machine-credentials-token");
      await expect(box).toBeVisible();
      await expect(box).toHaveText(
        `${say(locale, "Token (shown once — copy it now, then reload this page):")} ${MADE_UP_TOKEN}`
      );

      // The token is one word. Before `.state-notice` was told to break a word
      // that does not fit, it ran out of the notice and took the page with it:
      // the whole screen scrolled sideways by 333px at 375px wide. The notice
      // is measured and not the page, so that this does not depend on anything
      // else on the screen fitting.
      for (const width of TOKEN_NOTICE_WIDTHS) {
        await page.setViewportSize({ width, height: 640 });

        const notice = await box.evaluate((el) => ({
          content: el.scrollWidth,
          box: el.clientWidth,
          right: Math.round(el.getBoundingClientRect().right)
        }));

        expect(
          notice.content,
          `the token runs ${notice.content - notice.box}px out of its notice at ${width}px`
        ).toBeLessThanOrEqual(notice.box + 1);
        expect(
          notice.right,
          `the notice ends at ${notice.right}px on a ${width}px screen`
        ).toBeLessThanOrEqual(width);
      }
    });
  });
}
