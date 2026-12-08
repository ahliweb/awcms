/**
 * Business milestones (Issue #1680, ADR-0153 section 3): the pure parts. The
 * behaviour against a database is
 * `tests/integration/crm-leads-milestones*.integration.test.ts`.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  CRM_LEADS_GUARDS,
  MAX_MILESTONES_PER_LEAD,
  MAX_MILESTONE_TYPES_PER_TENANT
} from "../src/modules/crm-leads/domain/crm-leads-constants";
import {
  validateCreateMilestoneType,
  validateRecordMilestone,
  validateUpdateMilestoneType
} from "../src/modules/crm-leads/domain/crm-leads-validation";
import { crmLeadsModule } from "../src/modules/crm-leads/module";

const ROOT = join(import.meta.dir, "..");
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");
const NOW = new Date("2026-12-07T10:00:00Z");
const TYPE = "11111111-1111-4111-8111-111111111111";

describe("validateCreateMilestoneType", () => {
  test("a code and a label; the evidence flag defaults to false", () => {
    expect(
      validateCreateMilestoneType({
        code: "proposal-sent",
        label: " Proposal sent "
      })
    ).toEqual({
      valid: true,
      value: {
        code: "proposal-sent",
        label: "Proposal sent",
        requiresEvidence: false
      }
    });
    expect(
      validateCreateMilestoneType({
        code: "signed",
        label: "Signed",
        requiresEvidence: true
      })
    ).toMatchObject({ valid: true, value: { requiresEvidence: true } });
  });

  test.each([
    ["not an object", "x"],
    ["no code", { label: "x" }],
    ["no label", { code: "ab" }],
    ["upper-case code", { code: "Signed", label: "x" }],
    ["code too short", { code: "a", label: "x" }],
    ["code too long", { code: `a${"b".repeat(40)}`, label: "x" }],
    ["code with a space", { code: "a b", label: "x" }],
    ["blank label", { code: "ab", label: "  " }],
    ["label too long", { code: "ab", label: "x".repeat(121) }],
    [
      "evidence flag not a boolean",
      { code: "ab", label: "x", requiresEvidence: "yes" }
    ],
    ["unknown field", { code: "ab", label: "x", scope: "office" }]
  ])("refuses %s", (_name, raw) => {
    expect(validateCreateMilestoneType(raw).valid).toBe(false);
  });
});

describe("validateUpdateMilestoneType", () => {
  test("needs expectedVersion and at least one change; the code is not a field", () => {
    expect(
      validateUpdateMilestoneType({ expectedVersion: 2, status: "archived" })
    ).toEqual({
      valid: true,
      value: { expectedVersion: 2, status: "archived" }
    });
    expect(validateUpdateMilestoneType({ expectedVersion: 2 }).valid).toBe(
      false
    );
    expect(validateUpdateMilestoneType({ label: "x" }).valid).toBe(false);
    expect(
      validateUpdateMilestoneType({ expectedVersion: 1, code: "other" }).valid
    ).toBe(false);
    expect(
      validateUpdateMilestoneType({ expectedVersion: 1, status: "deleted" })
        .valid
    ).toBe(false);
    expect(
      validateUpdateMilestoneType({ expectedVersion: 0, label: "x" }).valid
    ).toBe(false);
  });
});

describe("validateRecordMilestone", () => {
  test("a type, optionally a time and an opaque reference; the time defaults to now", () => {
    expect(validateRecordMilestone({ milestoneTypeId: TYPE }, NOW)).toEqual({
      valid: true,
      value: { milestoneTypeId: TYPE, occurredAt: NOW, evidenceRef: null }
    });
    expect(
      validateRecordMilestone(
        {
          milestoneTypeId: TYPE,
          occurredAt: "2026-12-01T00:00:00Z",
          evidenceRef: "doc:42"
        },
        NOW
      )
    ).toMatchObject({ valid: true, value: { evidenceRef: "doc:42" } });
  });

  test.each([
    ["no type", {}],
    ["type not a uuid", { milestoneTypeId: "nope" }],
    [
      "a future time",
      { milestoneTypeId: TYPE, occurredAt: "2027-01-01T00:00:00Z" }
    ],
    [
      "a time with no zone",
      { milestoneTypeId: TYPE, occurredAt: "2026-12-01T00:00:00" }
    ],
    [
      "a reference with an @ (looks like an e-mail)",
      { milestoneTypeId: TYPE, evidenceRef: "a@b.c" }
    ],
    [
      "a reference with a space",
      { milestoneTypeId: TYPE, evidenceRef: "doc 42" }
    ],
    [
      "a reference too long",
      { milestoneTypeId: TYPE, evidenceRef: "a".repeat(129) }
    ],
    ["unknown field", { milestoneTypeId: TYPE, note: "free text" }]
  ])("refuses %s", (_name, raw) => {
    expect(validateRecordMilestone(raw, NOW).valid).toBe(false);
  });
});

describe("the permission, the privileges and the vocabulary", () => {
  test("milestones.configure is declared by the module and seeded by sql/801", () => {
    expect(CRM_LEADS_GUARDS.configureMilestones).toEqual({
      moduleKey: "crm_leads",
      activityCode: "milestones",
      action: "configure"
    });
    expect(
      (crmLeadsModule.permissions ?? []).some(
        (p) => p.activityCode === "milestones" && p.action === "configure"
      )
    ).toBe(true);
    expect(read("sql/801_awcms_crm_milestones_permissions.sql")).toContain(
      "('crm_leads', 'milestones', 'configure',"
    );
  });

  test("the bounds the code enforces are the ones the README and OpenAPI state", () => {
    expect(MAX_MILESTONE_TYPES_PER_TENANT).toBe(200);
    expect(MAX_MILESTONES_PER_LEAD).toBe(100);
  });

  test("the lead milestones are append-only except the evidence reference of an anonymised lead (sql/821); the types are never deleted", () => {
    const privileges = new Map(
      (crmLeadsModule.expectedPrivileges ?? []).map((e) => [e.table, e.appMay])
    );

    // UPDATE is granted only for the erasure; the trigger says which change.
    expect(privileges.get("awcms_crm_lead_milestones")).toEqual([
      "SELECT",
      "INSERT",
      "UPDATE"
    ]);
    expect(privileges.get("awcms_crm_milestone_types")).toEqual([
      "SELECT",
      "INSERT",
      "UPDATE"
    ]);

    const sql = read("sql/800_awcms_crm_milestones.sql");
    const erasure = read("sql/821_awcms_crm_milestones_evidence_erasure.sql");

    expect(sql).toContain(
      "BEFORE UPDATE OR DELETE ON awcms_crm_lead_milestones"
    );
    expect(sql).toContain("FORCE ROW LEVEL SECURITY");
    // The trigger keeps its name and its events; only its function changes.
    expect(erasure).toContain(
      "CREATE OR REPLACE TRIGGER awcms_crm_lead_milestones_immutable"
    );
    expect(erasure).toContain(
      "BEFORE UPDATE OR DELETE ON awcms_crm_lead_milestones"
    );
    expect(erasure).toContain("l.status = 'anonymized'");
    expect(erasure).toContain("NEW.evidence_ref IS NULL");
    expect(erasure).toContain("NEW.occurred_at = OLD.occurred_at");
    expect(erasure).toContain(
      "GRANT UPDATE ON awcms_crm_lead_milestones TO awcms_app"
    );
  });

  test("the migration seeds nothing: milestone codes are the tenant's data (ADR-0153 L2)", () => {
    const sql = read("sql/800_awcms_crm_milestones.sql");

    expect(sql).not.toMatch(/INSERT INTO awcms_crm_milestone_types/i);
  });
});
