/**
 * The pure halves of the CRM lead confinement (Issue #1739, ADR-0181), in the
 * default suite (no database):
 *
 *   - the relations a lead's scope accepts are `exact` and `descendant`, never
 *     `ancestor`, and every question put to the chokepoint carries them;
 *   - a property test over the coverage function the chokepoint runs
 *     (`evaluateAccess`) with exactly that question: no fact set, however it is
 *     generated, turns an uncovered scope into a covered one, and an ancestor
 *     never covers;
 *   - the rollback switch reads `false` and nothing else, the readiness check
 *     reports it OFF as a warning, and `config:validate` warns about it;
 *   - `onlyCovered`, the screens' pipeline filter.
 *
 * What needs a database (real logins, the 404 matrix, the decision log, the
 * keyset page, the trigger, the budget) is in
 * `tests/integration/crm-leads-scope*.integration.test.ts`.
 */
import { describe, expect, test } from "bun:test";

import { crmLeadsScopeNotEnforcedWarning } from "../scripts/validate-env";
import { checkCrmLeadsScopeEnforced } from "../scripts/security-readiness";
import {
  evaluateAccess,
  permissionKey,
  type BusinessScopeFact,
  type TenantContext
} from "../src/modules/identity-access/domain/access-control";
import {
  LEAD_SCOPE_RELATIONS,
  leadScopeRequest
} from "../src/modules/crm-leads/application/lead-scope";
import { onlyCovered } from "../src/modules/crm-leads/application/screen-loaders";
import {
  CRM_LEADS_GUARDS,
  CRM_LEAD_RESOURCE_TYPE,
  isCrmLeadsScopeEnforced
} from "../src/modules/crm-leads/domain/crm-leads-constants";

const CONTEXT: TenantContext = {
  tenantId: "tenant-1",
  tenantUserId: "user-1",
  identityId: "identity-1",
  roles: ["sales"]
};

describe("leadScopeRequest", () => {
  test("accepts exact and descendant, and ancestor is never one of them", () => {
    expect([...LEAD_SCOPE_RELATIONS]).toEqual(["exact", "descendant"]);
    expect(LEAD_SCOPE_RELATIONS as readonly string[]).not.toContain("ancestor");
  });

  test("asks the chokepoint about the SCOPE, as a lead, under the route's own guard", () => {
    const request = leadScopeRequest(CRM_LEADS_GUARDS.readLeads, {
      type: "office",
      id: "office-a"
    });

    expect(request).toEqual({
      moduleKey: "crm_leads",
      activityCode: "leads",
      action: "read",
      resourceType: CRM_LEAD_RESOURCE_TYPE,
      resourceAttributes: {
        requiredScopeType: "office",
        requiredScopeId: "office-a",
        requiredScopeRelations: ["exact", "descendant"]
      }
    });
    // No lead id: a list must not write one decision per lead.
    expect(JSON.stringify(request)).not.toContain("resourceId");
  });
});

/** A small deterministic PRNG (mulberry32): the property test is reproducible, not flaky. */
function prng(seed: number) {
  let state = seed >>> 0;

  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;

    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);

    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const POOL = ["a", "b", "c", "d", "e", "f"].map((id) => ({
  scopeType: "office",
  scopeId: id
}));

describe("the coverage a lead's scope question gets (property test over evaluateAccess)", () => {
  const read = permissionKey("crm_leads", "leads", "read");

  function decide(
    facts: readonly BusinessScopeFact[],
    required: { scopeType: string; scopeId: string },
    guard:
      typeof CRM_LEADS_GUARDS.readLeads | typeof CRM_LEADS_GUARDS.deleteLeads
  ) {
    const key = permissionKey(
      guard.moduleKey,
      guard.activityCode,
      guard.action
    );

    return evaluateAccess(
      CONTEXT,
      leadScopeRequest(guard, {
        type: required.scopeType,
        id: required.scopeId
      }),
      new Set([key, read]),
      facts
    ).allowed;
  }

  test("no input turns an uncovered scope covered, and an ancestor never covers", () => {
    const random = prng(1739);
    const pick = <T>(items: readonly T[]): T =>
      items[Math.floor(random() * items.length)]!;
    let covered = 0;
    let uncovered = 0;

    for (let round = 0; round < 4000; round += 1) {
      const facts: BusinessScopeFact[] = Array.from(
        { length: Math.floor(random() * 4) },
        () => {
          const held = pick(POOL);
          const resolved = random() < 0.7;

          return {
            scopeType: held.scopeType,
            scopeId: held.scopeId,
            resolved,
            // An unresolved hierarchy carries nothing (the port contract).
            ancestorScopes: resolved ? POOL.filter(() => random() < 0.4) : [],
            descendantScopes: resolved ? POOL.filter(() => random() < 0.4) : [],
            tenantWide: false
          };
        }
      );
      const required = pick(POOL);
      const guard =
        random() < 0.5
          ? CRM_LEADS_GUARDS.readLeads
          : CRM_LEADS_GUARDS.deleteLeads;
      // The ORACLE, written independently of the evaluator: exact or descendant
      // only, and a high-risk action needs the held scope RESOLVED for exact.
      const highRisk = guard.action === "delete";
      const expected = facts.some(
        (fact) =>
          fact.descendantScopes.some(
            (d) =>
              d.scopeType === required.scopeType &&
              d.scopeId === required.scopeId
          ) ||
          (fact.scopeType === required.scopeType &&
            fact.scopeId === required.scopeId &&
            (!highRisk || fact.resolved))
      );
      const allowed = decide(facts, required, guard);

      expect(allowed).toBe(expected);

      if (expected) covered += 1;
      else uncovered += 1;

      // The property: a fact set that covers the required scope ONLY as an
      // ANCESTOR (the required scope is above what is held) is a deny.
      const ancestorOnly = facts.filter(
        (fact) =>
          fact.ancestorScopes.some(
            (a) =>
              a.scopeType === required.scopeType &&
              a.scopeId === required.scopeId
          ) &&
          !(
            fact.scopeType === required.scopeType &&
            fact.scopeId === required.scopeId
          ) &&
          !fact.descendantScopes.some(
            (d) =>
              d.scopeType === required.scopeType &&
              d.scopeId === required.scopeId
          )
      );

      if (ancestorOnly.length > 0 && ancestorOnly.length === facts.length) {
        expect(allowed).toBe(false);
      }
    }

    // Both outcomes were exercised: a property over one branch proves nothing.
    expect(covered).toBeGreaterThan(200);
    expect(uncovered).toBeGreaterThan(200);
  });

  test("no fact at all denies, and a held scope that is unresolved covers nothing below it", () => {
    const required = { scopeType: "office", scopeId: "a" };

    expect(decide([], required, CRM_LEADS_GUARDS.readLeads)).toBe(false);
    // The fact resolver forces both lists empty when the hierarchy is
    // unresolved (`business-scope-facts.ts`), so such a fact covers only itself.
    expect(
      decide(
        [
          {
            scopeType: "office",
            scopeId: "z",
            resolved: false,
            ancestorScopes: [],
            descendantScopes: [],
            tenantWide: false
          }
        ],
        required,
        CRM_LEADS_GUARDS.readLeads
      )
    ).toBe(false);
  });
});

describe("the rollback switch CRM_LEADS_SCOPE_ENFORCED", () => {
  test("only the exact string `false` turns it off; anything else keeps the confinement on", () => {
    expect(isCrmLeadsScopeEnforced({})).toBe(true);
    expect(isCrmLeadsScopeEnforced({ CRM_LEADS_SCOPE_ENFORCED: "true" })).toBe(
      true
    );
    expect(isCrmLeadsScopeEnforced({ CRM_LEADS_SCOPE_ENFORCED: "" })).toBe(
      true
    );
    expect(isCrmLeadsScopeEnforced({ CRM_LEADS_SCOPE_ENFORCED: "0" })).toBe(
      true
    );
    expect(isCrmLeadsScopeEnforced({ CRM_LEADS_SCOPE_ENFORCED: "FALSE" })).toBe(
      true
    );
    expect(isCrmLeadsScopeEnforced({ CRM_LEADS_SCOPE_ENFORCED: "false" })).toBe(
      false
    );
  });

  test("security:readiness reports it OFF (a warning outside production), and is quiet when ON or when the module is off", () => {
    const off = checkCrmLeadsScopeEnforced({
      CRM_LEADS_ENABLED: "true",
      CRM_LEADS_SCOPE_ENFORCED: "false"
    });

    expect(off.status).toBe("fail");
    expect(off.severity).toBe("warning");
    expect(off.evidence).toContain("fail-open");

    expect(
      checkCrmLeadsScopeEnforced({ CRM_LEADS_ENABLED: "true" }).status
    ).toBe("pass");
    expect(
      checkCrmLeadsScopeEnforced({
        CRM_LEADS_ENABLED: "true",
        CRM_LEADS_SCOPE_ENFORCED: "0"
      }).status
    ).toBe("pass");
    // The module is off for this deployment: the switch changes nothing.
    expect(
      checkCrmLeadsScopeEnforced({ CRM_LEADS_SCOPE_ENFORCED: "false" }).status
    ).toBe("pass");
  });

  test("security:readiness polarity: OFF is a CRITICAL failure in production (it blocks go-live) and a warning elsewhere; ON and module-off pass in production", () => {
    const off = (env: Record<string, string>) =>
      checkCrmLeadsScopeEnforced({
        CRM_LEADS_ENABLED: "true",
        CRM_LEADS_SCOPE_ENFORCED: "false",
        ...env
      });

    const production = off({ APP_ENV: "production" });

    expect(production.status).toBe("fail");
    expect(production.severity).toBe("critical");

    for (const appEnv of ["development", "test", "staging", ""]) {
      const result = off({ APP_ENV: appEnv });

      expect(result.status, appEnv).toBe("fail");
      expect(result.severity, appEnv).toBe("warning");
    }

    // No APP_ENV at all is not production.
    expect(off({}).severity).toBe("warning");

    // ON in production, and the module being off in production, never fail.
    expect(
      checkCrmLeadsScopeEnforced({
        APP_ENV: "production",
        CRM_LEADS_ENABLED: "true"
      }).status
    ).toBe("pass");
    expect(
      checkCrmLeadsScopeEnforced({
        APP_ENV: "production",
        CRM_LEADS_SCOPE_ENFORCED: "false"
      }).status
    ).toBe("pass");
    // Only the exact value `false` is OFF, in production too.
    expect(
      checkCrmLeadsScopeEnforced({
        APP_ENV: "production",
        CRM_LEADS_ENABLED: "true",
        CRM_LEADS_SCOPE_ENFORCED: "0"
      }).status
    ).toBe("pass");
  });

  test("config:validate warns at start while it is OFF and the module is on", () => {
    expect(
      crmLeadsScopeNotEnforcedWarning({
        CRM_LEADS_ENABLED: "true",
        CRM_LEADS_SCOPE_ENFORCED: "false"
      })
    ).toContain("fail-open");
    expect(
      crmLeadsScopeNotEnforcedWarning({ CRM_LEADS_ENABLED: "true" })
    ).toBeNull();
    expect(
      crmLeadsScopeNotEnforcedWarning({ CRM_LEADS_SCOPE_ENFORCED: "false" })
    ).toBeNull();
  });
});

describe("onlyCovered", () => {
  const pipelines = [{ id: "p1" }, { id: "p2" }, { id: "p3" }];

  test("a tenant-wide viewer (null) sees every pipeline, a confined one only the covered ones, and none when nothing is covered", () => {
    expect(onlyCovered(pipelines, null)).toEqual(pipelines);
    expect(onlyCovered(pipelines, ["p2"])).toEqual([{ id: "p2" }]);
    expect(onlyCovered(pipelines, [])).toEqual([]);
  });
});
