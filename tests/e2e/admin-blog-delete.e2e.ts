// @e2e-wave: write
/**
 * Deleting a post and a page from their admin lists (Issue #2244).
 *
 * The API refuses a delete without a `reason`. Both screens used to send none,
 * so every delete failed with a 400 that only a browser test can notice.
 */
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

const LISTS = [
  {
    kind: "post",
    screen: "/admin/blog",
    api: "/api/v1/blog/posts",
    resourceType: "blog_post",
    table: "awcms_blog_posts"
  },
  {
    kind: "page",
    screen: "/admin/blog-pages",
    api: "/api/v1/blog/pages",
    resourceType: "blog_page",
    table: "awcms_blog_pages"
  }
];

type AuditEntry = {
  resourceId: string | null;
  attributes: { reason?: string } | null;
};

/** Creates a draft with this title and returns its id. */
async function createDraft(
  page: Page,
  api: string,
  title: string
): Promise<string> {
  const slug = title.toLowerCase().replaceAll(" ", "-");
  const response = await page.request.post(api, {
    data: { title, slug, bodyPortableText: [] }
  });
  expect(response.ok(), await response.text()).toBe(true);

  return ((await response.json()).data as { id: string }).id;
}

/** The reason on the deleted row itself, which no screen or API shows. */
async function storedReason(table: string, id: string): Promise<unknown> {
  const sql = new Bun.SQL(databaseUrl!, { max: 1 });

  try {
    return await sql.begin(async (tx: Bun.SQL) => {
      await tx.unsafe(`SET LOCAL app.current_tenant_id = '${tenantId}'`);
      const [row] = await tx`
        SELECT delete_reason FROM ${tx(table)} WHERE id = ${id}
      `;
      return row?.delete_reason;
    });
  } finally {
    await sql.end();
  }
}

test.describe("deleting from the blog lists", () => {
  test.skip(!seeded, "requires a seeded tenant and DATABASE_URL");

  for (const { kind, screen, api, resourceType, table } of LISTS) {
    test(`a ${kind} is deleted with the reason that was typed`, async ({
      page
    }) => {
      const title = `Hapus ${kind} ${run}`;
      const id = await createDraft(page, api, title);

      await page.goto(screen);
      const row = page.locator("tr", { hasText: title });
      // The post list draws icons (ADR-0211); the page list still has a menu.
      if (kind === "page") {
        await row.locator("[data-row-menu-trigger]").click();
      }
      await row.locator(`.${kind}-delete-btn`).click();

      const panel = page.locator("[data-reason-panel]");
      await expect(panel).toBeVisible();
      await expect(panel.getByRole("heading")).toContainText(title);

      const submit = panel.locator("[data-reason-panel-submit]");
      await expect(submit).toBeDisabled();
      // It has to look disabled as well, or a click on it seems to do nothing.
      await expect(submit).toHaveCSS("opacity", "0.55");

      const reason = `Duplikat ${kind} ${run}`;
      await panel.locator("[data-reason-panel-textarea]").fill(reason);
      await expect(submit).toHaveCSS("opacity", "1");
      const answer = page.waitForResponse(
        (response) =>
          response.request().method() === "DELETE" &&
          response.url().endsWith(`${api}/${id}`)
      );
      await submit.click();
      expect((await answer).status()).toBe(200);

      await expect(row).toHaveCount(0);
      await page.goto(`${screen}?view=deleted`);
      await expect(row).toHaveCount(1);

      expect(await storedReason(table, id)).toBe(reason);

      const audit = await page.request.get(
        `/api/v1/logs/audit?resourceType=${resourceType}&limit=50`
      );
      expect(audit.ok(), await audit.text()).toBe(true);
      const { items } = (await audit.json()).data as { items: AuditEntry[] };
      const entry = items.find((item) => item.resourceId === id);
      expect(entry?.attributes?.reason).toBe(reason);
    });
  }

  test("a cancelled delete keeps the row and returns focus to its button", async ({
    page
  }) => {
    const title = `Batal hapus ${run}`;
    await createDraft(page, "/api/v1/blog/posts", title);
    await page.goto("/admin/blog");
    const row = page.locator("tr", { hasText: title });
    const deleteButton = row.getByRole("button", {
      name: "Delete",
      exact: true
    });

    // Keyboard only.
    await deleteButton.focus();
    await page.keyboard.press("Enter");

    const reason = page.locator("[data-reason-panel-textarea]");
    await expect(reason).toBeFocused();
    await expect(reason).toHaveValue("");

    await page.keyboard.press("Escape");
    await expect(reason).toBeHidden();
    await expect(deleteButton).toBeFocused();
    await expect(row).toHaveCount(1);
  });
});
