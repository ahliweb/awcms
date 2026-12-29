// @e2e-wave: write
/**
 * A gallery or a video is removed from a body in the edit form, and a refused
 * save says which block and why (Issue #2440).
 *
 * The refusal of the media rule is answered by the browser here: this job has
 * no media storage, so the server cannot enforce managed media. The rule, its
 * reason codes and the save without the card are proved in
 * `tests/integration/blog-body-media-rule.integration.test.ts`.
 */
import AxeBuilder from "@axe-core/playwright";
import { test, expect, type Page } from "@playwright/test";

import { actAndAwaitReload } from "./support/e2e-reload";

const seeded = Boolean(
  process.env.E2E_TENANT_ID &&
  process.env.E2E_LOGIN_IDENTIFIER &&
  process.env.E2E_PASSWORD
);

const run = Date.now().toString(36);
const PAGES = "/api/v1/blog/pages";
const POSTS = "/api/v1/blog/posts";

// Span keys in the form the editor writes them, so that a saved block can be
// compared with the stored one.
const text = (key: string, value: string) => ({
  _type: "block",
  _key: key,
  style: "normal",
  markDefs: [],
  children: [{ _type: "span", _key: `${key}s0`, text: value, marks: [] }]
});
const gallery = {
  _type: "gallery",
  _key: "g1",
  items: [{ mediaType: "image", url: "https://cdn.example.com/a.jpg" }]
};
const video = {
  _type: "videoNews",
  _key: "v1",
  provider: "youtube",
  videoId: "dQw4w9WgXcQ",
  title: "Pelabuhan"
};
const BODY = [text("p1", "Awal."), gallery, video, text("p2", "Akhir.")];

async function create(page: Page, path: string, slug: string) {
  const response = await page.request.post(path, {
    data: {
      title: `Cards ${slug}`,
      slug: `${slug}-${run}`,
      bodyPortableText: BODY
    }
  });
  expect(response.ok(), await response.text()).toBe(true);

  return ((await response.json()) as { data: { id: string } }).data.id;
}

async function stored(page: Page, path: string, id: string) {
  const response = await page.request.get(`${path}/${id}`);

  return (
    (await response.json()) as {
      data: { bodyPortableText: { _key: string }[] };
    }
  ).data.bodyPortableText;
}

const cards = (page: Page) => page.locator("#edit-body-rows .pt-row--opaque");

/** Removes the card at `index` with the keyboard and confirms. */
async function removeCard(page: Page, index: number): Promise<void> {
  await cards(page).nth(index).locator(".pt-remove").focus();
  await page.keyboard.press("Enter");
  await page.locator("#confirm-dialog-confirm").click();
}

const LOCALES = [
  {
    locale: "en",
    block: "Block 2",
    item: "image 1",
    reason: "added by web address",
    remove: "Remove Image gallery"
  },
  {
    locale: "id",
    block: "Blok 2",
    item: "gambar ke-1",
    reason: "ditambahkan lewat alamat web",
    remove: "Hapus Galeri gambar"
  }
];

const SCREENS = [
  {
    name: "post",
    api: POSTS,
    screen: "/admin/blog",
    form: "#post-edit-form",
    submit: "#post-edit-submit",
    error: "#post-edit-error"
  },
  {
    name: "page",
    api: PAGES,
    screen: "/admin/blog-pages",
    form: "#page-edit-form",
    submit: "#page-edit-submit",
    error: "#page-edit-error"
  }
];

test.describe("the cards of a body", () => {
  test.skip(!seeded, "requires a seeded tenant");

  for (const { name, api, screen, form, submit, error } of SCREENS) {
    test(`a ${name} keeps a card that was removed but not saved, and loses it on save`, async ({
      page,
      context,
      baseURL
    }) => {
      await context.addCookies([
        { name: "awcms_locale", value: "en", url: baseURL! }
      ]);
      const id = await create(page, api, `buang-${name}`);
      const before = await stored(page, api, id);

      await page.goto(`${screen}?edit=${id}`);
      await removeCard(page, 0);
      await expect(cards(page)).toHaveCount(1);
      // The video took the place of the gallery.
      await expect(cards(page).locator(".pt-remove")).toBeFocused();
      await expect(page.locator("#edit-body-editor .pt-status")).toContainText(
        "Save to keep the change."
      );

      await page.reload();
      await expect(cards(page)).toHaveCount(2);
      expect(await stored(page, api, id)).toEqual(before);

      await removeCard(page, 1);
      await expect(
        page.locator("#edit-body-rows .pt-block").nth(1)
      ).toBeFocused();
      await actAndAwaitReload(page, async () => {
        const saved = page.waitForResponse(
          (response) => response.request().method() === "PATCH"
        );
        await page.locator(submit).click();
        expect((await saved).status()).toBe(200);
      });

      expect(await stored(page, api, id)).toEqual(
        before.filter((node) => node._key !== "v1")
      );
    });

    for (const words of LOCALES) {
      test(`a refused save of a ${name} names the card and the reason (${words.locale})`, async ({
        page,
        context,
        baseURL
      }) => {
        await context.addCookies([
          { name: "awcms_locale", value: words.locale, url: baseURL! }
        ]);
        const id = await create(page, api, `tolak-${name}-${words.locale}`);
        await page.goto(`${screen}?edit=${id}`);
        await page.route(`**${api}/${id}`, (route) =>
          route.fulfill({
            status: 422,
            json: {
              success: false,
              error: {
                code: "NEWS_MEDIA_REFERENCE_INVALID",
                message: "English sentence of the server.",
                details: [
                  {
                    field: "bodyPortableText",
                    message: "English detail of the server.",
                    reason: "raw_url_not_allowed",
                    blockIndex: 1,
                    itemIndex: 0
                  }
                ]
              }
            }
          })
        );
        await expect(cards(page).first().locator(".pt-remove")).toHaveAttribute(
          "aria-label",
          new RegExp(words.remove)
        );
        await page
          .locator("#edit-body-rows .pt-block")
          .first()
          .fill("Diketik.");
        await page.locator(submit).click();

        const message = page.locator(error);
        await expect(message).toContainText(words.block);
        await expect(message).toContainText(words.item);
        await expect(message).toContainText(words.reason);
        await expect(message).not.toContainText("of the server");
        await expect(cards(page).first()).toHaveClass(/pt-row--refused/);
        await expect(
          page.locator("#edit-body-rows .pt-block").first()
        ).toHaveText("Diketik.");

        const { violations } = await new AxeBuilder({ page })
          .include(form)
          .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
          .analyze();
        expect(
          violations.map(({ id: rule, nodes }) => [rule, nodes.length])
        ).toEqual([]);

        await page.setViewportSize({ width: 320, height: 800 });
        const { right, overflow } = await page
          .locator("#edit-body-editor")
          .evaluate((element) => ({
            right: element.getBoundingClientRect().right,
            overflow: element.scrollWidth - element.clientWidth
          }));
        expect(right).toBeLessThanOrEqual(320);
        expect(overflow).toBeLessThanOrEqual(0);
      });
    }
  }
});
