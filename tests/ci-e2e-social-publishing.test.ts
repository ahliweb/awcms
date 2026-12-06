/**
 * The `e2e-smoke` job really exercises the social-publishing detail screen
 * (Issue #1634).
 *
 * `/admin/social-publishing/[id]` is a dynamic route: the render sweep derives
 * its id from the listing and FAILS (never skips) when there is no link. That is
 * only satisfiable if the job switches the screens on and seeds one publication.
 * Pure: reads the workflow and the sweep as text.
 */
import { readFileSync } from "node:fs";

import { describe, expect, test } from "bun:test";

const workflow = readFileSync(".github/workflows/ci.yml", "utf8");
const e2eStep = workflow.slice(
  workflow.indexOf("Start server, seed a tenant via the setup wizard")
);

describe("the e2e-smoke job seeds a social publication", () => {
  test("it switches the module on (and the registry it needs)", () => {
    expect(e2eStep).toContain('SOCIAL_PUBLISHING_ENABLED: "true"');
    expect(e2eStep).toContain('CHANNEL_ACCOUNTS_ENABLED: "true"');
    // No connector is switched on: only the screens need the switch.
    expect(e2eStep).not.toContain("SOCIAL_PUBLISHING_FACEBOOK_ENABLED");
  });

  test("it seeds one inert publication after the tenant exists, before the specs", () => {
    const insert = e2eStep.indexOf("INSERT INTO awcms_social_publications");

    expect(insert).toBeGreaterThan(-1);
    expect(insert).toBeGreaterThan(
      e2eStep.indexOf('export E2E_TENANT_ID="$tenant_id"')
    );
    expect(insert).toBeLessThan(e2eStep.indexOf("bun run test:e2e"));
  });

  test("the sweep has no exception for the route: it must derive a real id", () => {
    const sweep = readFileSync("tests/e2e/admin-screens-render.e2e.ts", "utf8");

    expect(sweep).not.toContain("social-publishing");
  });
});
