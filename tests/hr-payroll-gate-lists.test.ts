/**
 * The two lists that let `hr_payroll` arrive in slices without loosening a gate
 * (Issue #957): reads whose route is a later issue, and payroll tables the
 * worker may not count. Each list is limited to payroll, every entry names its
 * issue, and an entry that is no longer needed turns its gate red.
 */
import { describe, expect, test } from "bun:test";

import {
  checkNotCountedPayrollTables,
  compareDelegatedBaseline,
  findUnreadableDelegatedTables,
  KNOWN_UNREADABLE_DELEGATED_TABLES
} from "../scripts/data-lifecycle-worker-grants-check";
import { loadMigrations } from "../scripts/lib/migrations";
import { collectSensitiveReadSources } from "../scripts/sensitive-reads-check";
import { listModules } from "../src/modules";
import type { ModuleDescriptor } from "../src/modules/_shared/module-contract";
import { isPayrollTable } from "../src/modules/_shared/payroll-data-boundary";
import { evaluateSensitiveReadCoverage } from "../src/modules/_shared/sensitive-read-coverage";
import {
  PENDING_PAYROLL_READS,
  type PendingPayrollRead
} from "../src/modules/_shared/sensitive-reads";
import { summarizeArchivePurgeOutcome } from "../src/modules/data-lifecycle/application/archive-purge-job";
import { PAYROLL_NOT_COUNTED_DELEGATED_TABLES } from "../src/modules/data-lifecycle/domain/known-unreadable-delegated";

const migrationSql = loadMigrations()
  .map((migration) => migration.sql)
  .join("\n");
const REASON = "arrives with a later issue of the payroll plan";

function moduleWith(
  key: string,
  permissions: [string, string][]
): ModuleDescriptor {
  return {
    key,
    name: key,
    version: "1.0.0",
    status: "active",
    description: "fixture",
    dependencies: [],
    permissions: permissions.map(([activityCode, action]) => ({
      activityCode,
      action,
      description: "fixture"
    }))
  };
}

function evaluatePending(
  modules: ModuleDescriptor[],
  pendingReads: Record<string, PendingPayrollRead>
) {
  return evaluateSensitiveReadCoverage(modules, [], [], { pendingReads });
}

describe("PENDING_PAYROLL_READS", () => {
  test("the live list is payroll only, names an issue per entry and is needed in full", () => {
    const { files, sources } = collectSensitiveReadSources();
    const result = evaluateSensitiveReadCoverage(
      listModules(),
      sources,
      files,
      {
        pendingReads: PENDING_PAYROLL_READS
      }
    );

    expect(result.pendingProblems).toEqual([]);
    expect(result.deadEntries).toEqual([]);
    expect(result.valid).toBe(true);
    expect(Object.keys(PENDING_PAYROLL_READS).sort()).toEqual([
      "hr_payroll.payout_accounts.read",
      "hr_payroll.payout_accounts.reveal",
      "hr_payroll.payslips.read",
      "hr_payroll.rules.read",
      "hr_payroll.runs.read"
    ]);

    for (const [key, entry] of Object.entries(PENDING_PAYROLL_READS)) {
      expect(key).toMatch(/^hr_payroll\./);
      expect(entry.issue).toMatch(/^#\d+$/);
      expect(entry.reason.length).toBeGreaterThanOrEqual(20);
    }
  });

  test("without the list the live registry still fails: the default stays strict", () => {
    const { files, sources } = collectSensitiveReadSources();
    const result = evaluateSensitiveReadCoverage(listModules(), sources, files);

    expect(result.valid).toBe(false);
    expect(result.deadEntries.length).toBe(
      Object.keys(PENDING_PAYROLL_READS).length
    );
  });

  test("an entry silences its own key and no other", () => {
    const result = evaluatePending(
      [moduleWith("hr_payroll", [["compensation", "read"]])],
      { "hr_payroll.runs.read": { issue: "#957", reason: REASON } }
    );
    const dead = result.deadEntries.join("\n");

    expect(dead).not.toContain("hr_payroll.runs.read");
    expect(dead).toContain("hr_payroll.payslips.read");
    expect(result.valid).toBe(false);
  });

  test("an entry whose permission is now declared is stale", () => {
    const result = evaluatePending(
      [moduleWith("hr_payroll", [["runs", "read"]])],
      { "hr_payroll.runs.read": { issue: "#957", reason: REASON } }
    );

    expect(result.valid).toBe(false);
    expect(result.pendingProblems.join("\n")).toContain("now declared");
  });

  test("a stale entry alone turns the live gate red", () => {
    const { files, sources } = collectSensitiveReadSources();
    const result = evaluateSensitiveReadCoverage(
      listModules(),
      sources,
      files,
      {
        pendingReads: {
          ...PENDING_PAYROLL_READS,
          "hr_payroll.compensation.read": { issue: "#957", reason: REASON }
        }
      }
    );

    expect(result.deadEntries).toEqual([]);
    expect(result.pendingProblems).toHaveLength(1);
    expect(result.valid).toBe(false);
  });

  test("an entry without a policy, exemption or module is refused", () => {
    const entry = { issue: "#957", reason: REASON };

    expect(
      evaluatePending([moduleWith("hr_payroll", [])], {
        "hr_payroll.bonuses.read": entry
      }).pendingProblems.join("\n")
    ).toContain("no policy and no exemption");
    expect(
      evaluatePending([], {
        "hr_payroll.runs.read": entry
      }).pendingProblems.join("\n")
    ).toContain("is not registered");
  });

  test("an entry of another module, without an issue or without a reason is refused", () => {
    const modules = [
      moduleWith("hr_payroll", []),
      moduleWith("hr_commission", [])
    ];

    expect(
      evaluatePending(modules, {
        "hr_commission.accruals.read": { issue: "#957", reason: REASON }
      }).pendingProblems.join("\n")
    ).toContain("only hr_payroll");
    expect(
      evaluatePending(modules, {
        "hr_payroll.runs.read": { issue: "later", reason: REASON }
      }).pendingProblems.join("\n")
    ).toContain("issue");
    expect(
      evaluatePending(modules, {
        "hr_payroll.runs.read": { issue: "#957", reason: "soon" }
      }).pendingProblems.join("\n")
    ).toContain("reason");
  });
});

function delegated(
  tableName: string,
  executionMode = "delegated"
): ReturnType<typeof listModules> {
  return [
    {
      key: "hr_payroll",
      dataLifecycle: [{ tableName, executionMode, scope: "tenant" }]
    }
  ] as unknown as ReturnType<typeof listModules>;
}

describe("PAYROLL_NOT_COUNTED_DELEGATED_TABLES", () => {
  const ENTRY = { issue: "#957", reason: REASON };

  test("the live list is payroll only, names an issue per entry and is needed in full", () => {
    const live = findUnreadableDelegatedTables(listModules(), migrationSql);

    expect(
      checkNotCountedPayrollTables(live, PAYROLL_NOT_COUNTED_DELEGATED_TABLES)
    ).toEqual([]);
    expect(live).toEqual(
      Object.keys(PAYROLL_NOT_COUNTED_DELEGATED_TABLES).sort()
    );

    for (const [table, entry] of Object.entries(
      PAYROLL_NOT_COUNTED_DELEGATED_TABLES
    )) {
      expect(isPayrollTable(table)).toBe(true);
      expect(entry.issue).toMatch(/^#\d+$/);
      expect(entry.reason.length).toBeGreaterThanOrEqual(20);
    }
  });

  test("the list for every other table stays empty", () => {
    expect(KNOWN_UNREADABLE_DELEGATED_TABLES).toEqual([]);
  });

  test("a table outside payroll is refused, listed or not", () => {
    const live = findUnreadableDelegatedTables(
      delegated("awcms_fixture_orders"),
      ""
    );

    expect(
      checkNotCountedPayrollTables(live, { awcms_fixture_orders: ENTRY }).join(
        "\n"
      )
    ).toContain("not a payroll table");
    expect(compareDelegatedBaseline(live, []).added).toEqual([
      "awcms_fixture_orders"
    ]);
  });

  test("an entry the worker can read, or that is not delegated, is stale", () => {
    const table = "awcms_hr_payroll_fixture";
    const readable = findUnreadableDelegatedTables(
      delegated(table),
      `GRANT SELECT ON ${table} TO awcms_worker;`
    );
    const generic = findUnreadableDelegatedTables(
      delegated(table, "generic"),
      ""
    );

    for (const live of [readable, generic]) {
      expect(
        checkNotCountedPayrollTables(live, { [table]: ENTRY }).join("\n")
      ).toContain("no longer needed");
    }
  });

  test("an entry without an issue or a reason is refused", () => {
    const table = "awcms_hr_payroll_fixture";
    const live = [table];

    expect(
      checkNotCountedPayrollTables(live, {
        [table]: { issue: "later", reason: REASON }
      }).join("\n")
    ).toContain("issue");
    expect(
      checkNotCountedPayrollTables(live, {
        [table]: { issue: "#957", reason: "soon" }
      }).join("\n")
    ).toContain("reason");
  });

  test("the job says how many payroll tables it did not count, and stays a success", () => {
    const outcome = summarizeArchivePurgeOutcome({
      tenantsChecked: 1,
      descriptorsGeneric: 0,
      descriptorsDelegated: 1,
      totalArchived: 0,
      totalPurged: 0,
      totalDryRunEligible: 0,
      tenantsHitPassLimit: [],
      descriptorFailures: [],
      knownUnreadableDelegated: [],
      notCountedPayrollDelegated: {
        "hr_payroll.compensation": 250,
        "hr_payroll.periods": 250
      }
    });

    expect(outcome.status).toBe("success");
    // One line whatever the number of tenants, and no tenant id in it.
    expect(outcome.detail).toBe(
      "2 payroll table(s) not counted, by design (descriptor: tenants): hr_payroll.compensation: 250, hr_payroll.periods: 250"
    );
  });

  test("a failure still makes the job partial", () => {
    expect(
      summarizeArchivePurgeOutcome({
        tenantsChecked: 1,
        descriptorsGeneric: 0,
        descriptorsDelegated: 1,
        totalArchived: 0,
        totalPurged: 0,
        totalDryRunEligible: 0,
        tenantsHitPassLimit: [],
        descriptorFailures: ["t1:other.table"],
        knownUnreadableDelegated: [],
        notCountedPayrollDelegated: { "hr_payroll.compensation": 1 }
      }).status
    ).toBe("partial");
  });
});
