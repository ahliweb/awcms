// @e2e-wave: write
/**
 * `/admin/newsletter`: an operator removes an address (Issue #2449).
 *
 * The rows are written straight to the database: no endpoint creates an active
 * or a suppressed subscriber. The smoke job has no `EMAIL_RECIPIENT_HASH_KEYS`,
 * so a suppressed address cannot be removed there; that refusal is a test too.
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
const WIDTHS = [320, 375, 768, 1024, 1440];

type State = "active" | "suppressed" | "removed";

/** One subscriber. `removed` is what a suppressed one looks like afterwards. */
async function seedReader(
  state: State
): Promise<{ id: string; email: string }> {
  const email = `reader-${crypto.randomUUID()}@example.test`;
  const kept = state === "removed" ? null : email;
  const consent = state === "active" ? new Date().toISOString() : null;
  const sql = new Bun.SQL(databaseUrl!, { max: 1 });

  try {
    const id = await sql.begin(async (tx: Bun.SQL) => {
      await tx`SELECT set_config('app.current_tenant_id', ${tenantId!}, true)`;
      const [row] = (await tx`
        INSERT INTO awcms_newsletter_subscribers
          (tenant_id, email, email_normalized, email_hash, status, source,
           unsubscribe_token_hash, confirmed_at, consent_at, suppressed_at,
           suppression_reason)
        VALUES (${tenantId!}, ${kept}, ${kept},
                ${kept === null ? `k1:${"0".repeat(64)}` : null},
                ${state === "active" ? "active" : "suppressed"},
                ${kept === null ? "removed" : "public_form"},
                ${crypto.randomUUID()}, ${consent}, ${consent},
                ${state === "active" ? null : new Date().toISOString()},
                ${state === "active" ? null : kept === null ? "removed" : "Asked by phone"})
        RETURNING id
      `) as { id: string }[];

      return row!.id;
    });

    return { id, email };
  } finally {
    await sql.end();
  }
}

const removeButton = (page: Page, id: string) =>
  page.locator(`.js-remove-subscriber[data-subscriber-id="${id}"]`);

async function speak(page: Page, locale: string, baseURL: string) {
  await page
    .context()
    .addCookies([{ name: "awcms_locale", value: locale, url: baseURL }]);
}

test.describe("removing a newsletter address", () => {
  test.skip(!seeded, "requires a seeded tenant and DATABASE_URL");

  test("asks first, then removes, by key presses", async ({
    page,
    baseURL
  }) => {
    const { id, email } = await seedReader("active");
    await speak(page, "en", baseURL!);
    await page.goto("/admin/newsletter");
    const button = removeButton(page, id);
    const dialog = page.locator("#confirm-dialog");

    await button.focus();
    await page.keyboard.press("Enter");
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText(
      `Remove ${email} from the list for good?`
    );
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(page.getByText(email, { exact: true })).toHaveCount(1);

    // The answer was no: focus is back on the button, so the next key press
    // acts on it without a search from the top of the page.
    await expect(button).toBeFocused();
    await page.keyboard.press("Enter");
    await dialog.locator("#confirm-dialog-confirm").focus();
    await page.keyboard.press("Enter");
    await expect(page.locator("#newsletter-notice")).toHaveText(
      "The address was removed."
    );
    await expect(page.getByText(email, { exact: true })).toHaveCount(0);
  });

  test("a suppressed address: says what stays, and why it was refused", async ({
    page,
    baseURL
  }) => {
    const { id, email } = await seedReader("suppressed");
    await speak(page, "id", baseURL!);
    await page.goto("/admin/newsletter");
    await removeButton(page, id).click();
    const dialog = page.locator("#confirm-dialog");
    await expect(dialog).toContainText(`Hapus ${email} untuk selamanya?`);
    await expect(dialog).toContainText("supaya alamat ini tetap ditahan");
    await dialog.locator("#confirm-dialog-confirm").click();

    const row = page.locator("tr").filter({ hasText: email });
    if (process.env.EMAIL_RECIPIENT_HASH_KEYS) {
      await expect(page.locator("#newsletter-notice")).toHaveText(
        "Alamat sudah dihapus."
      );
      await expect(row).toHaveCount(0);
    } else {
      await expect(page.locator("#newsletter-action-error")).toHaveText(
        "Tidak ada yang dihapus: alamat yang ditahan hanya bisa dihapus bila EMAIL_RECIPIENT_HASH_KEYS diatur di server."
      );
      await expect(row).toHaveCount(1);
      await expect(removeButton(page, id)).toBeEnabled();
    }
  });

  test("a removed address has no action, and the table passes axe and fits", async ({
    page,
    baseURL
  }) => {
    const { id } = await seedReader("removed");
    const active = await seedReader("active");
    await speak(page, "en", baseURL!);
    await page.goto("/admin/newsletter");
    const row = page.locator("tr").filter({ hasText: "Removed address" });

    await expect(row.first()).toBeVisible();
    await expect(row.first()).not.toContainText("removed");
    await expect(row.first().locator("button")).toHaveCount(0);
    await expect(page.locator(`[data-subscriber-id="${id}"]`)).toHaveCount(0);

    const { violations } = await new AxeBuilder({ page })
      .include("main")
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
      .analyze();
    expect(violations.map((item) => [item.id, item.nodes.length])).toEqual([]);

    for (const width of WIDTHS) {
      await page.setViewportSize({ width, height: 800 });
      const button = removeButton(page, active.id);
      await button.scrollIntoViewIfNeeded();
      const box = (await button.boundingBox())!;
      expect(box.x, `left edge at ${width}px`).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width, `right edge at ${width}px`).toBeLessThanOrEqual(
        width
      );
      expect(box.height, `height at ${width}px`).toBeGreaterThanOrEqual(24);
      expect(
        await page.evaluate(
          () =>
            document.documentElement.scrollWidth -
            document.documentElement.clientWidth
        ),
        `page overflow at ${width}px`
      ).toBeLessThanOrEqual(0);
    }
  });
});
