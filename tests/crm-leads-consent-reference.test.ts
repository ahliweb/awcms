/**
 * The opaque consent reference of a lead (Issue #1676, ADR-0153 N3, owner
 * decision of 6 December 2026). Pure tests, no database:
 *
 * - the request is a closed shape and every field has the database's pattern;
 * - the event payload carries ids and the opaque reference, never a status;
 * - the module has NO consent status anywhere (migration, port, payload,
 *   AsyncAPI schema);
 * - the contract is registered: capability version, family manifest,
 *   descriptor, event registry, AsyncAPI;
 * - nothing in the repository can WRITE a reference except the port adapter:
 *   no HTTP route, job or consumer reaches it (fail closed by construction).
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { CAPABILITY_CONTRACT_VERSIONS } from "../src/modules/_shared/capability-contract-versions";
import {
  CONSENT_AUTHORITY_KEY_PATTERN,
  CONSENT_REFERENCE_PATTERN,
  validateConsentReferenceRequest
} from "../src/modules/crm-leads/domain/consent-reference";
import {
  CRM_LEAD_CONSENT_CHANGED_EVENT_TYPE,
  CRM_LEADS_EVENT_TYPES
} from "../src/modules/crm-leads/domain/crm-leads-constants";
import { buildLeadConsentChangedPayload } from "../src/modules/crm-leads/domain/crm-leads-events";
import { DOMAIN_EVENT_TYPE_REGISTRY } from "../src/modules/domain-event-runtime/domain/event-type-registry";
import { crmLeadsModule } from "../src/modules/crm-leads/module";

const ROOT = join(import.meta.dir, "..");
const LEAD = "11111111-1111-4111-8111-111111111111";
const NOW = new Date("2026-12-16T10:00:00Z");

function request(overrides: Record<string, unknown> = {}) {
  return {
    leadId: LEAD,
    authorityKey: "commerce",
    changeRef: "chg-0001",
    reference: "consent:rec-42",
    occurredAt: new Date("2026-12-16T09:59:00Z"),
    ...overrides
  };
}

function filesUnder(dir: string): string[] {
  const out: string[] = [];

  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);

    if (statSync(path).isDirectory()) out.push(...filesUnder(path));
    else out.push(path);
  }

  return out;
}

describe("consent reference request validation (Issue #1676)", () => {
  test("accepts exactly the five fields, lowercasing the lead id", () => {
    const result = validateConsentReferenceRequest(
      request({ leadId: LEAD.toUpperCase() }),
      NOW
    );

    expect(result.valid).toBe(true);

    if (result.valid) {
      expect(result.value.leadId).toBe(LEAD);
      expect(Object.keys(result.value).sort()).toEqual([
        "authorityKey",
        "changeRef",
        "leadId",
        "occurredAt",
        "reference"
      ]);
    }
  });

  test("a null reference clears; an absent one is refused", () => {
    expect(
      validateConsentReferenceRequest(request({ reference: null }), NOW).valid
    ).toBe(true);

    const missing = request();

    delete (missing as Record<string, unknown>).reference;

    expect(validateConsentReferenceRequest(missing, NOW).valid).toBe(false);
    expect(
      validateConsentReferenceRequest(request({ reference: undefined }), NOW)
        .valid
    ).toBe(false);
  });

  test("refuses every field that could carry a status, a purpose or a person", () => {
    for (const extra of [
      "status",
      "consentStatus",
      "granted",
      "purpose",
      "channel",
      "email",
      "displayName"
    ]) {
      expect(
        validateConsentReferenceRequest(request({ [extra]: "x" }), NOW).valid
      ).toBe(false);
    }
  });

  test("refuses a reference that is not an opaque id, without echoing it", () => {
    for (const bad of [
      "person@example.test",
      "has space",
      "x".repeat(129),
      "",
      "a/b",
      "ref\n",
      42
    ]) {
      const result = validateConsentReferenceRequest(
        request({ reference: bad }),
        NOW
      );

      expect(result.valid).toBe(false);

      if (!result.valid) {
        expect(JSON.stringify(result.errors)).not.toContain("example.test");
      }
    }

    expect(CONSENT_REFERENCE_PATTERN.test("x".repeat(128))).toBe(true);
  });

  test("the authority key is a lowercase code and the change id an opaque id", () => {
    for (const bad of [
      "Commerce",
      "a",
      "1commerce",
      "com merce",
      "x".repeat(64)
    ]) {
      expect(
        validateConsentReferenceRequest(request({ authorityKey: bad }), NOW)
          .valid
      ).toBe(false);
    }

    for (const bad of ["", "has space", "x".repeat(129), "a@b"]) {
      expect(
        validateConsentReferenceRequest(request({ changeRef: bad }), NOW).valid
      ).toBe(false);
    }

    expect(CONSENT_AUTHORITY_KEY_PATTERN.test("awcms-one.commerce")).toBe(true);
  });

  test("the lead id must be a UUID", () => {
    for (const bad of ["", "not-a-uuid", 1, null]) {
      expect(
        validateConsentReferenceRequest(request({ leadId: bad }), NOW).valid
      ).toBe(false);
    }
  });

  test("occurredAt must be a real date, not in the future, not before 1900", () => {
    expect(
      validateConsentReferenceRequest(
        request({ occurredAt: "2026-12-16T09:59:00Z" }),
        NOW
      ).valid
    ).toBe(false);
    expect(
      validateConsentReferenceRequest(
        request({ occurredAt: new Date("nope") }),
        NOW
      ).valid
    ).toBe(false);
    // 4 minutes ahead is inside the skew, 6 is not: a future instant would
    // poison the watermark and refuse every later, legitimate change.
    expect(
      validateConsentReferenceRequest(
        request({ occurredAt: new Date(NOW.getTime() + 4 * 60_000) }),
        NOW
      ).valid
    ).toBe(true);
    expect(
      validateConsentReferenceRequest(
        request({ occurredAt: new Date(NOW.getTime() + 6 * 60_000) }),
        NOW
      ).valid
    ).toBe(false);
    expect(
      validateConsentReferenceRequest(
        request({ occurredAt: new Date("1850-01-01T00:00:00Z") }),
        NOW
      ).valid
    ).toBe(false);
  });

  test("a non-object request is refused", () => {
    for (const bad of [null, "x", 1, [LEAD]]) {
      expect(validateConsentReferenceRequest(bad as never, NOW).valid).toBe(
        false
      );
    }
  });
});

describe("lead.consent_changed payload (Issue #1676)", () => {
  const payload = buildLeadConsentChangedPayload({
    leadId: LEAD,
    reference: "consent:rec-42",
    authorityKey: "commerce",
    changeRef: "chg-0001",
    occurredAt: new Date("2026-12-16T09:59:00Z"),
    recordedAt: new Date("2026-12-16T10:00:00Z")
  });

  test("carries ids, the opaque reference and the times, and the envelope", () => {
    expect(payload).toEqual({
      contractVersion: "1",
      leadId: LEAD,
      reference: "consent:rec-42",
      authorityKey: "commerce",
      changeRef: "chg-0001",
      occurredAt: "2026-12-16T09:59:00.000Z",
      recordedAt: "2026-12-16T10:00:00.000Z",
      privacyClass: "pseudonymous"
    });
  });

  test("a cleared reference is null, not a status", () => {
    const cleared = buildLeadConsentChangedPayload({
      leadId: LEAD,
      reference: null,
      authorityKey: "commerce",
      changeRef: "chg-0002",
      occurredAt: new Date("2026-12-16T09:59:00Z"),
      recordedAt: new Date("2026-12-16T10:00:00Z")
    });

    expect(cleared.reference).toBeNull();
  });

  test("has no consent status, purpose, channel or person field", () => {
    const keys = Object.keys(payload).join(",").toLowerCase();

    for (const forbidden of [
      "status",
      "granted",
      "purpose",
      "channel",
      "name",
      "email",
      "phone",
      "note",
      "contactable"
    ]) {
      expect(keys).not.toContain(forbidden);
    }
  });
});

describe("the module stores a reference and never a consent (ADR-0153 N3)", () => {
  test("sql/951 adds exactly the five reference columns, no status", () => {
    const sql = readFileSync(
      join(ROOT, "sql/951_awcms_crm_leads_consent_reference.sql"),
      "utf8"
    );
    const code = sql
      .split("\n")
      .filter((line) => !line.trim().startsWith("--"))
      .join("\n");
    const added = [...code.matchAll(/ADD COLUMN IF NOT EXISTS (\w+) /g)].map(
      (m) => m[1]
    );

    expect(added).toEqual([
      "consent_ref",
      "consent_ref_authority",
      "consent_ref_change_ref",
      "consent_ref_occurred_at",
      "consent_ref_recorded_at"
    ]);
    expect(code).not.toMatch(/consent_status|contactable|granted|purpose/i);
    // No new table, no new grant, no definer: the privilege surface is the
    // table's own, so no readiness pin changes.
    expect(code).not.toMatch(
      /CREATE TABLE|GRANT |SECURITY DEFINER|CREATE ROLE/i
    );
  });

  test("the AsyncAPI payload schema has no status field and pins the reference shape", () => {
    const asyncapi = readFileSync(
      join(ROOT, "asyncapi/awcms-domain-events.asyncapi.yaml"),
      "utf8"
    );
    const start = asyncapi.indexOf("    CrmLeadConsentChanged:");
    const schema = asyncapi.slice(
      start,
      asyncapi.indexOf("    OmnichannelInboxContactReplied:", start)
    );
    // The property list only: the description says what the field is NOT.
    const block = schema.slice(schema.indexOf("      properties:"));

    expect(start).toBeGreaterThan(0);
    expect(block).toContain("reference:");
    expect(block).toContain("nullable: true");
    expect(block).not.toMatch(/status|granted|purpose|channel|email|name:/i);
    expect(block).toContain(
      "privacyClass: { type: string, enum: [pseudonymous] }"
    );
  });

  test("the contract is registered everywhere it must be", () => {
    expect(CRM_LEADS_EVENT_TYPES).toContain(
      CRM_LEAD_CONSENT_CHANGED_EVENT_TYPE
    );
    expect(CRM_LEAD_CONSENT_CHANGED_EVENT_TYPE).toBe(
      "awcms.crm_leads.lead.consent_changed"
    );
    expect(crmLeadsModule.events?.publishes).toContain(
      CRM_LEAD_CONSENT_CHANGED_EVENT_TYPE
    );
    expect(
      DOMAIN_EVENT_TYPE_REGISTRY.some(
        (entry) =>
          entry.eventType === CRM_LEAD_CONSENT_CHANGED_EVENT_TYPE &&
          entry.eventVersion === "1.0"
      )
    ).toBe(true);
    expect(crmLeadsModule.capabilities?.provides).toContain(
      "lead_consent_reference"
    );
    expect(CAPABILITY_CONTRACT_VERSIONS.lead_consent_reference).toBe("1.0.0");
    expect(
      readFileSync(join(ROOT, "awcms-family-compatibility.yaml"), "utf8")
    ).toContain('lead_consent_reference: "1.0.0"');
  });

  test("the five columns are erased with the person: declared as redacted", () => {
    const leads = (crmLeadsModule.subjectData ?? []).find(
      (descriptor) => descriptor.tableName === "awcms_crm_leads"
    );

    expect(leads?.redactedColumns).toEqual(
      expect.arrayContaining([
        "consent_ref",
        "consent_ref_authority",
        "consent_ref_change_ref",
        "consent_ref_occurred_at",
        "consent_ref_recorded_at"
      ])
    );
  });
});

describe("nothing can write a reference but the port adapter (fail closed)", () => {
  const WRITER_SYMBOLS = [
    "recordLeadConsentReference",
    "createLeadConsentReferencePortAdapter",
    "consent-reference-directory",
    "lead-consent-reference-port-adapter"
  ];
  const ALLOWED_WRITER_FILES = new Set([
    "src/modules/crm-leads/application/consent-reference-directory.ts",
    "src/modules/crm-leads/application/lead-consent-reference-port-adapter.ts"
  ]);

  test("no route, page, script, job or other module references the writer", () => {
    const roots = ["src", "scripts"].map((dir) => join(ROOT, dir));
    const offenders: string[] = [];

    for (const root of roots) {
      for (const file of filesUnder(root)) {
        if (!/\.(ts|tsx|astro|mjs)$/.test(file)) continue;

        const relative = file.slice(ROOT.length + 1);

        if (ALLOWED_WRITER_FILES.has(relative)) continue;

        const text = readFileSync(file, "utf8");

        if (WRITER_SYMBOLS.some((symbol) => text.includes(symbol))) {
          offenders.push(relative);
        }
      }
    }

    expect(offenders).toEqual([]);
  });

  test("no HTTP route of crm_leads names a consent reference", () => {
    const routes = filesUnder(join(ROOT, "src/pages/api/v1/crm-leads"));

    expect(routes.length).toBeGreaterThan(10);

    for (const file of routes) {
      expect(readFileSync(file, "utf8")).not.toMatch(
        /consent_ref|consentRef|ConsentReference/
      );
    }
  });

  test("the module declares no permission for it (there is no operator path)", () => {
    for (const permission of crmLeadsModule.permissions ?? []) {
      expect(permission.activityCode).not.toContain("consent");
    }
  });
});
