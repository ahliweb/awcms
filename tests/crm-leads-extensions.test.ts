/**
 * Typed lead extensions, NON-PII only (Issue #1679, ADR-0153 section 3 and open
 * question O9): the pure parts and the contract. The behaviour against a
 * database is `tests/integration/crm-leads-extensions*.integration.test.ts`.
 *
 * O9 is undecided; the recommendation (no `pii` extension in v1) is built
 * fail-closed, so this file pins that a PII declaration is refused in the
 * validator's companion, in the OpenAPI contract and in the migration.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";

import {
  CRM_LEADS_GUARDS,
  EXTENSION_FIELD_TYPES,
  MAX_EXTENSION_ENUM_VALUES,
  MAX_EXTENSION_FIELDS_PER_TENANT,
  MAX_EXTENSION_VALUES_PER_REQUEST
} from "../src/modules/crm-leads/domain/crm-leads-constants";
import {
  checkExtensionValue,
  extensionPiiRefusal,
  validateCreateExtensionField,
  validateSetExtensionValues,
  validateUpdateExtensionField
} from "../src/modules/crm-leads/domain/crm-leads-validation";
import { crmLeadsModule } from "../src/modules/crm-leads/module";

const ROOT = join(import.meta.dir, "..");
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");

describe("validateCreateExtensionField", () => {
  test("an enum field needs its values, the others take none; there is no text type and no length cap (owner decision 2026-12-07, M2)", () => {
    expect([...EXTENSION_FIELD_TYPES]).toEqual([
      "number",
      "date",
      "boolean",
      "enum"
    ]);
    expect(
      validateCreateExtensionField({
        key: "tier",
        label: "Tier",
        type: "enum",
        enumValues: ["gold", "silver"],
        pii: false
      })
    ).toEqual({
      valid: true,
      value: {
        key: "tier",
        label: "Tier",
        type: "enum",
        enumValues: ["gold", "silver"],
        pii: false
      }
    });
    expect(
      validateCreateExtensionField({
        key: "budget",
        label: "Budget",
        type: "number",
        pii: false
      })
    ).toMatchObject({
      valid: true,
      value: { enumValues: null }
    });
  });

  test("free text is NOT an extension type, however it is spelled (it stays in the notes)", () => {
    for (const raw of [
      { key: "note", label: "N", type: "text", pii: false },
      { key: "note", label: "N", type: "text", maxLength: 80, pii: false },
      { key: "note", label: "N", type: "string", pii: false },
      { key: "note", label: "N", type: "TEXT", pii: false }
    ]) {
      expect(validateCreateExtensionField(raw).valid, JSON.stringify(raw)).toBe(
        false
      );
    }
  });

  test.each([
    ["no pii statement", { key: "tier", label: "T", type: "number" }],
    [
      "pii not a boolean",
      { key: "tier", label: "T", type: "number", pii: "no" }
    ],
    [
      "a cap on a number (there is no maxLength any more)",
      { key: "tier", label: "T", type: "number", maxLength: 5, pii: false }
    ],
    [
      "a cap on an enum",
      {
        key: "tier",
        label: "T",
        type: "enum",
        enumValues: ["a"],
        maxLength: 5,
        pii: false
      }
    ],
    [
      "enum without values",
      { key: "tier", label: "T", type: "enum", pii: false }
    ],
    [
      "values on a number",
      {
        key: "tier",
        label: "T",
        type: "number",
        enumValues: ["a"],
        pii: false
      }
    ],
    [
      "an empty enum",
      { key: "tier", label: "T", type: "enum", enumValues: [], pii: false }
    ],
    [
      "a duplicated enum value",
      {
        key: "tier",
        label: "T",
        type: "enum",
        enumValues: ["a", "a"],
        pii: false
      }
    ],
    [
      "an enum value with a space",
      { key: "tier", label: "T", type: "enum", enumValues: ["a b"], pii: false }
    ],
    [
      "too many enum values",
      {
        key: "tier",
        label: "T",
        type: "enum",
        enumValues: Array.from(
          { length: MAX_EXTENSION_ENUM_VALUES + 1 },
          (_, i) => `v${i}`
        ),
        pii: false
      }
    ],
    ["an unknown type", { key: "tier", label: "T", type: "json", pii: false }],
    ["a bad key", { key: "Tier", label: "T", type: "number", pii: false }],
    ["a one-letter key", { key: "t", label: "T", type: "number", pii: false }],
    [
      "an unknown field",
      { key: "tier", label: "T", type: "number", pii: false, scope: "office" }
    ],
    ["not an object", "x"]
  ])("refuses %s", (_name, raw) => {
    expect(validateCreateExtensionField(raw).valid).toBe(false);
  });

  test("a `pii: true` declaration is VALID in shape (the route refuses it as a PII extension, not as malformed)", () => {
    expect(
      validateCreateExtensionField({
        key: "tier",
        label: "T",
        type: "number",
        pii: true
      })
    ).toMatchObject({ valid: true, value: { pii: true } });
  });
});

describe("extensionPiiRefusal (O9, fail-closed)", () => {
  test("a declaration that says it holds personal data is refused", () => {
    expect(extensionPiiRefusal({ key: "tier", pii: true })).toBe(
      "declared_pii"
    );
  });

  test.each([
    "nik",
    "customer_nik",
    "npwp",
    "npwp_number",
    "date_of_birth",
    "birthdate",
    "contact_email",
    "mobile_phone",
    "home_address",
    "alamat_rumah",
    "monthly_salary",
    "bank_rekening",
    "passport_no"
  ])("a key that names personal data (%s) is refused", (key) => {
    expect(extensionPiiRefusal({ key, pii: false })).toBe("likely_pii_key");
  });

  test.each([
    "tier",
    "budget",
    "interest_level",
    "lead_score",
    "region_code",
    "preferred_channel",
    "renewal_date"
  ])("an ordinary key (%s) passes", (key) => {
    expect(extensionPiiRefusal({ key, pii: false })).toBeNull();
  });
});

describe("validateUpdateExtensionField", () => {
  test("only the label and the status, with expectedVersion; nothing else is a field", () => {
    expect(
      validateUpdateExtensionField({ expectedVersion: 1, status: "archived" })
    ).toEqual({
      valid: true,
      value: { expectedVersion: 1, status: "archived" }
    });
    for (const raw of [
      { expectedVersion: 1 },
      { label: "x" },
      { expectedVersion: 1, type: "text" },
      { expectedVersion: 1, key: "other" },
      { expectedVersion: 1, pii: true },
      { expectedVersion: 1, enumValues: ["a"] },
      { expectedVersion: 1, status: "deleted" }
    ]) {
      expect(validateUpdateExtensionField(raw).valid, JSON.stringify(raw)).toBe(
        false
      );
    }
  });
});

describe("validateSetExtensionValues", () => {
  test("1 to 50 entries, each a string, a number, a boolean or null", () => {
    expect(
      validateSetExtensionValues({
        values: { tier: "gold", budget: 5, active: true, gone: null }
      })
    ).toEqual({
      valid: true,
      value: { values: { tier: "gold", budget: 5, active: true, gone: null } }
    });
  });

  test.each([
    ["no values", {}],
    ["empty values", { values: {} }],
    ["values not an object", { values: [] }],
    ["an object value", { values: { tier: { a: 1 } } }],
    ["a list value", { values: { tier: [1] } }],
    ["a bad key", { values: { "Bad Key": 1 } }],
    [
      "too many entries",
      {
        values: Object.fromEntries(
          Array.from(
            { length: MAX_EXTENSION_VALUES_PER_REQUEST + 1 },
            (_, i) => [`key_${i}`, i]
          )
        )
      }
    ],
    ["an unknown field", { values: { tier: 1 }, extra: true }]
  ])("refuses %s", (_name, raw) => {
    expect(validateSetExtensionValues(raw).valid).toBe(false);
  });
});

describe("checkExtensionValue", () => {
  const enumField = {
    type: "enum",
    enumValues: ["gold", "silver"]
  } as const;
  const number = { type: "number", enumValues: null } as const;
  const date = { type: "date", enumValues: null } as const;
  const bool = { type: "boolean", enumValues: null } as const;
  // A declaration of a type the closed list no longer holds (a `text` row made
  // before the owner removed the type): it can be cleared and never set.
  const legacy = { type: "text", enumValues: null } as never;

  test("null clears, whatever the type", () => {
    for (const field of [enumField, number, date, bool, legacy]) {
      expect(checkExtensionValue(field, null)).toEqual({
        ok: true,
        clear: true
      });
    }
  });

  test("a declaration of a type outside the closed list takes no value (a legacy `text` row is inert, never a way to store free text)", () => {
    for (const value of ["free text", 5, true, "2026-12-01"]) {
      expect(checkExtensionValue(legacy, value)).toEqual({
        ok: false,
        reason: "wrong_type"
      });
    }
  });

  test("enum: a declared member only", () => {
    expect(checkExtensionValue(enumField, "gold")).toMatchObject({
      ok: true,
      column: "text",
      value: "gold"
    });
    expect(checkExtensionValue(enumField, "bronze")).toEqual({
      ok: false,
      reason: "not_in_enum"
    });
    expect(checkExtensionValue(enumField, 1)).toEqual({
      ok: false,
      reason: "wrong_type"
    });
  });

  test("number: finite, within 10^12", () => {
    expect(checkExtensionValue(number, 12.5)).toMatchObject({
      ok: true,
      column: "number",
      value: 12.5
    });
    expect(checkExtensionValue(number, 0)).toMatchObject({
      ok: true,
      value: 0
    });
    expect(checkExtensionValue(number, 1e13)).toEqual({
      ok: false,
      reason: "out_of_range"
    });
    expect(checkExtensionValue(number, Number.NaN)).toEqual({
      ok: false,
      reason: "wrong_type"
    });
    expect(checkExtensionValue(number, "5")).toEqual({
      ok: false,
      reason: "wrong_type"
    });
  });

  test("date: a real calendar day as YYYY-MM-DD", () => {
    expect(checkExtensionValue(date, "2026-02-28")).toMatchObject({
      ok: true,
      column: "date",
      value: "2026-02-28"
    });
    expect(checkExtensionValue(date, "2026-02-30")).toEqual({
      ok: false,
      reason: "invalid_date"
    });
    expect(checkExtensionValue(date, "2026-2-3")).toEqual({
      ok: false,
      reason: "invalid_date"
    });
    expect(checkExtensionValue(date, "2026-12-01T00:00:00Z")).toEqual({
      ok: false,
      reason: "invalid_date"
    });
    expect(checkExtensionValue(date, 20261201)).toEqual({
      ok: false,
      reason: "wrong_type"
    });
  });

  test("date: not before 1900 (a year PostgreSQL cannot hold is a refusal, never a 500)", () => {
    for (const day of ["0000-01-01", "0001-06-15", "1899-12-31"]) {
      expect(checkExtensionValue(date, day), day).toEqual({
        ok: false,
        reason: "invalid_date"
      });
    }

    expect(checkExtensionValue(date, "1900-01-01")).toMatchObject({
      ok: true,
      column: "date"
    });
  });

  test("boolean: a boolean only", () => {
    expect(checkExtensionValue(bool, false)).toMatchObject({
      ok: true,
      column: "boolean",
      value: false
    });
    expect(checkExtensionValue(bool, "true")).toEqual({
      ok: false,
      reason: "wrong_type"
    });
  });

  test("a refusal never carries the value", () => {
    expect(
      JSON.stringify(checkExtensionValue(enumField, "secret-not-a-member"))
    ).not.toContain("secret");
  });
});

describe("the contract: PII is refused in the migration, the API contract and the permission", () => {
  test("sql/810 refuses a pii declaration for every role; sql/822 closes the type list WITHOUT text and shapes value_text like an enum code", () => {
    const first = read("sql/810_awcms_crm_extensions.sql");
    const removal = read("sql/822_awcms_crm_extensions_no_text_type.sql");

    expect(first).toContain(
      "CONSTRAINT awcms_crm_extension_fields_no_pii_check CHECK (pii = false)"
    );
    expect(first).toContain("FORCE ROW LEVEL SECURITY");
    expect(removal).toContain(
      "DROP CONSTRAINT IF EXISTS awcms_crm_extension_fields_type_check"
    );
    for (const type of EXTENSION_FIELD_TYPES) {
      expect(removal).toContain(`'${type}'`);
    }
    expect(removal).not.toMatch(/IN \([^)]*'text'/);
    expect(removal).toContain("value_text ~ '^[a-z0-9_-]{1,40}$'");
  });

  test("the OpenAPI request and the field schema declare `pii` as false only", () => {
    const spec = parseYaml(
      read("openapi/modules/crm-leads.openapi.yaml")
    ) as any;
    const post = spec.paths["/api/v1/crm-leads/extension-fields"].post;
    const body = post.requestBody.content["application/json"].schema;

    expect(body.required).toContain("pii");
    expect(body.properties.pii.enum).toEqual([false]);
    expect(body.additionalProperties).toBe(false);
    expect(
      spec.components.schemas.CrmExtensionField.properties.pii.enum
    ).toEqual([false]);
    // No `text` type and no length cap (owner decision 2026-12-07, M2).
    expect(spec.components.schemas.CrmExtensionFieldType.enum).toEqual([
      ...EXTENSION_FIELD_TYPES
    ]);
    expect(spec.components.schemas.CrmExtensionFieldType.enum).not.toContain(
      "text"
    );
    expect(body.properties.maxLength).toBeUndefined();
    expect(
      spec.components.schemas.CrmExtensionField.properties.maxLength
    ).toBeUndefined();
    expect(Object.keys(post.responses)).toContain("422");
    expect(post.responses["422"].description).toContain(
      "PII_EXTENSION_NOT_ALLOWED"
    );
    // The routes of the feature are documented.
    for (const [path, method] of [
      ["/api/v1/crm-leads/extension-fields", "get"],
      ["/api/v1/crm-leads/extension-fields/{id}", "patch"],
      ["/api/v1/crm-leads/leads/{id}/extensions", "get"],
      ["/api/v1/crm-leads/leads/{id}/extensions", "put"]
    ] as const) {
      expect(spec.paths[path][method], `${method} ${path}`).toBeDefined();
    }
  });

  test("extensions.configure is declared by the module and seeded by sql/811; the table is declared with its grants", () => {
    expect(CRM_LEADS_GUARDS.configureExtensions).toEqual({
      moduleKey: "crm_leads",
      activityCode: "extensions",
      action: "configure"
    });
    expect(
      (crmLeadsModule.permissions ?? []).some(
        (p) => p.activityCode === "extensions" && p.action === "configure"
      )
    ).toBe(true);
    expect(read("sql/811_awcms_crm_extensions_permissions.sql")).toContain(
      "('crm_leads', 'extensions', 'configure',"
    );

    const privileges = new Map(
      (crmLeadsModule.expectedPrivileges ?? []).map((e) => [e.table, e.appMay])
    );

    expect(privileges.get("awcms_crm_extension_fields")).toEqual([
      "SELECT",
      "INSERT",
      "UPDATE"
    ]);
    expect(privileges.get("awcms_crm_lead_extensions")).toEqual([
      "SELECT",
      "INSERT",
      "UPDATE"
    ]);
    expect(MAX_EXTENSION_FIELDS_PER_TENANT).toBe(50);
  });

  test("the migration seeds nothing: extension keys are the tenant's data (ADR-0153 L2)", () => {
    expect(read("sql/810_awcms_crm_extensions.sql")).not.toMatch(
      /INSERT INTO awcms_crm_extension_fields/i
    );
  });

  test("anonymising clears the values in the function that erases the contact points", () => {
    const source = read("src/modules/crm-leads/application/lead-directory.ts");
    const body = source.slice(
      source.indexOf("export async function anonymizeLead")
    );

    expect(body).toContain("UPDATE awcms_crm_lead_extensions");
    expect(body.indexOf("UPDATE awcms_crm_lead_extensions")).toBeLessThan(
      body.indexOf("SET display_name = NULL")
    );
  });
});
