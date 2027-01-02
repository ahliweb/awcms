/**
 * What `hr_payroll` may and may not declare (Issue #957).
 *
 * The switch that keeps payroll off (Issue #1449) sits in the authorization
 * chokepoint. A job or an event consumer runs without passing it, and a tenant
 * without a row in `awcms_tenant_modules` counts as enabled. So the module has no
 * consumer, and its one job, the purge of retired payout accounts (Issue #959),
 * asks the switch itself (`payroll-dpia-addendum-gate.test.ts`).
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { REPO_ROOT, listFilesRecursive } from "../scripts/lib/repo-files";
import { isPayrollAddendumGatedModule } from "../src/modules/_shared/payroll-dpia-addendum-gate";
import { listDomainEventConsumers } from "../src/modules/domain-event-runtime/infrastructure/consumer-registry";
import {
  COMPENSATION_RECEIPT_KEYS,
  projectStoredCompensationBody,
  toCompensationReceipt
} from "../src/modules/hr-payroll/application/hr-payroll-compensation-receipt";
import {
  RUN_RECEIPT_KEYS,
  projectStoredRunBody,
  toRunReceipt
} from "../src/modules/hr-payroll/application/hr-payroll-run-receipt";
import { HR_PAYROLL_GUARDS } from "../src/modules/hr-payroll/domain/hr-payroll-permissions";
import { hrPayrollModule } from "../src/modules/hr-payroll/module";
import { isDelegatedPayrollForbidden } from "../src/modules/identity-access/domain/delegated-access";
import { listModules } from "../src/modules";

const permissions = (hrPayrollModule.permissions ?? []).map(
  (permission) => `hr_payroll.${permission.activityCode}.${permission.action}`
);

describe("nothing of hr_payroll runs outside the authorization chokepoint", () => {
  test("the module is registered, experimental and gated by the DPIA addendum", () => {
    const registered = listModules().find(
      (entry) => entry.key === "hr_payroll"
    );

    expect(registered?.status).toBe("experimental");
    expect(registered?.handlesPayrollData).toBe(true);
    expect(isPayrollAddendumGatedModule("hr_payroll")).toBe(true);
  });

  test("it declares one purge job, no event, no projection and no harness hook, and consumes one capability", () => {
    expect((hrPayrollModule.jobs ?? []).map((job) => job.command)).toEqual([
      "bun run hr-payroll:payout-accounts:purge"
    ]);
    expect(hrPayrollModule.events).toBeUndefined();
    expect(hrPayrollModule.capabilities).toEqual({
      consumes: [
        { capability: "processing_restriction", providedBy: "data_lifecycle" }
      ]
    });
    expect(hrPayrollModule.reportingProjections ?? []).toEqual([]);
    expect(hrPayrollModule.navigation ?? []).toEqual([]);
  });

  test("no event consumer belongs to it or imports it", () => {
    const consumers = listDomainEventConsumers().filter((consumer) =>
      /payroll/i.test(consumer.name)
    );

    expect(consumers.map((consumer) => consumer.name)).toEqual([]);
  });

  test("only its own routes, its purge job and the module registry import it", () => {
    const importers = ["src", "scripts"]
      .flatMap((root) =>
        listFilesRecursive(root, {
          extensions: [".ts", ".tsx", ".mjs", ".js", ".astro"],
          relativeTo: REPO_ROOT
        })
      )
      .filter((file) => !file.startsWith("src/modules/hr-payroll/"))
      .filter((file) =>
        /\b(?:from|import|require)\s*\(?\s*["'][^"'\n]*\/hr-payroll\//.test(
          readFileSync(`${REPO_ROOT}/${file}`, "utf8")
        )
      )
      .filter((file) => !file.startsWith("src/pages/api/v1/hr-payroll/"));

    expect(importers.sort()).toEqual([
      "scripts/hr-payroll-payout-accounts-purge.ts",
      "src/modules/index.ts"
    ]);
  });

  test("one package script runs it, the purge job that asks the gate", () => {
    const scripts = JSON.parse(
      readFileSync(`${REPO_ROOT}/package.json`, "utf8")
    ).scripts as Record<string, string>;

    expect(
      Object.entries(scripts).filter(([name, command]) =>
        /hr[-_]payroll/.test(`${name} ${command}`)
      )
    ).toEqual([
      [
        "hr-payroll:payout-accounts:purge",
        "bun scripts/hr-payroll-payout-accounts-purge.ts"
      ]
    ]);
    expect(
      readFileSync(
        `${REPO_ROOT}/scripts/hr-payroll-payout-accounts-purge.ts`,
        "utf8"
      )
    ).toContain('evaluatePayrollAddendumRequirement("hr_payroll"');
  });
});

describe("permissions", () => {
  test("every declared permission has a guard and every guard is declared", () => {
    const guards = Object.values(HR_PAYROLL_GUARDS)
      .flatMap((activity) => Object.values(activity))
      .map(
        (guard) => `${guard.moduleKey}.${guard.activityCode}.${guard.action}`
      );

    expect(guards.sort()).toEqual([...permissions].sort());
  });

  test("the seed migrations carry the same keys and texts", () => {
    const sql = [
      "1150_awcms_hr_payroll_permissions.sql",
      "1152_awcms_hr_payroll_run_permissions.sql",
      "1380_awcms_hr_pay_rule_permissions.sql",
      "1390_awcms_hr_payout_account_permissions.sql",
      "1400_awcms_hr_payroll_run_lifecycle.sql",
      "1460_awcms_hr_payroll_reversal_calculation.sql",
      "1511_awcms_hr_pay_rule_retire_permission.sql",
      "2001_awcms_hr_payroll_payslip_permissions.sql"
    ]
      .map((file) => readFileSync(`${REPO_ROOT}/sql/${file}`, "utf8"))
      .join("\n");

    // `sql/1531` rewrote one text; the seed of `sql/1460` is immutable.
    const renamed = readFileSync(
      `${REPO_ROOT}/sql/1531_awcms_hr_payroll_calculate_permission_text.sql`,
      "utf8"
    );

    for (const permission of hrPayrollModule.permissions ?? []) {
      if (
        permission.activityCode === "runs" &&
        permission.action === "calculate"
      ) {
        expect(renamed).toContain(`'${permission.description}'`);
        continue;
      }

      expect(sql).toContain(
        `('hr_payroll', '${permission.activityCode}', '${permission.action}',\n   '${permission.description}')`
      );
    }

    expect(sql.match(/\('hr_payroll'/g)).toHaveLength(permissions.length);
  });

  test("the powers over pay and over the mode need an enrolled factor", () => {
    expect(
      (hrPayrollModule.permissions ?? [])
        .filter((permission) => permission.requiresMfaEnrolment)
        .map((permission) => `${permission.activityCode}.${permission.action}`)
    ).toEqual([
      "compensation.approve",
      "payout_accounts.approve",
      "payout_accounts.reveal",
      "runs.approve",
      "runs.finalise",
      "runs.pay",
      "runs.reverse",
      "payslips.export",
      "deduction_types.publish",
      "rules.publish",
      "rules.retire",
      "sod_policy.configure"
    ]);
  });

  test("every step of a run that needs an enrolled factor asks for a recent step-up, before a replay too", () => {
    const steps = {
      approve: "runs.approve",
      finalize: "runs.finalise",
      pay: "runs.pay",
      reversal: "runs.reverse"
    };
    const flagged = (hrPayrollModule.permissions ?? []).filter(
      (permission) =>
        permission.activityCode === "runs" && permission.requiresMfaEnrolment
    );

    expect(Object.values(steps).sort()).toEqual(
      flagged.map((permission) => `runs.${permission.action}`).sort()
    );

    for (const [route, guard] of Object.entries(steps)) {
      const source = readFileSync(
        `${REPO_ROOT}/src/pages/api/v1/hr-payroll/runs/[id]/${route}.ts`,
        "utf8"
      ).replace(/\s+/g, " ");
      const stepUp = source.indexOf(
        "const stepUp = await requireStepUp(tx, tenantId, tokenHash, now); if (!stepUp.ok) return stepUp.denied;"
      );

      expect(source, route).toContain(`authorize: HR_PAYROLL_GUARDS.${guard},`);
      expect(stepUp, route).toBeGreaterThan(0);
      expect(stepUp, route).toBeLessThan(
        source.indexOf("return runIdempotent(")
      );
    }
  });

  // Conditional, unlike the steps above: the permission is not flagged (ADR-0141 section 6).
  test("locking a period asks a person with a factor for a recent step-up, before a replay too", () => {
    const source = readFileSync(
      `${REPO_ROOT}/src/pages/api/v1/hr-payroll/periods/[id]/lock.ts`,
      "utf8"
    ).replace(/\s+/g, " ");
    const stepUp = source.indexOf(
      "if (mfa.enabled) { const stepUp = await requireStepUp(tx, tenantId, tokenHash, now); if (!stepUp.ok) return stepUp.denied; }"
    );

    expect(source).toContain("authorize: HR_PAYROLL_GUARDS.periods.lock,");
    expect(stepUp).toBeGreaterThan(0);
    expect(stepUp).toBeLessThan(source.indexOf("return runIdempotent("));
  });

  test("every route of the module refuses a machine credential, reads included", () => {
    const root = "src/pages/api/v1/hr-payroll";
    const routes = listFilesRecursive(root, {
      extensions: [".ts"],
      relativeTo: `${REPO_ROOT}/${root}`
    }).map((file) => {
      const source = readFileSync(`${REPO_ROOT}/${root}/${file}`, "utf8");

      return {
        file,
        handlers: source.match(/^export const [A-Z]+\b/gm)?.length ?? 0,
        guarded: source.match(/= defineTenantRoute\b/g)?.length ?? 0,
        refusing: source.match(/^ {2}machineWrite: "refuse",$/gm)?.length ?? 0
      };
    });

    expect(routes.length).toBeGreaterThan(0);

    for (const route of routes) {
      expect(route.handlers).toBeGreaterThan(0);
      expect(route).toEqual({
        ...route,
        guarded: route.handlers,
        refusing: route.handlers
      });
    }
  });

  // Issue #961: the routes an employee uses for their own payslips. Their own pay is
  // theirs in every office, so the confinement is on the branch that reads another
  // person's; the next test holds them to that. The methods are exact: a handler
  // added to one of these files would skip the "refuses first" test below.
  const OWN_PAYSLIP_ROUTES: Record<string, readonly string[]> = {
    "payslips/[id]/acknowledge.ts": ["POST"],
    "payslips/[id].ts": ["GET"],
    "payslips/index.ts": ["GET"]
  };

  test("an employee's payslip routes export exactly the handlers reviewed", () => {
    for (const [file, methods] of Object.entries(OWN_PAYSLIP_ROUTES)) {
      const source = readFileSync(
        `${REPO_ROOT}/src/pages/api/v1/hr-payroll/${file}`,
        "utf8"
      );
      // Every form an export takes, not only `export const GET`.
      const exported = [
        ...source.matchAll(
          /^export\s+(?:(?:async\s+)?function|const|let|var|default|\{)\s*\*?\s*(\w*)/gm
        )
      ].map((match) => match[1]);

      expect(exported, file).toEqual([...methods]);
    }
  });

  test("an employee's payslip route asks only for the caller's own, or refuses a confined caller first", () => {
    const route = (file: string) =>
      readFileSync(
        `${REPO_ROOT}/src/pages/api/v1/hr-payroll/${file}`,
        "utf8"
      ).replace(/\s+/g, " ");
    const confinement =
      "const refused = await refuseScopeConfinedCaller( tx, { tenantId, tenantUserId: auth.context.tenantUserId, tokenHash, now }, HR_PAYROLL_GUARDS.payslips.read ); if (refused) return refused;";
    const before = (source: string, first: string, then: string) => {
      expect(source.indexOf(first), first).toBeGreaterThan(0);
      expect(source.indexOf(first), then).toBeLessThan(source.indexOf(then));
    };

    // Acknowledging reads and writes nothing but the caller's own.
    const acknowledge = route("payslips/[id]/acknowledge.ts");

    expect(acknowledge).toMatch(
      /await acknowledgeOwnPayslip\( ?tx, tenantId, \{ actorTenantUserId: auth\.context\.tenantUserId,/
    );
    expect(acknowledge).not.toMatch(
      /\b(getPayslip|listPayslipsOfRun|exportRunPayslips|addPayslipNote)\b/
    );

    const list = route("payslips/index.ts");

    expect(list).toMatch(
      /await listOwnPayslips\( ?tx, tenantId, auth\.context\.tenantUserId,/
    );
    expect(list).toContain("context.prepared.mine ? ownPayslipGrant(context)");
    before(list, confinement, "await listPayslipsOfRun(");

    const one = route("payslips/[id].ts");
    const byRole =
      "const byRole = await authorizeInTransaction( tx, tenantId, tokenHash, now, HR_PAYROLL_GUARDS.payslips.read ); if (!byRole.allowed) return payslipNotFound();";

    expect(one).toMatch(
      /await getOwnPayslip\( ?tx, tenantId, auth\.context\.tenantUserId,/
    );
    // Ownership opens the guard; another person's payslip asks the roles again.
    before(one, byRole, confinement);
    before(one, confinement, "await getPayslip(");
  });

  test("every other handler refuses a caller confined to an office first", () => {
    const root = "src/pages/api/v1/hr-payroll";
    let handlers = 0;

    for (const file of listFilesRecursive(root, {
      extensions: [".ts"],
      relativeTo: `${REPO_ROOT}/${root}`
    })) {
      if (file in OWN_PAYSLIP_ROUTES) continue;

      const source = readFileSync(`${REPO_ROOT}/${root}/${file}`, "utf8");

      for (const part of source.split(/^export const (?=[A-Z]+\b)/m).slice(1)) {
        handlers += 1;
        const guard = /^ {2}authorize: (HR_PAYROLL_GUARDS\.\w+\.\w+),$/m.exec(
          part
        );
        const body = part.slice(part.indexOf("  handler: "));

        expect(guard, file).not.toBeNull();
        // The first statement of the handler, for the permission of the route, and
        // its answer is returned.
        expect(
          body.replace(/\s+/g, " "),
          `${file} ${part.split(" ")[0]}`
        ).toMatch(
          new RegExp(
            String.raw`^ ?handler: async \(\{[^}]*\}\) => \{ const refused = await refuseScopeConfinedCaller\( tx, \{ tenantId, tenantUserId: auth\.context\.tenantUserId, tokenHash, now \}, ${guard![1]!.replaceAll(".", String.raw`\.`)} \); if \(refused\) return refused; `
          )
        );
      }
    }

    expect(handlers).toBeGreaterThanOrEqual(36);
  });

  test("every guard of the module refuses a support session", () => {
    for (const guard of Object.values(HR_PAYROLL_GUARDS).flatMap((activity) =>
      Object.values(activity)
    )) {
      expect(
        isDelegatedPayrollForbidden({
          principalKind: "delegated",
          moduleKey: guard.moduleKey
        })
      ).toBe(true);
    }
  });

  test("the segregation rules are the table of hr-payroll.md section 7.5, without an exception", () => {
    const pairs = (hrPayrollModule.sodRules ?? []).map((rule) => {
      expect(rule.exceptionPolicy).toEqual({ allowed: false });
      expect(rule.scopeApplicability).toBe("global_within_tenant");

      return `${rule.severity} ${[...rule.conflictingPermissionKeys]
        .map((key) => key.replace("hr_payroll.", ""))
        .sort()
        .join(" x ")}`;
    });

    expect(pairs.sort()).toEqual(
      [
        "critical runs.approve x runs.calculate",
        "critical runs.approve x runs.pay",
        "critical compensation.create x runs.approve",
        "critical compensation.approve x runs.approve",
        "critical runs.calculate x sod_policy.configure",
        "critical runs.approve x sod_policy.configure",
        "critical runs.finalise x sod_policy.configure",
        "critical runs.pay x sod_policy.configure",
        "high rules.publish x runs.approve",
        "high rules.retire x runs.approve",
        "high runs.pay x runs.reverse"
      ].sort()
    );
  });
});

describe("the run receipt", () => {
  const full = {
    id: "r1",
    periodId: "p1",
    runNo: 1,
    kind: "regular",
    currencyCode: "XTS",
    status: "approved",
    sodMode: "strict",
    calculationRevision: 2,
    reversesRunId: null,
    createdAt: "2099-01-01T00:00:00.000Z",
    approvedAt: "2099-01-02T00:00:00.000Z",
    finalizedAt: null,
    paidAt: null,
    cancelledAt: null,
    lineCount: 1,
    totals: { net: "98765.4321" },
    approvedBy: "u1",
    cancelReasonCode: "wrong_input"
  };

  test("names no figure and no person, also from a stored body", () => {
    const receipt = toRunReceipt(full, ["OTHER_RUN_IN_PERIOD"]);

    expect(Object.keys(receipt).sort()).toEqual(
      ["masked", "warnings", ...RUN_RECEIPT_KEYS].sort()
    );
    expect(receipt.warnings).toEqual(["OTHER_RUN_IN_PERIOD"]);
    expect(JSON.stringify(receipt)).not.toContain("98765");
    expect(
      projectStoredRunBody({
        success: true,
        data: { ...full, warnings: ["OTHER_RUN_IN_PERIOD", "98765.4321"] },
        meta: { net: "98765.4321" }
      })
    ).toEqual({ success: true, data: receipt, meta: {} });
  });

  test("a stored body of another shape gives an empty receipt", () => {
    for (const body of [null, "text", {}, { data: null }, { data: 5 }]) {
      expect(projectStoredRunBody(body)).toEqual({
        success: true,
        data: { masked: true, warnings: [] },
        meta: {}
      });
    }
  });
});

describe("the compensation receipt", () => {
  const full = {
    id: "v1",
    version: 1,
    employmentId: "e1",
    effectiveFrom: "2099-01-01",
    payBasis: "monthly",
    baseAmount: "98765.4321",
    currencyCode: "XTS",
    reasonCode: "annual_review",
    status: "approved",
    proposedAt: "2098-01-01T00:00:00.000Z",
    proposedBy: "u1",
    approvedAt: "2098-01-02T00:00:00.000Z",
    approvedBy: "u2",
    rejectedAt: null,
    rejectedBy: null,
    laterColumn: "x"
  };

  test("carries the allow-list and the mark, nothing else", () => {
    expect(Object.keys(toCompensationReceipt(full)).sort()).toEqual(
      [...COMPENSATION_RECEIPT_KEYS, "masked"].sort()
    );
  });

  test("a stored body is projected the same way, also when it is not a body", () => {
    expect(
      projectStoredCompensationBody({ success: true, data: full, extra: 1 })
    ).toEqual({ success: true, data: toCompensationReceipt(full), meta: {} });

    for (const broken of [null, "text", {}, { data: 5 }]) {
      expect(projectStoredCompensationBody(broken)).toEqual({
        success: true,
        data: { masked: true },
        meta: {}
      });
    }
  });
});

describe("retention", () => {
  const descriptor = (key: string) =>
    (hrPayrollModule.dataLifecycle ?? []).find((entry) => entry.key === key)!;

  test("a period has no ceiling of its own: it lives as long as its runs", () => {
    for (const key of [
      "hr_payroll.compensation",
      "hr_payroll.payout_accounts",
      "hr_payroll.periods",
      "hr_payroll.deduction_types"
    ]) {
      expect(descriptor(key).retentionMaxDays).toBe(36500);
    }
  });

  test("no payroll table is purged by the generic job", () => {
    const entries = hrPayrollModule.dataLifecycle ?? [];

    expect(entries.map((entry) => entry.tableName).sort()).toEqual([
      "awcms_hr_compensation",
      "awcms_hr_payout_accounts",
      "awcms_hr_payroll_deduction_types",
      "awcms_hr_payroll_periods",
      "awcms_hr_payroll_recovery_approvals",
      "awcms_hr_payroll_rule_run_decisions",
      "awcms_hr_payroll_run_calculations",
      "awcms_hr_payroll_run_events",
      "awcms_hr_payroll_run_findings",
      "awcms_hr_payroll_run_lines",
      "awcms_hr_payroll_runs",
      "awcms_hr_payroll_settings",
      "awcms_hr_payslip_notes",
      "awcms_hr_payslips"
    ]);
    expect(new Set(entries.map((entry) => entry.executionMode))).toEqual(
      new Set(["delegated"])
    );
  });

  test("a pay rule table is bounded by a limit of the database, and says what is not decided", () => {
    const entries = hrPayrollModule.exemptions?.boundedByDesign ?? [];
    const sql = readFileSync(
      `${REPO_ROOT}/sql/1381_awcms_hr_payroll_rule_publication.sql`,
      "utf8"
    );

    expect(entries.map((entry) => entry.table)).toEqual([
      "awcms_hr_pay_rule_sets",
      "awcms_hr_pay_rule_versions",
      "awcms_hr_pay_rule_set_retirements",
      "awcms_hr_pay_calculation_settings",
      "awcms_hr_payroll_rule_publications"
    ]);
    expect(entries[0]!.reason).toContain("at most 200 per tenant");
    expect(sql).toContain("s.tenant_id = NEW.tenant_id) >= 200 THEN");
    expect(entries[1]!.reason).toContain("at most 500 per set");
    expect(sql).toContain("NEW.version > 500 THEN");
    expect(entries[2]!.reason).toContain("at most 5 per set in 24 hours");
    expect(
      readFileSync(
        `${REPO_ROOT}/sql/1510_awcms_hr_pay_calculation_declarations.sql`,
        "utf8"
      )
    ).toContain("NEW.tenant_id, v_actor, r.requested_by)) >= 5 THEN");
    expect(entries[3]!.reason).toContain("One live row per tenant");
    expect(entries[4]!.reason).toContain("At most one row per version");
    expect(sql).toContain("UNIQUE (tenant_id, rule_version_id)");

    for (const entry of entries) {
      expect(entry.reason).toContain("NOT DECIDED");
    }
  });

  test("the period of a retired payout account is named as decided and not built", () => {
    const { rationale } = descriptor("hr_payroll.payout_accounts").deletion;

    expect(rationale).toContain("NOT BUILT");
    expect(rationale).toContain("180 days");
  });

  test("the live configuration says that age never purges it", () => {
    expect(descriptor("hr_payroll.settings").deletion.rationale).toContain(
      "No purge by age"
    );
  });
});
