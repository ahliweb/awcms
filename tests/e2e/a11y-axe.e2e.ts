/**
 * Automated accessibility smoke — `@axe-core/playwright` over every admin
 * screen that opens without an id, in both themes and at two viewports.
 *
 * ## Why this exists
 *
 * #858's acceptance criteria required "no critical/serious
 * `@axe-core/playwright` findings" on every route its waves touched
 * (`.admin-status-pill`, `.admin-timeline`, `.admin-stat-card`, the shared
 * media/comments primitives, the ADR-0125 dialogs), but no axe harness ever
 * existed under `tests/e2e/` — the criterion could not be measured while
 * waves 1–7 landed (reported honestly in PR #876). This spec is that harness
 * (Issue #877, epic #858).
 *
 * ## Scope
 *
 * Every static admin screen, found on disk like in the other sweeps
 * (`support/admin-routes.ts`), plus the `STATES` below that only a query
 * string reaches. Each is scanned in light AND dark theme, at 360px (narrowest
 * real phone width, matching `responsive-360.e2e.ts`) and desktop, against the
 * WCAG 2.0, 2.1 and 2.2 A/AA rule sets (2.2 AA is the admin target since
 * 2026-11-20; `wcag22aa` adds axe's `target-size` rule). A run fails on
 * any `critical`/`serious` violation; `moderate`/`minor` are informational
 * only (axe itself, not this repo, decides what belongs in which bucket).
 *
 * The list was written by hand until Issue #2246, and six screens that nobody
 * had added to it were failing. "Purge permanently" on `/admin/seo` was red
 * text on a blue button, 1.07:1.
 *
 * Two things are still not scanned: detail screens, which need an id, and
 * whatever appears only once the tenant has data, or only for somebody other
 * than the owner. One such case has a test of its own: a legal hold, read by a
 * person who may release it (Issue #2262).
 *
 * Error messages are scanned although nothing fails here: the sweep shows the
 * hidden message boxes first. Before Issue #2241 it did not, and error text at
 * 3.81:1 in the dark theme passed every scan.
 *
 * `ConfirmDialog` and `ReasonPanel` (ADR-0125) are scanned separately, each
 * OPENED THROUGH A REAL BUTTON on a page where doing so performs no
 * mutation: `/admin/offices`' delete button for the confirm dialog (the
 * seeded head office row always exists — the same fixture
 * `admin-offices.e2e.ts` relies on) and `/admin/modules`' disable button for
 * the reason panel (a non-core module is enabled by default in every fresh
 * tenant). Both are cancelled rather than submitted, so this spec never
 * performs a mutation through the app — required by its READ_WAVE
 * classification (`support/e2e-read-wave.ts` fails the test otherwise). A
 * moderation-queue confirm dialog would have needed seeded comment rows this
 * spec does not create; the offices/modules pair needs no fixture at all.
 *
 * ## Theme switching: the app's real mechanism, not a stub
 *
 * `src/lib/security/theme-init-script.ts` resolves the active theme from
 * `localStorage["awcms_theme"]` on every page load (an inline, CSP-hashed
 * script that runs before first paint). This spec sets that same key through
 * `page.evaluate` after establishing the app's origin with one navigation,
 * then reloads — the identical mechanism a real operator's click on
 * `ThemeToggle.astro` drives (`src/lib/ui/theme-toggle-client.ts` writes the
 * same key). No CSS override, no `prefers-color-scheme` emulation standing in
 * for the real switch.
 *
 * ## Why READ_WAVE
 *
 * Every scan is a `page.goto` plus, for the two dialog cases, opening and
 * then CANCELLING a dialog. Nothing here changes tenant state through the
 * app, so it belongs beside `responsive-360.e2e.ts` and the other read-only
 * sweeps rather than in WRITE_WAVE — see `tests/e2e/support/e2e-waves.ts`.
 */
import AxeBuilder from "@axe-core/playwright";

import { test, expect, type Page } from "./support/e2e-read-wave";

import { discoverAdminRoutes, ADMIN_PAGES_ROOT } from "./support/admin-routes";
import { provideTenant } from "./support/e2e-auth";
import { seedRestrictedUser } from "./support/e2e-restricted-user";
import { THEME_STORAGE_KEY } from "../../src/lib/security/theme-init-script";

/**
 * WCAG 2.0, 2.1 and 2.2, levels A and AA. `wcag22aa` was added when the admin
 * target rose from 2.1 AA to 2.2 AA; it brings axe's `target-size` rule. The
 * other 2.2 criteria are not covered by axe and are reviewed by hand (doc 14).
 */
const WCAG_TAGS = [
  "wcag2a",
  "wcag2aa",
  "wcag21a",
  "wcag21aa",
  "wcag22aa"
] as const;

/** axe impact levels that fail the build; `moderate`/`minor` are reported, not blocking. */
const BLOCKING_IMPACTS = new Set(["critical", "serious"]);

const THEMES = ["light", "dark"] as const;
type Theme = (typeof THEMES)[number];

const VIEWPORTS = [
  { label: "360px", width: 360, height: 640 },
  { label: "desktop", width: 1280, height: 800 }
] as const;

const screens = discoverAdminRoutes(ADMIN_PAGES_ROOT).filter(
  (route) => !route.dynamic
);

/** States of those screens that only a query string reaches. */
const STATES = [
  // Issue #1196: filter chips, a sorted header (`aria-sort`), a page size of 10.
  "/admin/users?status=active&sort=status&dir=desc&limit=10",
  // The empty state that names the query.
  "/admin/users?q=zz-no-such-user-zz",
  "/admin/inventory?view=movements",
  "/admin/tax?view=report",
  "/admin/procurement?view=documents",
  "/admin/procurement?view=policy"
];

const PATHS = [...screens.map((screen) => screen.url), ...STATES];

/** Buttons a fresh tenant shows, one per look and place they can stand. */
const HOVERED_BUTTONS = [
  { path: "/admin/seo", button: "#redirect-purge-btn" }, // destructive, in a form
  { path: "/admin/site-search", button: "#site-search-rebuild" }, // destructive, on the page
  { path: "/admin/theming", button: "#theming-retire" }, // destructive, on the page
  { path: "/admin/site-profile", button: "#profile-add-social" }, // secondary, in a form
  { path: "/admin/seo", button: "#redirect-validate-btn" }, // inline, in a form
  { path: "/admin/users", button: ".data-toolbar-submit" } // main, with `btn`
];

const tenantId = process.env.E2E_TENANT_ID;
const loginIdentifier = process.env.E2E_LOGIN_IDENTIFIER;
const password = process.env.E2E_PASSWORD;
const databaseUrl = process.env.DATABASE_URL;
const seeded = Boolean(tenantId && loginIdentifier && password);

/**
 * One human-readable line per offending node, e.g.:
 * `color-contrast [serious] target=".admin-status-pill" — Elements must have
 * sufficient colour contrast — help: https://…`
 */
type AxeViolation = Awaited<
  ReturnType<AxeBuilder["analyze"]>
>["violations"][number];

function describeViolations(violations: AxeViolation[]): string[] {
  const lines: string[] = [];

  for (const violation of violations) {
    for (const node of violation.nodes) {
      lines.push(
        `${violation.id} [${violation.impact ?? "unknown"}] ` +
          `target=${JSON.stringify(node.target)} — ${violation.help} ` +
          `(${violation.helpUrl})`
      );
    }
  }

  return lines;
}

/**
 * Run axe against the current page/state, or against one element of it, and
 * soft-assert no blocking violation. `expect.soft` (not a hard assertion) so
 * one broken screen does not hide every other one in the same run — the same
 * reporting shape `admin-screens-render.e2e.ts` and `responsive-360.e2e.ts`
 * use for their fleet sweeps.
 */
async function scanForViolations(
  page: Page,
  context: string,
  selector?: string
): Promise<void> {
  const builder = new AxeBuilder({ page }).withTags([...WCAG_TAGS]);
  if (selector) builder.include(selector);
  const results = await builder.analyze();

  const blocking = results.violations.filter(
    (v) => v.impact && BLOCKING_IMPACTS.has(v.impact)
  );

  const lines = describeViolations(blocking);

  expect
    .soft(
      lines,
      `${context}: ${blocking.length} critical/serious axe violation(s):\n` +
        lines.map((l) => `  - ${l}`).join("\n")
    )
    .toEqual([]);
}

/**
 * Show every message box that waits for something to fail, the way
 * `messageBox().show()` (`src/lib/ui/admin-form-client.ts`) does it, but
 * without the failed request.
 */
async function showMessageBoxes(page: Page): Promise<void> {
  await page.evaluate(() => {
    const boxes = document.querySelectorAll<HTMLElement>(
      ':is([role="alert"], .admin-error, .form-error)[hidden]'
    );

    for (const box of boxes) {
      if (box.childElementCount === 0) box.textContent = "Error message";
      box.hidden = false;
    }
  });
}

/**
 * Set `localStorage[THEME_STORAGE_KEY]` on the app's own origin, then reload
 * so the inline init script (`theme-init-script.ts`) resolves `data-theme`
 * from the new value — the exact mechanism a real click on `ThemeToggle`
 * drives, just without the click.
 */
async function setTheme(page: Page, theme: Theme): Promise<void> {
  await page.evaluate(([key, value]) => localStorage.setItem(key, value), [
    THEME_STORAGE_KEY,
    theme
  ] as const);

  await page.evaluate((expected) => {
    // Sanity check inside the browser context: fail loudly rather than scan
    // a page that silently kept the previous theme.
    if (localStorage.getItem("awcms_theme") !== expected) {
      throw new Error("theme storage key mismatch after setTheme");
    }
  }, theme);
}

test.describe("admin a11y smoke (axe-core, WCAG 2.0/2.1/2.2 A+AA)", () => {
  test.skip(
    !seeded,
    "requires a seeded tenant — CI e2e-smoke provisions one via POST /api/v1/setup/initialize"
  );

  // `src/styles/motion.css`'s `.fade-in-up` entrance (240ms, applied to every
  // `.admin-section`) genuinely reduces `opacity` on its ancestor while it
  // plays, and axe samples RENDERED pixel colour rather than trusting
  // computed style — a scan that lands mid-animation reports a real but
  // transient contrast dip on everything inside (measured directly while
  // diagnosing this spec: an ancestor `opacity: 0.617` mid-fade turned a
  // 5.19:1 token pair into 3.11:1). That is not what this spec means to
  // measure: a user does not perceive the 240ms transition as the page's
  // steady state, and rescanning after every `page.goto` would make the run
  // both slow and non-deterministic (how long the animation has run at
  // scan-time depends on machine speed). `reducedMotion: "reduce"` uses the
  // app's OWN already-implemented WCAG 2.3.3 mode (`motion.css`'s
  // `@media (prefers-reduced-motion: reduce)` block sets `opacity: 1
  // !important` with no animation) rather than an ad hoc wait/sleep — every
  // scan below runs against the same settled state a reduced-motion user
  // always sees.
  test.use({ reducedMotion: "reduce" });

  test("the route walk found the screens", () => {
    // Same guard as the other sweeps: with no routes, every scan below passes
    // by having nothing to do.
    expect(
      screens.length,
      "no static admin screens were discovered under src/pages/admin"
    ).toBeGreaterThan(40);
  });

  for (const theme of THEMES) {
    for (const viewport of VIEWPORTS) {
      test(`no admin screen has a critical/serious axe violation (${theme} theme, ${viewport.label})`, async ({
        page
      }) => {
        test.setTimeout(600_000);

        await page.setViewportSize(viewport);
        // localStorage is origin-scoped, so a page has to be open first.
        await page.goto("/admin");
        await setTheme(page, theme);

        for (const path of PATHS) {
          const response = await page.goto(path);
          const status = response?.status() ?? 0;

          // Axe has nothing meaningful to scan on a page that never painted,
          // but skipping silently would let a broken route turn this sweep
          // vacuous — a render that throws is a 404 here, not a 500. So a
          // non-200 is a soft failure of its own, then the scan is skipped.
          expect
            .soft(status, `${path} (${theme}, ${viewport.label})`)
            .toBe(200);
          if (status !== 200) continue;

          await showMessageBoxes(page);
          await scanForViolations(
            page,
            `${path} (${theme} theme, ${viewport.label})`
          );
        }
      });
    }
  }

  // Axe measures the colours on screen, so a hover colour is measured only
  // while the pointer is on the control.
  test("buttons stay readable under the pointer", async ({ page }) => {
    test.setTimeout(60_000);

    await page.goto("/admin");

    for (const theme of THEMES) {
      await setTheme(page, theme);

      for (const { path, button } of HOVERED_BUTTONS) {
        await page.goto(path);
        await page.locator(button).hover();
        // The colours fade in. A scan halfway measures neither state.
        await page
          .locator(button)
          .evaluate((element) =>
            Promise.all(element.getAnimations().map((fade) => fade.finished))
          );

        await scanForViolations(
          page,
          `${button} under the pointer (${path}, ${theme} theme)`,
          button
        );
      }
    }
  });

  test("the ADR-0125 ConfirmDialog has no critical/serious axe violations while open (opened then cancelled, no mutation)", async ({
    page
  }) => {
    test.setTimeout(60_000);

    // /admin/offices always has the seeded head office row (the same
    // fixture `admin-offices.e2e.ts` depends on), so its delete button is a
    // reliable, no-fixture-required way to open the shared confirm dialog.
    await page.goto("/admin/offices");

    // Delete lives in the row's More menu (RowActions, #1728/#1796): open
    // the menu of the row that carries it first.
    const officeRow = page.locator("tr:has(.office-delete-btn)").first();
    await officeRow.locator("[data-row-menu-trigger]").click();
    const deleteButton = officeRow.locator(".office-delete-btn");
    await expect(deleteButton).toBeVisible();
    await deleteButton.click();

    const dialog = page.locator("#confirm-dialog");
    await expect(dialog).toBeVisible();

    await scanForViolations(page, "#confirm-dialog (open, /admin/offices)");

    // Cancel — never confirm. No DELETE request is ever sent.
    await page.locator("#confirm-dialog-cancel").click();
    await expect(dialog).toBeHidden();
  });

  test("the ADR-0125 ReasonPanel has no critical/serious axe violations while open, its error message included (cancelled, no mutation)", async ({
    page
  }) => {
    test.setTimeout(60_000);

    await page.goto("/admin");

    for (const theme of THEMES) {
      await setTheme(page, theme);

      // /admin/modules always has at least one enabled, non-core module (every
      // fresh tenant ships with e.g. blog-content/theming/media-library
      // enabled), so its "Disable" button reliably opens the shared reason
      // panel with no fixture of its own.
      await page.goto("/admin/modules");

      const disableButton = page
        .locator(".module-toggle[data-reason-action]")
        .first();
      await expect(disableButton).toBeVisible();
      await disableButton.click();

      const panel = page.locator("[data-reason-panel]");
      await expect(panel).toBeVisible();

      await showMessageBoxes(page);
      await expect(panel.locator("[data-reason-panel-error]")).toBeVisible();
      await scanForViolations(
        page,
        `reason panel (open, /admin/modules, ${theme} theme)`
      );

      // Cancel — never submit. No PATCH/POST request is ever sent.
      await page.locator("[data-reason-panel-cancel]").click();
      await expect(panel).toBeHidden();
    }
  });
});

test.describe("a person who may release a legal hold", () => {
  test.skip(
    !(tenantId && databaseUrl),
    "requires a seeded tenant and DATABASE_URL — CI e2e-smoke provides both"
  );

  // Not the shared owner, who may place a hold and so never sees "Release"
  // (ADR-0037): this must not inherit the session the `read` project supplies.
  test.use({
    storageState: { cookies: [], origins: [] },
    reducedMotion: "reduce"
  });

  test("has no critical/serious axe violation on the screen with the hold", async ({
    page
  }) => {
    test.setTimeout(90_000);

    const checker = await seedRestrictedUser(
      databaseUrl!,
      tenantId!,
      "hold-checker"
    );

    await page.goto("/login");
    await provideTenant(page, tenantId!);
    await page.locator("#login-identifier").fill(checker.loginIdentifier);
    await page.locator("#password").fill(checker.password);
    await page.locator("#login-submit").click();
    await page.waitForURL("**/admin");

    for (const theme of THEMES) {
      await setTheme(page, theme);

      for (const viewport of VIEWPORTS) {
        await page.setViewportSize(viewport);
        await page.goto("/admin/data-lifecycle");

        // "Reason" alone passes: axe accepts a small target with room around it.
        await expect(
          page.locator(".hold-release summary").first(),
          "“Release” is not on the screen"
        ).toBeVisible();
        await scanForViolations(
          page,
          `/admin/data-lifecycle with a hold to release (${theme} theme, ${viewport.label})`
        );
      }
    }
  });
});
