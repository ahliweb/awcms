// @e2e-wave: read
/**
 * Text that a browser script writes follows the reader's language (Issue #2223).
 *
 * A browser script cannot translate, so the page renders each sentence with
 * `t()` into a `data-msg-*` attribute and the script reads it from there. The
 * source gates check that the names agree. Only a browser shows the sentence
 * arriving on the page, in each state the script really has: loading, loaded,
 * empty, refused and failed.
 *
 * READ wave: every request this spec sends to the app is a GET. The answers
 * that stand for an empty list, a refusal or a failure are fulfilled by the
 * spec itself. The two texts that only appear after a POST are in
 * `admin-script-text-actions.e2e.ts`.
 *
 * Not covered, and said plainly: `/admin/partners` shows its access code only
 * after a grant to an engaged partner, which needs a second tenant. Its
 * sentence is checked where the page hands it down, not where it is shown.
 */
import { LOCALES, oneOf, say } from "./support/catalogue-text";
import { expect, test, type Page } from "./support/e2e-read-wave";

const seeded = Boolean(
  process.env.E2E_TENANT_ID &&
  process.env.E2E_LOGIN_IDENTIFIER &&
  process.env.E2E_PASSWORD
);

const isSessionsRequest = (url: URL): boolean =>
  /^\/api\/v1\/users\/[^/]+\/sessions$/.test(url.pathname);
const isTermsRequest = (url: URL): boolean =>
  url.pathname === "/api/v1/blog/terms";
const isInstitutionsRequest = (url: URL): boolean =>
  url.pathname === "/api/v1/blog/institutions";

/**
 * Two sessions: the caller's own with nothing recorded, and one with everything.
 *
 * The sign-in method is `sso` and not the more common one on purpose: a secret
 * scanner reads that word followed by a quoted value as a credential.
 */
const TWO_SESSIONS = [
  {
    id: "00000000-0000-4000-8000-000000000001",
    issuedAt: "2026-12-22T01:00:00.000Z",
    expiresAt: "2026-12-23T01:00:00.000Z",
    assuranceLevel: "aal1",
    originAuth: "sso",
    clientIpHash: null,
    userAgentSummary: null,
    isCallerSession: true
  },
  {
    id: "00000000-0000-4000-8000-000000000002",
    issuedAt: "2026-12-22T02:00:00.000Z",
    expiresAt: "2026-12-23T02:00:00.000Z",
    assuranceLevel: "aal1",
    originAuth: "sso",
    clientIpHash: "0123456789abcdef0123456789abcdef",
    userAgentSummary: "Chrome on Linux",
    isCallerSession: false
  }
];

/** Opens the sessions panel of the first user row and returns it. */
async function openSessionsPanel(page: Page) {
  await page.goto("/admin/users");
  // The row menu and the panel are wired by the page's own module, which is
  // deferred. A click before it has run is discarded.
  await expect(page.locator("html[data-admin-delegation-ready]")).toBeAttached({
    timeout: 15_000
  });

  const row = page
    .locator("#users-table tbody tr:has([data-row-menu-trigger])")
    .first();
  await row.locator("[data-row-menu-trigger]").click();
  await row.locator(".js-user-sessions").click();

  return page.locator("tr.session-panel-row:not([hidden])");
}

for (const locale of LOCALES) {
  test.describe(`text written by a browser script, in ${locale}`, () => {
    test.skip(
      !seeded,
      "requires a seeded tenant: CI e2e-smoke provisions one via POST /api/v1/setup/initialize"
    );

    test.beforeEach(async ({ context, baseURL }) => {
      await context.addCookies([
        { name: "awcms_locale", value: locale, url: baseURL! }
      ]);
    });

    test("/admin/users: the sessions panel", async ({ page }) => {
      const count = (value: number | string): string =>
        say(locale, "{count} live session(s).", { count: value });
      const none = say(locale, "No live sessions.");

      // The real answer for this user, whatever it is.
      let panel = await openSessionsPanel(page);
      await expect(panel.locator(".js-session-status")).toHaveText(
        oneOf(count("#"), none)
      );

      // Loading, then loaded. The answer is held back so that "loading" can be
      // read before it is replaced.
      let release = (): void => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      await page.route(isSessionsRequest, async (route) => {
        await held;
        await route.fulfill({
          json: { success: true, data: { sessions: TWO_SESSIONS } }
        });
      });
      panel = await openSessionsPanel(page);
      await expect(panel.locator(".js-session-status")).toHaveText(
        say(locale, "Loading sessions…")
      );
      release();
      await expect(panel.locator(".js-session-status")).toHaveText(count(2));
      await expect(panel.locator(".js-session-list .cell-muted")).toHaveText([
        [
          say(locale, "unknown device"),
          "sso",
          "aal1",
          say(locale, "ip not recorded"),
          say(locale, "this session")
        ].join(" · "),
        "Chrome on Linux · sso · aal1 · ip 0123456789ab"
      ]);

      // Empty.
      await page.unrouteAll();
      await page.route(isSessionsRequest, (route) =>
        route.fulfill({ json: { success: true, data: { sessions: [] } } })
      );
      panel = await openSessionsPanel(page);
      await expect(panel.locator(".js-session-status")).toHaveText(none);
      await expect(panel.locator(".js-session-list li")).toHaveCount(0);

      // Failed.
      await page.unrouteAll();
      await page.route(isSessionsRequest, (route) =>
        route.fulfill({ status: 500, json: { success: false } })
      );
      panel = await openSessionsPanel(page);
      await expect(panel.locator(".js-session-status")).toHaveText(
        say(locale, "Sessions could not be loaded.")
      );
    });

    test("/admin/blog: the term and institution pickers", async ({ page }) => {
      const terms = page.locator("#create-term-picker");
      const institutions = page.locator("#create-institution-picker");

      // The real vocabularies: four groups, each under its own heading.
      await page.goto("/admin/blog");
      await expect(terms.locator(".term-group-title")).toHaveText([
        say(locale, "Categories"),
        say(locale, "Tags"),
        say(locale, "Channels"),
        say(locale, "Topics")
      ]);

      // Nothing defined yet.
      const empty = say(locale, "None defined yet.");
      await page.route(isTermsRequest, (route) =>
        route.fulfill({ json: { success: true, data: { terms: [] } } })
      );
      await page.route(isInstitutionsRequest, (route) =>
        route.fulfill({ json: { success: true, data: { institutions: [] } } })
      );
      await page.goto("/admin/blog");
      await expect(terms.locator(".form-hint")).toHaveText([
        empty,
        empty,
        empty,
        empty
      ]);
      await expect(institutions.locator(".form-hint")).toHaveText([empty]);

      // Refused: the person may not read the list.
      await page.unrouteAll();
      await page.route(isTermsRequest, (route) =>
        route.fulfill({ status: 403, json: { success: false } })
      );
      await page.route(isInstitutionsRequest, (route) =>
        route.fulfill({ status: 403, json: { success: false } })
      );
      await page.goto("/admin/blog");
      await expect(terms).toHaveText(
        say(
          locale,
          "You do not have permission to read the taxonomy, so terms cannot be assigned here."
        )
      );
      await expect(institutions).toHaveText(
        say(
          locale,
          "You do not have permission to read institutions, so they cannot be assigned here."
        )
      );

      // Failed.
      await page.unrouteAll();
      await page.route(isTermsRequest, (route) =>
        route.fulfill({ status: 500, json: { success: false } })
      );
      await page.route(isInstitutionsRequest, (route) =>
        route.fulfill({ status: 500, json: { success: false } })
      );
      await page.goto("/admin/blog");
      await expect(terms).toHaveText(
        say(
          locale,
          "The taxonomy could not be loaded. Terms were left unchanged."
        )
      );
      await expect(institutions).toHaveText(
        say(
          locale,
          "Institutions could not be loaded. They were left unchanged."
        )
      );
    });

    test("/admin/site-profile: the button that removes a social link", async ({
      page
    }) => {
      await page.goto("/admin/site-profile");

      const remove = page.locator(
        "#profile-social-links .social-link-row button"
      );

      // "Add" is wired by the page's own module, which is deferred: a click
      // before it has run is discarded, so it is repeated until a row exists.
      await expect(async () => {
        await page.locator("#profile-add-social").click();
        await expect(remove.first()).toBeVisible({ timeout: 1_000 });
      }).toPass({ timeout: 15_000 });

      await expect(remove.first()).toHaveText(say(locale, "Remove"));
    });

    test("/admin/partners hands down the sentence for its access code", async ({
      page
    }) => {
      await page.goto("/admin/partners");

      await expect(page.locator("#partners-access-code")).toHaveAttribute(
        "data-msg-code",
        say(locale, "Access code (shown once — copy it now):")
      );
    });
  });
}
