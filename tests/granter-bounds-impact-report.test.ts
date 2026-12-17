import { describe, expect, test } from "bun:test";

import { parseArgs } from "../scripts/granter-bounds-impact-report";
import {
  aggregateAuditRows,
  buildVerdict,
  formatReport,
  maskId,
  type GranterBoundsImpactReport
} from "../src/modules/identity-access/application/granter-bounds-impact-report";

const A = "aaaaaaaa-1111-4111-8111-111111111111";
const B = "bbbbbbbb-2222-4222-8222-222222222222";

describe("granter-bounds impact report: aggregation (ADR-0191 step 4)", () => {
  test("groups would-refuse rows by actor, sums attempts, keeps the max and the paths", () => {
    const result = aggregateAuditRows([
      {
        actor: A,
        action: "grant_bound_would_refuse",
        path: "assign_role",
        attempts: 2,
        maxKeysOverBound: 3
      },
      {
        actor: A,
        action: "grant_bound_would_refuse",
        path: "create_invitation",
        attempts: 1,
        maxKeysOverBound: 5
      },
      {
        actor: B,
        action: "grant_bound_would_refuse",
        path: "assign_role",
        attempts: 4,
        maxKeysOverBound: 1
      },
      {
        actor: B,
        action: "grant_bound_refused",
        path: "assign_role",
        attempts: 7,
        maxKeysOverBound: 9
      }
    ]);

    expect(result.wouldRefuseAttempts).toBe(7);
    expect(result.refusedAttempts).toBe(7);
    expect(result.assigners.map((a) => a.assigner)).toEqual([
      "bbbbbbbb",
      "aaaaaaaa"
    ]);
    expect(result.assigners[1]).toEqual({
      assigner: "aaaaaaaa",
      attempts: 3,
      maxKeysOverBound: 5,
      paths: { assign_role: 2, create_invitation: 1 }
    });
  });

  test("masks ids and tolerates a missing actor", () => {
    expect(maskId(A)).toBe("aaaaaaaa");
    expect(maskId(null)).toBe("unknown");
  });

  test("empty input yields an empty aggregate", () => {
    expect(aggregateAuditRows([])).toEqual({
      wouldRefuseAttempts: 0,
      refusedAttempts: 0,
      assigners: []
    });
  });
});

describe("granter-bounds impact report: verdict", () => {
  const clean = {
    wouldRefuseAttempts: 0,
    pendingInvitationsOverBound: 0,
    delegatedGrantsOverBound: 0,
    notExamined: 0
  };

  test("a clean tenant is ready", () => {
    expect(buildVerdict(clean)).toEqual({ ready: true, reasons: [] });
  });

  test.each([
    ["wouldRefuseAttempts"],
    ["pendingInvitationsOverBound"],
    ["delegatedGrantsOverBound"],
    ["notExamined"]
  ] as const)("%s alone blocks enforce", (field) => {
    const verdict = buildVerdict({ ...clean, [field]: 1 });

    expect(verdict.ready).toBe(false);
    expect(verdict.reasons).toHaveLength(1);
  });
});

describe("granter-bounds impact report: formatting and arguments", () => {
  const report: GranterBoundsImpactReport = {
    tenantId: "f9999999-9999-4999-8999-999999999999",
    generatedAt: "2026-12-17T00:00:00.000Z",
    mode: "report",
    windowDays: 30,
    recent: {
      wouldRefuseAttempts: 3,
      assigners: 1,
      assignersNotListed: 0,
      refusedAttempts: 0,
      items: [
        {
          assigner: "aaaaaaaa",
          attempts: 3,
          maxKeysOverBound: 2,
          paths: { assign_role: 3 }
        }
      ]
    },
    pendingInvitations: {
      pending: 1,
      overBound: 1,
      notExamined: 0,
      items: [
        { id: "cccccccc", creator: "aaaaaaaa", roles: 1, keysOverBound: 2 }
      ]
    },
    unredeemedDelegatedGrants: {
      pending: 0,
      overBound: 0,
      notExamined: 0,
      items: []
    },
    verdict: { ready: false, reasons: ["x"] }
  };

  test("prints the verdict and never a full id", () => {
    const text = formatReport(report).join("\n");

    expect(text).toContain("not yet safe");
    expect(text).toContain("assigner=aaaaaaaa");
    expect(text).not.toContain(A);
    expect(
      formatReport({ ...report, verdict: { ready: true, reasons: [] } }).join(
        "\n"
      )
    ).toContain("safe to switch");
  });

  test("parseArgs requires a tenant uuid and validates --days", () => {
    expect(parseArgs([])).toEqual({
      error: "--tenant <tenant uuid> is required"
    });
    expect("error" in parseArgs(["--tenant", A, "--days", "0"])).toBe(true);
    expect("error" in parseArgs(["--tenant", A, "--bogus"])).toBe(true);
    expect(
      parseArgs(["--tenant", A.toUpperCase(), "--days", "7", "--json"])
    ).toEqual({
      tenantId: A,
      days: 7,
      json: true
    });
  });
});
