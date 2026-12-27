// @e2e-wave: read
/**
 * The side panel of Mission Control while the page scrolls (Issue #2319).
 *
 * The panel is sticky from 1024px up, and it stopped 16px from the top of the
 * window. The top bar covers the first 58px, so the panel's title, "Selected
 * object", ended up entirely behind it. This only shows when the list beside
 * the panel is taller than the window, which a seeded tenant does not have, so
 * the list is made long in the page. The layout cannot tell who added a row.
 *
 * Read wave: nothing here sends a request that changes anything.
 */
import { test, expect, type Page } from "./support/e2e-read-wave";

const seeded = Boolean(
  process.env.E2E_TENANT_ID &&
  process.env.E2E_LOGIN_IDENTIFIER &&
  process.env.E2E_PASSWORD
);

const SCREEN = "/admin/omes/mission-control";
/** The two columns, and so the sticky panel, start at 1024px. */
const WIDE_WIDTHS = [1024, 1280];
const HEIGHT_PX = 720;
const SCROLL_PX = 1000;

async function openWithLongList(page: Page): Promise<void> {
  await page.goto(SCREEN);
  // Shown by the screen's script, so this also waits for the script.
  await expect(page.locator("#omes-mc-hud")).toBeVisible();
  await page.evaluate(() => {
    const list =
      document.querySelector(".omes-mc-side")!.previousElementSibling!;

    for (let index = 0; index < 120; index += 1) {
      const row = document.createElement("p");
      row.textContent = `Row ${index}`;
      list.append(row);
    }
  });
}

test.describe("the Mission Control side panel stays below the top bar (Issue #2319)", () => {
  test.skip(
    !seeded,
    "requires a seeded tenant and a signed-in owner — CI e2e-smoke provides both"
  );

  for (const width of WIDE_WIDTHS) {
    test(`the panel's title stays readable when scrolled at ${width}px`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: HEIGHT_PX });
      await openWithLongList(page);
      await page.evaluate((y) => window.scrollTo(0, y), SCROLL_PX);

      const measure = await page.evaluate(() => ({
        scrolled: window.scrollY,
        barBottom: document
          .querySelector(".admin-topbar")!
          .getBoundingClientRect().bottom,
        panelTop: document
          .querySelector(".omes-mc-side")!
          .getBoundingClientRect().top,
        titleTop: document
          .querySelector("#omes-mc-hud-title")!
          .getBoundingClientRect().top
      }));

      expect(measure.scrolled, "the page scrolled").toBe(SCROLL_PX);
      expect(
        measure.panelTop,
        `the panel starts at ${measure.panelTop}px, the bar ends at ${measure.barBottom}px`
      ).toBeGreaterThanOrEqual(measure.barBottom);
      expect(measure.titleTop).toBeGreaterThanOrEqual(measure.barBottom);
    });
  }

  test("below 1024px the panel is not sticky", async ({ page }) => {
    await page.setViewportSize({ width: 768, height: HEIGHT_PX });
    await openWithLongList(page);

    await expect(page.locator(".omes-mc-side")).toHaveCSS("position", "static");
  });
});
