/**
 * `/admin/channel-provider-apps` gates against the endpoints it drives and
 * never shows the app secret (Issue #2358). Pure: source text, no database.
 */
import { readFileSync } from "node:fs";

import { describe, expect, test } from "bun:test";

import { stripComments } from "../scripts/lib/source-text";
import { CHANNEL_ACCOUNTS_GUARDS } from "../src/modules/channel-accounts/domain/channel-accounts-constants";

const read = (path: string) => stripComments(readFileSync(path, "utf8"));
const page = read("src/pages/admin/channel-provider-apps.astro");
const directory = read(
  "src/modules/channel-accounts/application/provider-app-directory.ts"
);
const listRoute = read(
  "src/pages/api/v1/channel-accounts/provider-apps/index.ts"
);
const writeRoute = read(
  "src/pages/api/v1/channel-accounts/provider-apps/[provider].ts"
);

describe("the provider app screen and its routes share one rule", () => {
  test("the page's literal guard is the guard of both routes", () => {
    const match =
      /const MANAGE_GUARD = \{\s*moduleKey: "([a-z_]+)",\s*activityCode: "([a-z_]+)",\s*action: "([a-z_]+)"/.exec(
        page
      );

    expect(match?.slice(1)).toEqual([
      CHANNEL_ACCOUNTS_GUARDS.manageProviderApps.moduleKey,
      CHANNEL_ACCOUNTS_GUARDS.manageProviderApps.activityCode,
      CHANNEL_ACCOUNTS_GUARDS.manageProviderApps.action
    ]);
    expect(page).toContain("authorize: MANAGE_GUARD");

    for (const source of [listRoute, writeRoute]) {
      expect(source).toContain("CHANNEL_ACCOUNTS_GUARDS.manageProviderApps");
    }
  });

  test("the page and the routes ask the same tenant-wide, no-support rule", () => {
    for (const source of [page, listRoute, writeRoute]) {
      expect(source).toContain("providerAppRefusal(");
    }
  });
});

describe("no app secret is read, rendered or kept", () => {
  test("the metadata read selects no secret reference", () => {
    // Only the body of the list: the writers below it name the secret row.
    const start = directory.indexOf("export async function listProviderApps");
    const list = directory.slice(start, directory.indexOf("\n}\n", start));

    expect(list).toContain("a.app_id");
    expect(list).not.toContain("secret");
  });

  test("the page imports no secret store or credential read", () => {
    expect(page).not.toContain("application/secret-store");
    expect(page).not.toContain("provider-app-credential");
    expect(page).not.toContain("secretId");
  });

  test("the secret field is write-only and the script keeps it nowhere", () => {
    expect(page).toContain('type="password"');
    expect(page).toContain('autocomplete="new-password"');
    expect(page).not.toMatch(/id="channel-apps-secret"[^>]*\svalue=/);

    const script = page.slice(page.indexOf("<script>"));

    expect(script).not.toContain("localStorage");
    expect(script).not.toContain("sessionStorage");
    expect(script).not.toContain("document.cookie");
    expect(script).toContain('secret.value = ""');
    expect(script).toContain('"Idempotency-Key"');
    expect(script).toContain("/api/v1/auth/mfa/step-up");
  });

  test("the page does not claim a provider is switched on", () => {
    expect(page).toContain("Saving an app does not switch a provider on.");
  });
});
