/**
 * `crm_leads.leads.anonymize` — the erasure is its own permission, and it
 * requires an ENROLLED MFA factor (Issue #1868, ADR-0141, ADR-0058, ADR-0181).
 *
 * Pure: no database. The behavioural half (the real handler, a real chokepoint,
 * the seed's treatment of tenants that already exist) is
 * `tests/integration/crm-leads-anonymize-permission.integration.test.ts`.
 *
 * A control without a test that goes red when the control is broken counts as
 * untested, so each assertion below names the mutation it answers:
 *   - drop `requiresMfaEnrolment` from the descriptor -> the flag tests fail;
 *   - point the route back at `deleteLeads`            -> the route tests fail;
 *   - forget "anonymize" in the high-risk set          -> the risk test fails.
 */
import { readFileSync } from "node:fs";

import { describe, expect, test } from "bun:test";

import { stripComments } from "../scripts/lib/source-text";
import { isHighRiskAction } from "../src/modules/identity-access/domain/access-control";
import {
  collectMfaRequiredPermissionKeys,
  isMfaRequiredPermissionKey
} from "../src/modules/identity-access/domain/mfa-required-permissions";
import { CRM_LEADS_GUARDS } from "../src/modules/crm-leads/domain/crm-leads-constants";
import { crmLeadsModule } from "../src/modules/crm-leads/module";

const source = (path: string) => stripComments(readFileSync(path, "utf8"));
const KEY = "crm_leads.leads.anonymize";
const permission = (action: string) =>
  (crmLeadsModule.permissions ?? []).find(
    (p) => p.activityCode === "leads" && p.action === action
  );

describe("the erasure permission (Issue #1868)", () => {
  test("it is declared, and it requires an enrolled MFA factor", () => {
    expect(permission("anonymize")).toBeDefined();
    expect(permission("anonymize")?.requiresMfaEnrolment).toBe(true);
    expect(isMfaRequiredPermissionKey(KEY)).toBe(true);
    expect(
      collectMfaRequiredPermissionKeys(
        crmLeadsModule ? [crmLeadsModule] : []
      ).has(KEY)
    ).toBe(true);
  });

  test("soft delete stays an ordinary permission: it must NOT require enrolment", () => {
    expect(permission("delete")).toBeDefined();
    expect(permission("delete")?.requiresMfaEnrolment).not.toBe(true);
    expect(isMfaRequiredPermissionKey("crm_leads.leads.delete")).toBe(false);
  });

  test("the action is high-risk, like every irreversible act", () => {
    expect(isHighRiskAction("anonymize")).toBe(true);
  });

  test("the guard names the new key, and the soft-delete guard is unchanged", () => {
    expect(CRM_LEADS_GUARDS.anonymizeLeads).toEqual({
      moduleKey: "crm_leads",
      activityCode: "leads",
      action: "anonymize"
    });
    expect(CRM_LEADS_GUARDS.deleteLeads.action).toBe("delete");
  });

  test("POST /anonymize is authorised AND scoped by the new key, never by leads.delete", () => {
    const route = source("src/pages/api/v1/crm-leads/leads/[id]/anonymize.ts");

    expect(route).toContain("authorize: CRM_LEADS_GUARDS.anonymizeLeads");
    expect(route).not.toContain("deleteLeads");
    // Scope is confined by the SAME key the chokepoint decided (ADR-0181).
    expect(route).toMatch(
      /refuseUnlessLeadVisible\(\s*leadScopeActorFor\(context\),\s*CRM_LEADS_GUARDS\.anonymizeLeads/
    );
  });

  test("DELETE /leads/{id} (soft delete) stays on leads.delete and never on the erasure key", () => {
    const route = source("src/pages/api/v1/crm-leads/leads/[id]/index.ts");

    expect(route).toContain("authorize: CRM_LEADS_GUARDS.deleteLeads");
    expect(route).not.toContain("anonymizeLeads");
  });

  test("the refusals run BEFORE the lead id is looked up and before the idempotent runner (no oracle)", () => {
    const route = source("src/pages/api/v1/crm-leads/leads/[id]/anonymize.ts");
    const authorize = route.indexOf("authorize:");
    const stepUp = route.indexOf("requireConditionalStepUp(");
    const scope = route.indexOf("refuseUnlessLeadVisible(");
    const runner = route.indexOf("runIdempotent(");

    expect(authorize).toBeGreaterThan(-1);
    expect(authorize).toBeLessThan(stepUp);
    expect(stepUp).toBeLessThan(scope);
    expect(scope).toBeLessThan(runner);
    // The enrolment refusal is the chokepoint's, so the route never calls
    // `requireStepUp` unconditionally (that would lock out the unenrolled).
    expect(route).not.toMatch(/\brequireStepUp\(/);
  });

  test("the screen follows the permission: the erasure page and the edit page's link", () => {
    const page = source("src/pages/admin/crm-leads/[id]/anonymize.astro");
    const edit = source("src/pages/admin/crm-leads/[id]/edit.astro");
    const loaders = source(
      "src/modules/crm-leads/application/screen-write-loaders.ts"
    );

    expect(page).toMatch(/action: "anonymize"/);
    expect(page).not.toMatch(/action: "delete"/);
    expect(page).toContain("authorize: ANONYMIZE_GUARD");
    expect(page).toContain("MFA_ENROLMENT_REQUIRED");
    expect(edit).toContain("canAnonymize");
    expect(loaders).toContain("CRM_LEADS_GUARDS.anonymizeLeads");
  });

  test("the seed adds the permission and grants it only to roles that already held leads.delete", () => {
    const seed = readFileSync(
      "sql/960_awcms_crm_leads_anonymize_permission.sql",
      "utf8"
    );
    const code = seed
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("--"))
      .join("\n");

    expect(code).toContain("'crm_leads', 'leads', 'anonymize'");
    // The only source of grantees is a role that holds `leads.delete` today.
    expect(code).toMatch(/action\s*=\s*'delete'/);
    expect(code).toContain("awcms_role_permissions");
    expect(code).toContain(
      "ON CONFLICT (module_key, activity_code, action) DO NOTHING"
    );
    // Never a blanket grant: no `awcms_roles` scan without the delete join.
    expect(code).not.toMatch(/role_code\s*=\s*'owner'/);
  });
});
