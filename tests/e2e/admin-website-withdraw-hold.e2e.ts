// @e2e-wave: write
/**
 * Withdrawing a website submission under a legal hold, in a browser (Issue
 * #2355): `/admin/website-engagement/{id}`.
 *
 * By keyboard, in English and Indonesian, light and dark, at 320 and 1280 px:
 * the page says that a hold stops the withdrawal and that nothing was erased.
 * After the release the same button withdraws.
 *
 * One test, because the hold is shared by everything it checks. Write wave: it
 * withdraws a submission through the app. The hold names only the website
 * submissions. The source and its submission are removed; the released hold and
 * the audit rows stay.
 */
import { expect, test } from "@playwright/test";

import { THEME_STORAGE_KEY } from "../../src/lib/security/theme-init-script";
import { LOCALES, say } from "./support/catalogue-text";
import { actAndAwaitReload } from "./support/e2e-reload";
import {
  removeWebsiteSource,
  seedWebsiteContact,
  seedWebsiteSource,
  websiteEngagementSeedable,
  withDatabase
} from "./support/e2e-website-engagement";

const seeded = Boolean(
  websiteEngagementSeedable &&
  process.env.E2E_LOGIN_IDENTIFIER &&
  process.env.E2E_PASSWORD
);

function placeHold(): Promise<string> {
  return withDatabase(async (sql, tenant) => {
    const rows = (await sql`
      INSERT INTO awcms_data_lifecycle_legal_holds
        (tenant_id, descriptor_key, scope_description, reason,
         authority_reference, requested_by)
      SELECT ${tenant}, 'website_engagement.submissions', 'E2E scope',
             'E2E reason', 'e2e-2355', id
      FROM awcms_tenant_users WHERE tenant_id = ${tenant} LIMIT 1
      RETURNING id
    `) as { id: string }[];

    return rows[0]!.id;
  });
}

function releaseHold(hold: string): Promise<void> {
  return withDatabase(async (sql, tenant) => {
    await sql`
      UPDATE awcms_data_lifecycle_legal_holds
      SET status = 'released', released_by = requested_by, released_at = now(),
          release_reason = 'E2E done'
      WHERE tenant_id = ${tenant} AND id = ${hold} AND status = 'active'
    `;
  });
}

test.use({ reducedMotion: "reduce" });

test("a legal hold stops the withdrawal in words; after the release it works (Issue #2355)", async ({
  page,
  context,
  baseURL
}) => {
  test.skip(
    !seeded,
    "requires a seeded tenant and DATABASE_URL — CI e2e-smoke provides both"
  );
  test.setTimeout(90_000);

  const source = await seedWebsiteSource("e2e-hold");
  const submission = await seedWebsiteContact(source);
  const hold = await placeHold();
  const form = page.locator("#website-engagement-withdraw-form");
  const withdraw = async (): Promise<void> => {
    const dialog = page.locator("#confirm-dialog[open]");

    // The form is wired by the page's deferred module; until then a press only
    // reloads the page.
    await expect(async () => {
      await form.locator("button[type=submit]").focus();
      await page.keyboard.press("Enter");
      await expect(dialog).toBeVisible({ timeout: 1_000 });
    }).toPass({ timeout: 15_000 });
    await page.locator("#confirm-dialog-confirm").focus();
    await page.keyboard.press("Enter");
  };

  try {
    for (const locale of LOCALES) {
      await context.addCookies([
        { name: "awcms_locale", value: locale, url: baseURL! }
      ]);

      for (const theme of ["light", "dark"]) {
        await page.goto(`/admin/website-engagement/${submission}`);
        await page.evaluate(
          ([key, value]) => localStorage.setItem(key!, value!),
          [THEME_STORAGE_KEY, theme]
        );
        await page.reload();
        await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
        await withdraw();

        const error = page.locator("#website-engagement-withdraw-error");

        await expect(error).toHaveText(
          say(
            locale,
            "A legal hold covers this submission. Nothing was erased. Withdraw it again after the hold is released."
          )
        );
        await expect(error).toHaveRole("alert");

        for (const width of [320, 1280]) {
          await page.setViewportSize({ width, height: 800 });
          await expect(error).toBeVisible();
          expect(
            await page.evaluate(
              () =>
                document.documentElement.scrollWidth -
                document.documentElement.clientWidth
            ),
            `${locale}, ${theme}, ${width}px: horizontal overflow in px`
          ).toBeLessThanOrEqual(0);
        }
      }
    }

    await releaseHold(hold);
    await actAndAwaitReload(page, withdraw);
    await expect(form).toHaveCount(0);
  } finally {
    await releaseHold(hold);
    await removeWebsiteSource(source);
  }
});
