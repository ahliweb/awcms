/**
 * `/admin/hr/commission-holds` with a waiting step (Issue #2494). The fleet
 * sweeps see the screen empty; this one seeds a step, scans it with axe in both
 * themes and both widths with the form open, and decides it by keyboard alone.
 *
 * All data is invented.
 */
import AxeBuilder from "@axe-core/playwright";
import { test, expect, type Page } from "@playwright/test";

const tenantId = process.env.E2E_TENANT_ID;
const loginIdentifier = process.env.E2E_LOGIN_IDENTIFIER;
const databaseUrl = process.env.DATABASE_URL;

const PATH = "/admin/hr/commission-holds";
const THEMES = ["light", "dark"] as const;
const VIEWPORTS = [
  { width: 360, height: 800 },
  { width: 1280, height: 900 }
] as const;

async function seedWaitingStep(): Promise<string> {
  const sql = new Bun.SQL(databaseUrl!, { max: 1 });

  try {
    return await sql.begin(async (tx: Bun.SQL) => {
      await tx`SELECT set_config('app.current_tenant_id', ${tenantId!}, true)`;
      const tag = crypto.randomUUID().slice(0, 8);
      const one = async (rows: Promise<unknown>) =>
        ((await rows) as { id: string }[])[0]!.id;
      const owner = await one(tx`
        SELECT tu.id FROM awcms_tenant_users tu
        JOIN awcms_identities i ON i.id = tu.identity_id
        WHERE tu.tenant_id = ${tenantId!}
          AND i.login_identifier = ${loginIdentifier!}`);
      const profile = await one(tx`
        INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
        VALUES (${tenantId!}, 'person', ${`Invented Seller ${tag}`})
        RETURNING id`);
      const employment = await one(tx`
        INSERT INTO awcms_hr_employments
          (tenant_id, profile_id, employee_no, hired_on)
        VALUES (${tenantId!}, ${profile}, ${`E2E-${tag}`}, '2026-01-01')
        RETURNING id`);
      const restriction = await one(tx`
        INSERT INTO awcms_processing_restrictions
          (tenant_id, profile_id, received_at, request_note, recorded_by)
        VALUES (${tenantId!}, ${profile}, now() - interval '1 hour',
                'Invented request of a test.', ${owner})
        RETURNING id`);
      await tx`
        UPDATE awcms_processing_restrictions
        SET status = 'applied', decided_by = ${owner}, decided_at = now(),
            decision_reason = 'Invented decision of a test.'
        WHERE id = ${restriction}`;

      return one(tx`
        INSERT INTO awcms_hr_commission_restriction_holds
          (tenant_id, restriction_id, step, employment_id, source_type,
           source_ref)
        VALUES (${tenantId!}, ${restriction}, 'approve', ${employment},
                'sale_line', ${`E2E-${tag}`})
        RETURNING id`);
    });
  } finally {
    await sql.close();
  }
}

async function scan(page: Page, context: string): Promise<void> {
  const results = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
    .analyze();
  const blocking = results.violations
    .filter((v) => v.impact === "critical" || v.impact === "serious")
    .flatMap((v) => v.nodes.map((n) => `${v.id} ${JSON.stringify(n.target)}`));

  expect.soft(blocking, context).toEqual([]);
}

test.describe("waiting commission steps", () => {
  test.skip(
    !(tenantId && loginIdentifier && databaseUrl),
    "requires a seeded tenant and DATABASE_URL — CI e2e-smoke provides both"
  );
  test.use({ reducedMotion: "reduce" });

  test("is accessible and is decided by keyboard", async ({ page }) => {
    test.setTimeout(120_000);
    const holdId = await seedWaitingStep();
    const row = page.locator(`tr[data-hold-row="${holdId}"]`);
    const form = row.locator("form[data-hold-id]");

    await page.goto(PATH);

    for (const theme of THEMES) {
      await page.evaluate(
        (value) => localStorage.setItem("awcms_theme", value),
        theme
      );

      for (const viewport of VIEWPORTS) {
        await page.setViewportSize(viewport);
        await page.goto(PATH);
        await row.locator("summary").click();
        await expect(form).toBeVisible();
        await scan(page, `${PATH} (${theme} theme, ${viewport.width}px)`);
      }
    }

    await page.goto(PATH);
    await row.locator("summary").focus();
    await page.keyboard.press("Enter");
    await page.keyboard.press("Tab");
    await expect(form.locator("select[name=decision]")).toBeFocused();
    // An arrow key chooses the next option of a closed select.
    await page.keyboard.press("ArrowDown");
    await expect(form.locator("select[name=decision]")).toHaveValue("proceed");
    await page.keyboard.press("Tab");
    await expect(form.locator("select[name=legalGround]")).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(form.locator("select[name=legalGround]")).toHaveValue(
      "law_forbids"
    );
    await page.keyboard.press("Tab");
    await page.keyboard.type("Invented reason of a test.");
    await page.keyboard.press("Tab");
    await expect(form.locator("button[type=submit]")).toBeFocused();
    await page.keyboard.press("Enter");

    // Letting a step go on is asked twice.
    await expect(page.locator("#confirm-dialog")).toBeVisible();
    await scan(page, `${PATH} (confirm dialog)`);
    await page.locator("#confirm-dialog-confirm").focus();
    await page.keyboard.press("Enter");

    await expect(row.locator('td[data-status="cleared"]')).toBeVisible();
    await expect(form).toHaveCount(0);
  });
});
