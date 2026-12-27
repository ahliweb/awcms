/**
 * A form that the page script sends, submitted while that script is missing:
 * slow connection, a script file that fails to load, scripting switched off.
 * No field may reach the address, on any page.
 *
 * - The pre-session pages send nothing at all (`form-action 'none'`), so what
 *   was typed stays on the page.
 * - An admin screen sends a POST that nothing reads, and comes back.
 *
 * WRITE wave: the admin case issues a POST against the app, which the read-wave
 * fixture refuses, although nothing is changed by it.
 */
import { test, expect, type Page, type Request } from "@playwright/test";

const SECRET = "typed-before-script-1234";
const TENANT = "00000000-0000-0000-0000-000000000000";

async function blockPageScripts(page: Page): Promise<void> {
  await page.route(/\/_astro\/[^?]+\.js(\?.*)?$/, (route) => route.abort());
}

/** Fills every visible text-like field of the form and presses Enter. */
async function fillAndSubmit(page: Page, formSelector: string): Promise<void> {
  const fields = page.locator(
    `${formSelector} input:is([type="text"], [type="email"], [type="password"], :not([type])):visible`
  );
  const count = await fields.count();
  expect(count).toBeGreaterThan(0);

  for (let index = 0; index < count; index += 1) {
    await fields.nth(index).fill(SECRET);
  }

  // Through the keyboard, not `locator.press`: that one waits for the
  // navigation it expects to follow, and a refused submit starts none.
  await fields.nth(count - 1).focus();
  await page.keyboard.press("Enter");
}

function recordNonGet(page: Page): Request[] {
  const sent: Request[] = [];
  page.on("request", (request) => {
    if (request.method() !== "GET") sent.push(request);
  });
  return sent;
}

test.describe("before the page script runs: pre-session pages", () => {
  test.use({ storageState: { cookies: [], origins: [] } });

  const pages = [
    { path: "/login", form: "#login-form" },
    { path: "/forgot-password", form: "#forgot-form" },
    {
      path: `/reset-password?token=sample&tenantId=${TENANT}`,
      form: "#reset-form"
    },
    {
      path: `/accept-invitation?token=sample&tenantId=${TENANT}`,
      form: "#invitation-form"
    }
  ];

  for (const { path, form } of pages) {
    test(`${path.split("?")[0]} sends nothing and keeps what was typed`, async ({
      page
    }) => {
      await blockPageScripts(page);
      await page.goto(path);

      const before = page.url();
      const sent = recordNonGet(page);
      const refusals: string[] = [];
      page.on("console", (message) => {
        if (message.text().includes("form-action")) {
          refusals.push(message.text());
        }
      });
      const navigations: string[] = [];
      page.on("framenavigated", (frame) => {
        if (frame === page.mainFrame()) navigations.push(frame.url());
      });

      await fillAndSubmit(page, form);
      // The browser says it refused the submit, so it was really attempted.
      await expect.poll(() => refusals.length).toBeGreaterThan(0);

      expect(page.url()).toBe(before);
      expect(navigations).toEqual([]);
      expect(sent).toEqual([]);
      expect(
        await page
          .locator(`${form} input`)
          .evaluateAll((inputs) =>
            inputs.map((input) => (input as HTMLInputElement).value)
          )
      ).toContain(SECRET);
    });
  }
});

test.describe("before the page script runs: an admin screen", () => {
  test("/admin/account posts, keeps the address clean and renders again", async ({
    page
  }) => {
    await blockPageScripts(page);
    await page.goto("/admin/account");

    const [response] = await Promise.all([
      page.waitForResponse(
        (answer) =>
          answer.request().isNavigationRequest() &&
          answer.request().method() === "POST"
      ),
      fillAndSubmit(page, "#account-password-form")
    ]);

    expect(response.status()).toBe(200);
    await page.waitForLoadState();
    const url = new URL(page.url());
    expect(url.pathname).toBe("/admin/account");
    expect(url.search).toBe("");
    await expect(page.locator("#account-password-form")).toBeVisible();
  });
});
