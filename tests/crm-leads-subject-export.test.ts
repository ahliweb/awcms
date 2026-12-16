/**
 * The data subject's access export of ONE lead (Issue #1684, ADR-0153 section 7
 * and T-P1; owner decision of 16 December 2026).
 *
 * Pure: no database. The behavioural half (the real handler, a real chokepoint,
 * MFA, scope, content, replay, audit) is
 * `tests/integration/crm-leads-subject-export*.integration.test.ts`.
 *
 * Each assertion names the mutation it answers:
 *   - drop `requiresMfaEnrolment` from the descriptor      -> the flag test fails;
 *   - authorise the route by `leads.read` or `leads.export` -> the route test fails;
 *   - store the response body for a replay                  -> the replay test fails;
 *   - select a note body, a staff stamp or a ciphertext     -> the column tests fail;
 *   - put the reason in the audit row, or lower its level   -> the audit test fails;
 *   - drop the migration or the descriptor entry            -> the seed tests fail.
 */
import { readFileSync } from "node:fs";

import { describe, expect, test } from "bun:test";

import { stripComments } from "../scripts/lib/source-text";
import {
  SUBJECT_EXPORT_REASON_CODES,
  SUBJECT_EXPORT_REASON_MAX,
  SUBJECT_EXPORT_REASON_MIN,
  isSubjectExportReasonCode,
  validateLeadSubjectExport
} from "../src/modules/crm-leads/domain/lead-subject-export";
import { CRM_LEADS_GUARDS } from "../src/modules/crm-leads/domain/crm-leads-constants";
import { crmLeadsModule } from "../src/modules/crm-leads/module";
import {
  isHighRiskAction,
  permissionKey
} from "../src/modules/identity-access/domain/access-control";
import {
  collectMfaRequiredPermissionKeys,
  isMfaRequiredPermissionKey
} from "../src/modules/identity-access/domain/mfa-required-permissions";

const source = (path: string) => stripComments(readFileSync(path, "utf8"));
const KEY = "crm_leads.leads.subject_export";
const ROUTE = "src/pages/api/v1/crm-leads/leads/[id]/subject-export.ts";
const READER = "src/modules/crm-leads/application/lead-subject-export.ts";

describe("the request", () => {
  test("a reason of 8 to 500 characters is required, and nothing else is accepted", () => {
    expect(validateLeadSubjectExport({ reason: "x".repeat(8) }).valid).toBe(
      true
    );
    expect(
      validateLeadSubjectExport({
        reason: "x".repeat(SUBJECT_EXPORT_REASON_MAX)
      }).valid
    ).toBe(true);

    for (const bad of [
      null,
      undefined,
      [],
      {},
      { reason: "short" },
      { reason: "       " },
      { reason: 12345678 },
      { reason: "x".repeat(SUBJECT_EXPORT_REASON_MAX + 1) },
      { reason: "with a \u0000 NUL byte" },
      { reason: "long enough", extra: true }
    ]) {
      expect(validateLeadSubjectExport(bad).valid, JSON.stringify(bad)).toBe(
        false
      );
    }

    expect(SUBJECT_EXPORT_REASON_MIN).toBe(8);
  });

  test("the reason is trimmed before it is measured", () => {
    const result = validateLeadSubjectExport({ reason: "  access request  " });

    expect(result.valid && result.value.reason).toBe("access request");
    expect(validateLeadSubjectExport({ reason: "  short  " }).valid).toBe(
      false
    );
  });
});

describe("the reason code", () => {
  test("the closed list is the documented one", () => {
    expect([...SUBJECT_EXPORT_REASON_CODES]).toEqual([
      "data_subject_access_request",
      "legal_obligation",
      "other"
    ]);
    for (const code of SUBJECT_EXPORT_REASON_CODES) {
      expect(isSubjectExportReasonCode(code)).toBe(true);
    }
    for (const bad of [null, undefined, "", "OTHER", "free text", 1, {}]) {
      expect(isSubjectExportReasonCode(bad), String(bad)).toBe(false);
    }
  });

  test("the validator carries the code as received (the route decides 422), and refuses a non-string", () => {
    const ok = validateLeadSubjectExport({
      reason: "x".repeat(8),
      reasonCode: "legal_obligation"
    });
    const unknown = validateLeadSubjectExport({
      reason: "x".repeat(8),
      reasonCode: "whatever"
    });
    const missing = validateLeadSubjectExport({ reason: "x".repeat(8) });

    expect(ok.valid && ok.value.reasonCode).toBe("legal_obligation");
    expect(unknown.valid && unknown.value.reasonCode).toBe("whatever");
    expect(missing.valid && missing.value.reasonCode).toBeNull();
    expect(
      validateLeadSubjectExport({ reason: "x".repeat(8), reasonCode: 7 }).valid
    ).toBe(false);
  });

  test("the route answers 422 for a missing or unknown code, and stores the code in the audit row", () => {
    const route = source(ROUTE);

    expect(route).toContain("fail(\n        422,");
    expect(route).toContain('"REASON_CODE_INVALID"');
    expect(route).toContain(
      "isSubjectExportReasonCode(prepared.input.reasonCode)"
    );
    expect(route).toContain("reasonCode: prepared.input.reasonCode");
    // The code is part of the request hash, so a different purpose is a conflict.
    expect(route).toMatch(
      /request: \{[^}]*reasonCode: prepared\.input\.reasonCode/
    );
  });
});

describe("the permission", () => {
  const declared = (crmLeadsModule.permissions ?? []).find(
    (p) => p.activityCode === "leads" && p.action === "subject_export"
  );

  test("it is declared, high-risk, and requires an enrolled MFA factor", () => {
    expect(declared).toBeDefined();
    expect(declared?.requiresMfaEnrolment).toBe(true);
    expect(isHighRiskAction("subject_export")).toBe(true);
    expect(isMfaRequiredPermissionKey(KEY)).toBe(true);
    expect(collectMfaRequiredPermissionKeys([crmLeadsModule]).has(KEY)).toBe(
      true
    );
  });

  test("it is its own key: neither the read, the bulk export nor the erasure carries it", () => {
    expect(CRM_LEADS_GUARDS.subjectExportLeads).toEqual({
      moduleKey: "crm_leads",
      activityCode: "leads",
      action: "subject_export"
    });
    expect(permissionKey("crm_leads", "leads", "subject_export")).toBe(KEY);

    for (const other of ["read", "export", "anonymize", "delete"]) {
      expect(
        (crmLeadsModule.permissions ?? []).find(
          (p) => p.activityCode === "leads" && p.action === other
        )?.action
      ).not.toBe("subject_export");
    }
  });

  test("sql/955 seeds it, grants it to nobody, and stays out of every other key", () => {
    const sql = source(
      "sql/955_awcms_crm_leads_subject_export_permission.sql"
    ).replace(/--[^\n]*/g, "");

    expect(sql).toContain("'crm_leads', 'leads', 'subject_export'");
    expect(sql).toContain("ON CONFLICT (module_key, activity_code, action)");
    // Fail-closed: new authority is never granted by the migration.
    expect(sql).not.toMatch(/awcms_role_permissions/i);
    expect(sql).not.toMatch(/DELETE|UPDATE/i);
  });
});

describe("the route", () => {
  const route = source(ROUTE);

  test("it is authorised AND scoped by the new key, never by read, export or anonymize", () => {
    expect(route).toContain("authorize: CRM_LEADS_GUARDS.subjectExportLeads");
    expect(route).toMatch(
      /refuseUnlessLeadVisible\(\s*leadScopeActorFor\(context\),\s*CRM_LEADS_GUARDS\.subjectExportLeads/
    );

    for (const other of ["readLeads", "exportLeads", "anonymizeLeads"]) {
      expect(route).not.toContain(other);
    }
  });

  test("it refuses a machine credential and asks for the step-up BEFORE the id is looked up", () => {
    expect(route).toMatch(/const refused = mutationRefusal\(context\.auth\)/);
    expect(route).toContain("if (refused) return refused");
    expect(route.indexOf("requireConditionalStepUp(context)")).toBeGreaterThan(
      -1
    );
    expect(route.indexOf("requireConditionalStepUp(context)")).toBeLessThan(
      route.indexOf("refuseUnlessLeadVisible(")
    );
    expect(route.indexOf("refuseUnlessLeadVisible(")).toBeLessThan(
      route.indexOf("readLeadSubjectExport(")
    );
    // The tenant switch is not consulted: a request stays answerable.
    expect(route).not.toContain("tenantDisabledResponse");
  });

  test("it stores NO response body for a replay: only a marker, and it re-reads and audits", () => {
    const saves = route.match(/saveIdempotencyRecord\([\s\S]*?\n\s{6}\);/g);

    expect(saves).toHaveLength(1);
    // The stored body is the marker, never the data.
    expect(saves![0]).toContain(
      "{ success: true, data: { id, disclosed: true }"
    );
    expect(saves![0]).not.toMatch(/\bdata,|\(data\)|\.\.\.data/);
    // A replay reads again and does not short-circuit to a stored answer.
    expect(route).not.toContain("existing.responseBody");
    expect(route).toContain("replayed: existing !== null");
  });

  test("the audit row is critical, in the same transaction, with counts only", () => {
    expect(route).toContain('severity: "critical"');
    expect(route).toContain('action: "crm_leads.lead.subject_export"');
    expect(route).toContain("...subjectExportCounts(data)");
    expect(route).toContain("reasonLength: prepared.input.reason.length");
    // The reason text, a name or a value never reaches the attributes.
    const attributes = route.slice(route.indexOf("attributes:"));

    expect(attributes.slice(0, attributes.indexOf("});"))).not.toMatch(
      /displayName|\.reason\b(?!\.length)|masked|body/
    );
    // The audit precedes the response, and a failed audit fails the request.
    expect(route.indexOf("recordAuditEvent(")).toBeLessThan(
      route.indexOf("return ok(data")
    );
  });

  test("the answer is never cached", () => {
    expect(route).toContain('"cache-control": "no-store"');
  });
});

describe("the reader", () => {
  const reader = source(READER);

  test("no ciphertext, hash, note text, staff stamp or contact reference is selected", () => {
    for (const forbidden of [
      "value_encrypted",
      "value_hash",
      /\bbody\b/,
      "created_by",
      "recorded_by",
      "actor_tenant_user_id",
      "assigned_by",
      "merged_by",
      "erase_reason",
      "contact_ref,",
      "channel_account_id",
      "external_event_id",
      /\bevidence_ref,/,
      /\breason,/,
      /\bnote,/
    ]) {
      if (typeof forbidden === "string") {
        expect(reader, String(forbidden)).not.toContain(forbidden);
      } else {
        expect(reader, String(forbidden)).not.toMatch(forbidden);
      }
    }
  });

  test("a free-text column is only tested for presence, never read", () => {
    expect(reader).toContain("(reason IS NOT NULL) AS has_reason");
    expect(reader).toContain("(note IS NOT NULL) AS has_note");
    expect(reader).toContain("(consent_ref IS NOT NULL) AS present");
  });

  test("it only reads: no write statement", () => {
    expect(reader).not.toMatch(/\b(INSERT INTO|UPDATE awcms|DELETE FROM)\b/);
  });

  test("the external customer reference is never selected, only its presence counted", () => {
    expect(reader).toContain(
      "(external_customer_ref IS NOT NULL) AS has_customer_ref"
    );
    expect(reader).not.toMatch(/\bexternal_customer_ref,/);
    expect(reader).not.toMatch(/externalCustomerRef:/);
  });

  test("every related lead id goes through the caller's scope decision", () => {
    expect(reader).toContain(
      "canSeeLead: (otherLeadId: string) => Promise<boolean>"
    );
    expect(reader).toContain("await canSeeLead(row.absorbed_lead_id)");
    expect(reader).toContain("await canSeeLead(view.mergedIntoLeadId)");
    expect(source(ROUTE)).toMatch(
      /leadVisible\(scopeActor, CRM_LEADS_GUARDS\.subjectExportLeads/
    );
  });

  test("every omission is named in `withheld`", () => {
    for (const key of [
      "staff_note_text",
      "contact_point_values",
      "staff_identifiers",
      "free_text",
      "external_customer_ref"
    ]) {
      expect(reader).toContain(`key: "${key}"`);
    }
  });
});
