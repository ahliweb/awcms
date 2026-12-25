// @e2e-wave: read
/**
 * The control that has the focus is in sight (Issue #2313, WCAG 2.2 SC 2.4.11).
 *
 * Two bars stay in the window while an admin screen scrolls: the top bar, and
 * the save bar below a settings form. When a control outside the window gets
 * the focus, the browser scrolls to it. It does not know that a bar covers a
 * part of the window, so a control behind a bar counts as visible and nothing
 * moves. Whoever uses the keyboard then cannot see where they are.
 *
 * Each screen is walked the way a keyboard user does it: the skip link, Tab to
 * the last control, Shift+Tab back. The settings screens are found in the
 * source, so a new one is walked as well.
 *
 * Read wave: nothing is typed or sent.
 */
import { readFileSync } from "node:fs";

import { test, expect, type Page } from "./support/e2e-read-wave";
import { ADMIN_PAGES_ROOT, discoverAdminRoutes } from "./support/admin-routes";

const seeded = Boolean(
  process.env.E2E_TENANT_ID &&
  process.env.E2E_LOGIN_IDENTIFIER &&
  process.env.E2E_PASSWORD
);

const WINDOWS = [
  { width: 1280, height: 720 },
  { width: 320, height: 640 }
];

/** Every menu entry has its own fields, so it is long on a new tenant too. */
const LONG_LIST = "/admin/sidebar-menu";

const SETTINGS_SCREENS = discoverAdminRoutes(ADMIN_PAGES_ROOT)
  .filter((route) =>
    readFileSync(route.source, "utf8").includes("<SettingsSaveBar")
  )
  .map((route) => route.url);

/** Enough to pass each edge of the window several times. */
const MOST_STOPS = 150;
/** How much of a control has to be in sight. A lower control: all of it. */
const IN_SIGHT_PX = 24;

type Stop = { control: string; height: number; inSight: number };

/**
 * The control that has the focus and how much of its height no bar covers.
 * `null` when the focus is outside the content of the page.
 */
async function stopHere(page: Page): Promise<Stop | null> {
  return page.evaluate(() => {
    const control = document.activeElement;

    if (!control?.matches("#admin-main *")) return null;

    const box = control.getBoundingClientRect();
    let top = Math.max(box.top, 0);
    let bottom = Math.min(box.bottom, window.innerHeight);

    for (const bar of document.querySelectorAll(".admin-topbar, .save-bar")) {
      if (bar.contains(control)) continue;

      const cover = bar.getBoundingClientRect();

      if (cover.top <= top) top = Math.max(top, cover.bottom);
      else bottom = Math.min(bottom, cover.top);
    }

    return {
      control:
        control.id ||
        control.getAttribute("aria-label") ||
        control.textContent!.trim(),
      height: Math.round(box.height),
      inSight: Math.max(0, Math.round(bottom - top))
    };
  });
}

/** Press the key until the focus has been in the content and leaves it. */
async function walk(page: Page, key: "Tab" | "Shift+Tab"): Promise<Stop[]> {
  const stops: Stop[] = [];

  for (let presses = 0; presses < MOST_STOPS; presses += 1) {
    await page.keyboard.press(key);

    const stop = await stopHere(page);

    if (stop) stops.push(stop);
    else if (stops.length > 0) break;
  }

  return stops;
}

const outOfSight = (stops: Stop[]) =>
  stops.filter((stop) => stop.inSight < Math.min(stop.height, IN_SIGHT_PX));

test.describe("the control that has the focus is in sight (Issue #2313)", () => {
  test.skip(
    !seeded,
    "requires a seeded tenant and a signed-in owner — CI e2e-smoke provides both"
  );

  test("the settings screens are found in the source", () => {
    expect(SETTINGS_SCREENS).toContain("/admin/site-profile");
  });

  for (const path of [LONG_LIST, ...SETTINGS_SCREENS]) {
    for (const { width, height } of WINDOWS) {
      test(`${path} at ${width}px`, async ({ page }) => {
        await page.setViewportSize({ width, height });
        await page.goto(path);
        await expect(page.locator(".save-bar")).toHaveCount(
          path === LONG_LIST ? 0 : 1
        );

        // A page that fits in the window never scrolls and proves nothing.
        expect(
          await page.evaluate(() => document.documentElement.scrollHeight)
        ).toBeGreaterThan(height);

        await page.keyboard.press("Tab");
        await page.keyboard.press("Enter");
        await expect(page.locator("#admin-main")).toBeFocused();

        const belowTheBar = await page.evaluate(
          () =>
            document.querySelector(".admin-breadcrumb")!.getBoundingClientRect()
              .top -
            document.querySelector(".admin-topbar")!.getBoundingClientRect()
              .bottom
        );

        expect
          .soft(
            Math.round(belowTheBar),
            "after the skip link, the first line of the page starts below the top bar"
          )
          .toBeGreaterThanOrEqual(0);

        const there = await walk(page, "Tab");
        const back = await walk(page, "Shift+Tab");

        expect(Math.min(there.length, back.length)).toBeGreaterThan(5);

        for (const [key, stops] of [
          ["Tab", there],
          ["Shift+Tab", back]
        ] as const) {
          const hidden = outOfSight(stops);

          expect
            .soft(
              hidden,
              `${key}: ${hidden.length} of ${stops.length} controls are behind a bar`
            )
            .toEqual([]);
        }
      });
    }
  }
});
