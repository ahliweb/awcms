// @e2e-wave: write
/**
 * A website source that shows a notice, in a browser (Issue #2379):
 * `/admin/website-engagement/sources` and the detail of a submission.
 *
 * - The lawful basis and its reference appear, and become required, only when
 *   they apply. The whole change is made by keyboard, in English and Indonesian.
 * - The browser stops at the empty field. When it does not, the server refuses
 *   and the page says which field is missing; nothing is saved.
 * - The open form and the detail fit 320 and 1280 px and have no serious axe
 *   finding, in light and dark.
 *
 * The form is used to EDIT a seeded source, because registering one needs key
 * rings that the smoke job does not set. The API tests cover the create.
 *
 * Write wave: it changes a source through the app. Each test has a source of its
 * own and removes it; the audit rows stay.
 */
import AxeBuilder from "@axe-core/playwright";
import { expect, test as base, type Page } from "@playwright/test";

import { THEME_STORAGE_KEY } from "../../src/lib/security/theme-init-script";
import { LOCALES, say } from "./support/catalogue-text";
import { actAndAwaitReload } from "./support/e2e-reload";
import {
  removeWebsiteSource,
  seedWebsiteContact,
  seedWebsiteSource,
  websiteEngagementSeedable,
  withDatabase,
  type SeededSource
} from "./support/e2e-website-engagement";

const seeded = Boolean(
  websiteEngagementSeedable &&
  process.env.E2E_LOGIN_IDENTIFIER &&
  process.env.E2E_PASSWORD
);
const SOURCES = "/admin/website-engagement/sources";
const FIELD = "#website-engagement-source";
const REFERENCE = "LIA-2026-04 <b>";

const test = base.extend<{ source: SeededSource }>({
  // Playwright reads the fixture's dependencies from this pattern.
  source: async ({}, use) => {
    const source = await seedWebsiteSource("e2e-notice");

    await use(source);
    await removeWebsiteSource(source);
  }
});

function stored(source: SeededSource): Promise<unknown> {
  return withDatabase(async (sql, tenant) => {
    const rows = (await sql`
      SELECT consent_mode, consent_copy_version, notice_lawful_basis,
             notice_lawful_basis_reference
      FROM awcms_engagement_sources
      WHERE tenant_id = ${tenant} AND id = ${source.id}
    `) as Record<string, string | null>[];

    return Object.values(rows[0]!);
  });
}

async function openForm(page: Page, source: SeededSource): Promise<void> {
  const edit = page
    .locator("tr", { hasText: source.code })
    .locator(".source-edit-btn");

  // The button is wired by the page's deferred module, so an early press does
  // nothing and is repeated.
  await expect(async () => {
    await edit.focus();
    await page.keyboard.press("Enter");
    await expect(page.locator(`${FIELD}-code`)).toHaveValue(source.code, {
      timeout: 500
    });
  }).toPass({ timeout: 15_000 });
  await expect(page.locator(`${FIELD}-name`)).toBeFocused();
}

async function expectSound(page: Page, label: string): Promise<void> {
  expect(
    await page.evaluate(
      () =>
        document.documentElement.scrollWidth -
        document.documentElement.clientWidth
    ),
    `${label}: horizontal overflow in px`
  ).toBeLessThanOrEqual(0);

  const results = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
    .analyze();

  expect(
    results.violations
      .filter(({ impact }) => impact === "critical" || impact === "serious")
      .map(
        ({ id, nodes }) => `${id}: ${nodes.map((n) => n.target).join(" | ")}`
      ),
    `${label}: axe critical/serious findings`
  ).toEqual([]);
}

test.use({ reducedMotion: "reduce" });

test.describe("a website source that shows a notice (Issue #2379)", () => {
  test.skip(
    !seeded,
    "requires a seeded tenant and DATABASE_URL — CI e2e-smoke provides both"
  );

  for (const locale of LOCALES) {
    test(`the basis is asked for by keyboard, and refused when it is missing (${locale})`, async ({
      page,
      context,
      baseURL,
      source
    }) => {
      test.setTimeout(60_000);
      await context.addCookies([
        { name: "awcms_locale", value: locale, url: baseURL! }
      ]);
      await page.goto(SOURCES);
      await openForm(page, source);

      const mode = page.locator(`${FIELD}-consent-mode`);
      const basis = page.locator(`${FIELD}-basis`);
      const reference = page.locator(`${FIELD}-basis-reference`);
      const version = page.locator(`${FIELD}-consent`);
      const save = page.locator(`${FIELD}-form button[type=submit]`);
      const error = page.locator("#website-engagement-action-error");
      const expectAsked = async (
        field: typeof basis,
        asked: boolean
      ): Promise<void> => {
        await expect(field).toBeVisible({ visible: asked });
        await expect(field).toHaveJSProperty("required", asked);
      };
      const press = async (key: string): Promise<void> =>
        page.keyboard.press(key);
      const submit = async (): Promise<void> => {
        await save.focus();
        await press("Enter");
      };

      let changes = 0;
      page.on("request", (request) => {
        if (request.method() === "PATCH") changes += 1;
      });

      await expect(mode).toHaveValue("consent");
      await expectAsked(basis, false);
      await expectAsked(reference, false);

      await mode.focus();
      await press("ArrowDown");
      await expect(mode).toHaveValue("notice");
      await expectAsked(basis, true);
      await expectAsked(reference, false);
      await expect(basis).toHaveValue("");
      await expect(basis).toHaveAccessibleName(say(locale, "Legal basis"));
      await expect(basis).toHaveAccessibleDescription(/\S/);
      await version.fill("v2");

      // Nothing chosen: the browser stops at the field.
      await submit();
      await expect(basis).toBeFocused();
      expect(changes).toBe(0);

      // Past the browser's check, the server refuses in words.
      await basis.evaluate((element: HTMLSelectElement) => {
        element.required = false;
      });
      await submit();
      await expect(error).toHaveText(
        say(locale, "Choose a legal basis for the notice. Nothing was saved.")
      );
      await expect(error).toHaveRole("alert");

      await mode.focus();
      await press("Tab");
      await expect(basis).toBeFocused();
      await press("ArrowDown");
      await press("ArrowDown");
      await expect(basis).toHaveValue("legitimate_interest");
      await expectAsked(reference, true);
      await press("Tab");
      await expect(reference).toBeFocused();
      await expect(reference).toHaveAccessibleName(
        say(locale, "Reference to your analysis")
      );
      await expect(reference).toHaveAccessibleDescription(/\S/);

      await submit();
      await expect(reference).toBeFocused();
      expect(changes).toBe(1);

      await reference.evaluate((element: HTMLInputElement) => {
        element.required = false;
      });
      await submit();
      await expect(error).toHaveText(
        say(
          locale,
          "Enter the reference to your analysis of the legitimate interest. Nothing was saved."
        )
      );
      expect(await stored(source)).toEqual(["consent", "v1", null, null]);

      // Going back hides both fields and asks for neither.
      await mode.selectOption("consent");
      await expectAsked(basis, false);
      await expectAsked(reference, false);
      await mode.selectOption("notice");
      await expectAsked(basis, true);
      await expectAsked(reference, true);

      await reference.fill(REFERENCE);
      await actAndAwaitReload(page, submit);
      expect(await stored(source)).toEqual([
        "notice",
        "v2",
        "legitimate_interest",
        REFERENCE
      ]);

      // The list names the basis, and shows the reference as text.
      await expect(
        page
          .locator("tr", { hasText: source.code })
          .locator("[data-notice-basis]")
      ).toHaveText(
        `${say(locale, "Legal basis")}: ${say(locale, "Legitimate interest")} (${REFERENCE})`
      );

      // The form opens with what is stored. Another basis needs no reference, but
      // it needs a new text version.
      await openForm(page, source);
      await expect(basis).toHaveValue("legitimate_interest");
      await expect(reference).toHaveValue(REFERENCE);
      await basis.selectOption("public_task");
      await expectAsked(reference, false);
      await submit();
      await expect(error).toHaveText(
        say(
          locale,
          "Enter a new text version when you change between consent and notice or choose another legal basis. Nothing was saved."
        )
      );
      await version.fill("v3");
      await actAndAwaitReload(page, submit);
      expect(await stored(source)).toEqual([
        "notice",
        "v3",
        "public_task",
        null
      ]);

      // Somebody else changed the source to consent while this form was open.
      await openForm(page, source);
      await withDatabase(async (sql, tenant) => {
        await sql`
          UPDATE awcms_engagement_sources
          SET consent_mode = 'consent', notice_lawful_basis = NULL
          WHERE tenant_id = ${tenant} AND id = ${source.id}
        `;
      });
      await basis.selectOption("pre_contract_request");
      await version.fill("v4");
      await submit();
      await expect(error).toHaveText(
        say(
          locale,
          "The legal basis or its reference does not fit the setting this source has now. Reload the page and try again. Nothing was saved."
        )
      );
    });

    for (const theme of ["light", "dark"] as const) {
      test(`the open form and the submission fit and are accessible (${locale}, ${theme})`, async ({
        page,
        context,
        baseURL,
        source
      }) => {
        test.setTimeout(60_000);

        const submission = await seedWebsiteContact(source, {
          reference: REFERENCE
        });

        await context.addCookies([
          { name: "awcms_locale", value: locale, url: baseURL! }
        ]);
        await context.addInitScript(
          ([key, value]) => localStorage.setItem(key, value),
          [THEME_STORAGE_KEY, theme] as const
        );

        for (const width of [320, 1280]) {
          await page.setViewportSize({ width, height: 900 });
          await page.goto(SOURCES);
          await expect(page.locator("html")).toHaveAttribute(
            "data-theme",
            theme
          );
          await openForm(page, source);
          await page.locator(`${FIELD}-consent-mode`).selectOption("notice");
          await page
            .locator(`${FIELD}-basis`)
            .selectOption("legitimate_interest");
          await expect(page.locator(`${FIELD}-basis-reference`)).toBeVisible();
          await expectSound(page, `form at ${width}px`);

          await page.goto(`/admin/website-engagement/${submission}`);

          const record = page.locator("#website-engagement-consent");

          for (const text of [
            say(locale, "Shows a notice only"),
            say(locale, "None: the website showed a notice"),
            say(locale, "Legal basis"),
            say(locale, "Legitimate interest"),
            say(locale, "Reference to your analysis"),
            REFERENCE
          ]) {
            await expect(record).toContainText(text);
          }
          await expectSound(page, `submission at ${width}px`);
        }
      });
    }
  }
});
