// @e2e-wave: write
/**
 * The icon row actions (ADR-0211) of the post, page, institution, ad,
 * homepage, taxonomy, presentation and media lists, in Chromium on the real
 * stylesheet and under the real CSP: names, keyboard, the shared tooltip, target size, contrast in both themes, the busy state, 360 px,
 * and the text buttons that remain without JavaScript.
 */
import AxeBuilder from "@axe-core/playwright";
import { test, expect, type Locator, type Page } from "@playwright/test";

import type { Locale } from "../../src/lib/i18n";
import { buildPortableTextFromBodyText } from "../../src/lib/ui/blog-body-editor";
import { LOCALES, say } from "./support/catalogue-text";
import { addVerifiedImage } from "./support/verified-image";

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

// The other content lists (#2208, slices S3 and S4).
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
  /** Absent where a delete is one-way and there is no bin to visit. */
  bin?: string;
  table: string;
  rows: string;
  live: string[];
  create: (page: Page, title: string) => Promise<void>;
  /** The words that name the row, where they are not the title. */
  shown?: (title: string) => string;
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
  },
  // Slice S4. Each needs DATABASE_URL only for the ad's image.
  {
    name: "ad",
    screen: "/admin/blog-ads",
    table: "#blog-ads-table",
    rows: "tr[data-ad-row]",
    live: ["Edit", "Delete"],
    create: async (page, title) =>
      createRecord(page, "/api/v1/news-portal/ad-placements", {
        placementKey: "article_top",
        name: title,
        mediaObjectId: await addVerifiedImage(),
        isActive: false
      })
  },
  {
    name: "homepage section",
    screen: "/admin/blog-homepage",
    table: "#homepage-sections-table",
    rows: "tr[data-section-row]",
    live: ["Edit", "Delete"],
    create: (page, title) =>
      createRecord(page, "/api/v1/news-portal/homepage-sections", {
        sectionKey: slugOf(title),
        sectionType: "latest_posts",
        config: {},
        isEnabled: false
      }),
    shown: slugOf
  },
  {
    name: "term",
    screen: "/admin/blog-taxonomy",
    table: "#blog-terms-table",
    rows: "tr[data-term-row]",
    live: ["Edit", "Delete"],
    create: (page, title) =>
      createRecord(page, "/api/v1/blog/terms", {
        taxonomyType: "tag",
        name: title,
        slug: slugOf(title)
      })
  },
  {
    name: "template",
    screen: "/admin/blog-presentation?section=templates",
    table: "#blog-templates-table",
    rows: "tr[data-template-row]",
    live: ["Edit", "Delete"],
    create: (page, title) =>
      createRecord(page, "/api/v1/blog/templates", {
        key: slugOf(title),
        name: title,
        layoutJson: { columns: 1, sidebarPosition: "none" },
        isActive: false
      })
  },
  {
    name: "menu",
    screen: "/admin/blog-presentation?section=menus",
    table: "#blog-menus-table",
    rows: "tr[data-menu-row]",
    live: ["Edit", "Delete"],
    create: (page, title) =>
      createRecord(page, "/api/v1/blog/menus", {
        key: slugOf(title),
        name: title
      })
  },
  {
    name: "widget",
    screen: "/admin/blog-presentation?section=widgets",
    table: "#blog-widgets-table",
    rows: "tr[data-widget-row]",
    live: ["Edit", "Delete"],
    create: (page, title) =>
      createRecord(page, "/api/v1/blog/widgets", {
        position: "sidebar",
        title,
        bodyText: "Row action check",
        isActive: false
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

      const shown = list.shown ?? ((title: string) => title);

      const rowOf = async (page: Page, title: string): Promise<Locator> => {
        await list.create(page, title);
        await page.goto(list.screen);
        return page.locator(list.rows, { hasText: shown(title) });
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
          await expect(action).toHaveAccessibleDescription(
            new RegExp(shown(title))
          );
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
            .locator(list.rows, { hasText: shown(title) })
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

      test("every action still asks as before", async ({ page }) => {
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
          await expect(action("edit")).toHaveAttribute("href", /[?&]edit=/);
          await expectAsks(page, action("delete"), dialog);
          await action("delete").click();
          await dialog.click();
        }
        await expect(row).toHaveCount(0);
        if (!list.bin) return;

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

// The media library (#2208, slice S5). The Download action exists only on a
// private object, and only where private media is configured.
const privateMedia = Boolean(process.env.NEWS_MEDIA_R2_PRIVATE_BUCKET);

const MEDIA_ICONS: Record<string, string> = {
  "Edit rights": "edit",
  Download: "download",
  Delete: "delete",
  Restore: "restore",
  Purge: "purge"
};

async function mediaRow(
  page: Page,
  filename: string,
  visibility: "public" | "private"
): Promise<Locator> {
  await addVerifiedImage({ visibility, filename });
  await page.goto("/admin/media");
  return page.locator("#media-objects-table tbody tr", { hasText: filename });
}

/** Download names its object, the one `aria-label` of these rows (ADR-0211). */
const mediaName = (locale: Locale, name: string, filename: string): string =>
  name === "Download"
    ? say(locale, "Download {label}", { label: filename })
    : say(locale, name);

async function expectMediaActions(
  row: Locator,
  locale: Locale,
  filename: string,
  names: string[]
): Promise<void> {
  await expect(row.locator("[data-row-icons]")).toHaveClass(/is-icons/);
  const actions = row.locator("[data-icon]");
  await expect(actions).toHaveCount(names.length);
  for (const [index, name] of names.entries()) {
    const action = actions.nth(index);
    await expect(action).toHaveAttribute("data-icon", MEDIA_ICONS[name]!);
    await expect(action).toHaveAccessibleName(
      mediaName(locale, name, filename)
    );
    await expect(action).toHaveAccessibleDescription(new RegExp(filename));
    await expect(action).not.toHaveAttribute("title");
    if (name !== "Download") {
      await expect(action).not.toHaveAttribute("aria-label");
    }
    await expect(action.locator("svg")).toBeVisible();
  }
}

for (const locale of LOCALES) {
  test.describe(`icon row actions on the media list, in ${locale}`, () => {
    test.skip(!seeded, "requires a seeded tenant");

    test.beforeEach(async ({ context, baseURL }) => {
      await context.addCookies([
        { name: "awcms_locale", value: locale, url: baseURL! }
      ]);
    });

    // A private object is the row with the most actions.
    const visibility = privateMedia ? "private" : "public";
    const live = privateMedia
      ? ["Edit rights", "Download", "Delete"]
      : ["Edit rights", "Delete"];

    test("names, keyboard, tooltip, contrast and CSP", async ({ page }) => {
      const violations: string[] = [];
      page.on("console", (message) => {
        if (message.text().includes("Content Security Policy")) {
          violations.push(message.text());
        }
      });
      const filename = `ikon-${locale}-${run}.png`;
      const row = await mediaRow(page, filename, visibility);
      await expectMediaActions(row, locale, filename, live);

      const actions = row.locator("[data-icon]");
      const tip = page.locator(".row-tooltip");
      for (const [index, name] of live.entries()) {
        const action = actions.nth(index);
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
      for (const [index, name] of live.entries()) {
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

        for (const name of live) {
          const action = row.locator(`[data-icon="${MEDIA_ICONS[name]}"]`);
          expect(await contrast(action)).toBeGreaterThanOrEqual(3);
          await action.hover();
          expect(await contrast(action)).toBeGreaterThanOrEqual(3);
          expect(await contrast(tip)).toBeGreaterThanOrEqual(4.5);
        }

        const result = await new AxeBuilder({ page })
          .include("#media-objects-table")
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
      const filename = `sempit-${locale}-${run}.png`;
      const row = await mediaRow(page, filename, visibility);
      await expectMediaActions(row, locale, filename, live);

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
        await plain.goto("/admin/media");
        const group = plain
          .locator("#media-objects-table tbody tr", { hasText: filename })
          .locator("[data-row-icons]");
        await expect(group).not.toHaveClass(/is-icons/);
        for (const name of live) {
          const words = group.getByText(say(locale, name), { exact: true });
          await expect(words).toBeVisible();
          expect((await words.boundingBox())!.width).toBeGreaterThan(10);
        }
        await expect(group.locator("svg").first()).toBeHidden();
      } finally {
        await context.close();
      }
    });

    test("every action still asks as before", async ({ page }) => {
      const filename = `tanya-${locale}-${run}.png`;
      const row = await mediaRow(page, filename, "public");
      // A public object has nothing to download through a private link.
      await expectMediaActions(row, locale, filename, [
        "Edit rights",
        "Delete"
      ]);
      const action = (icon: string) => row.locator(`[data-icon="${icon}"]`);
      const dialog = page.locator("#confirm-dialog-confirm");
      const reason = page.locator("[data-reason-panel-textarea]");

      await expect(action("edit")).toHaveAttribute("href", /[?&]rights=/);
      await expectAsks(page, action("delete"), reason);
      await action("delete").click();
      await reason.fill("Row action check");
      await page.locator("[data-reason-panel-submit]").click();
      await expect(row).toHaveCount(0);

      await page.goto("/admin/media?deletion=deleted");
      await expectMediaActions(row, locale, filename, ["Restore", "Purge"]);
      await expectAsks(page, action("purge"), dialog);
      // Restore asks nothing, as before: one activation brings the row back.
      await action("restore").click();
      await expect(row).toHaveCount(0);
    });

    test("a busy Download keeps its glyph and gets its words back", async ({
      page
    }) => {
      test.skip(!privateMedia, "private media is not configured");
      const filename = `sibuk-${locale}-${run}.png`;
      const row = await mediaRow(page, filename, "private");
      const download = row.locator('[data-icon="download"]');
      const words = download.locator("[data-row-label]");

      let answer: () => void = () => {};
      const held = new Promise<void>((resolve) => (answer = resolve));
      await page.route("**/download-url", async (route) => {
        await held;
        await route.fulfill({
          status: 429,
          json: { success: false, error: { code: "RATE_LIMITED" } }
        });
      });

      await download.click();
      await expect(download).toBeDisabled();
      await expect(download.locator("svg")).toBeVisible();
      await expect(words).toHaveText(say(locale, "Preparing…"));

      answer();
      await expect(download).toBeEnabled();
      await expect(words).toHaveText(say(locale, "Download"));
      await expect(download.locator("svg")).toBeVisible();
      await expect(page.locator("#media-action-error")).toBeVisible();
    });
  });
}
