// @e2e-wave: write
/**
 * Saving the edit form of a post or a page without touching the body sends no
 * body (Issue #2424). A title can then be corrected even when the stored body
 * holds something that a new body may not, such as an image by address.
 */
import { test, expect } from "@playwright/test";

const seeded = Boolean(
  process.env.E2E_TENANT_ID &&
  process.env.E2E_LOGIN_IDENTIFIER &&
  process.env.E2E_PASSWORD
);

const run = Date.now().toString(36);

const BODY = [
  {
    _type: "block",
    _key: "p1",
    style: "normal",
    children: [
      { _type: "span", _key: "a", text: "Satu ", marks: [] },
      { _type: "span", _key: "b", text: "kalimat.", marks: [] }
    ],
    markDefs: []
  },
  {
    _type: "gallery",
    _key: "g1",
    items: [
      {
        mediaType: "image",
        url: "https://cdn.example.com/a.jpg",
        altText: "Foto"
      }
    ]
  }
];

test.describe("saving only the title", () => {
  test.skip(!seeded, "requires a seeded tenant");

  for (const [name, screen, path, form] of [
    ["a post", "/admin/blog", "/api/v1/blog/posts", "post"],
    ["a page", "/admin/blog-pages", "/api/v1/blog/pages", "page"]
  ] as const) {
    test(`${name} with an image by address keeps its body`, async ({
      page
    }) => {
      const created = await page.request.post(path, {
        data: {
          title: "Judul lama",
          slug: `judul-${form}-${run}`,
          bodyPortableText: BODY
        }
      });
      expect(created.status(), await created.text()).toBe(200);
      const { id } = ((await created.json()) as { data: { id: string } }).data;

      // A block without a key gets one when it is read, not a new one each time.
      await page.route(
        /\?edit=/,
        async (route) => {
          const response = await route.fetch();
          const html = await response.text();
          expect(html).toContain('data-key="p1"');
          await route.fulfill({
            response,
            body: html.replace('data-key="p1"', "")
          });
        },
        // The reload after the save is left alone.
        { times: 1 }
      );
      await page.goto(`${screen}?edit=${id}`);
      await expect(page.locator(".pt-row--opaque")).toHaveCount(1);
      await page.locator("#edit-title-field").fill("Judul baru");
      const answered = page.waitForResponse(
        (response) =>
          response.request().method() === "PATCH" &&
          response.url().endsWith(`${path}/${id}`)
      );
      await page.locator(`#${form}-edit-submit`).click();
      const answer = await answered;
      expect(answer.status()).toBe(200);
      expect(Object.keys(answer.request().postDataJSON())).not.toContain(
        "bodyPortableText"
      );

      const stored = (await (
        await page.request.get(`${path}/${id}`)
      ).json()) as {
        data: { title: string; bodyPortableText: unknown };
      };
      expect(stored.data.title).toBe("Judul baru");
      expect(stored.data.bodyPortableText).toEqual(BODY);
    });
  }
});
