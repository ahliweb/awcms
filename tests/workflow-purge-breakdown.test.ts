import { describe, expect, test } from "bun:test";

import {
  EMPTY_WORKFLOW_PURGE_BREAKDOWN,
  addWorkflowPurgeBreakdowns,
  formatWorkflowPurgeBreakdownLine,
  formatWorkflowPurgeBreakdownReport,
  parseWorkflowPurgeBreakdownCapped,
  parseWorkflowPurgeBreakdownRow,
  workflowPurgeBreakdownItemCounts
} from "../src/modules/workflow-approval/application/workflow-purge-breakdown";

const row = {
  instances_finished_past_period: "10",
  instances_held_by_floor: "1",
  instances_held_by_referrer: "2",
  instances_held_by_other_referrer: "0",
  referrer_hr_attendance_correction: "1",
  referrer_procurement_document: "1",
  referrer_omes_operation_request: "0",
  referrer_omes_ai_egress_approval: "0",
  instances_held_by_legal_hold: "3",
  instances_not_tombstonable: "0",
  instances_eligible: "4",
  delegations_ended_past_period: "5",
  delegations_cited_by_decision: "2",
  delegations_held_by_legal_hold: "1",
  delegations_eligible: "2"
};

describe("workflow purge breakdown report", () => {
  test("a bigint row (text) parses to numbers; a missing or hostile value becomes 0", () => {
    const parsed = parseWorkflowPurgeBreakdownRow(row);

    expect(parsed.instancesEligible).toBe(4);
    expect(parsed.delegationsCitedByDecision).toBe(2);
    expect(parseWorkflowPurgeBreakdownRow(undefined)).toEqual(
      EMPTY_WORKFLOW_PURGE_BREAKDOWN
    );
    expect(
      parseWorkflowPurgeBreakdownRow({ instances_eligible: "-3" })
        .instancesEligible
    ).toBe(0);
    expect(
      parseWorkflowPurgeBreakdownRow({ instances_eligible: "abc" })
        .instancesEligible
    ).toBe(0);
  });

  test("the line names every bucket and the referrer kinds", () => {
    const line = formatWorkflowPurgeBreakdownLine(
      "TOTAL",
      parseWorkflowPurgeBreakdownRow(row)
    );

    expect(line).toBe(
      "workflow:purge BREAKDOWN TOTAL — instances finishedPastPeriod=10 heldByFloor=1 " +
        "heldByReferrer=2 (otherReferrer=0) known referrers (hrAttendanceCorrection=1 procurementDocument=1 " +
        "omesOperationRequest=0 omesAiEgressApproval=0) heldByLegalHold=3 " +
        "notTombstonable=0 eligible=4; delegations endedPastPeriod=5 citedByDecision=2 " +
        "heldByLegalHold=1 eligible=2"
    );
  });

  test("a capped scan is labelled a lower bound and a failed tenant is reported unavailable", () => {
    const a = parseWorkflowPurgeBreakdownRow(row);

    expect(parseWorkflowPurgeBreakdownCapped({ scan_capped: true })).toBe(true);
    expect(parseWorkflowPurgeBreakdownCapped({ scan_capped: false })).toBe(
      false
    );
    expect(parseWorkflowPurgeBreakdownCapped(undefined)).toBe(false);
    expect(formatWorkflowPurgeBreakdownLine("TOTAL", a, true)).toContain(
      "TOTAL (LOWER BOUND: scan bound reached) —"
    );

    const lines = formatWorkflowPurgeBreakdownReport({
      tenantsChecked: 1,
      perTenant: [{ tenantId: "t-1", breakdown: a, capped: true }],
      cappedTenants: ["t-1"],
      totals: a,
      failed: [{ tenantId: "t-2", errorClass: "PostgresError" }],
      aborted: false
    });

    expect(lines[0]).toContain("LOWER BOUND");
    expect(lines[1]).toContain("LOWER BOUND");
    expect(lines[2]).toBe(
      "workflow:purge BREAKDOWN unavailable for tenant=t-2 (PostgresError); the dry run above is unaffected"
    );
  });

  test("the four known referrer kinds are exactly the tables awcms_workflow_instance_referenced reads (drift guard)", async () => {
    const sqlDir = new URL("../sql/", import.meta.url).pathname;
    const files = (
      await Array.fromAsync(new Bun.Glob("*.sql").scan(sqlDir))
    ).sort((x, y) => parseInt(x) - parseInt(y));
    let latest = "";

    for (const file of files) {
      const text = await Bun.file(sqlDir + file).text();
      const at = text.indexOf(
        "CREATE OR REPLACE FUNCTION awcms_workflow_instance_referenced("
      );

      if (at >= 0) {
        const end = text.indexOf(
          "$function$;",
          text.indexOf("AS $function$", at)
        );

        latest = text.slice(at, end);
      }
    }

    const read = [...latest.matchAll(/FROM public\.(\w+)/g)]
      .map((m) => m[1])
      .sort();
    const breakdown = await Bun.file(
      sqlDir + "1480_awcms_workflow_history_retention_1825_days.sql"
    ).text();
    const known = [
      "awcms_hr_attendance_corrections",
      "awcms_procurement_documents",
      "awcms_omes_operation_requests",
      "awcms_omes_ai_egress_approvals"
    ];

    expect(read).toEqual([...known].sort());
    for (const table of known) expect(breakdown).toContain(`FROM ${table} `);
  });

  test("totals add every field; the report lists only tenants with something and always the total", () => {
    const a = parseWorkflowPurgeBreakdownRow(row);
    const sum = addWorkflowPurgeBreakdowns(a, a);

    expect(sum.instancesEligible).toBe(8);
    expect(sum.referrerProcurementDocument).toBe(2);

    const lines = formatWorkflowPurgeBreakdownReport({
      tenantsChecked: 2,
      perTenant: [
        { tenantId: "t-1", breakdown: a, capped: false },
        {
          tenantId: "t-2",
          breakdown: { ...EMPTY_WORKFLOW_PURGE_BREAKDOWN },
          capped: false
        }
      ],
      cappedTenants: [],
      totals: a,
      failed: [],
      aborted: false
    });

    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("tenant=t-1");
    expect(lines[1]).toContain("TOTAL");
  });

  test("the telemetry counters are flat numbers with a stable prefix", () => {
    const counts = workflowPurgeBreakdownItemCounts(
      parseWorkflowPurgeBreakdownRow(row)
    );

    expect(counts.breakdown_instancesEligible).toBe(4);
    expect(Object.values(counts).every((v) => typeof v === "number")).toBe(
      true
    );
  });
});
