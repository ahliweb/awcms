/**
 * Issue #1837 against a real PostgreSQL: the REAL probes, run on the REAL
 * application login (`awcms_app`, a non-superuser), record that they did not
 * run, and in strict mode (`APP_ENV=production`) that is a named critical
 * failure; the same probes on a superuser connection run, record nothing and
 * leave the check green.
 *
 * The pure counterpart (register, severities, report, the static gate against a
 * bare skip) is `tests/security-readiness-probe-skips.test.ts`.
 *
 * Gated on `DATABASE_URL` (harness section Gating).
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test
} from "bun:test";

import {
  appRoleActivated,
  getAdminSql,
  getAppRoleSql,
  integrationEnabled,
  setupIntegrationDatabase,
  teardownIntegrationDatabase
} from "./harness";
import {
  listSkippedProbes,
  resetSkippedProbes
} from "../../scripts/lib/readiness-probe-skips";
import { pinConsentLedgers } from "../../scripts/lib/crm-follow-up-consent-ledger-guards";
import { probeEmailTestRecipientsGrants } from "../../scripts/lib/email-test-recipients-readiness";
import { probeWorkerSecretVisibility } from "../../scripts/lib/worker-secret-probe";
import {
  checkBehaviouralProbesRan,
  probeTemporaryCredentialRetentionFloors,
  probeWorkerPurgeDeleteFloors
} from "../../scripts/security-readiness";

const suite = integrationEnabled ? describe : describe.skip;

suite("security:readiness skipped behavioural probes (Issue #1837)", () => {
  let adminIsSuperuser = false;

  beforeAll(async () => {
    await setupIntegrationDatabase();

    const rows = (await getAdminSql()`
      SELECT rolsuper FROM pg_roles WHERE rolname = current_user
    `) as { rolsuper: boolean }[];

    adminIsSuperuser = rows[0]?.rolsuper === true;
  });

  afterAll(async () => {
    await teardownIntegrationDatabase();
  });

  beforeEach(() => resetSkippedProbes());

  test("as awcms_app (not a superuser) each probe skips, is registered by name, and production blocks", async () => {
    if (!appRoleActivated) return;

    const app = getAppRoleSql();

    expect((await probeTemporaryCredentialRetentionFloors(app)).ran).toBe(
      false
    );
    expect((await probeWorkerPurgeDeleteFloors(app)).ran).toBe(false);
    expect((await probeEmailTestRecipientsGrants(app)).ran).toBe(false);
    expect(await probeWorkerSecretVisibility(app)).toBeNull();
    expect(await pinConsentLedgers(app)).toEqual([]);

    expect(listSkippedProbes()).toEqual([
      "probeConsentLedgerAnswers",
      "probeEmailTestRecipientsGrants",
      "probeTemporaryCredentialRetentionFloors",
      "probeWorkerPurgeDeleteFloors",
      "probeWorkerSecretVisibility"
    ]);

    const strict = checkBehaviouralProbesRan({ APP_ENV: "production" });

    expect(strict.status).toBe("fail");
    expect(strict.severity).toBe("critical");
    expect(strict.evidence).toContain(
      "probeTemporaryCredentialRetentionFloors"
    );
    expect(strict.evidence).toContain("probeWorkerSecretVisibility");

    const dev = checkBehaviouralProbesRan({ APP_ENV: "development" });

    expect(dev.status).toBe("fail");
    expect(dev.severity).toBe("warning");
    expect(dev.evidence).toContain("probeEmailTestRecipientsGrants");
  });

  test("on a superuser connection the same probes run, register nothing, and the check passes in production", async () => {
    if (!adminIsSuperuser) return;

    const admin = getAdminSql();
    const credential = await probeTemporaryCredentialRetentionFloors(admin);

    // The probe may report a finding when awcms_worker is not provisioned in
    // this cluster; what this test pins is only that a superuser is NOT a skip.
    expect(credential.ran).toBe(true);
    expect((await probeEmailTestRecipientsGrants(admin)).ran).toBe(true);
    expect(await pinConsentLedgers(admin)).toEqual([]);

    expect(listSkippedProbes()).toEqual([]);
    expect(checkBehaviouralProbesRan({ APP_ENV: "production" }).status).toBe(
      "pass"
    );
  });
});
