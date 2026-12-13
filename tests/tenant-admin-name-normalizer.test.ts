/**
 * The tenant's own names go through the ONE shared name rule (Issue #2016,
 * continuing #1940, #1935, #1922): `tenantName` and `legalName` of the settings
 * update, and `tenantName` and `officeName` of the setup.
 *
 * Owner decision of 2026-12-12: an organisation name follows the same rule as a
 * person's — cleaned, bounded, and refused when it is ENTIRELY address-shaped —
 * so the module holds one rule instead of four behaviours.
 *
 * Before this, all four did a bare `trim()`: a name made only of invisible
 * characters passed as "not empty", and two names that look identical on screen
 * could be stored differently.
 */
import { describe, expect, test } from "bun:test";

import {
  validateCreateOfficeInput,
  validateUpdateOfficeInput
} from "../src/modules/tenant-admin/domain/office-validation";
import { validateSetupInitializeInput } from "../src/modules/tenant-admin/domain/setup-validation";
import { validateUpdateTenantSettingsInput } from "../src/modules/tenant-admin/domain/settings-validation";

/** Renders as nothing, and `String.prototype.trim` does not remove it. */
const ZERO_WIDTH = "​";
const BIDI_OVERRIDE = "‮";

function setupBody(overrides: Record<string, unknown> = {}) {
  return {
    tenantCode: "acme",
    tenantName: "Acme Nusantara",
    officeCode: "hq",
    officeName: "Kantor Pusat",
    ownerLoginIdentifier: "owner@acme.test",
    ownerPassword: "a-long-enough-password",
    ownerDisplayName: "Budi Santoso",
    ...overrides
  };
}

function settingsErrors(body: Record<string, unknown>): string[] {
  const outcome = validateUpdateTenantSettingsInput(body);

  return outcome.valid ? [] : outcome.errors.map((entry) => entry.field);
}

function setupErrors(body: Record<string, unknown>): string[] {
  const outcome = validateSetupInitializeInput(body);

  return outcome.valid ? [] : outcome.errors.map((entry) => entry.field);
}

describe("a name of only invisible characters is not a name", () => {
  // ── MUTATION-SENSITIVE: these four are the whole change. Putting any field
  // back on a bare `trim()` turns the matching case red, because `trim()` does
  // not remove U+200B and the value then passes as "not empty".
  test("settings tenantName refuses it", () => {
    expect(settingsErrors({ tenantName: ZERO_WIDTH })).toEqual(["tenantName"]);
  });

  test("settings legalName refuses it", () => {
    expect(settingsErrors({ legalName: ZERO_WIDTH })).toEqual(["legalName"]);
  });

  test("setup tenantName refuses it", () => {
    expect(setupErrors(setupBody({ tenantName: ZERO_WIDTH }))).toEqual([
      "tenantName"
    ]);
  });

  test("setup officeName refuses it", () => {
    expect(setupErrors(setupBody({ officeName: ZERO_WIDTH }))).toEqual([
      "officeName"
    ]);
  });
});

describe("the stored form is the cleaned one", () => {
  test("settings: invisible and bidi characters are dropped, runs collapse", () => {
    const outcome = validateUpdateTenantSettingsInput({
      tenantName: `Acme${ZERO_WIDTH}  ${BIDI_OVERRIDE}Nusantara`,
      legalName: `PT${ZERO_WIDTH} Acme Nusantara`
    });

    expect(outcome.valid).toBe(true);

    if (!outcome.valid) return;

    // Two names that look alike on screen can no longer be stored differently.
    expect(outcome.value.tenantName).toBe("Acme Nusantara");
    expect(outcome.value.legalName).toBe("PT Acme Nusantara");
  });

  test("setup: the cleaned names are what the caller receives", () => {
    const outcome = validateSetupInitializeInput(
      setupBody({
        tenantName: `Acme${ZERO_WIDTH} Nusantara`,
        officeName: `Kantor${BIDI_OVERRIDE} Pusat`
      })
    );

    expect(outcome.valid).toBe(true);

    if (!outcome.valid) return;

    expect(outcome.value.tenantName).toBe("Acme Nusantara");
    expect(outcome.value.officeName).toBe("Kantor Pusat");
  });
});

describe("an entirely address-shaped name is refused, an inner @ is kept", () => {
  test("all four refuse a value that is only an address", () => {
    expect(settingsErrors({ tenantName: "sales@acme.test" })).toEqual([
      "tenantName"
    ]);
    expect(settingsErrors({ legalName: "sales@acme.test" })).toEqual([
      "legalName"
    ]);
    expect(setupErrors(setupBody({ tenantName: "sales@acme.test" }))).toEqual([
      "tenantName"
    ]);
    expect(setupErrors(setupBody({ officeName: "sales@acme.test" }))).toEqual([
      "officeName"
    ]);
  });

  test("a brand with an @ inside it is accepted and kept", () => {
    const outcome = validateUpdateTenantSettingsInput({
      tenantName: "Warung @ Pojok"
    });

    expect(outcome.valid).toBe(true);

    if (!outcome.valid) return;

    expect(outcome.value.tenantName).toBe("Warung @ Pojok");
  });
});

describe("the bound is 200 characters, and a refusal never echoes the value", () => {
  test("201 characters are refused, 200 accepted", () => {
    expect(settingsErrors({ tenantName: "a".repeat(201) })).toEqual([
      "tenantName"
    ]);
    expect(settingsErrors({ tenantName: "a".repeat(200) })).toEqual([]);
  });

  test("no refusal message repeats the submitted name", () => {
    const secret = "sales@acme.test";
    const outcome = validateUpdateTenantSettingsInput({
      tenantName: secret,
      legalName: secret
    });

    expect(outcome.valid).toBe(false);

    if (outcome.valid) return;

    for (const entry of outcome.errors) {
      expect(entry.message).not.toContain(secret);
    }
  });
});

describe("legalName stays optional", () => {
  test("null clears it", () => {
    const outcome = validateUpdateTenantSettingsInput({ legalName: null });

    expect(outcome.valid).toBe(true);

    if (!outcome.valid) return;

    expect(outcome.value.legalName).toBeNull();
  });

  test("a blank string is still no legal name, not a refusal", () => {
    const outcome = validateUpdateTenantSettingsInput({ legalName: "   " });

    expect(outcome.valid).toBe(true);

    if (!outcome.valid) return;

    expect(outcome.value.legalName).toBeNull();
  });

  test("a non-string is refused", () => {
    expect(settingsErrors({ legalName: 42 })).toEqual(["legalName"]);
  });
});

describe("absent is a different refusal from present-but-unusable", () => {
  test("a missing setup name is still reported as required", () => {
    const body = setupBody();

    delete (body as Record<string, unknown>).officeName;

    // One error for the field, from the required-field loop — not two.
    expect(setupErrors(body)).toEqual(["officeName"]);
  });
});

describe("one refusal per field, never two", () => {
  // ── MUTATION-SENSITIVE: `setup-validation.ts` runs the normalizer only when
  // the required-field loop has already accepted the field. Removing either
  // `typeof === "string"` or `trim().length > 0` makes these report the same
  // field twice.
  test("a whitespace-only setup name is reported once", () => {
    expect(setupErrors(setupBody({ tenantName: "   " }))).toEqual([
      "tenantName"
    ]);
    expect(setupErrors(setupBody({ officeName: "   " }))).toEqual([
      "officeName"
    ]);
  });

  test("a non-string setup name is reported once", () => {
    expect(setupErrors(setupBody({ tenantName: 42 }))).toEqual(["tenantName"]);
    expect(setupErrors(setupBody({ officeName: [] }))).toEqual(["officeName"]);
  });
});

describe("the 200-character bound holds on every field, not just one", () => {
  test("settings legalName", () => {
    expect(settingsErrors({ legalName: "a".repeat(201) })).toEqual([
      "legalName"
    ]);
    expect(settingsErrors({ legalName: "a".repeat(200) })).toEqual([]);
  });

  test("setup tenantName and officeName", () => {
    expect(setupErrors(setupBody({ tenantName: "a".repeat(201) }))).toEqual([
      "tenantName"
    ]);
    expect(setupErrors(setupBody({ officeName: "a".repeat(201) }))).toEqual([
      "officeName"
    ]);
    expect(setupErrors(setupBody({ tenantName: "a".repeat(200) }))).toEqual([]);
  });

  test("the bound counts code points, not UTF-16 units", () => {
    // 200 emoji are 400 UTF-16 units. Counting units would refuse a name the
    // rule admits.
    expect(settingsErrors({ tenantName: "\u{1F600}".repeat(200) })).toEqual([]);
    expect(settingsErrors({ tenantName: "\u{1F600}".repeat(201) })).toEqual([
      "tenantName"
    ]);
  });

  test("a raw value over MAX_RAW_NAME_LENGTH is refused, not cut", () => {
    // Cutting would accept this as "a"; the shared rule refuses it instead, so
    // whatever followed the padding cannot be silently dropped.
    expect(settingsErrors({ tenantName: "a" + " ".repeat(1024) })).toEqual([
      "tenantName"
    ]);
    expect(settingsErrors({ tenantName: "a" + " ".repeat(1023) })).toEqual([]);
  });
});

describe("what the shared rule deliberately keeps", () => {
  test("the zero-width non-joiner and joiner survive, for Persian and Indic names", () => {
    const outcome = validateUpdateTenantSettingsInput({
      tenantName: "نمی‌رود"
    });

    expect(outcome.valid).toBe(true);

    if (!outcome.valid) return;

    expect(outcome.value.tenantName).toContain("‌");
  });

  test("a name of only visible punctuation is accepted", () => {
    // Pinning today's answer, not asserting it is the right policy: the shared
    // rule requires a visible base character, and `---` has one. Only
    // `normalizeIdpNameClaim` additionally demands a letter or a digit.
    expect(settingsErrors({ tenantName: "---" })).toEqual([]);
  });

  test("U+FEFF is blank to trim(), U+200B is not — and both outcomes are safe", () => {
    // Neither stores an invisible name: the first clears the field, the second
    // is refused. The split is deliberate, so it is pinned rather than hidden.
    const bom = validateUpdateTenantSettingsInput({ legalName: "﻿" });

    expect(bom.valid).toBe(true);

    if (!bom.valid) return;

    expect(bom.value.legalName).toBeNull();
    expect(settingsErrors({ legalName: ZERO_WIDTH })).toEqual(["legalName"]);
  });
});

// Issue #2016, owner decision of 2026-12-12: the office create and update
// writers hit the same `office_name` column as the setup wizard, so they hold
// the same rule — otherwise one later request undoes what the wizard refuses.
function createOfficeBody(overrides: Record<string, unknown> = {}) {
  return { officeCode: "hq", officeName: "Kantor Pusat", ...overrides };
}

function createOfficeErrors(body: Record<string, unknown>) {
  const outcome = validateCreateOfficeInput(body);

  return outcome.valid ? [] : outcome.errors.map((entry) => entry.field);
}

function updateOfficeErrors(body: Record<string, unknown>) {
  const outcome = validateUpdateOfficeInput(body);

  return outcome.valid ? [] : outcome.errors.map((entry) => entry.field);
}

describe("the office create and update writers hold the same rule", () => {
  // ── MUTATION-SENSITIVE: putting `officeName` in either validator back on a
  // bare `trim()` turns the matching case red, because `trim()` does not
  // remove U+200B and an address-shaped value is not refused.
  test("create refuses an invisible-only and an address-shaped name", () => {
    expect(
      createOfficeErrors(createOfficeBody({ officeName: ZERO_WIDTH }))
    ).toEqual(["officeName"]);
    expect(
      createOfficeErrors(createOfficeBody({ officeName: "sales@acme.test" }))
    ).toEqual(["officeName"]);
  });

  test("update refuses an invisible-only and an address-shaped name", () => {
    expect(updateOfficeErrors({ officeName: ZERO_WIDTH })).toEqual([
      "officeName"
    ]);
    expect(updateOfficeErrors({ officeName: "sales@acme.test" })).toEqual([
      "officeName"
    ]);
  });

  // ── MUTATION-SENSITIVE: the stored value is the cleaned one, not the input.
  test("the clean form is what is stored", () => {
    const created = validateCreateOfficeInput(
      createOfficeBody({ officeName: `  Kantor${ZERO_WIDTH} Pusat  ` })
    );
    const updated = validateUpdateOfficeInput({
      officeName: `  Kantor${ZERO_WIDTH} Cabang  `
    });

    expect(created.valid).toBe(true);
    expect(updated.valid).toBe(true);

    if (!created.valid || !updated.valid) return;

    expect(created.value.officeName).toBe("Kantor Pusat");
    expect(updated.value.officeName).toBe("Kantor Cabang");
  });

  test("an @ inside an ordinary name is kept", () => {
    const outcome = validateUpdateOfficeInput({ officeName: "Gudang @ Timur" });

    expect(outcome.valid).toBe(true);

    if (!outcome.valid) return;

    expect(outcome.value.officeName).toBe("Gudang @ Timur");
  });

  // ── MUTATION-SENSITIVE: the 200-character bound is new on these two paths.
  test("201 characters are refused, 200 accepted, on both", () => {
    expect(
      createOfficeErrors(createOfficeBody({ officeName: "a".repeat(201) }))
    ).toEqual(["officeName"]);
    expect(
      createOfficeErrors(createOfficeBody({ officeName: "a".repeat(200) }))
    ).toEqual([]);
    expect(updateOfficeErrors({ officeName: "a".repeat(201) })).toEqual([
      "officeName"
    ]);
    expect(updateOfficeErrors({ officeName: "a".repeat(200) })).toEqual([]);
  });

  test("no refusal message repeats the submitted name", () => {
    const secret = "sales@acme.test";
    const created = validateCreateOfficeInput(
      createOfficeBody({ officeName: secret })
    );
    const updated = validateUpdateOfficeInput({ officeName: secret });

    expect(created.valid).toBe(false);
    expect(updated.valid).toBe(false);

    if (created.valid || updated.valid) return;

    for (const entry of [...created.errors, ...updated.errors]) {
      expect(entry.message).not.toContain(secret);
    }
  });
});

describe("an office name is reported once, and absent differs from unusable", () => {
  test("create: absent, blank and non-string each yield a single error", () => {
    const absent = createOfficeBody();

    delete (absent as Record<string, unknown>).officeName;

    expect(createOfficeErrors(absent)).toEqual(["officeName"]);
    expect(createOfficeErrors(createOfficeBody({ officeName: "   " }))).toEqual(
      ["officeName"]
    );
    expect(createOfficeErrors(createOfficeBody({ officeName: 42 }))).toEqual([
      "officeName"
    ]);
  });

  test("create: the absent message is the required one, unusable is another", () => {
    const blank = validateCreateOfficeInput(
      createOfficeBody({ officeName: "   " })
    );
    const unusable = validateCreateOfficeInput(
      createOfficeBody({ officeName: ZERO_WIDTH })
    );

    expect(blank.valid).toBe(false);
    expect(unusable.valid).toBe(false);

    if (blank.valid || unusable.valid) return;

    expect(blank.errors).toHaveLength(1);
    expect(unusable.errors).toHaveLength(1);
    expect(blank.errors[0]!.message).toBe("officeName is required.");
    expect(unusable.errors[0]!.message).not.toBe("officeName is required.");
  });

  test("update: blank and non-string each yield a single error", () => {
    expect(updateOfficeErrors({ officeName: "   " })).toEqual(["officeName"]);
    expect(updateOfficeErrors({ officeName: 42 })).toEqual(["officeName"]);
  });
});

describe("officeName stays optional on update", () => {
  test("a body without it is still valid when another field is sent", () => {
    const outcome = validateUpdateOfficeInput({ status: "inactive" });

    expect(outcome.valid).toBe(true);

    if (!outcome.valid) return;

    expect(outcome.value.officeName).toBeUndefined();
  });

  test("an empty body is still refused as a whole, not as officeName", () => {
    expect(updateOfficeErrors({})).toEqual(["body"]);
  });
});
