/**
 * A NEUTRAL pay rule profile, used by tests only (Issue #958). Every number is
 * invented and round; none is the rule of any country or any contract.
 */
import type { PayRuleVersion } from "../../src/modules/hr-payroll/domain/hr-payroll-pay-rules";

const published = {
  status: "published" as const,
  effectiveTo: null,
  baseRounding: null,
  resultRounding: { mode: "half_up" as const, unit: "1" }
};

export const SAMPLE_LEVY_2099: PayRuleVersion = {
  ...published,
  id: "sample-levy-v1",
  effectiveFrom: "2099-01-01",
  publishedAt: "2098-12-01T00:00:00.000000Z",
  kind: "percent",
  parameters: {
    rate: "0.1",
    baseFloor: "1000",
    baseCap: "50000",
    resultFloor: null,
    resultCap: null
  }
};

/** The successor of `SAMPLE_LEVY_2099` from April. */
export const SAMPLE_LEVY_2099_APRIL: PayRuleVersion = {
  ...SAMPLE_LEVY_2099,
  id: "sample-levy-v2",
  effectiveFrom: "2099-04-01",
  publishedAt: "2099-03-01T00:00:00.000000Z",
  parameters: { ...SAMPLE_LEVY_2099.parameters, rate: "0.2" }
} as PayRuleVersion;

export const SAMPLE_BRACKETS: PayRuleVersion = {
  ...published,
  id: "sample-brackets-v1",
  effectiveFrom: "2099-01-01",
  publishedAt: "2098-12-01T00:00:00.000000Z",
  // The base is cut to a whole thousand before the tiers.
  baseRounding: { mode: "down", unit: "1000" },
  kind: "progressive_bracket",
  parameters: {
    tiers: [
      { upTo: "10000", rate: "0" },
      { upTo: "20000", rate: "0.1" },
      { upTo: null, rate: "0.25" }
    ]
  }
};

export const SAMPLE_LOOKUP: PayRuleVersion = {
  ...published,
  id: "sample-lookup-v1",
  effectiveFrom: "2099-01-01",
  publishedAt: "2098-12-01T00:00:00.000000Z",
  kind: "lookup",
  parameters: {
    rows: [
      { category: "a", upTo: "1000", rate: "0.01" },
      { category: "a", upTo: null, rate: "0.02" },
      { category: "b", upTo: null, rate: "0.5" }
    ]
  }
};
