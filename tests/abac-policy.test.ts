import { describe, expect, test } from "bun:test";

import {
  ABAC_DSL_VERSION,
  parseAbacCondition,
  validateAbacPolicyInput,
  validateAbacSimulationInput
} from "../src/modules/identity-access/domain/abac-policy";
import examplePolicies from "../fixtures/abac-example-policies.json";

describe("parseAbacCondition — structural validity", () => {
  test("accepts an empty allOf (vacuously true, the default backfill)", () => {
    expect(parseAbacCondition({ allOf: [] }).valid).toBe(true);
  });

  test("accepts nested allOf/anyOf/not composition", () => {
    const result = parseAbacCondition({
      allOf: [
        { anyOf: [{ attr: "resource.status", op: "eq", value: "draft" }] },
        { not: { attr: "env.ipTrusted", op: "eq", value: false } }
      ]
    });
    expect(result.valid).toBe(true);
  });

  test("rejects a composition node with more than one key", () => {
    const result = parseAbacCondition({
      allOf: [],
      anyOf: []
    });
    expect(result.valid).toBe(false);
  });

  test("rejects a non-object node", () => {
    expect(parseAbacCondition(null).valid).toBe(false);
    expect(parseAbacCondition("nope").valid).toBe(false);
    expect(parseAbacCondition([]).valid).toBe(false);
  });

  test("rejects a leaf with an unexpected extra key", () => {
    const result = parseAbacCondition({
      attr: "resource.status",
      op: "eq",
      value: "draft",
      extra: true
    });
    expect(result.valid).toBe(false);
  });
});

describe("parseAbacCondition — allow-list (fail-closed)", () => {
  test("rejects an unknown attribute", () => {
    const result = parseAbacCondition({
      attr: "subject.notAllowed",
      op: "eq",
      value: "x"
    });
    expect(result.valid).toBe(false);
    if (!result.valid) {
      expect(result.errors.join(" ")).toContain("unknown attribute");
    }
  });

  test("rejects an unknown operator", () => {
    const result = parseAbacCondition({
      attr: "resource.status",
      op: "regex",
      value: "x"
    });
    expect(result.valid).toBe(false);
    if (!result.valid) {
      expect(result.errors.join(" ")).toContain("unknown operator");
    }
  });

  test("rejects an unknown valueAttr", () => {
    const result = parseAbacCondition({
      attr: "resource.ownerTenantUserId",
      op: "eq",
      valueAttr: "subject.nope"
    });
    expect(result.valid).toBe(false);
  });

  // The allow-list is a plain object, so a naive `ABAC_ATTRIBUTES[attr]` /
  // `attr in ABAC_ATTRIBUTES` membership test would resolve inherited members
  // for prototype-chain keys and let them PASS the unknown-attribute check —
  // a fail-OPEN hole. Membership must be own-property only.
  const PROTOTYPE_KEYS = [
    "__proto__",
    "constructor",
    "prototype",
    "toString",
    "hasOwnProperty",
    "valueOf",
    "isPrototypeOf",
    "propertyIsEnumerable"
  ];

  for (const key of PROTOTYPE_KEYS) {
    test(`rejects prototype-chain key "${key}" as an unknown attribute`, () => {
      const result = parseAbacCondition({ attr: key, op: "exists" });
      expect(result.valid).toBe(false);
      if (!result.valid) {
        expect(result.errors.join(" ")).toContain("unknown attribute");
      }
    });

    test(`rejects prototype-chain key "${key}" as an unknown valueAttr`, () => {
      const result = parseAbacCondition({
        attr: "resource.ownerTenantUserId",
        op: "eq",
        valueAttr: key
      });
      expect(result.valid).toBe(false);
    });
  }
});

describe("parseAbacCondition — operator/type compatibility", () => {
  test("eq accepts a string literal on a string attribute", () => {
    expect(
      parseAbacCondition({ attr: "resource.status", op: "eq", value: "draft" })
        .valid
    ).toBe(true);
  });

  test("eq rejects a number literal on a string attribute", () => {
    expect(
      parseAbacCondition({ attr: "resource.status", op: "eq", value: 5 }).valid
    ).toBe(false);
  });

  test("lt/lte/gt/gte reject a non-numeric/non-date attribute", () => {
    expect(
      parseAbacCondition({ attr: "resource.status", op: "gt", value: "x" })
        .valid
    ).toBe(false);
  });

  test("gt accepts a numeric literal on resource.amount", () => {
    expect(
      parseAbacCondition({ attr: "resource.amount", op: "gt", value: 1000 })
        .valid
    ).toBe(true);
  });

  test("lte accepts an ISO date literal on env.now", () => {
    expect(
      parseAbacCondition({
        attr: "env.now",
        op: "lte",
        value: "2026-12-31T23:59:59Z"
      }).valid
    ).toBe(true);
  });

  test("lte rejects a non-ISO string on a date attribute", () => {
    expect(
      parseAbacCondition({ attr: "env.now", op: "lte", value: "not-a-date" })
        .valid
    ).toBe(false);
  });

  test("eq/ne rejected on the array attribute subject.roles (use in/nin)", () => {
    expect(
      parseAbacCondition({ attr: "subject.roles", op: "eq", value: "owner" })
        .valid
    ).toBe(false);
  });

  test("in accepts a non-empty string array on subject.roles", () => {
    expect(
      parseAbacCondition({
        attr: "subject.roles",
        op: "in",
        value: ["owner", "manager"]
      }).valid
    ).toBe(true);
  });

  test("in rejects an empty array", () => {
    expect(
      parseAbacCondition({ attr: "resource.status", op: "in", value: [] }).valid
    ).toBe(false);
  });

  test("in rejects valueAttr (membership needs a literal set)", () => {
    expect(
      parseAbacCondition({
        attr: "resource.status",
        op: "in",
        valueAttr: "resource.resourceType"
      }).valid
    ).toBe(false);
  });

  test("exists must not carry a value", () => {
    expect(
      parseAbacCondition({ attr: "resource.amount", op: "exists", value: 1 })
        .valid
    ).toBe(false);
    expect(
      parseAbacCondition({ attr: "resource.amount", op: "exists" }).valid
    ).toBe(true);
  });

  test("a leaf requires exactly one of value/valueAttr (except exists)", () => {
    expect(
      parseAbacCondition({
        attr: "resource.status",
        op: "eq",
        value: "x",
        valueAttr: "resource.resourceType"
      }).valid
    ).toBe(false);
    expect(
      parseAbacCondition({ attr: "resource.status", op: "eq" }).valid
    ).toBe(false);
  });
});

describe("parseAbacCondition — attr-to-attr ownership", () => {
  test("accepts resource.ownerTenantUserId eq subject.tenantUserId", () => {
    expect(
      parseAbacCondition({
        attr: "resource.ownerTenantUserId",
        op: "eq",
        valueAttr: "subject.tenantUserId"
      }).valid
    ).toBe(true);
  });

  test("rejects comparing incompatible categories via valueAttr", () => {
    expect(
      parseAbacCondition({
        attr: "resource.amount",
        op: "eq",
        valueAttr: "resource.status"
      }).valid
    ).toBe(false);
  });
});

describe("parseAbacCondition — bounds", () => {
  test("rejects a condition nested past the max depth", () => {
    let node: unknown = { attr: "resource.amount", op: "exists" };
    for (let i = 0; i < 40; i += 1) {
      node = { not: node };
    }
    expect(parseAbacCondition(node).valid).toBe(false);
  });
});

describe("validateAbacPolicyInput", () => {
  const validConditions = {
    allOf: [{ attr: "resource.status", op: "eq", value: "draft" }]
  };

  test("accepts a well-formed policy", () => {
    const result = validateAbacPolicyInput({
      policyCode: "erp.only-draft-edit",
      effect: "allow",
      moduleKey: "sales",
      activityCode: "invoice",
      action: "update",
      conditions: validConditions
    });
    expect(result.valid).toBe(true);
    if (result.valid) {
      expect(result.value.dslVersion).toBe(ABAC_DSL_VERSION);
      expect(result.value.priority).toBe(100);
      expect(result.value.effect).toBe("allow");
    }
  });

  // A policy used to be stored without such a field: one without `moduleKey`
  // applies to every module (Issue #2307).
  test.each([
    [{ modulekey: "sales" }, "Unknown field: modulekey."],
    [{ isActive: "true" }, "isActive must be a boolean."],
    [{ isActive: 1 }, "isActive must be a boolean."],
    [{ description: 7 }, "description must be a string or null."],
    [{ moduleKey: 7 }, "moduleKey must be a string or null."]
  ])("rejects %j", (fields, message) => {
    const result = validateAbacPolicyInput({
      policyCode: "odd-field",
      effect: "deny",
      conditions: validConditions,
      ...fields
    });
    expect(result).toEqual({ valid: false, errors: [message] });
  });

  test("names only the first unknown field", () => {
    const result = validateAbacPolicyInput({
      policyCode: "odd-field",
      effect: "deny",
      conditions: validConditions,
      a: 1,
      b: 1
    });
    expect(result).toEqual({ valid: false, errors: ["Unknown field: a."] });
  });

  test("accepts null for the fields that may stay empty", () => {
    const result = validateAbacPolicyInput({
      policyCode: "empty-fields",
      effect: "deny",
      description: null,
      moduleKey: null,
      activityCode: null,
      action: null,
      resourceType: null,
      isActive: null,
      conditions: validConditions
    });
    expect(result.valid).toBe(true);
  });

  test("rejects an invalid effect", () => {
    const result = validateAbacPolicyInput({
      policyCode: "bad-effect",
      effect: "maybe",
      conditions: validConditions
    });
    expect(result.valid).toBe(false);
  });

  test("rejects a policy whose conditions are invalid (unknown attr)", () => {
    const result = validateAbacPolicyInput({
      policyCode: "bad-attr",
      effect: "deny",
      conditions: { attr: "subject.evil", op: "eq", value: "x" }
    });
    expect(result.valid).toBe(false);
  });

  test("rejects a dslVersion newer than supported", () => {
    const result = validateAbacPolicyInput({
      policyCode: "future-grammar",
      effect: "allow",
      dslVersion: ABAC_DSL_VERSION + 1,
      conditions: validConditions
    });
    expect(result.valid).toBe(false);
  });

  test("rejects a malformed policyCode", () => {
    expect(
      validateAbacPolicyInput({
        policyCode: "a",
        effect: "allow",
        conditions: validConditions
      }).valid
    ).toBe(false);
  });

  test("normalizes empty applicability strings to null (wildcards)", () => {
    const result = validateAbacPolicyInput({
      policyCode: "wildcard-policy",
      effect: "deny",
      moduleKey: "",
      conditions: validConditions
    });
    expect(result.valid).toBe(true);
    if (result.valid) {
      expect(result.value.moduleKey).toBeNull();
    }
  });

  // ── Part B (ADR-0033 §3): an UNSCOPED + UNCONDITIONAL deny would deny EVERY
  // request for the tenant (full-tenant lockout with no in-band recovery). It is
  // rejected at authoring. The check is narrow (trivial empty-allOf only) — it
  // must NOT snag a scoped deny, a wildcard deny with a real condition, or any
  // allow. ─────────────────────────────────────────────────────────────────
  test("rejects an unscoped, unconditional deny (wildcard + {allOf:[]})", () => {
    const result = validateAbacPolicyInput({
      policyCode: "deny-everything",
      effect: "deny",
      conditions: { allOf: [] }
    });
    expect(result.valid).toBe(false);
    if (!result.valid) {
      expect(result.errors.join(" ")).toContain(
        "would deny every request for the tenant"
      );
    }
  });

  test("rejects an unscoped, unconditional deny even with applicability set to empty strings (normalize to wildcard)", () => {
    const result = validateAbacPolicyInput({
      policyCode: "deny-everything-blank",
      effect: "deny",
      moduleKey: "",
      activityCode: "  ",
      action: null,
      conditions: { allOf: [] }
    });
    expect(result.valid).toBe(false);
  });

  test("ACCEPTS a SCOPED deny with a trivial condition (only ONE applicability field is enough)", () => {
    const result = validateAbacPolicyInput({
      policyCode: "deny-scoped",
      effect: "deny",
      moduleKey: "sales",
      conditions: { allOf: [] }
    });
    expect(result.valid).toBe(true);
  });

  test("ACCEPTS a wildcard deny WITH a real (non-empty) condition", () => {
    const result = validateAbacPolicyInput({
      policyCode: "deny-when-posted",
      effect: "deny",
      conditions: {
        allOf: [{ attr: "resource.status", op: "eq", value: "posted" }]
      }
    });
    expect(result.valid).toBe(true);
  });

  test("ACCEPTS an unscoped ALLOW with {allOf:[]} (only deny is guarded)", () => {
    const result = validateAbacPolicyInput({
      policyCode: "allow-everything",
      effect: "allow",
      conditions: { allOf: [] }
    });
    expect(result.valid).toBe(true);
  });
});

describe("fixtures/abac-example-policies.json — the 5 illustrative ERP policies", () => {
  test("there are exactly 5 example policies", () => {
    expect(examplePolicies.policies).toHaveLength(5);
  });

  test("every example policy is valid DSL under the current grammar", () => {
    for (const policy of examplePolicies.policies) {
      const result = validateAbacPolicyInput(policy);
      expect(result.valid).toBe(true);
    }
  });
});

describe("validateAbacSimulationInput", () => {
  test("accepts a minimal simulation request", () => {
    const result = validateAbacSimulationInput({
      request: { moduleKey: "sales", activityCode: "invoice", action: "update" }
    });
    expect(result.valid).toBe(true);
  });

  test("rejects a request missing action", () => {
    const result = validateAbacSimulationInput({
      request: { moduleKey: "sales", activityCode: "invoice" }
    });
    expect(result.valid).toBe(false);
  });

  test("rejects non-boolean environment.ipTrusted", () => {
    const result = validateAbacSimulationInput({
      request: { moduleKey: "s", activityCode: "a", action: "read" },
      environment: { ipTrusted: "yes" }
    });
    expect(result.valid).toBe(false);
  });

  // Issue #2396: a wrong value is refused, a missing one keeps its default.
  const REQUEST = { moduleKey: "s", activityCode: "a", action: "read" };
  const USER_ID = "5f3f8a52-4a0e-4c39-9d5f-0f8f6b0f1a11";

  test.each<[object, string]>([
    [{ request: "read" }, "request is required."],
    [{ request: { ...REQUEST, moduleKey: 7 } }, "request.moduleKey"],
    [{ request: { ...REQUEST, activityCode: 7 } }, "request.activityCode"],
    [{ request: { ...REQUEST, action: 7 } }, "request.action"],
    [
      { request: { ...REQUEST, resourceType: 7 } },
      "request.resourceType must be a string or null."
    ],
    [
      { request: { ...REQUEST, resourceAttributes: "closed" } },
      "request.resourceAttributes must be an object."
    ],
    [{ subject: "owner" }, "subject must be an object."],
    [{ subject: ["owner"] }, "subject must be an object."],
    [
      { subject: { tenantUserId: 7 } },
      "subject.tenantUserId must be a UUID or null."
    ],
    [
      { subject: { tenantUserId: "" } },
      "subject.tenantUserId must be a UUID or null."
    ],
    [
      { subject: { tenantUserId: "me" } },
      "subject.tenantUserId must be a UUID or null."
    ],
    [
      { subject: { roles: "owner" } },
      "subject.roles must be an array of strings."
    ],
    [{ environment: true }, "environment must be an object."],
    [
      { environment: { ipTrusted: 1 } },
      "environment.ipTrusted must be a boolean."
    ],
    [
      { environment: { now: 7 } },
      "environment.now must be an ISO 8601 date string or null."
    ]
  ])("refuses %j and names the field", (fields, message) => {
    const result = validateAbacSimulationInput({ request: REQUEST, ...fields });

    expect(result.valid).toBe(false);
    if (!result.valid) expect(result.errors.join(" ")).toContain(message);
  });

  const DEFAULTS = {
    subject: { tenantUserId: null, roles: [] },
    request: { ...REQUEST, resourceType: null, resourceAttributes: {} },
    environment: { ipTrusted: false, now: null }
  };

  test.each<object>([
    {},
    { subject: {}, environment: {} },
    { subject: null, environment: null },
    {
      subject: { tenantUserId: null },
      request: { ...REQUEST, resourceType: null },
      environment: { now: null }
    }
  ])("reads %j as nothing sent", (fields) => {
    expect(
      validateAbacSimulationInput({ request: REQUEST, ...fields })
    ).toEqual({ valid: true, value: DEFAULTS });
  });

  test("keeps every field that it takes", () => {
    const sent = {
      subject: { tenantUserId: USER_ID, roles: ["editor"] },
      request: {
        ...REQUEST,
        resourceType: "invoice",
        resourceAttributes: { status: "closed" }
      },
      environment: { ipTrusted: true, now: "2027-01-01T00:00:00.000Z" }
    };

    expect(validateAbacSimulationInput(sent)).toEqual({
      valid: true,
      value: sent
    });
  });
});
