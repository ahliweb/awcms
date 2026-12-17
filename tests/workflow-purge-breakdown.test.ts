import { describe, expect, test } from "bun:test";

import {
  EMPTY_WORKFLOW_PURGE_BREAKDOWN,
  addWorkflowPurgeBreakdowns,
  formatWorkflowPurgeBreakdownLine,
  formatWorkflowPurgeBreakdownReport,
  parseWorkflowPurgeBreakdownRow,
  workflowPurgeBreakdownItemCounts
} from "../src/modules/workflow-approval/application/workflow-purge-breakdown";

const row = {
  instances_finished_past_24m: "10",
  instances_held_by_floor: "1",
  instances_held_by_referrer: "2",
  referrer_hr_attendance_correction: "1",
  referrer_procurement_document: "1",
  referrer_omes_operation_request: "0",
  referrer_omes_ai_egress_approval: "0",
  instances_held_by_legal_hold: "3",
  instances_not_tombstonable: "0",
  instances_eligible: "4",
  delegations_ended_past_24m: "5",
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
      "workflow:purge BREAKDOWN TOTAL — instances finishedPast24m=10 heldByFloor=1 " +
        "heldByReferrer=2 (hrAttendanceCorrection=1 procurementDocument=1 " +
        "omesOperationRequest=0 omesAiEgressApproval=0) heldByLegalHold=3 " +
        "notTombstonable=0 eligible=4; delegations endedPast24m=5 citedByDecision=2 " +
        "heldByLegalHold=1 eligible=2"
    );
  });

  test("totals add every field; the report lists only tenants with something and always the total", () => {
    const a = parseWorkflowPurgeBreakdownRow(row);
    const sum = addWorkflowPurgeBreakdowns(a, a);

    expect(sum.instancesEligible).toBe(8);
    expect(sum.referrerProcurementDocument).toBe(2);

    const lines = formatWorkflowPurgeBreakdownReport({
      tenantsChecked: 2,
      perTenant: [
        { tenantId: "t-1", breakdown: a },
        { tenantId: "t-2", breakdown: { ...EMPTY_WORKFLOW_PURGE_BREAKDOWN } }
      ],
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
