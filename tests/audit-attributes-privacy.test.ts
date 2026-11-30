import { describe, expect, test } from "bun:test";

import { auditAttributesPrivacyViolations } from "./support/audit-attributes-privacy";

const KEYS = [
  "kind",
  "claimedBy",
  "sourceType",
  "outcomeCode",
  "employmentId",
  "sourceRefFingerprint"
];
const FORBIDDEN = ["1000.10", "25.00", "ORD-SECRET-1234"];

const permitted = {
  kind: "void",
  outcomeCode: "period_closed",
  sourceType: "sale_line",
  // Both contain the four hex characters that broke the substring assertion.
  claimedBy: "11111111-1111-4111-8111-111111111000",
  employmentId: "22222222-2222-4222-8222-222222222222",
  sourceRefFingerprint: "abcdef100012"
};

const check = (attributes: Record<string, unknown>) =>
  auditAttributesPrivacyViolations(JSON.stringify(attributes), KEYS, FORBIDDEN);

describe("auditAttributesPrivacyViolations (#1547)", () => {
  test("a permitted row whose UUID and fingerprint contain 1000 passes", () => {
    expect(JSON.stringify(permitted).includes("1000")).toBe(true);
    expect(check(permitted)).toEqual([]);
  });

  test("an added nominal/base/rule/error field fails by name", () => {
    for (const extra of [
      { amount: "25.00" },
      { baseAmount: "1000.10" },
      { ruleKey: "upsell" },
      { error: "ledger said no" }
    ]) {
      const violations = check({ ...permitted, ...extra });

      expect(violations).toContain(`unexpected key: ${Object.keys(extra)[0]}`);
    }
  });

  test("a nominal value leaking under an allowed key fails (numeric-equal too)", () => {
    expect(check({ ...permitted, outcomeCode: "1000.10" })).not.toEqual([]);
    expect(check({ ...permitted, outcomeCode: "1000.1" })).not.toEqual([]);
    expect(
      check({ ...permitted, sourceType: "x ORD-SECRET-1234 y" })
    ).not.toEqual([]);
  });

  test("a missing allowed key fails, and nested leaves are inspected", () => {
    const { employmentId: _omitted, ...rest } = permitted;

    expect(check(rest)).toContain("missing key: employmentId");
    expect(check({ ...permitted, kind: { n: "25.00" } })).not.toEqual([]);
  });
});
