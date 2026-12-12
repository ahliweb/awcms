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
