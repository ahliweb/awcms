// @e2e-wave: write
/**
 * `/admin/blog` shows a scheduled article that the publish job held back, with
 * the reasons, until the article is edited (Issue #2428).
 *
 * The refusal is written straight to the database: the job only refuses an
 * article when managed media is configured, which the smoke job does not do.
 */
import AxeBuilder from "@axe-core/playwright";
import { test, expect, type Page } from "@playwright/test";

const tenantId = process.env.E2E_TENANT_ID;
const databaseUrl = process.env.DATABASE_URL;
const seeded = Boolean(
  tenantId &&
  databaseUrl &&
  process.env.E2E_LOGIN_IDENTIFIER &&
  process.env.E2E_PASSWORD
);

const run = Date.now().toString(36);

/** An article that is overdue. With `rules`, the job refused it for them. */
async function seedOverdue(
  page: Page,
  slug: string,
  rules: string[] | null
): Promise<string> {
  const created = await page.request.post("/api/v1/blog/posts", {
    data: {
      title: `Artikel ${slug}`,
      slug: `${slug}-${run}`,
      bodyPortableText: [
        {
          _type: "block",
          _key: "p1",
          style: "normal",
          children: [{ _type: "span", _key: "s1", text: "Isi.", marks: [] }],
          markDefs: []
        }
      ]
    }
  });
  expect(created.status(), await created.text()).toBe(200);
  const { id } = ((await created.json()) as { data: { id: string } }).data;

  const sql = new Bun.SQL(databaseUrl!, { max: 1 });
  try {
    await sql.begin(async (tx: Bun.SQL) => {
      await tx`SELECT set_config('app.current_tenant_id', ${tenantId!}, true)`;
      await tx`
        UPDATE awcms_blog_posts
        SET status = 'scheduled', scheduled_at = now() - interval '1 hour'
        WHERE id = ${id}
      `;
      if (rules) {
        await tx`
          UPDATE awcms_blog_posts
          SET schedule_held_at = '2026-12-27T03:41:00Z',
              schedule_held_version = version,
              schedule_held_rules = ${tx.array(rules, "text")}
          WHERE id = ${id}
        `;
      }
    });
  } finally {
    await sql.end();
  }

  return id;
}

test.describe("a scheduled article that was held back", () => {
  test.skip(!seeded, "requires a seeded tenant and DATABASE_URL");

  test("shows why, and no longer after an edit", async ({
    page,
    context,
    baseURL
  }) => {
    const id = await seedOverdue(page, "tertahan", [
      "featured_image_verified_r2",
      "excerpt_present"
    ]);
    const waiting = await seedOverdue(page, "menunggu", null);
    const note = page.locator(`[data-post-row="${id}"] [data-schedule-held]`);

    await context.addCookies([
      { name: "awcms_locale", value: "en", url: baseURL! }
    ]);
    await page.goto("/admin/blog?status=scheduled");
    await expect(note).toHaveText(
      /^Held back, not published yet\. The featured image is not a verified image of the media library\. The excerpt is missing\. It is published after this is corrected\. Last checked: 27 Dec 2026, 03:41 UTC$/
    );
    await expect(
      page.locator(`[data-post-row="${waiting}"] [data-schedule-held]`)
    ).toHaveCount(0);

    await context.addCookies([
      { name: "awcms_locale", value: "id", url: baseURL! }
    ]);
    await page.reload();
    await expect(note).toContainText(
      "Tertahan, belum terbit. Gambar utamanya bukan gambar terverifikasi dari pustaka media. Kutipannya belum ada."
    );

    const edited = await page.request.patch(`/api/v1/blog/posts/${id}`, {
      data: { excerpt: "Kutipan." }
    });
    expect(edited.status(), await edited.text()).toBe(200);
    await page.reload();
    await expect(page.locator(`[data-post-row="${id}"]`)).toHaveCount(1);
    await expect(note).toHaveCount(0);
  });

  test("the reasons pass axe and fit every width", async ({ page }) => {
    const id = await seedOverdue(page, "lebar", [
      "no_external_image_url",
      "social_preview_image_alt_text"
    ]);
    await page.goto("/admin/blog?status=scheduled");

    const { violations } = await new AxeBuilder({ page })
      .include("#blog-posts-table")
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
      .analyze();
    expect(
      violations.map(({ id: rule, nodes }) => [rule, nodes.length])
    ).toEqual([]);

    const note = page.locator(`[data-post-row="${id}"] [data-schedule-held]`);
    for (const width of [320, 375, 768, 1024, 1280, 1440]) {
      await page.setViewportSize({ width, height: 800 });
      const { left, right } = await note.evaluate((element) => {
        const box = element.getBoundingClientRect();
        return { left: box.left, right: box.right };
      });
      expect(left, `left edge at ${width}px`).toBeGreaterThanOrEqual(0);
      expect(right, `right edge at ${width}px`).toBeLessThanOrEqual(width);
      expect(right - left, `width at ${width}px`).toBeGreaterThan(200);
    }
  });
});
