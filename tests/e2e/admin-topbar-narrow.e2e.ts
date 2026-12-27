// @e2e-wave: read
/**
 * The admin top bar at phone widths (Issue #2222).
 *
 * The row is a fixed 58px line that cannot wrap, because the sticky sidebar
 * measures its height. Everything in it therefore has to fit, and the account
 * link did not: its role line had a maximum width and nothing that let it get
 * narrower, so the row was wider than the screen for every account at 320px
 * and, for an account with several roles, up to 414px.
 *
 * `responsive-360.e2e.ts` owns "no admin screen scrolls sideways". This file
 * owns what that sweep cannot see:
 *
 * - **An account with several roles.** The seeded owner holds one short role.
 *   Giving it more would be a write to the tenant every other spec in this wave
 *   reads, so the long text is put into the page instead. The role line is
 *   plain server-rendered text; the layout cannot tell who wrote it.
 * - **Controls that overlap instead of overflowing.** The first fix for this
 *   issue let the whole account cluster shrink, and the row then fitted by
 *   sliding the brand tile under the sync indicator. The page did not scroll
 *   sideways, so the sweep passed. Each control is compared with the next one
 *   here.
 * - **The one-role account at 360px.** That same fix cut "owner" to "o…" at the
 *   most common narrow phone width, where it had been shown whole. A fix for a
 *   long role list must not cost the short one its text.
 * - **The link's name.** Below 360px the role line is dropped; the name a
 *   screen reader announces must stay what it was.
 *
 * Read wave: nothing here sends a request that changes anything.
 */
import { test, expect, type Page } from "./support/e2e-read-wave";

const tenantId = process.env.E2E_TENANT_ID;
const loginIdentifier = process.env.E2E_LOGIN_IDENTIFIER;
const password = process.env.E2E_PASSWORD;

const seeded = Boolean(tenantId && loginIdentifier && password);

/** A screen with little of its own on it: what is measured is the row above it. */
const SCREEN = "/admin/account";
/** Long enough to need the ellipsis at every width below 768px. */
const LONG_ROLE_LIST = "platform_administrator, content_editor, crm_manager";
/** The role line is dropped below this width. */
const ROLE_LINE_FROM_PX = 360;
/** Every width below the 768px breakpoint that a rule in this row turns on. */
const PHONE_WIDTHS = [320, 340, 359, 360, 375, 390, 414, 480, 640, 767];
const HEIGHT_PX = 640;
const SUBPIXEL_PX = 1;
/** WCAG 2.2 SC 2.5.8 (Target Size, Minimum). */
const MIN_TARGET_PX = 24;

type TopbarMeasure = {
  /** How far the row's content reaches past the row's own box. */
  rowOverflow: number;
  linkLeft: number;
  linkRight: number;
  linkWidth: number;
  linkHeight: number;
  roleLineShown: boolean;
  /** The role text is wider than the box it is drawn in. */
  roleCut: boolean;
  /** "a overlaps b by Npx" for each control that reaches into the next one. */
  overlaps: string[];
};

/**
 * Measure the row as it is drawn. `roleText`, when given, replaces the role
 * line's text first.
 */
async function measureTopbar(
  page: Page,
  roleText?: string
): Promise<TopbarMeasure> {
  return page.evaluate(async (text) => {
    // Widths are measured in the font the reader gets. Before the web font is
    // in, the fallback's letters are a different width and "cut" means
    // nothing.
    await document.fonts.ready;

    const row = document.querySelector<HTMLElement>(".admin-topbar")!;
    const link = document.querySelector<HTMLElement>(".admin-account-link")!;
    const role = document.querySelector<HTMLElement>("#admin-roles")!;

    if (text) role.textContent = text;

    const describe = (el: Element) =>
      `<${el.tagName.toLowerCase()}${
        typeof el.className === "string" && el.className.trim()
          ? `.${el.className.trim().split(/\s+/).join(".")}`
          : ""
      }>`;

    // The controls themselves, in reading order: the children of the two
    // groups, not the groups (a group that shrinks keeps its own box inside
    // the row while its children leave it).
    const controls = [
      ...document.querySelectorAll(
        ".admin-brand-cluster > *, .admin-topbar-right > *"
      )
    ]
      .map((el) => ({ el, box: el.getBoundingClientRect() }))
      .filter(({ box }) => box.width > 0 && box.height > 0);

    const overlaps: string[] = [];

    for (let index = 1; index < controls.length; index += 1) {
      const before = controls[index - 1]!;
      const after = controls[index]!;
      const by = before.box.right - after.box.left;

      if (by > 0.5) {
        overlaps.push(
          `${describe(before.el)} overlaps ${describe(after.el)} by ${Math.round(by)}px`
        );
      }
    }

    const linkBox = link.getBoundingClientRect();

    return {
      rowOverflow: row.scrollWidth - row.clientWidth,
      linkLeft: Math.round(linkBox.left),
      linkRight: Math.round(linkBox.right),
      linkWidth: Math.round(linkBox.width),
      linkHeight: Math.round(linkBox.height),
      roleLineShown: role.getClientRects().length > 0,
      roleCut: role.scrollWidth > role.clientWidth,
      overlaps
    };
  }, roleText);
}

/** The three things that hold at every width, for any role text. */
function expectRowToFit(measure: TopbarMeasure, width: number): void {
  expect(
    measure.linkRight,
    `the account link ends at ${measure.linkRight}px on a ${width}px screen`
  ).toBeLessThanOrEqual(width);
  expect(
    measure.rowOverflow,
    `the row's content is ${measure.rowOverflow}px wider than the row`
  ).toBeLessThanOrEqual(SUBPIXEL_PX);
  expect(measure.overlaps, "controls in the row overlap").toEqual([]);
}

test.describe("the admin top bar fits a phone screen (Issue #2222)", () => {
  test.skip(
    !seeded,
    "requires a seeded tenant and a signed-in owner — CI e2e-smoke provides both"
  );

  for (const width of PHONE_WIDTHS) {
    test(`a long role list stays inside a ${width}px screen`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: HEIGHT_PX });
      await page.goto(SCREEN);

      const measure = await measureTopbar(page, LONG_ROLE_LIST);

      expectRowToFit(measure, width);

      if (width >= ROLE_LINE_FROM_PX) {
        // The list is longer than the room at every one of these widths, so it
        // has to end in the ellipsis. A list shown whole here would mean the
        // text was not replaced, and the test would be measuring one role.
        expect(measure.roleLineShown, "the role line is shown").toBe(true);
        expect(measure.roleCut, "the long list ends in an ellipsis").toBe(true);
      }
    });
  }

  for (const width of PHONE_WIDTHS.filter((w) => w >= ROLE_LINE_FROM_PX)) {
    test(`one short role is shown whole at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: HEIGHT_PX });
      await page.goto(SCREEN);

      const measure = await measureTopbar(page);

      expectRowToFit(measure, width);
      expect(measure.roleLineShown, "the role line is shown").toBe(true);
      expect(
        measure.roleCut,
        "the seeded owner's one role is cut although it is the only one"
      ).toBe(false);
    });
  }

  test("below 360px the role line is dropped and the link keeps its name", async ({
    page
  }) => {
    const link = page.locator(".admin-account-link");

    await page.goto(SCREEN);

    // What a screen reader announces on a desktop: the `sr-only` text, which
    // carries the role list. Read from the page so the test does not depend on
    // the language or on which role the seeded account holds.
    const spoken = ((await link.locator(".sr-only").textContent()) ?? "")
      .replace(/\s+/g, " ")
      .trim();

    expect(spoken, "the name carries the role list").toMatch(/\S: \S/);
    await expect(link).toHaveAccessibleName(spoken);

    for (const width of PHONE_WIDTHS.filter((w) => w < ROLE_LINE_FROM_PX)) {
      await page.setViewportSize({ width, height: HEIGHT_PX });
      await page.goto(SCREEN);

      const measure = await measureTopbar(page);

      expectRowToFit(measure, width);
      expect(
        measure.roleLineShown,
        `the role line is still drawn at ${width}px`
      ).toBe(false);
      await expect(link).toBeVisible();
      await expect(link).toHaveAccessibleName(spoken);
      expect(
        Math.min(measure.linkWidth, measure.linkHeight),
        `the link is ${measure.linkWidth}×${measure.linkHeight}px at ${width}px`
      ).toBeGreaterThanOrEqual(MIN_TARGET_PX);
    }
  });
});

/**
 * From 768px up (Issue #2235). The account link could not shrink there while
 * the buttons could, so a long role list took its width out of the theme
 * button: the word left the button's box and covered the sync indicator.
 */
const WIDE_WIDTHS = [768, 1024, 1280];
const LOCALES = ["en", "id"] as const;

type ThemeButtonMeasure = {
  width: number;
  /** How far the button's content reaches past the button's own box. */
  overflow: number;
  /** Where the row's right padding begins. */
  rowContentRight: number;
};

async function measureThemeButton(page: Page): Promise<ThemeButtonMeasure> {
  return page.evaluate(() => {
    const row = document.querySelector<HTMLElement>(".admin-topbar")!;
    const button = document.querySelector<HTMLElement>("#theme-toggle")!;

    return {
      width: button.getBoundingClientRect().width,
      overflow: button.scrollWidth - button.clientWidth,
      rowContentRight:
        row.getBoundingClientRect().right -
        Number.parseFloat(getComputedStyle(row).paddingRight)
    };
  });
}

test.describe("the admin top bar fits a long role list from 768px (Issue #2235)", () => {
  test.skip(
    !seeded,
    "requires a seeded tenant and a signed-in owner — CI e2e-smoke provides both"
  );

  for (const locale of LOCALES) {
    for (const width of WIDE_WIDTHS) {
      test(`the theme button keeps its width at ${width}px (${locale})`, async ({
        page,
        context,
        baseURL
      }) => {
        await context.addCookies([
          { name: "awcms_locale", value: locale, url: baseURL! }
        ]);
        await page.setViewportSize({ width, height: HEIGHT_PX });
        await page.goto(SCREEN);
        await expect(page.locator("html")).toHaveAttribute("lang", locale);

        const short = await measureTopbar(page);
        const withShortRole = await measureThemeButton(page);

        expectRowToFit(short, width);
        expect(short.roleCut, "the seeded owner's one role is cut").toBe(false);

        const long = await measureTopbar(page, LONG_ROLE_LIST);
        const withLongList = await measureThemeButton(page);

        expectRowToFit(long, width);
        expect(long.roleCut, "the long list ends in an ellipsis").toBe(true);
        expect(
          withLongList.width,
          "the theme button narrowed for the role list"
        ).toBeCloseTo(withShortRole.width, 0);
        expect(
          withLongList.overflow,
          "the theme button's word leaves the button"
        ).toBeLessThanOrEqual(SUBPIXEL_PX);
        expect(
          long.linkRight,
          "the account link reaches into the row's right padding"
        ).toBeLessThanOrEqual(withLongList.rowContentRight + SUBPIXEL_PX);
        await expect(page.locator(".admin-account-link")).toHaveAccessibleName(
          /\S: \S/
        );
      });
    }
  }
});
