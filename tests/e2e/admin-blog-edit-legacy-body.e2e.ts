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
  await page.locator("#post-edit-submit").click();
  expect((await saved).status()).toBe(200);

  return api<StoredPost>(page, "GET", path);
}

test.describe("editing a post with a legacy body", () => {
  test.skip(!seeded, "requires a seeded tenant");

  test("opens with its text, and renaming it keeps that text", async ({
    page
  }) => {
    const id = await createLegacyPost(page, `legacy-ok-${run}`, [
      { type: "paragraph", text: "Isi lama yang harus tetap ada." }
    ]);

    await page.goto(`/admin/blog?edit=${id}`);
    await expect(page.locator("#edit-body-rows")).toContainText(
      "Isi lama yang harus tetap ada."
    );
    await expect(page.locator("#edit-body-unavailable")).toHaveCount(0);

    const stored = await renameInForm(page, id, "Judul baru");
    expect(stored.title).toBe("Judul baru");
    expect(stored.bodyPortableText.map((node) => node.children)).toMatchObject([
      [{ text: "Isi lama yang harus tetap ada." }]
    ]);
    expect(stored.contentJson.blocks).toEqual([
      { type: "paragraph", text: "Isi lama yang harus tetap ada." }
    ]);
  });

  test("shows a notice when the body cannot be converted, and renaming leaves it untouched", async ({
    page
  }) => {
    const blocks = [{ type: "heading", level: 7, text: "Subjudul lama" }];
    const id = await createLegacyPost(page, `legacy-bad-${run}`, blocks);

    await page.goto(`/admin/blog?edit=${id}`);
    await expect(page.locator("#edit-body-unavailable")).toBeVisible();
    await expect(page.locator("#edit-body-editor")).toHaveCount(0);

    const { violations } = await new AxeBuilder({ page })
      .include("#post-edit-form")
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
      .analyze();
    expect(
      violations.map(({ id: rule, nodes }) => [rule, nodes.length])
    ).toEqual([]);

    const stored = await renameInForm(page, id, "Judul baru");
    expect(stored.title).toBe("Judul baru");
    expect(stored.contentJson.blocks).toEqual(blocks);
    expect(stored.bodyPortableText).toEqual([]);
  });
});
