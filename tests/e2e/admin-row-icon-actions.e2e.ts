// @e2e-wave: write
/**
 * The icon row actions (ADR-0211) of the post, page and institution lists, in
 * Chromium on the real stylesheet and under the real CSP: names, keyboard, the
 * shared tooltip, target size, contrast in both themes, the busy state, 360 px,
 * and the text buttons that remain without JavaScript.
 */
import AxeBuilder from "@axe-core/playwright";
import { test, expect, type Locator, type Page } from "@playwright/test";

import type { Locale } from "../../src/lib/i18n";
import { buildPortableTextFromBodyText } from "../../src/lib/ui/blog-body-editor";
import { LOCALES, say } from "./support/catalogue-text";

const seeded = Boolean(
  process.env.E2E_TENANT_ID &&
  process.env.E2E_LOGIN_IDENTIFIER &&
  process.env.E2E_PASSWORD
);

const run = Date.now().toString(36);
// The actions of a draft, in order, for the owner.
const ACTIONS = [
  "Edit",
  "Revisions",
  "Preview",
  "Submit for review",
  "Publish",
  "Schedule",
  "Delete"
];

async function draftRow(page: Page, title: string): Promise<Locator> {
  const slug = title.toLowerCase().replaceAll(" ", "-");
  const response = await page.request.post("/api/v1/blog/posts", {
    data: { title, slug, bodyPortableText: [] }
  });
  expect(response.ok(), await response.text()).toBe(true);
  await page.goto("/admin/blog");
  return page.locator("tr[data-post-row]", { hasText: title });
}

/** WCAG contrast of the element's text color against what is painted under it. */
function contrast(target: Locator): Promise<number> {
  return target.evaluate((element) => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const context = canvas.getContext("2d", { willReadFrequently: true })!;
    // Every painted background, from the page down to the element.
    const chain: Element[] = [];
    for (let node: Element | null = element; node; node = node.parentElement) {
      chain.unshift(node);
    }
    context.fillStyle = "white";
    context.fillRect(0, 0, 1, 1);
    for (const node of chain) {
      context.fillStyle = getComputedStyle(node).backgroundColor;
      context.fillRect(0, 0, 1, 1);
    }
    const luminance = (): number => {
      const [r, g, b] = [...context.getImageData(0, 0, 1, 1).data].map(
        (value) => {
          const c = value / 255;
          return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
        }
      );
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
    };
    const under = luminance();
    context.fillStyle = getComputedStyle(element).color;
    context.fillRect(0, 0, 1, 1);
    const over = luminance();
    return (Math.max(under, over) + 0.05) / (Math.min(under, over) + 0.05);
  });
}

for (const locale of LOCALES) {
  test.describe(`icon row actions on the post list, in ${locale}`, () => {
    test.skip(!seeded, "requires a seeded tenant");

    test.beforeEach(async ({ context, baseURL }) => {
      await context.addCookies([
        { name: "awcms_locale", value: locale, url: baseURL! }
      ]);
    });

    test("names, glyphs, keyboard order and the shared tooltip", async ({
      page
    }) => {
      const violations: string[] = [];
      page.on("console", (message) => {
        if (message.text().includes("Content Security Policy")) {
          violations.push(message.text());
        }
      });
      const title = `Ikon ${locale} ${run}`;
      const row = await draftRow(page, title);
      const group = row.locator("[data-row-icons]");
      await expect(group).toHaveClass(/is-icons/);

      const actions = group.locator("[data-icon]");
      await expect(actions).toHaveCount(ACTIONS.length);
      for (const [index, name] of ACTIONS.entries()) {
        const action = actions.nth(index);
        await expect(action).toHaveAccessibleName(say(locale, name));
        await expect(action).toHaveAccessibleDescription(new RegExp(title));
        await expect(action.locator("svg")).toBeVisible();
        await expect(action).not.toHaveAttribute("title");
        await expect(action).not.toHaveAttribute("aria-label");
        const box = (await action.boundingBox())!;
        expect(box.width).toBeGreaterThanOrEqual(36);
        expect(box.height).toBeGreaterThanOrEqual(36);
      }

      const tip = page.locator(".row-tooltip");
      const remove = group.locator('[data-icon="delete"]');
      await remove.hover();
      await expect(tip).toHaveText(say(locale, "Delete"));
      await expect(tip).toBeVisible();
      // The pointer may move onto the tooltip without losing it.
      await tip.hover();
      await page.waitForTimeout(400);
      await expect(tip).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(tip).toBeHidden();

      // Keyboard: every action is a tab stop, in order, and says its name.
      await page.mouse.move(0, 0);
      await actions.first().focus();
      for (const [index, name] of ACTIONS.entries()) {
        if (index > 0) await page.keyboard.press("Tab");
        await expect(actions.nth(index)).toBeFocused();
        if (index > 0) {
          await expect(tip).toHaveText(say(locale, name));
          await expect(tip).toBeVisible();
          await expect(actions.nth(index)).toHaveCSS("outline-style", "solid");
        }
      }
      // The tooltip is not clipped by the scrolling table.
      const box = (await tip.boundingBox())!;
      const viewport = page.viewportSize()!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
      await page.keyboard.press("Escape");
      await expect(tip).toBeHidden();
      await expect(remove).toBeFocused();

      expect(violations).toEqual([]);
    });

    test("the tooltip crosses the gap, stays dismissed and returns to focus", async ({
      page
    }) => {
      const row = await draftRow(page, `Tahan ${locale} ${run}`);
      const tip = page.locator(".row-tooltip");
      const edit = row.locator('[data-icon="edit"]');
      const remove = row.locator('[data-icon="delete"]');

      // A slow pointer may rest in the gap between the button and the tooltip.
      await remove.hover();
      await expect(tip).toBeVisible();
      const button = (await remove.boundingBox())!;
      const above = (await tip.boundingBox())!;
      await page.mouse.move(
        button.x + button.width / 2,
        (above.y + above.height + button.y) / 2
      );
      await page.waitForTimeout(400);
      await expect(tip).toHaveText(say(locale, "Delete"));
      await expect(tip).toBeVisible();

      // Escape sticks while the pointer stays on the button, glyph included.
      await page.mouse.move(0, 0);
      await expect(tip).toBeHidden();
      await page.mouse.move(button.x + 3, button.y + 3);
      await expect(tip).toBeVisible();
      await page.keyboard.press("Escape");
      await page.mouse.move(
        button.x + button.width / 2,
        button.y + button.height / 2,
        { steps: 8 }
      );
      await page.waitForTimeout(400);
      await expect(tip).toBeHidden();
      await page.mouse.move(0, 0);

      // Keyboard focus keeps its tooltip while the pointer visits another one.
      await edit.focus();
      await page.keyboard.press("Tab");
      await page.keyboard.press("Shift+Tab");
      await expect(edit).toBeFocused();
      await expect(tip).toHaveText(say(locale, "Edit"));
      await remove.hover();
      await expect(tip).toHaveText(say(locale, "Delete"));
      await page.mouse.move(0, 0);
      await expect(tip).toHaveText(say(locale, "Edit"));
      await expect(tip).toBeVisible();

      // Dismissed for the focused action: another hover does not bring it back.
      await page.keyboard.press("Escape");
      await expect(tip).toBeHidden();
      await remove.hover();
      await expect(tip).toBeVisible();
      await page.mouse.move(0, 0);
      await page.waitForTimeout(400);
      await expect(tip).toBeHidden();
    });

    test("glyphs and tooltip have contrast in the light and dark theme", async ({
      page
    }) => {
      const title = `Kontras ${locale} ${run}`;
      const row = await draftRow(page, title);

      for (const theme of ["light", "dark"]) {
        await page.evaluate(
          (value) => localStorage.setItem("awcms_theme", value),
          theme
        );
        await page.reload();

        for (const icon of ["edit", "publish", "delete"]) {
          const action = row.locator(`[data-icon="${icon}"]`);
          expect(await contrast(action)).toBeGreaterThanOrEqual(3);
          await action.hover();
          expect(await contrast(action)).toBeGreaterThanOrEqual(3);
          expect(
            await contrast(page.locator(".row-tooltip"))
          ).toBeGreaterThanOrEqual(4.5);
        }

        const { violations } = await new AxeBuilder({ page })
          .include("#blog-posts-table")
          .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
          .analyze();
        expect(violations).toEqual([]);
      }
    });

    test("a busy action keeps its glyph and gets its words back", async ({
      page
    }) => {
      const title = `Sibuk ${locale} ${run}`;
      const row = await draftRow(page, title);
      const publish = row.locator('[data-icon="publish"]');

      let answer: () => void = () => {};
      const held = new Promise<void>((resolve) => (answer = resolve));
      await page.route(
        /\/api\/v1\/blog\/posts\/[^/]+\/publish$/,
        async (route) => {
          await held;
          await route.fulfill({ status: 500, json: { success: false } });
        }
      );

      await publish.click();
      await page.locator("#confirm-dialog-confirm").click();

      await expect(publish).toBeDisabled();
      await expect(publish.locator("svg")).toBeVisible();
      await expect(publish).not.toHaveAccessibleName(say(locale, "Publish"));

      answer();
      await expect(publish).toBeEnabled();
      await expect(publish).toHaveAccessibleName(say(locale, "Publish"));
      await expect(publish.locator("svg")).toBeVisible();
    });

    test("at 360 px the targets are 44 px and the page does not scroll sideways", async ({
      page
    }) => {
      await page.setViewportSize({ width: 360, height: 800 });
      const row = await draftRow(page, `Sempit ${locale} ${run}`);

      for (const action of await row.locator("[data-icon]").all()) {
        const box = (await action.boundingBox())!;
        expect(box.width).toBe(44);
        expect(box.height).toBe(44);
        expect(box.x).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width).toBeLessThanOrEqual(360);
      }
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth)
      ).toBeLessThanOrEqual(360);
    });

    test("without JavaScript the row is text buttons and links", async ({
      page,
      browser
    }) => {
      const title = `Teks ${locale} ${run}`;
      await draftRow(page, title);
      const context = await browser.newContext({
        javaScriptEnabled: false,
        storageState: await page.context().storageState()
      });

      try {
        const plain = await context.newPage();
        await plain.goto("/admin/blog");
        const group = plain
          .locator("tr[data-post-row]", { hasText: title })
          .locator("[data-row-icons]");

        await expect(group).not.toHaveClass(/is-icons/);
        for (const name of ACTIONS) {
          const words = group.getByText(say(locale, name), { exact: true });
          await expect(words).toBeVisible();
          expect((await words.boundingBox())!.width).toBeGreaterThan(10);
        }
        await expect(group.locator("svg").first()).toBeHidden();
      } finally {
        await context.close();
      }
    });
  });
}

// The pages and institutions lists (#2208, slice S3).
const ACTION_ICONS: Record<string, string> = {
  Edit: "edit",
  Restore: "restore",
  Publish: "publish",
  Archive: "archive",
  Delete: "delete",
  Purge: "purge"
};

/** The row's icon actions are exactly these, in this order, and named. */
async function expectActions(
  row: Locator,
  locale: Locale,
  names: string[]
): Promise<void> {
  await expect(row.locator("[data-row-icons]")).toHaveClass(/is-icons/);
  const actions = row.locator("[data-icon]");
  await expect(actions).toHaveCount(names.length);
  for (const [index, name] of names.entries()) {
    const action = actions.nth(index);
    await expect(action).toHaveAttribute("data-icon", ACTION_ICONS[name]!);
    await expect(action).toHaveAccessibleName(say(locale, name));
    await expect(action.locator("svg")).toBeVisible();
  }
}

/** Each of these asks first, and a dismissed question leaves the focus there. */
async function expectAsks(
  page: Page,
  action: Locator,
  question: Locator
): Promise<void> {
  await action.focus();
  await page.keyboard.press("Enter");
  await expect(question).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(question).toBeHidden();
  await expect(action).toBeFocused();
}

async function createRecord(
  page: Page,
  api: string,
  data: Record<string, unknown>
): Promise<void> {
  const response = await page.request.post(api, { data });
  expect(response.ok(), await response.text()).toBe(true);
}

type ListCase = {
  name: string;
  screen: string;
  bin: string;
  table: string;
  rows: string;
  live: string[];
  create: (page: Page, title: string) => Promise<void>;
};

const slugOf = (title: string) => title.toLowerCase().replaceAll(" ", "-");

const LIST_CASES: ListCase[] = [
  {
    name: "page",
    screen: "/admin/blog-pages",
    bin: "/admin/blog-pages?view=deleted",
    table: "#blog-pages-table",
    rows: "tr[data-page-row]",
    live: ["Edit", "Publish", "Delete"],
    create: (page, title) =>
      createRecord(page, "/api/v1/blog/pages", {
        title,
        slug: slugOf(title),
        bodyPortableText: buildPortableTextFromBodyText("Isi halaman.")
      })
  },
  {
    name: "institution",
    screen: "/admin/blog-institutions",
    bin: "/admin/blog-institutions?deleted=1",
    table: "#blog-institutions-table",
    rows: "tr[data-institution-row]",
    live: ["Edit", "Delete"],
    create: (page, title) =>
      createRecord(page, "/api/v1/blog/institutions", {
        name: title,
        slug: slugOf(title),
        branch: "legislative"
      })
  }
];

for (const locale of LOCALES) {
  for (const list of LIST_CASES) {
    test.describe(`icon row actions on the ${list.name} list, in ${locale}`, () => {
      test.skip(!seeded, "requires a seeded tenant");

      test.beforeEach(async ({ context, baseURL }) => {
        await context.addCookies([
          { name: "awcms_locale", value: locale, url: baseURL! }
        ]);
      });

      const rowOf = async (page: Page, title: string): Promise<Locator> => {
        await list.create(page, title);
        await page.goto(list.screen);
        return page.locator(list.rows, { hasText: title });
      };

      test("names, keyboard, tooltip, contrast and CSP", async ({ page }) => {
        const violations: string[] = [];
        page.on("console", (message) => {
          if (message.text().includes("Content Security Policy")) {
            violations.push(message.text());
          }
        });
        const title = `Daftar ${list.name} ${locale} ${run}`;
        const row = await rowOf(page, title);
        await expectActions(row, locale, list.live);

        const actions = row.locator("[data-icon]");
        const tip = page.locator(".row-tooltip");
        for (const [index, name] of list.live.entries()) {
          const action = actions.nth(index);
          await expect(action).toHaveAccessibleDescription(new RegExp(title));
          await expect(action).not.toHaveAttribute("title");
          await expect(action).not.toHaveAttribute("aria-label");
          const box = (await action.boundingBox())!;
          expect(box.width).toBeGreaterThanOrEqual(36);
          expect(box.height).toBeGreaterThanOrEqual(36);

          await action.hover();
          await expect(tip).toHaveText(say(locale, name));
          await expect(tip).toBeVisible();
          await page.keyboard.press("Escape");
          await expect(tip).toBeHidden();
        }

        await page.mouse.move(0, 0);
        await actions.first().focus();
        for (const [index, name] of list.live.entries()) {
          if (index === 0) continue;
          await page.keyboard.press("Tab");
          await expect(actions.nth(index)).toBeFocused();
          await expect(tip).toHaveText(say(locale, name));
          await expect(actions.nth(index)).toHaveCSS("outline-style", "solid");
        }

        for (const theme of ["light", "dark"]) {
          await page.evaluate(
            (value) => localStorage.setItem("awcms_theme", value),
            theme
          );
          await page.reload();

          for (const name of list.live) {
            const action = row.locator(`[data-icon="${ACTION_ICONS[name]}"]`);
            expect(await contrast(action)).toBeGreaterThanOrEqual(3);
            await action.hover();
            expect(await contrast(action)).toBeGreaterThanOrEqual(3);
            expect(await contrast(tip)).toBeGreaterThanOrEqual(4.5);
          }

          const result = await new AxeBuilder({ page })
            .include(list.table)
            .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
            .analyze();
          expect(result.violations).toEqual([]);
        }

        expect(violations).toEqual([]);
      });

      test("at 360 px the targets are 44 px, and without JavaScript the words stay", async ({
        page,
        browser
      }) => {
        await page.setViewportSize({ width: 360, height: 800 });
        const title = `Sempit ${list.name} ${locale} ${run}`;
        const row = await rowOf(page, title);
        await expectActions(row, locale, list.live);

        for (const action of await row.locator("[data-icon]").all()) {
          const box = (await action.boundingBox())!;
          expect(box.width).toBe(44);
          expect(box.height).toBe(44);
          expect(box.x).toBeGreaterThanOrEqual(0);
          expect(box.x + box.width).toBeLessThanOrEqual(360);
        }

        const context = await browser.newContext({
          javaScriptEnabled: false,
          storageState: await page.context().storageState()
        });
        try {
          const plain = await context.newPage();
          await plain.goto(list.screen);
          const group = plain
            .locator(list.rows, { hasText: title })
            .locator("[data-row-icons]");
          await expect(group).not.toHaveClass(/is-icons/);
          for (const name of list.live) {
            const words = group.getByText(say(locale, name), { exact: true });
            await expect(words).toBeVisible();
            expect((await words.boundingBox())!.width).toBeGreaterThan(10);
          }
          await expect(group.locator("svg").first()).toBeHidden();
        } finally {
          await context.close();
        }
      });

      test("every action still asks as before, in the list and in the bin", async ({
        page
      }) => {
        const title = `Tanya ${list.name} ${locale} ${run}`;
        const row = await rowOf(page, title);
        const action = (icon: string) => row.locator(`[data-icon="${icon}"]`);
        const dialog = page.locator("#confirm-dialog-confirm");
        const reason = page.locator("[data-reason-panel-textarea]");

        if (list.name === "page") {
          await expectAsks(page, action("publish"), dialog);
          await action("publish").click();
          await dialog.click();
          await expectActions(row, locale, ["Edit", "Archive", "Delete"]);

          await expectAsks(page, action("archive"), dialog);
          await action("archive").click();
          await dialog.click();
          await expectActions(row, locale, [
            "Edit",
            "Publish",
            "Delete",
            "Purge"
          ]);
          await expectAsks(page, action("purge"), dialog);

          await expectAsks(page, action("delete"), reason);
          await action("delete").click();
          await reason.fill("Row action check");
          await page.locator("[data-reason-panel-submit]").click();
        } else {
          await expectAsks(page, action("delete"), dialog);
          await action("delete").click();
          await dialog.click();
        }
        await expect(row).toHaveCount(0);

        await page.goto(list.bin);
        await expectActions(row, locale, ["Restore", "Purge"]);
        await expectAsks(page, action("purge"), dialog);
        // Restore asks nothing, as before: one activation brings the row back.
        await action("restore").click();
        await expect(row).toHaveCount(0);
      });
    });
  }
}
