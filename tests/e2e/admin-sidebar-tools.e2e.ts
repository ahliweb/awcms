// @e2e-wave: read
/**
 * Sidebar tools (Issue #1780, amends ADR-0120): the menu filter, "Show all",
 * "Collapse all", and the folds a person closed, remembered per browser.
 *
 * Read wave: it only reads pages and writes `localStorage` of the test's own
 * browser context, never the tenant. Each test gets a fresh context, so a
 * remembered fold cannot leak between tests.
 *
 * The properties pinned here are the ones the ADR amendment rests on:
 *   - the tools appear only with script (they ship `hidden`);
 *   - the filter shows only links already rendered, opens the folds that hold
 *     a match, and says so when nothing matches (to a screen reader after the
 *     typing pauses, Issue #2257);
 *   - a CLOSED fold is remembered across a reload, an OPEN one is not stored;
 *   - the fold holding the current page always opens, even when stored closed;
 *   - blocked storage changes nothing but the memory.
 */
import { test, expect } from "./support/e2e-read-wave";

const STORAGE_KEY = "awcms:admin-sidebar:closed:v1";

test.describe("admin sidebar tools", () => {
  test("the tools are revealed by script, and the filter narrows the menu", async ({
    page
  }) => {
    await page.goto("/admin");

    const tools = page.locator("[data-sidebar-tools]");
    await expect(tools).toBeVisible();

    const filter = page.getByRole("searchbox");
    const links = page.locator(".admin-sidebar-links a");
    const announced = page.locator("#admin-sidebar-status");
    const total = await links.count();
    expect(total).toBeGreaterThan(3);

    await filter.fill("zzzz-no-such-screen");
    await expect(page.locator("[data-sidebar-empty]")).toBeVisible();
    await expect(page.locator(".admin-sidebar-links a:visible")).toHaveCount(0);
    await expect(announced).toHaveText(/\S/);

    // Escape clears the filter and brings the whole menu back.
    await filter.press("Escape");
    await expect(filter).toHaveValue("");
    await expect(page.locator("[data-sidebar-empty]")).toBeHidden();
    await expect(announced).toHaveText("");
    await expect(page.locator(".admin-sidebar-links a:visible")).toHaveCount(
      total
    );

    // A word of a link's own label keeps it and hides the others. The word is
    // read from the page, not written here: the tenant's default locale decides
    // the language the menu renders in (it is `id` for the E2E tenant, ahead of
    // `Accept-Language`), so a literal English word would be a test of the
    // locale rather than of the filter.
    const lastLabel =
      (await links.last().locator(".admin-sidebar-link-label").textContent()) ??
      "";
    const word = lastLabel
      .split(/\s+/)
      .map((candidate) => candidate.replace(/[^\p{L}\p{N}]/gu, ""))
      .filter((candidate) => candidate.length >= 4)
      .sort((a, b) => b.length - a.length)[0];
    expect(word, "the last menu label has a word to filter on").toBeTruthy();

    await filter.fill(word as string);
    await expect(
      page.locator(".admin-sidebar-links a:visible", {
        hasText: new RegExp(word as string, "i")
      })
    ).not.toHaveCount(0);
    expect(
      await page.locator(".admin-sidebar-links a:visible").count()
    ).toBeLessThan(total);
  });

  test("a closed fold is remembered across a reload; an open one stores nothing", async ({
    page
  }) => {
    await page.goto("/admin");

    // Nothing closed yet: nothing stored.
    expect(
      await page.evaluate(
        (key) => window.localStorage.getItem(key),
        STORAGE_KEY
      )
    ).toBeNull();

    const fold = page.locator("details.admin-sidebar-group").first();
    const key = await fold.getAttribute("data-sidebar-key");
    expect(key).toMatch(/^type:/);

    // Close a fold that does NOT hold the current page (`/admin`, in System):
    // pick the last type fold.
    const other = page.locator("details.admin-sidebar-group").last();
    const otherKey = await other.getAttribute("data-sidebar-key");
    test.skip(otherKey === key, "only one menu type is rendered");

    await other.locator("summary").first().click();
    await expect(other).not.toHaveAttribute("open", "");

    await page.reload();

    await expect(
      page.locator(`details[data-sidebar-key="${otherKey}"]`)
    ).not.toHaveAttribute("open", "");
    const stored = await page.evaluate(
      (storageKey) => window.localStorage.getItem(storageKey),
      STORAGE_KEY
    );
    expect(JSON.parse(stored ?? "[]")).toEqual([otherKey]);

    // "Show all" opens every fold and forgets the closed ones.
    await page.locator("[data-sidebar-expand]").click();
    await expect(
      page.locator(`details[data-sidebar-key="${otherKey}"]`)
    ).toHaveAttribute("open", "");
    await expect
      .poll(() =>
        page.evaluate(
          (storageKey) => window.localStorage.getItem(storageKey),
          STORAGE_KEY
        )
      )
      .toBe("[]");
  });

  test("the fold holding the current page always opens, even when stored closed", async ({
    page
  }) => {
    // The System dashboard and My account sit in the first type fold (`system`).
    await page.addInitScript((key) => {
      window.localStorage.setItem(key, JSON.stringify(["type:system"]));
    }, STORAGE_KEY);
    await page.goto("/admin");

    await expect(
      page.locator('details[data-sidebar-key="type:system"]')
    ).toHaveAttribute("open", "");

    // "Collapse all" never closes the path to the page in use.
    await page.locator("[data-sidebar-collapse]").click();
    await expect(
      page.locator('details[data-sidebar-key="type:system"]')
    ).toHaveAttribute("open", "");
    await expect(
      page.locator('.admin-sidebar-links a[aria-current="page"]')
    ).toBeVisible();
  });

  test("blocked storage only costs the memory", async ({ page }) => {
    await page.addInitScript(() => {
      Object.defineProperty(window, "localStorage", {
        get() {
          throw new DOMException("blocked", "SecurityError");
        }
      });
    });
    await page.goto("/admin");

    await expect(page.locator("[data-sidebar-tools]")).toBeVisible();
    await page
      .locator("details.admin-sidebar-group")
      .last()
      .locator("summary")
      .first()
      .click();
    await page.locator("[data-sidebar-collapse]").click();
    await page.locator("[data-sidebar-expand]").click();
    await expect(page.locator(".admin-sidebar-links a").first()).toBeVisible();
  });

  test("at 360 px the tools fit inside the drawer without a horizontal scroll", async ({
    page
  }) => {
    await page.setViewportSize({ width: 360, height: 780 });
    await page.goto("/admin");
    await page.locator("label.admin-nav-toggle").click();

    const tools = page.locator("[data-sidebar-tools]");
    await expect(tools).toBeVisible();

    const box = await tools.boundingBox();
    expect(box).not.toBeNull();
    expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(360);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth
      )
    ).toBe(true);
  });
});
