// @e2e-wave: write
/**
 * The texts the browser scripts of the OMES screens write (Issue #2232): the
 * busy label, the failure notice, the question before a delete and the
 * one-time enrollment token sentence, in English and Indonesian.
 *
 * WRITE wave because each case registers one server to have rows to act on.
 * Every other request that would change something is answered by the spec, so
 * no token is issued and no server is decommissioned.
 */
import { expect, test, type Page } from "@playwright/test";

import { LOCALES, say } from "./support/catalogue-text";

const seeded = Boolean(
  process.env.E2E_TENANT_ID &&
  process.env.E2E_LOGIN_IDENTIFIER &&
  process.env.E2E_PASSWORD
);

/** Not a credential: the spec answers the request, so nothing issues one. */
const MADE_UP_CHALLENGE = "c".repeat(43);

async function registerServer(
  page: Page
): Promise<{ id: string; hostname: string }> {
  const hostname = `script-text-${crypto.randomUUID().slice(0, 8)}.example.com`;
  const response = await page.request.post("/api/v1/omes/servers", {
    data: {
      hostname,
      platform: { os: "ubuntu", version: "24.04", arch: "amd64" }
    },
    headers: { "Idempotency-Key": crypto.randomUUID() }
  });
  expect(response.ok(), await response.text()).toBe(true);
  const { server } = (await response.json()).data as {
    server: { id: string };
  };

  return { id: server.id, hostname };
}

/** The page's own module is deferred; before this, its buttons do nothing. */
async function open(page: Page, url: string): Promise<void> {
  await page.goto(url);
  await expect(page.locator("html[data-admin-delegation-ready]")).toBeAttached({
    timeout: 15_000
  });
}

for (const locale of LOCALES) {
  test.describe(`text the OMES screens' scripts write, in ${locale}`, () => {
    test.skip(
      !seeded,
      "requires a seeded tenant: CI e2e-smoke provisions one via POST /api/v1/setup/initialize"
    );

    test.beforeEach(async ({ context, baseURL }) => {
      await context.addCookies([
        { name: "awcms_locale", value: locale, url: baseURL! }
      ]);
    });

    test("/admin/omes/servers: busy label, question and failure", async ({
      page
    }) => {
      const server = await registerServer(page);
      await open(page, "/admin/omes/servers");

      let answer = (): void => {};
      const held = new Promise<void>((resolve) => {
        answer = resolve;
      });
      await page.route(
        (url) => url.pathname === "/api/v1/omes/servers",
        async (route) => {
          await held;
          await route.fulfill({ status: 500, json: { success: false } });
        }
      );

      const form = page.locator("#server-register-form");
      await form.locator('[name="hostname"]').fill("not-sent.example.com");
      await form.locator('[name="os"]').fill("ubuntu");
      await form.locator('[name="version"]').fill("24.04");
      await form.locator('[name="arch"]').fill("amd64");
      const submit = form.locator('button[type="submit"]');
      await submit.click();
      await expect(submit).toHaveText(say(locale, "Registering…"));
      answer();

      const notice = page.locator("#omes-servers-action-error");
      await expect(notice).toHaveText(
        say(
          locale,
          "Could not register the server. Please check the fields and try again."
        )
      );

      await page.route(
        (url) => url.pathname === `/api/v1/omes/servers/${server.id}`,
        (route) => route.fulfill({ status: 500, json: { success: false } })
      );
      await page
        .locator(`.server-decommission-btn[data-server-id="${server.id}"]`)
        .click();
      await expect(page.locator("#confirm-dialog-message")).toHaveText(
        say(
          locale,
          "Decommission {hostname}? It stops appearing as an active fleet member. Enrollment and audit history are kept.",
          { hostname: server.hostname }
        )
      );
      await page.locator("#confirm-dialog-confirm").click();
      await expect(notice).toHaveText(
        say(locale, "Could not decommission the server. Please try again.")
      );
    });

    test("/admin/omes/enrollments: the token that is shown once", async ({
      page
    }) => {
      const server = await registerServer(page);
      await page.route(
        (url) =>
          url.pathname ===
          `/api/v1/omes/servers/${server.id}/enrollment-challenges`,
        (route) =>
          route.fulfill({
            status: 201,
            json: {
              success: true,
              data: {
                workerId: "worker-e2e",
                enrollmentChallenge: MADE_UP_CHALLENGE,
                expiresAt: "2030-01-02T03:04:05.000Z"
              }
            }
          })
      );

      await open(page, "/admin/omes/enrollments");
      await page
        .locator(`.js-issue-tok[data-server-id="${server.id}"]`)
        .click();

      // The expiry is formatted by the browser, so only what stands around it
      // is compared.
      const [before, after] = say(
        locale,
        "Token (worker {workerId}, expires {expiresAt}) — copy now, reload after: {token}",
        {
          workerId: "worker-e2e",
          expiresAt: "|",
          token: MADE_UP_CHALLENGE
        }
      ).split("|") as [string, string];
      const box = page.locator("#enroll-token-msg");
      await expect(box).toContainText(before);
      await expect(box).toContainText(after);
      await expect(box).toContainText("2030");
      await expect(box).not.toContainText("{");
    });
  });
}
