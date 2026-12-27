// @e2e-wave: write
/**
 * `/admin/blog?edit=` on a post whose body is still in `content_json.blocks`
 * (Issue #2216).
 *
 * The API can still produce such a row, so no database access is needed: a post
 * created with an empty canonical body, then given legacy `blocks` by a PATCH
 * that sends only `contentJson`.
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

type StoredPost = {
  title: string;
  contentJson: { blocks?: unknown };
  bodyPortableText: { children?: { text: string }[] }[];
};

async function api<T>(
  page: Page,
  method: "GET" | "POST" | "PATCH",
  path: string,
  data?: unknown
): Promise<T> {
  const response = await page.request.fetch(path, { method, data });
  const text = await response.text();

  expect(
    response.ok(),
    `${method} ${path} -> ${response.status()}: ${text}`
  ).toBe(true);

  return (JSON.parse(text) as { data: T }).data;
}

/** Creates a post in the state the backfill has not converted. */
async function createLegacyPost(
  page: Page,
  slug: string,
  blocks: unknown[]
): Promise<string> {
  const { id } = await api<{ id: string }>(page, "POST", "/api/v1/blog/posts", {
    title: `Legacy ${slug}`,
    slug,
    bodyPortableText: []
  });
  await api(page, "PATCH", `/api/v1/blog/posts/${id}`, {
    contentJson: { blocks }
  });

  return id;
}

/** Changes only the title through the form, then returns the stored post. */
async function renameInForm(
  page: Page,
  id: string,
  title: string
): Promise<StoredPost> {
  const path = `/api/v1/blog/posts/${id}`;
  const saved = page.waitForResponse(
    (response) =>
      response.request().method() === "PATCH" && response.url().endsWith(path)
  );
  await page.locator("#edit-title-field").fill(title);
  await actAndAwaitReload(page, async () => {
    await page.locator("#post-edit-submit").click();
    expect((await saved).status()).toBe(200);
  });

  return api<StoredPost>(page, "GET", path);
}

test.describe("editing a post with a legacy body", () => {
  test.skip(!seeded, "requires a seeded tenant");

  test("opens with its text, and a rename or an edit keeps that text", async ({
    page
  }) => {
    // With a non-breaking space, which `innerHTML` returns as `&nbsp;`.
    const text = "Isi lama: Rp\u00a010.000 per bulan.";
    const blocks = [{ type: "paragraph", text }];
    const id = await createLegacyPost(page, `legacy-ok-${run}`, blocks);

    await page.goto(`/admin/blog?edit=${id}`);
    await expect(page.locator("#edit-body-rows")).toContainText("Isi lama:");
    await expect(page.locator("#edit-body-unavailable")).toHaveCount(0);

    // The body was not touched, so it is not sent (Issue #2424).
    const renamed = await renameInForm(page, id, "Judul baru");
    expect(renamed.title).toBe("Judul baru");
    expect(renamed.contentJson.blocks).toEqual(blocks);
    expect(renamed.bodyPortableText).toEqual([]);

    await page.goto(`/admin/blog?edit=${id}`);
    await page.locator("#edit-body-rows .pt-block").first().click();
    await page.keyboard.press("End");
    await page.keyboard.type(" Tetap.");
    const edited = await renameInForm(page, id, "Judul baru");
    expect(edited.bodyPortableText.map((node) => node.children)).toMatchObject([
      [{ text: `${text} Tetap.` }]
    ]);
    expect(edited.contentJson.blocks).toEqual([
      { type: "paragraph", text: `${text} Tetap.` }
    ]);
  });

  test("shows a notice when the body cannot be converted, and renaming leaves it untouched", async ({
    page
  }) => {
    const blocks = [{ type: "heading", level: 7, text: "Subjudul lama" }];
    const id = await createLegacyPost(page, `legacy-bad-${run}`, blocks);

    await page.goto(`/admin/blog?edit=${id}`);
    const notice = page.locator("#edit-body-unavailable");
    await expect(notice).toBeVisible();
    await expect(page.locator("#edit-body-editor")).toHaveCount(0);

    const { violations } = await new AxeBuilder({ page })
      .include("#post-edit-form")
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
      .analyze();
    expect(
      violations.map(({ id: rule, nodes }) => [rule, nodes.length])
    ).toEqual([]);

    for (const width of [320, 375, 768, 1024, 1440]) {
      await page.setViewportSize({ width, height: 800 });
      const { right, overflow } = await notice.evaluate((element) => ({
        right: element.getBoundingClientRect().right,
        overflow: element.scrollWidth - element.clientWidth
      }));
      expect(right, `right edge at ${width}px`).toBeLessThanOrEqual(width);
      expect(overflow, `text overflow at ${width}px`).toBeLessThanOrEqual(0);
    }

    const stored = await renameInForm(page, id, "Judul baru");
    expect(stored.title).toBe("Judul baru");
    expect(stored.contentJson.blocks).toEqual(blocks);
    expect(stored.bodyPortableText).toEqual([]);
  });
});
