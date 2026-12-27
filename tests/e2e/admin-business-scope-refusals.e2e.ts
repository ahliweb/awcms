// @e2e-wave: write
/**
 * What `/admin/business-scope` says when the endpoint refuses an assignment
 * because the person assigning does not hold the role or the scope themselves,
 * and when it refuses to end an assignment without which a person has no limit
 * (Issue #2176, ADR-0191 amendments 4 and 5).
 *
 * The sentences are translated on the server and shown by the page's own
 * module after a POST, so only a browser shows whether the right one appears,
 * in the language of the page. Each is checked at the narrowest and at a
 * desktop width, in both themes, with an axe scan of the open message and form.
 * The Revoke button needs an assignment on the screen, so one is seeded for an
 * invented person who cannot sign in.
 *
 * WRITE wave by what it sends, not by what it changes: the spec answers the
 * requests itself, so nothing is stored. The rules are tested against a real
 * database in `tests/integration/business-scope-grant-bound-route.integration.test.ts`
 * and `tests/integration/business-scope-revoke-bound.integration.test.ts`.
 */
import AxeBuilder from "@axe-core/playwright";
import {
  expect,
  test,
  type BrowserContext,
  type Locator,
  type Page
} from "@playwright/test";
import { SQL } from "bun";

import { THEME_STORAGE_KEY } from "../../src/lib/security/theme-init-script";
import type { Locale } from "../../src/lib/i18n";
import { LOCALES, say } from "./support/catalogue-text";

const databaseUrl = process.env.DATABASE_URL;
const seeded = Boolean(
  process.env.E2E_TENANT_ID &&
  process.env.E2E_LOGIN_IDENTIFIER &&
  process.env.E2E_PASSWORD
);

const THEMES = ["light", "dark"] as const;
const WIDTHS = [320, 1280];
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

const LAST_ASSIGNMENT =
  "Ending this scope assignment would leave this person without a scope limit, now or later. Only an owner, or someone who is not limited to a scope, can end it.";

async function openScreen(
  page: Page,
  context: BrowserContext,
  view: { baseURL: string; locale: Locale; theme: string; width: number }
): Promise<void> {
  await context.addCookies([
    { name: "awcms_locale", value: view.locale, url: view.baseURL }
  ]);
  await page.addInitScript(([key, value]) => localStorage.setItem(key, value), [
    THEME_STORAGE_KEY,
    view.theme
  ] as const);
  await page.setViewportSize({ width: view.width, height: 800 });
  await page.goto("/admin/business-scope");
  // The controls are wired by the page's own module, which is deferred.
  await expect(page.locator("html[data-admin-delegation-ready]")).toBeAttached({
    timeout: 15_000
  });
  await expect(page.locator("html")).toHaveAttribute("data-theme", view.theme);
}

/** The text stays in its box, and the box on the screen. */
async function expectFits(
  message: Locator,
  width: number,
  label: string
): Promise<void> {
  const box = await message.evaluate((el) => ({
    content: el.scrollWidth,
    inner: el.clientWidth,
    right: Math.round(el.getBoundingClientRect().right)
  }));

  expect(
    box.content,
    `${label}: the text runs out of its box at ${width}px`
  ).toBeLessThanOrEqual(box.inner + 1);
  expect(
    box.right,
    `${label}: the box ends at ${box.right}px on a ${width}px screen`
  ).toBeLessThanOrEqual(width);
}

async function expectNoAxeFinding(
  page: Page,
  selectors: readonly string[]
): Promise<void> {
  const builder = new AxeBuilder({ page }).withTags(WCAG_TAGS);
  for (const selector of selectors) builder.include(selector);
  const { violations } = await builder.analyze();

  expect(
    violations
      .filter((v) => v.impact === "critical" || v.impact === "serious")
      .map((v) => `${v.id}: ${v.nodes.map((n) => n.target).join(" | ")}`),
    "axe critical/serious findings"
  ).toEqual([]);
}

/** One active assignment of an invented person at the tenant's own office. */
async function seedAssignment(tenant: string): Promise<string> {
  const sql = new SQL(databaseUrl!, { max: 1 });

  try {
    return await sql.begin(async (tx) => {
      await tx`SELECT set_config('app.current_tenant_id', ${tenant}, true)`;
      const [profile] = await tx`
        INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
        VALUES (${tenant}, 'person', 'E2E Scoped Person')
        RETURNING id
      `;
      const [identity] = await tx`
        INSERT INTO awcms_identities
          (tenant_id, profile_id, login_identifier, password_hash)
        VALUES (${tenant}, ${profile.id},
                ${`e2e-scoped-${crypto.randomUUID()}@example.com`}, 'none')
        RETURNING id
      `;
      const [person] = await tx`
        INSERT INTO awcms_tenant_users (tenant_id, identity_id)
        VALUES (${tenant}, ${identity.id})
        RETURNING id
      `;
      const [assignment] = await tx`
        INSERT INTO awcms_business_scope_assignments
          (tenant_id, tenant_user_id, scope_type, scope_id,
           granted_by_tenant_user_id)
        SELECT ${tenant}, ${person.id}, 'office', o.id, ${person.id}
        FROM awcms_offices o
        WHERE o.tenant_id = ${tenant}
        ORDER BY o.created_at
        LIMIT 1
        RETURNING id
      `;

      return assignment.id as string;
    });
  } finally {
    await sql.close();
  }
}

// axe reads rendered colours, and the entrance animation fades them.
test.use({ reducedMotion: "reduce" });

test.describe("/admin/business-scope: a refused assignment", () => {
  test.skip(
    !seeded,
    "requires a seeded tenant: CI e2e-smoke provisions one via POST /api/v1/setup/initialize"
  );

  for (const locale of LOCALES) {
    for (const theme of THEMES) {
      for (const width of WIDTHS) {
        test(`says why, in ${locale}, ${theme}, at ${width}px`, async ({
          page,
          context,
          baseURL
        }) => {
          let code: string = REFUSALS[0].code;
          await page.route(isAssignRequest, (route) =>
            route.request().method() === "POST"
              ? route.fulfill({
                  status: 409,
                  json: { success: false, error: { code, message: "refused" } }
                })
              : route.fallback()
          );
          await openScreen(page, context, {
            baseURL: baseURL!,
            locale,
            theme,
            width
          });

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
            await expectFits(message, width, refusal.code);
          }

          await expectNoAxeFinding(page, [
            "#business-scope-action-error",
            "#assign-scope-form"
          ]);
        });
      }
    }
  }
});

test.describe("/admin/business-scope: a refused revocation", () => {
  test.skip(
    !seeded || !databaseUrl,
    "requires a seeded tenant and DATABASE_URL: CI e2e-smoke provides both"
  );

  let assignmentId = "";

  test.beforeAll(async () => {
    assignmentId = await seedAssignment(process.env.E2E_TENANT_ID!);
  });

  for (const locale of LOCALES) {
    for (const theme of THEMES) {
      for (const width of WIDTHS) {
        test(`says why in the panel, in ${locale}, ${theme}, at ${width}px`, async ({
          page,
          context,
          baseURL
        }) => {
          const url = `/api/v1/identity/business-scope/assignments/${assignmentId}/revoke`;
          const keys: Array<string | undefined> = [];
          let code = "LAST_SCOPE_ASSIGNMENT";
          await page.route(
            (target) => target.pathname === url,
            (route) => {
              keys.push(route.request().headers()["idempotency-key"]);
              return route.fulfill({
                status: 409,
                json: { success: false, error: { code, message: "refused" } }
              });
            }
          );
          await openScreen(page, context, {
            baseURL: baseURL!,
            locale,
            theme,
            width
          });

          const opener = page.locator(`button[data-reason-action="${url}"]`);
          const panel = page.locator("#admin-reason-panel");
          const submit = panel.locator("[data-reason-panel-submit]");
          const message = panel.locator("[data-reason-panel-error]");
          const reason = panel.locator("[data-reason-panel-textarea]");

          await opener.press("Enter");
          await expect(panel).toBeVisible();
          await reason.fill("No longer needed");
          await submit.press("Enter");

          await expect(message).toHaveText(say(locale, LAST_ASSIGNMENT));
          await expect(message).toBeInViewport({ ratio: 1 });
          await expect(submit).toBeEnabled();
          await expect(reason).toHaveValue("No longer needed");
          await expectFits(message, width, code);
          await expectNoAxeFinding(page, ["#admin-reason-panel"]);

          // Another refusal keeps the general text, and a retry the same key.
          code = "ALREADY_REVOKED";
          await submit.press("Enter");
          await expect(message).not.toHaveText(say(locale, LAST_ASSIGNMENT));
          await expect(message).toBeVisible();
          await expect.poll(() => keys.length).toBe(2);
          expect(keys[0]).toBeTruthy();
          expect(keys[1]).toBe(keys[0]!);

          await page.keyboard.press("Escape");
          await expect(panel).toBeHidden();
          await expect(opener).toBeFocused();
        });
      }
    }
  }
});
