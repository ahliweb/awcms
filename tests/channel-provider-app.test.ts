/**
 * Pure half of the tenant's provider app (Issue #2358, sql/1410): the closed
 * input shape, which providers have one, and the source rule that keeps the
 * read of the secret away from every web surface. The behaviour against a real
 * PostgreSQL is in `tests/integration/channel-provider-apps.integration.test.ts`.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { CHANNEL_SECRET_PURPOSES } from "../src/modules/channel-accounts/domain/channel-accounts-constants";
import {
  PROVIDER_APP_PROVIDERS,
  isProviderAppProvider,
  validateWriteProviderApp
} from "../src/modules/channel-accounts/domain/provider-app";
import { channelAccountsModule } from "../src/modules/channel-accounts/module";

const VALUE = "a1".repeat(16);
const migration = readFileSync(
  "sql/1410_awcms_channel_provider_apps.sql",
  "utf8"
);

function fieldsRefused(raw: unknown): string[] {
  const result = validateWriteProviderApp("instagram", raw);

  return result.valid ? [] : result.errors.map((error) => error.field).sort();
}

describe("the provider app input", () => {
  test("Instagram, Facebook and TikTok only; YouTube uses the deployment's app", () => {
    expect([...PROVIDER_APP_PROVIDERS].sort()).toEqual([
      "facebook",
      "instagram",
      "tiktok"
    ]);
    expect(isProviderAppProvider("youtube")).toBe(false);
  });

  test("a well-formed app is accepted", () => {
    expect(
      validateWriteProviderApp("instagram", { appId: "123", appSecret: VALUE })
    ).toEqual({ valid: true, value: { appId: "123", appSecret: VALUE } });
    expect(
      validateWriteProviderApp("tiktok", {
        appId: "awAbc123",
        appSecret: `${VALUE}-_.`
      }).valid
    ).toBe(true);
  });

  test("unknown keys, missing and malformed values are refused by field, never echoed", () => {
    expect(fieldsRefused(null)).toEqual(["body"]);
    expect(fieldsRefused([])).toEqual(["body"]);
    expect(fieldsRefused({})).toEqual(["appId", "appSecret"]);
    expect(
      fieldsRefused({ appId: "123", appSecret: VALUE, redirect: "x" })
    ).toEqual(["redirect"]);
    expect(fieldsRefused({ appId: "abc", appSecret: VALUE })).toEqual([
      "appId"
    ]);
    expect(fieldsRefused({ appId: 123, appSecret: VALUE })).toEqual(["appId"]);

    const spaced = validateWriteProviderApp("instagram", {
      appId: "123",
      appSecret: `${VALUE} x`
    });

    expect(spaced.valid).toBe(false);
    expect(JSON.stringify(spaced)).not.toContain(VALUE);
  });
});

describe("the provider app's secret", () => {
  test("has its own vault purpose, which the migration admits", () => {
    expect(CHANNEL_SECRET_PURPOSES).toContain("provider_app_secret");

    for (const purpose of CHANNEL_SECRET_PURPOSES) {
      expect(migration).toContain(`'${purpose}'`);
    }
  });

  test("the table forces RLS and the migration grants no login the ciphertext", () => {
    expect(migration).toContain(
      "ALTER TABLE awcms_channel_provider_apps FORCE ROW LEVEL SECURITY;"
    );
    expect(migration.match(/^GRANT [^;]+;/gm)).toEqual([
      "GRANT SELECT (tenant_id, provider, app_id, secret_id)\n  ON awcms_channel_provider_apps TO awcms_social_token;"
    ]);
  });

  test("writing needs an enrolled factor", () => {
    const permission = channelAccountsModule.permissions?.find(
      (entry) => entry.activityCode === "provider_apps"
    );

    expect(permission).toMatchObject({
      action: "configure",
      requiresMfaEnrolment: true
    });
    expect(migration).toContain(
      "('channel_accounts', 'provider_apps', 'configure',"
    );
  });

  test("no route, screen or library imports the read of the secret", () => {
    const importers = [...new Bun.Glob("src/**/*.{ts,astro}").scanSync(".")]
      .filter((path) => !path.endsWith("/provider-app-credential.ts"))
      .filter((path) =>
        /from\s+"[^"]*\/provider-app-credential"/.test(
          readFileSync(path, "utf8")
        )
      );

    expect(importers).toEqual([]);
  });
});
