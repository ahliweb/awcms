/**
 * Pure contract tests for `contact_link_evidence` (Issue #1500, owner decision
 * K19.9, ADR-0148 section 6 and I7). No database.
 *
 * The method list is CLOSED. A further method is an amendment of ADR-0148 section
 * 6 and fails here until the ADR and this pin are changed together.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { crmLeadsModule } from "../src/modules/crm-leads/module";
import {
  CALLER_REVOKE_REASONS,
  CONTACT_LINK_METHODS,
  CONTACT_LINK_REVOKE_REASONS,
  decodeContactLinkCursor,
  encodeContactLinkCursor,
  isProfileLinkMethod,
  maskContactRef,
  validateListContactLinksQuery,
  validateRecordContactLink,
  validateRevokeContactLink
} from "../src/modules/crm-leads/domain/contact-link-evidence";

const ROOT = join(import.meta.dir, "..");
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");

const LEAD = "11111111-1111-4111-8111-111111111111";
const ACCOUNT = "22222222-2222-4222-8222-222222222222";
const NOW = new Date("2026-12-01T10:00:00.000Z");

const VALID = {
  leadId: LEAD,
  channelAccountId: ACCOUNT,
  contactRef: "contact:abc-123",
  method: "first_party_form",
  provenanceRef: "submission:42",
  occurredAt: "2026-12-01T09:59:00.000Z"
};

function sqlCheckedMethods(): string[] {
  const sql = read("sql/1007_awcms_contact_link_evidence_staff_methods.sql");
  const match = sql.match(
    /awcms_contact_link_evidence_method_check\s+CHECK \(method IN \(([^)]*)\)\)/
  );

  expect(match).not.toBeNull();

  return [...match![1]!.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]!);
}

describe("contact_link_evidence contract (Issue #1500)", () => {
  test("the method list is closed: exactly the four ADR-0148 section 6 methods, in code and in the CHECK", () => {
    // ADR-0148 section 6. Adding a method needs an ADR amendment FIRST.
    expect([...CONTACT_LINK_METHODS].sort()).toEqual([
      "first_party_form",
      "lead_created_from_conversation",
      "reply_to_addressed_message",
      "staff_selected_existing_lead"
    ]);
    expect(sqlCheckedMethods().sort()).toEqual(
      [...CONTACT_LINK_METHODS].sort()
    );
  });

  test("a canonical profile rests on the customer's own act only (ADR-0153 N2)", () => {
    expect(
      CONTACT_LINK_METHODS.filter((method) => !isProfileLinkMethod(method))
    ).toEqual([
      "lead_created_from_conversation",
      "staff_selected_existing_lead"
    ]);
  });

  test("a method outside the list is refused, and the error names the field, never the value", () => {
    for (const method of [
      "fuzzy_name_match",
      "shared_contact",
      "username_match",
      "probabilistic",
      "",
      42,
      null
    ]) {
      const result = validateRecordContactLink({ ...VALID, method }, NOW);

      expect(result.valid).toBe(false);

      if (!result.valid) {
        expect(result.errors.map((e) => e.field)).toContain("method");
        expect(JSON.stringify(result.errors)).not.toContain("fuzzy_name_match");
      }
    }

    for (const method of CONTACT_LINK_METHODS) {
      expect(validateRecordContactLink({ ...VALID, method }, NOW).valid).toBe(
        true
      );
    }
  });

  test("validation is closed: unknown fields, free text, non-opaque references and a future proof are refused", () => {
    const cases: [string, Record<string, unknown>][] = [
      ["note", { ...VALID, note: "free text" }],
      ["contactRef", { ...VALID, contactRef: "+62 812 3456 7890" }],
      ["contactRef", { ...VALID, contactRef: "person@example.com" }],
      ["contactRef", { ...VALID, contactRef: "" }],
      ["provenanceRef", { ...VALID, provenanceRef: "a".repeat(129) }],
      ["leadId", { ...VALID, leadId: "not-a-uuid" }],
      ["channelAccountId", { ...VALID, channelAccountId: undefined }],
      ["occurredAt", { ...VALID, occurredAt: "2026-12-01T10:30:00.000Z" }],
      ["occurredAt", { ...VALID, occurredAt: "yesterday" }]
    ];

    for (const [field, body] of cases) {
      const result = validateRecordContactLink(body, NOW);

      expect(result.valid).toBe(false);

      if (!result.valid) {
        expect(result.errors.map((e) => e.field)).toContain(field);
        // No identifier is echoed.
        expect(JSON.stringify(result.errors)).not.toContain("example.com");
        expect(JSON.stringify(result.errors)).not.toContain("812");
      }
    }

    expect(validateRecordContactLink("x", NOW).valid).toBe(false);
    expect(validateRecordContactLink(null, NOW).valid).toBe(false);
    // Four minutes of skew is accepted, one inside the CHECK's five, so a
    // clock slightly behind the database's never meets the CHECK.
    expect(
      validateRecordContactLink(
        { ...VALID, occurredAt: "2026-12-01T10:04:00.000Z" },
        NOW
      ).valid
    ).toBe(true);
    expect(
      validateRecordContactLink(
        { ...VALID, occurredAt: "2026-12-01T10:04:01.000Z" },
        NOW
      ).valid
    ).toBe(false);
  });

  test("revoke reasons are closed; `lead_anonymized` belongs to the erasure alone", () => {
    expect([...CONTACT_LINK_REVOKE_REASONS].sort()).toEqual([
      "customer_request",
      "lead_anonymized",
      "no_longer_valid",
      "wrong_person"
    ]);
    expect(CALLER_REVOKE_REASONS).not.toContain("lead_anonymized");

    const sql = read("sql/464_awcms_contact_link_evidence_schema.sql");

    for (const reason of CONTACT_LINK_REVOKE_REASONS) {
      expect(sql).toContain(`'${reason}'`);
    }

    expect(validateRevokeContactLink({ reason: "lead_anonymized" }).valid).toBe(
      false
    );
    expect(validateRevokeContactLink({ reason: "free text" }).valid).toBe(
      false
    );
    expect(
      validateRevokeContactLink({ reason: "wrong_person", x: 1 }).valid
    ).toBe(false);
    expect(validateRevokeContactLink({ reason: "wrong_person" }).valid).toBe(
      true
    );
  });

  test("the schema holds no free text and no contact value, is FORCE-RLS tenant-scoped, and has no DELETE path", () => {
    const sql = read("sql/464_awcms_contact_link_evidence_schema.sql");
    const code = sql
      .split("\n")
      .filter((line) => !line.trim().startsWith("--"))
      .join("\n");

    expect(code).toContain(
      "ALTER TABLE awcms_contact_link_evidence ENABLE ROW LEVEL SECURITY"
    );
    expect(code).toContain(
      "ALTER TABLE awcms_contact_link_evidence FORCE ROW LEVEL SECURITY"
    );
    expect(code).toContain(
      "tenant_id = current_setting('app.current_tenant_id')::uuid"
    );
    expect(code).toContain(
      "REVOKE DELETE, TRUNCATE ON awcms_contact_link_evidence FROM awcms_app"
    );
    expect(code).toContain(
      "REVOKE ALL ON awcms_contact_link_evidence FROM awcms_worker"
    );
    // The only worker grant: two metadata columns, no key, no contact reference.
    expect(
      [...code.matchAll(/GRANT [^;]*TO awcms_worker/g)].map((m) => m[0])
    ).toEqual([
      "GRANT SELECT (tenant_id, recorded_at) ON awcms_contact_link_evidence TO awcms_worker"
    ]);
    expect(code).toContain("BEFORE UPDATE OR DELETE");
    // TRUNCATE is a statement event: it needs its own statement-level trigger.
    expect(code).toMatch(
      /CREATE TRIGGER awcms_contact_link_evidence_no_truncate\s+BEFORE TRUNCATE ON awcms_contact_link_evidence\s+FOR EACH STATEMENT EXECUTE FUNCTION awcms_contact_link_evidence_guard\(\)/
    );
    expect(code).toContain("IF TG_OP IN ('DELETE', 'TRUNCATE')");

    for (const column of [
      "note",
      "comment",
      "message",
      "body",
      "display_name",
      "email",
      "phone"
    ]) {
      expect(new RegExp(`^\\s+${column}\\b`, "m").test(code)).toBe(false);
    }
  });

  test("the module declares exactly the three permissions sql/465 seeds, the descriptors, and no route lacks its guard", () => {
    const declared = (crmLeadsModule.permissions ?? [])
      .filter((p) => p.activityCode === "contact_links")
      .map((p) => p.action)
      .sort();

    expect(declared).toEqual(["create", "read", "revoke"]);

    const seed = read("sql/465_awcms_contact_link_evidence_permissions.sql");

    for (const action of declared) {
      expect(seed).toContain(`('crm_leads', 'contact_links', '${action}',`);
    }

    expect(
      (crmLeadsModule.subjectData ?? []).some(
        (d) => d.tableName === "awcms_contact_link_evidence"
      )
    ).toBe(true);
    expect(
      (crmLeadsModule.dataLifecycle ?? []).some(
        (d) => d.tableName === "awcms_contact_link_evidence"
      )
    ).toBe(true);

    const routes: [string, string][] = [
      ["index.ts", "readContactLinks"],
      ["index.ts", "createContactLinks"],
      ["[id]/index.ts", "readContactLinks"],
      ["[id]/revoke.ts", "revokeContactLinks"]
    ];

    for (const [file, guard] of routes) {
      expect(
        read(`src/pages/api/v1/crm-leads/contact-link-evidence/${file}`)
      ).toContain(`CRM_LEADS_GUARDS.${guard}`);
    }

    // Both mutations demand an Idempotency-Key and refuse a machine credential.
    for (const file of ["index.ts", "[id]/revoke.ts"]) {
      const text = read(
        `src/pages/api/v1/crm-leads/contact-link-evidence/${file}`
      );

      // The call and its early return, not merely the import: a machine
      // credential cannot record or revoke an identity linkage.
      expect(text).toMatch(
        /const refused = mutationRefusal\(context\.auth\);\s+if \(refused\) return refused;/
      );
      expect(text).toContain("prepareMutation");
      expect(text).toContain("runIdempotent");
    }
  });

  test("cursor and list query parsing", () => {
    const cursor = { createdAt: "2026-12-01T10:00:00.029058+00:00", id: LEAD };

    expect(
      decodeContactLinkCursor(
        encodeContactLinkCursor(cursor.createdAt, cursor.id)
      )
    ).toEqual(cursor);
    expect(decodeContactLinkCursor("###")).toBeNull();
    expect(decodeContactLinkCursor("x".repeat(201))).toBeNull();

    const ok = validateListContactLinksQuery(new URLSearchParams());

    expect(ok.valid && ok.value.status).toBe("live");
    expect(ok.valid && ok.value.limit).toBe(25);

    for (const query of [
      "limit=0",
      "limit=101",
      "status=bogus",
      "leadId=nope",
      "cursor=%23%23",
      "other=1"
    ]) {
      expect(
        validateListContactLinksQuery(new URLSearchParams(query)).valid
      ).toBe(false);
    }
  });

  test("the cursor keeps microseconds (the shared keyset helper), never a JS Date", () => {
    const text = "2026-12-01T10:00:00.029058+00:00";
    const decoded = decodeContactLinkCursor(
      encodeContactLinkCursor(text, LEAD)
    );

    expect(decoded?.createdAt).toBe(text);

    const directory = read(
      "src/modules/crm-leads/application/contact-link-evidence-directory.ts"
    );

    expect(directory).toContain('utcMicrosecondTextSql("recorded_at")');
    // The cursor is built from the microsecond text, not from the row's Date.
    expect(directory).toContain("createdAt: last.recorded_at_cursor!");
    expect(directory).not.toMatch(/createdAt: last\.recorded_at\.toISOString/);
  });

  test("contactRef is masked: first four, an ellipsis, last four; up to eight characters fully masked", () => {
    expect(maskContactRef(null)).toBeNull();
    expect(maskContactRef("contact:secretref-zebra-9")).toBe("cont…ra-9");
    expect(maskContactRef("abcdefghi")).toBe("abcd…fghi");
    expect(maskContactRef("abcdefgh")).toBe("****");
    expect(maskContactRef("a")).toBe("****");
    expect(maskContactRef("")).toBe("****");

    for (const ref of ["contact:secretref-zebra-9", "abcdefghi", "short"]) {
      expect(maskContactRef(ref)).not.toBe(ref);
      expect(maskContactRef(ref)!.length).toBeLessThan(ref.length + 1);
    }

    // The mask is applied where rows become API views.
    expect(
      read(
        "src/modules/crm-leads/application/contact-link-evidence-directory.ts"
      )
    ).toContain("contactRef: maskContactRef(row.contact_ref)");
  });
});
