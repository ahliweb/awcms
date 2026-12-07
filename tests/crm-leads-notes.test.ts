/**
 * Staff notes on a lead (Issue #1677): the pure parts. The behaviour against a
 * database is `tests/integration/crm-leads-notes*.integration.test.ts`.
 *
 * The owner's decision (6 December 2026): free text allowed with a bounded
 * length, erased with the lead's anonymisation, retained as the lead, and NEVER
 * in an event, an audit row or a log.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  CRM_LEADS_GUARDS,
  MAX_LEAD_NOTE_LENGTH,
  MAX_LIVE_NOTES_PER_LEAD
} from "../src/modules/crm-leads/domain/crm-leads-constants";
import { validateAddLeadNote } from "../src/modules/crm-leads/domain/crm-leads-validation";
import { crmLeadsModule } from "../src/modules/crm-leads/module";

const ROOT = join(import.meta.dir, "..");
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");

describe("validateAddLeadNote", () => {
  test("accepts text and trims it", () => {
    expect(validateAddLeadNote({ body: "  hello  " })).toEqual({
      valid: true,
      value: { body: "hello" }
    });
  });

  test("the limit is 2000 characters, and the database CHECK says the same number", () => {
    expect(MAX_LEAD_NOTE_LENGTH).toBe(2000);
    expect(validateAddLeadNote({ body: "a".repeat(2000) }).valid).toBe(true);
    expect(validateAddLeadNote({ body: "a".repeat(2001) }).valid).toBe(false);
    expect(read("sql/790_awcms_crm_lead_notes.sql")).toContain(
      `char_length(body) <= ${MAX_LEAD_NOTE_LENGTH}`
    );
  });

  test.each([
    ["not an object", "x"],
    ["array", []],
    ["missing body", {}],
    ["empty", { body: "" }],
    ["blank", { body: " \n\t " }],
    ["not a string", { body: 12 }],
    ["null", { body: null }],
    ["NUL character", { body: "a\u0000b" }],
    ["unknown field", { body: "ok", visibility: "all" }]
  ])("refuses %s", (_name, raw) => {
    expect(validateAddLeadNote(raw).valid).toBe(false);
  });

  test("an error never echoes the submitted text", () => {
    const result = validateAddLeadNote({ body: "secret\u0000text" });

    expect(result.valid).toBe(false);
    expect(JSON.stringify(result)).not.toContain("secret");
  });
});

describe("the guards, the permissions and the privileges", () => {
  test("three permissions of their own, declared by the module and seeded by sql/791", () => {
    const declared = (crmLeadsModule.permissions ?? [])
      .filter((p) => p.activityCode === "notes")
      .map((p) => p.action)
      .sort();
    const seed = read("sql/791_awcms_crm_lead_notes_permissions.sql");

    expect(declared).toEqual(["create", "delete", "read"]);
    expect(CRM_LEADS_GUARDS.readNotes).toEqual({
      moduleKey: "crm_leads",
      activityCode: "notes",
      action: "read"
    });
    expect(CRM_LEADS_GUARDS.createNotes.action).toBe("create");
    expect(CRM_LEADS_GUARDS.deleteNotes.action).toBe("delete");

    for (const action of declared) {
      expect(seed).toContain(`('crm_leads', 'notes', '${action}',`);
    }
  });

  test("awcms_app may not DELETE a note, and the table is declared with exactly its grants", () => {
    const entry = (crmLeadsModule.expectedPrivileges ?? []).find(
      (e) => e.table === "awcms_crm_lead_notes"
    );

    expect(entry?.appMay).toEqual(["SELECT", "INSERT", "UPDATE"]);

    const sql = read("sql/790_awcms_crm_lead_notes.sql");

    expect(sql).toContain(
      "REVOKE DELETE, TRUNCATE ON awcms_crm_lead_notes FROM awcms_app"
    );
    expect(sql).toContain(
      "REVOKE ALL ON awcms_crm_lead_notes FROM awcms_worker"
    );
    expect(sql).toContain("FORCE ROW LEVEL SECURITY");
    expect(sql).toContain("BEFORE UPDATE OR DELETE ON awcms_crm_lead_notes");
  });

  test("the table's text column is declared as redacted subject data, and the bound is a number the code and README agree on", () => {
    const entry = (crmLeadsModule.subjectData ?? []).find(
      (e) => e.tableName === "awcms_crm_lead_notes"
    );

    expect(entry?.redactedColumns).toEqual(["body"]);
    expect(MAX_LIVE_NOTES_PER_LEAD).toBe(200);
  });
});

describe("the free text stays out of audit rows and replies", () => {
  const routes = [
    "src/pages/api/v1/crm-leads/leads/[id]/notes/index.ts",
    "src/pages/api/v1/crm-leads/leads/[id]/notes/[noteId].ts"
  ].map(read);

  test("no audit call names the text, and no write answers with it", () => {
    for (const source of routes) {
      for (const block of source.match(/auditCrmLeads\([\s\S]*?\n {8}\}\);/g) ??
        []) {
        expect(block, block).not.toMatch(/\bbody\b/);
        expect(block).not.toMatch(/prepared\.input/);
      }
    }

    // The POST answers ids and the time.
    expect(routes[0]).toMatch(
      /body: \{\s*leadId: id,\s*noteId: result\.noteId,\s*createdAt: result\.createdAt\s*\}/
    );
    expect(routes[0]).not.toMatch(/body: \{[^}]*prepared\.input/);
  });

  test("anonymising erases the notes in the same function that erases the contact points", () => {
    const source = read("src/modules/crm-leads/application/lead-directory.ts");
    const start = source.indexOf("export async function anonymizeLead");
    const body = source.slice(start);

    expect(body).toContain("UPDATE awcms_crm_lead_notes");
    expect(body).toContain("erase_reason = 'lead_anonymized'");
    expect(body.indexOf("UPDATE awcms_crm_lead_notes")).toBeLessThan(
      body.indexOf("SET display_name = NULL")
    );
  });
});
