/**
 * Issue #1943: the activation of a website intake rule is a controller's
 * statement about personal data, so it is gated (an enrolled MFA factor to turn
 * a rule ON or change its legal basis), restarts its activation instant when the
 * values it creates leads under change, and may only name a website source of
 * the caller's tenant. The behaviour is measured through the real handler in
 * `tests/integration/crm-leads-intake-rules.integration.test.ts`; these tests
 * hold the decision rule and the SHAPE it depends on, without a database.
 */
import { readFileSync } from "node:fs";

import { describe, expect, test } from "bun:test";

import { stripComments } from "../scripts/lib/source-text";
import {
  intakeRuleMfaTrigger,
  websiteSourceVerified
} from "../src/modules/crm-leads/application/intake-rule-directory";
import { crmLeadsModule } from "../src/modules/crm-leads/module";
import { websiteSourcePortAdapter } from "../src/modules/website-engagement/application/website-source-port-adapter";

const read = (path: string) => stripComments(readFileSync(path, "utf8"));

describe("intakeRuleMfaTrigger", () => {
  const off = { enabled: false, legalBasis: "consent" as const };
  const on = { enabled: true, legalBasis: "consent" as const };

  test("turning a rule ON needs the factor, new or existing", () => {
    expect(intakeRuleMfaTrigger(null, on)).toBe("enable");
    expect(intakeRuleMfaTrigger(off, on)).toBe("enable");
  });

  test("changing the legal basis needs it, on or off", () => {
    expect(
      intakeRuleMfaTrigger(on, {
        enabled: true,
        legalBasis: "legitimate_interest"
      })
    ).toBe("legal_basis_change");
    expect(
      intakeRuleMfaTrigger(off, {
        enabled: false,
        legalBasis: "legitimate_interest"
      })
    ).toBe("legal_basis_change");
  });

  test("disabling and changing the legal basis in one request is a legal basis change", () => {
    expect(
      intakeRuleMfaTrigger(on, {
        enabled: false,
        legalBasis: "legitimate_interest"
      })
    ).toBe("legal_basis_change");
  });

  test("every other edit does not: staying ON, switching OFF, a new OFF rule", () => {
    expect(intakeRuleMfaTrigger(on, on)).toBeNull();
    expect(intakeRuleMfaTrigger(on, off)).toBeNull();
    expect(intakeRuleMfaTrigger(off, off)).toBeNull();
    expect(intakeRuleMfaTrigger(null, off)).toBeNull();
  });
});

describe("the route applies the existing MFA mechanism, conditionally", () => {
  const route = read("src/pages/api/v1/crm-leads/intake-rules/index.ts");

  test("it reuses checkMfaEnrolmentRequirement and the chokepoint's refusal code", () => {
    expect(route).toContain("checkMfaEnrolmentRequirement(");
    expect(route).toContain("MFA_ENROLMENT_REQUIRED_CODE");
    expect(route).toContain("requiredKeys: new Set([key])");
  });

  test("it is not a permission flag: pipelines.configure stays usable for every other edit", () => {
    const configure = (crmLeadsModule.permissions ?? []).find(
      (p) => p.activityCode === "pipelines" && p.action === "configure"
    );

    expect(configure).toBeDefined();
    expect(configure!.requiresMfaEnrolment).not.toBe(true);
  });

  test("the refusal is audited at warning and the website source is validated through the port", () => {
    expect(route).toContain("crm_leads.intake_rule.mfa_refused");
    expect(route).toContain("websiteSourcePortAdapter");
    expect(route).toContain("WEBSITE_SOURCE_NOT_FOUND");
  });

  test("crm_leads never imports website_engagement in its own tree", () => {
    for (const file of [
      "src/modules/crm-leads/application/intake-rule-directory.ts",
      "src/modules/crm-leads/module.ts"
    ]) {
      expect(read(file)).not.toMatch(/website-engagement\//);
    }
  });
});

describe("the activation instant restarts in the database", () => {
  const sql = readFileSync(
    "sql/1000_awcms_crm_lead_intake_rule_activation_restart.sql",
    "utf8"
  );

  test("legal basis, pipeline and kinds (as a set) each restart enabled_at on an enabled rule", () => {
    expect(sql).toContain("NEW.legal_basis IS DISTINCT FROM OLD.legal_basis");
    expect(sql).toContain("NEW.pipeline_id IS DISTINCT FROM OLD.pipeline_id");
    expect(sql).toMatch(/array_agg\(k ORDER BY k\)/);
    expect(sql).toContain("NEW.enabled_at := now();");
    expect(sql).toContain("NEW.enabled_at := OLD.enabled_at;");
  });
});

describe("websiteSourcePortAdapter", () => {
  const fakeTx = (rows: unknown[]) => {
    const calls: unknown[][] = [];
    const tx = (async (
      _strings: TemplateStringsArray,
      ...values: unknown[]
    ) => {
      calls.push(values);
      return rows;
    }) as unknown as Bun.SQL;

    return { tx, calls };
  };
  const ID = "7a1d5c20-3b44-4e8f-9a0b-1c2d3e4f5a6b";
  const TENANT = "11111111-1111-4111-8111-111111111111";

  test("a malformed id is false without touching the database", async () => {
    const { tx, calls } = fakeTx([{ present: 1 }]);

    expect(
      await websiteSourcePortAdapter.websiteSourceExists(tx, {
        tenantId: TENANT,
        sourceId: "not-a-uuid"
      })
    ).toBe(false);
    expect(calls).toHaveLength(0);
  });

  test("it filters by the tenant and answers from the row count", async () => {
    const hit = fakeTx([{ present: 1 }]);
    const miss = fakeTx([]);

    expect(
      await websiteSourcePortAdapter.websiteSourceExists(hit.tx, {
        tenantId: TENANT,
        sourceId: ID
      })
    ).toBe(true);
    expect(hit.calls[0]).toEqual([TENANT, ID]);
    expect(
      await websiteSourcePortAdapter.websiteSourceExists(miss.tx, {
        tenantId: TENANT,
        sourceId: ID
      })
    ).toBe(false);
  });
});

describe("websiteSourceVerified fails closed", () => {
  const tx = {} as unknown as Bun.SQL;

  test("with website_engagement unavailable (no port) nothing is verified", async () => {
    expect(await websiteSourceVerified(null, tx, "t", "s")).toBe(false);
  });

  test("with a port it answers the port", async () => {
    const port = (answer: boolean) => ({
      websiteSourceExists: async () => answer
    });

    expect(await websiteSourceVerified(port(true), tx, "t", "s")).toBe(true);
    expect(await websiteSourceVerified(port(false), tx, "t", "s")).toBe(false);
  });
});
