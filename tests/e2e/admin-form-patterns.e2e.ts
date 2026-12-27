// @e2e-wave: read
/**
 * The browser checks three admin fields against their format (Issue #2327).
 *
 * Each had a `pattern` the browser could not compile, so it was ignored: a
 * wrong value was refused only after it was sent. The repository form also
 * carried `novalidate`.
 *
 * Read wave: only wrong values are submitted, and the browser keeps those in
 * the page. A request would fail the test.
 */
import { test, expect, type Page } from "./support/e2e-read-wave";

const seeded = Boolean(
  process.env.E2E_TENANT_ID &&
  process.env.E2E_LOGIN_IDENTIFIER &&
  process.env.E2E_PASSWORD
);

/** Chrome reports a `pattern` it cannot compile on the console. */
function patternMessages(page: Page): string[] {
  const messages: string[] = [];

  page.on("console", (message) => {
    if (/pattern attribute|regular expression/i.test(message.text())) {
      messages.push(message.text());
    }
  });

  return messages;
}

async function isValid(page: Page, selector: string, value: string) {
  await page.locator(selector).fill(value);

  return page
    .locator(selector)
    .evaluate((input: HTMLInputElement) => input.checkValidity());
}

const SCREENS = [
  {
    path: "/admin/blog-homepage",
    form: "#section-key",
    fields: [{ selector: "#section-key", good: "top-stories_2", bad: "a b" }]
  },
  {
    path: "/admin/omes/progres-hermes",
    form: "#repo-progress-owner",
    fields: [
      { selector: "#repo-progress-owner", good: "my.org-1", bad: "a/b" },
      { selector: "#repo-progress-name", good: "a_b.c-d", bad: "a b" }
    ]
  }
];

test.describe("admin fields are checked before they are sent (Issue #2327)", () => {
  test.skip(
    !seeded,
    "requires a seeded tenant and a signed-in owner — CI e2e-smoke provides both"
  );

  for (const screen of SCREENS) {
    test(`${screen.path} refuses a wrong value and takes a right one`, async ({
      page
    }) => {
      const messages = patternMessages(page);

      await page.goto(screen.path);
      await expect(page.locator(screen.form)).toBeVisible();

      for (const field of screen.fields) {
        expect(await isValid(page, field.selector, field.bad)).toBe(false);
        expect(await isValid(page, field.selector, field.good)).toBe(true);
      }

      expect(messages).toEqual([]);
    });
  }

  test("a wrong repository name never leaves the page", async ({ page }) => {
    let sent = 0;
    page.on("request", (request) => {
      if (request.url().includes("/api/v1/omes/repository-progress/config")) {
        sent += 1;
      }
    });

    await page.goto("/admin/omes/progres-hermes");
    await page.locator("#repo-progress-owner").fill("a/b");
    await page.locator("#repo-progress-name").fill("awcms");
    await page.locator("#repo-progress-config-save").click();

    // The browser focuses the field it refused; nothing was submitted.
    await expect(page.locator("#repo-progress-owner")).toBeFocused();
    expect(sent).toBe(0);
  });
});
