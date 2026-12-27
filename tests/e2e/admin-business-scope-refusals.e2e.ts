// @e2e-wave: write
/**
 * What `/admin/business-scope` says when the endpoint refuses an assignment
 * because the person assigning does not hold the role or the scope themselves
 * (Issue #2176, ADR-0191 amendment 4).
 *
 * The two sentences are translated on the server and shown by the page's own
 * module after a POST, so only a browser shows whether the right one appears,
 * in the language of the page. Each is checked at the narrowest and at a
 * desktop width, in both themes, with an axe scan of the open message and form.
 *
 * WRITE wave by what it sends, not by what it changes: the spec answers the
 * request itself, so nothing is stored. The rule is tested against a real
 * database in `tests/integration/business-scope-grant-bound-route.integration.test.ts`.
 */
import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

import { THEME_STORAGE_KEY } from "../../src/lib/security/theme-init-script";
import { LOCALES, say } from "./support/catalogue-text";

const seeded = Boolean(
  process.env.E2E_TENANT_ID &&
  process.env.E2E_LOGIN_IDENTIFIER &&
  process.env.E2E_PASSWORD
);

const WCAG_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];

const isAssignRequest = (url: URL): boolean =>
  url.pathname === "/api/v1/identity/business-scope/assignments";

/** The code the endpoint answers with, and the sentence a person reads. */
const REFUSALS = [
  {
    code: "ROLE_NOT_WITHIN_HOLDINGS",
    msgid:
      "That role gives more access than you hold. Choose a narrower role, or ask someone who holds more."
  },
  {
    code: "SCOPE_NOT_WITHIN_HOLDINGS",
    msgid:
      "You can only assign a scope you hold yourself, or one under it. Ask someone who holds that scope."
  }
] as const;

// axe reads rendered colours, and the entrance animation fades them.
test.use({ reducedMotion: "reduce" });

test.describe("/admin/business-scope: a refused assignment", () => {
  test.skip(
    !seeded,
    "requires a seeded tenant: CI e2e-smoke provisions one via POST /api/v1/setup/initialize"
  );

  for (const locale of LOCALES) {
    for (const theme of ["light", "dark"] as const) {
      for (const width of [320, 1280]) {
        test(`says why, in ${locale}, ${theme}, at ${width}px`, async ({
          page,
          context,
          baseURL
        }) => {
          await context.addCookies([
            { name: "awcms_locale", value: locale, url: baseURL! }
          ]);
          await page.addInitScript(
            ([key, value]) => localStorage.setItem(key, value),
            [THEME_STORAGE_KEY, theme] as const
          );
          await page.setViewportSize({ width, height: 800 });

          let code: string = REFUSALS[0].code;
          await page.route(isAssignRequest, (route) =>
            route.request().method() === "POST"
              ? route.fulfill({
                  status: 409,
                  json: { success: false, error: { code, message: "refused" } }
                })
              : route.fallback()
          );

          await page.goto("/admin/business-scope");
          // The form is wired by the page's own module, which is deferred.
          await expect(
            page.locator("html[data-admin-delegation-ready]")
          ).toBeAttached({ timeout: 15_000 });
          await expect(page.locator("html")).toHaveAttribute(
            "data-theme",
            theme
          );

          await page
            .locator("#assign-scope-user")
            .fill("00000000-0000-4000-8000-000000000001");
          await page.locator("#assign-scope-type").fill("office");
          await page
            .locator("#assign-scope-id")
            .fill("00000000-0000-4000-8000-000000000002");

          const submit = page.locator("#assign-scope-submit");
          const message = page.locator("#business-scope-action-error");

          for (const refusal of REFUSALS) {
            code = refusal.code;
            await submit.press("Enter");

            await expect(message).toBeVisible();
            await expect(message).toHaveText(say(locale, refusal.msgid));
            // Somebody can correct the form and send it again.
            await expect(submit).toBeEnabled();
            await expect(page.locator("#assign-scope-type")).toHaveValue(
              "office"
            );

            const box = await message.evaluate((el) => ({
              content: el.scrollWidth,
              inner: el.clientWidth,
              right: Math.round(el.getBoundingClientRect().right)
            }));
            expect(
              box.content,
              `${refusal.code}: the text runs out of its box at ${width}px`
            ).toBeLessThanOrEqual(box.inner + 1);
            expect(
              box.right,
              `${refusal.code}: the box ends at ${box.right}px on a ${width}px screen`
            ).toBeLessThanOrEqual(width);
          }

          const { violations } = await new AxeBuilder({ page })
            .include("#business-scope-action-error")
            .include("#assign-scope-form")
            .withTags(WCAG_TAGS)
            .analyze();
          expect(
            violations
              .filter((v) => v.impact === "critical" || v.impact === "serious")
              .map(
                (v) => `${v.id}: ${v.nodes.map((n) => n.target).join(" | ")}`
              ),
            "axe critical/serious findings"
          ).toEqual([]);
        });
      }
    }
  }
});
