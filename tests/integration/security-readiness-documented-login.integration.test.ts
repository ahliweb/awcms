/**
 * Issue #2421 against a real PostgreSQL: `security:readiness` gives the same
 * answer on the documented login (`awcms_app`) and on a superuser login, apart
 * from the checks that say what they could not run.
 *
 * Gated on `DATABASE_URL` (harness section Gating).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { resolve } from "node:path";

import {
  EPHEMERAL_DATABASE_NAME,
  adminUrlForDatabase,
  appRoleActivated,
  appRoleUrlForDatabase,
  getAdminSql,
  getAppRoleSql,
  integrationEnabled,
  setupIntegrationDatabase,
  teardownIntegrationDatabase,
  workerRoleActivated,
  workerRoleUrlForDatabase
} from "./harness";
import {
  readColumnGrants,
  readTableGrants
} from "../../scripts/lib/catalog-grants";
import { checkCrmLeadRekeyRole } from "../../scripts/lib/crm-lead-rekey-readiness";
import { pinWorkflowPurgeRoles } from "../../scripts/lib/workflow-retention-readiness";
import {
  CRM_LEAD_RETAINER_ROLE,
  checkCrmLeadFunnelBuilderPrivileges,
  checkCrmLeadRetainerPrivileges,
  checkCrmLeadWorkerGrants,
  checkInventoryReconcilerPrivileges,
  checkProfileAnonymizerPrivileges,
  checkRetentionProposerPrivileges
} from "../../scripts/security-readiness";

const suite = integrationEnabled ? describe : describe.skip;

const GRANT_CHECKS: readonly ((db: Bun.SQL) => Promise<string[]>)[] = [
  checkRetentionProposerPrivileges,
  checkCrmLeadRetainerPrivileges,
  checkCrmLeadWorkerGrants,
  checkProfileAnonymizerPrivileges,
  checkInventoryReconcilerPrivileges,
  checkCrmLeadFunnelBuilderPrivileges,
  checkCrmLeadRekeyRole,
  pinWorkflowPurgeRoles
];

/**
 * The only checks whose status may differ between the two logins. The first is
 * about the connecting role itself; the other two name the probes that the
 * documented login cannot run.
 */
const LOGIN_DEPENDENT_CHECKS = new Set([
  "App DB connection role does not bypass RLS",
  "Behavioural probes of the dedicated DB roles ran (not only the policy pins)",
  "No behavioural probe was skipped (every rolled-back probe ran, not only the pins)"
]);

/**
 * Runs the real command on `databaseUrl`, as a deployment with its own worker
 * login; check name to `PASS` or `FAIL`.
 */
async function runReadiness(databaseUrl: string): Promise<Map<string, string>> {
  const env: Record<string, string | undefined> = {
    ...process.env,
    DATABASE_URL: databaseUrl
  };
  env.WORKER_DATABASE_URL = workerRoleUrlForDatabase(EPHEMERAL_DATABASE_NAME);
  delete env.SETUP_DATABASE_URL;

  const child = Bun.spawn(["bun", "scripts/security-readiness.ts"], {
    cwd: resolve(import.meta.dir, "../.."),
    env,
    stdout: "pipe",
    stderr: "inherit"
  });
  const report = await new Response(child.stdout).text();
  await child.exited;

  return new Map(
    [...report.matchAll(/^\[(PASS|FAIL)\] \(\w+\) (.+)$/gm)].map(
      (match) => [match[2]!, match[1]!] as const
    )
  );
}

suite("security:readiness on the documented login (Issue #2421)", () => {
  beforeAll(async () => {
    await setupIntegrationDatabase();
  });

  afterAll(async () => {
    await teardownIntegrationDatabase();
  });

  test("each grant check is clean on a new database, on both logins", async () => {
    if (!appRoleActivated) return;

    for (const check of GRANT_CHECKS) {
      expect([check.name, await check(getAppRoleSql())]).toEqual([
        check.name,
        []
      ]);
      expect([check.name, await check(getAdminSql())]).toEqual([
        check.name,
        []
      ]);
    }
  });

  test("an extra table grant on another role is reported on the documented login", async () => {
    if (!appRoleActivated) return;

    const admin = getAdminSql();
    await admin.unsafe(
      `GRANT SELECT ON awcms_tenants TO ${CRM_LEAD_RETAINER_ROLE}`
    );

    try {
      const app = getAppRoleSql();

      expect(await readTableGrants(app, CRM_LEAD_RETAINER_ROLE)).toEqual([
        { table_name: "awcms_tenants", privilege_type: "SELECT" }
      ]);
      expect(await readColumnGrants(app, CRM_LEAD_RETAINER_ROLE)).toEqual(
        await readColumnGrants(admin, CRM_LEAD_RETAINER_ROLE)
      );

      const findings = await checkCrmLeadRetainerPrivileges(app);

      expect(findings.join("\n")).toContain("SELECT on awcms_tenants");
      expect(findings).toEqual(await checkCrmLeadRetainerPrivileges(admin));
    } finally {
      await admin.unsafe(
        `REVOKE SELECT ON awcms_tenants FROM ${CRM_LEAD_RETAINER_ROLE}`
      );
    }
  });

  test("the whole command reports the same status on both logins", async () => {
    if (!appRoleActivated || !workerRoleActivated) return;

    const app = await runReadiness(
      appRoleUrlForDatabase(EPHEMERAL_DATABASE_NAME)
    );
    const admin = await runReadiness(
      adminUrlForDatabase(EPHEMERAL_DATABASE_NAME)
    );

    expect(app.size).toBeGreaterThan(50);
    expect([...app.keys()]).toEqual([...admin.keys()]);

    const differences = [...app]
      .filter(
        ([name, status]) =>
          !LOGIN_DEPENDENT_CHECKS.has(name) && admin.get(name) !== status
      )
      .map(([name, status]) => `${name}: awcms_app=${status}`);

    expect(differences).toEqual([]);
  }, 180_000);
});
