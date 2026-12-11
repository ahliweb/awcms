/**
 * Issue #1940 (MEDIUM-2 of the audit of #1935): the remaining name writers go
 * through the shared normaliser too. Owner decision of 2026-12-10: refuse an
 * address-SHAPED value only (the rule of the public byline, #1922); an `@`
 * elsewhere, such as a brand name, is accepted. Control, bidi and other
 * invisible characters are removed, or the value is refused when nothing
 * visible is left. A refusal never repeats the submitted value.
 *
 * Writers covered here: `legalName` of a profile (create and update),
 * `ownerDisplayName` of the tenant bootstrap and `displayName` of the partner
 * registry (`identity-access`).
 */
import { describe, expect, test } from "bun:test";

import { validateRegisterPartnerInput } from "../src/modules/identity-access/domain/partner-registration";
import { normalizeNameAllowingAt } from "../src/modules/_shared/display-name-normalizer";
import {
  validateCreatePartyInput,
  validateUpdatePartyInput
} from "../src/modules/profile-identity/domain/party-validation";
import { validateSetupInitializeInput } from "../src/modules/tenant-admin/domain/setup-validation";

const RLO = "‮";
const LRE = "‪";
const ZWSP = "​";
const BOM = "﻿";
const FULLWIDTH_AT = "＠";
const SMALL_AT = "﹫";

// Each of these must be refused, and the refusal must not repeat any of the
// marker substrings below.
const ADDRESS_SHAPED = [
  "nama@domain.tld",
  `nama${FULLWIDTH_AT}domain.tld`,
  `nama${SMALL_AT}domain.tld`,
  `nama@domain${ZWSP}.tld`,
  `nama${RLO}@domain.tld`,
  "PT Maju info@maju-corp.example",
  "nama@domain。tld"
];
const NOTHING_VISIBLE = [ZWSP, `${RLO}${ZWSP}${BOM}`, "⠀", "͏", "ㅤ"];
const WITH_ARBITRARY_CONTROL = [
  "Siti\nRahayu",
  "Siti\tRahayu",
  "Siti\u0000Rahayu"
];

function expectNoEcho(value: unknown): void {
  const text = JSON.stringify(value);

  for (const marker of ["domain", "maju-corp", "tld", "nama", "Rahayu"]) {
    expect(text).not.toContain(marker);
  }
}

describe("normalizeNameAllowingAt", () => {
  test("removes bidi, invisible and control characters", () => {
    expect(normalizeNameAllowingAt(`PT${RLO} Maju${ZWSP}  Jaya${LRE}`)).toBe(
      "PT Maju Jaya"
    );
    expect(normalizeNameAllowingAt("PT\nMaju\tJaya")).toBe("PT Maju Jaya");
  });

  test("keeps an @ that is not address-shaped", () => {
    expect(normalizeNameAllowingAt("Kopi @ Corner")).toBe("Kopi @ Corner");
    expect(normalizeNameAllowingAt("Warung @Bu Rina")).toBe("Warung @Bu Rina");
    expect(normalizeNameAllowingAt("@budi")).toBe("@budi");
  });

  test("refuses address-shaped values, a blank result and the ceiling", () => {
    for (const bad of [...ADDRESS_SHAPED, ...NOTHING_VISIBLE, "", "   "]) {
      expect(normalizeNameAllowingAt(bad)).toBeNull();
    }
    expect(normalizeNameAllowingAt(42)).toBeNull();
    expect(normalizeNameAllowingAt("x".repeat(200), 200)).toBe("x".repeat(200));
    expect(normalizeNameAllowingAt("x".repeat(201), 200)).toBeNull();
    expect(normalizeNameAllowingAt("x".repeat(5000))).toBeNull();
  });
});

describe("legalName of a profile (create and update)", () => {
  const create = (legalName: unknown) =>
    validateCreatePartyInput({
      profileType: "organization",
      displayName: "Maju",
      legalName
    });
  const update = (legalName: unknown) =>
    validateUpdatePartyInput({ legalName });

  test("bidi and invisible characters are removed", () => {
    expect(create(`PT${RLO} Maju${ZWSP} Jaya`)).toMatchObject({
      valid: true,
      value: { legalName: "PT Maju Jaya" }
    });
    expect(update(`  PT${LRE} Maju${BOM}  `)).toEqual({
      valid: true,
      value: { legalName: "PT Maju" }
    });
  });

  test("control characters are turned into a space", () => {
    for (const raw of WITH_ARBITRARY_CONTROL) {
      expect(create(raw)).toMatchObject({
        valid: true,
        value: { legalName: "Siti Rahayu" }
      });
      expect(update(raw)).toEqual({
        valid: true,
        value: { legalName: "Siti Rahayu" }
      });
    }
  });

  test("a value with nothing visible is refused, not stored as blank", () => {
    for (const bad of NOTHING_VISIBLE) {
      expect(create(bad).valid).toBe(false);
      expect(update(bad).valid).toBe(false);
    }
  });

  test("an address-shaped value is refused and never echoed", () => {
    for (const bad of ADDRESS_SHAPED) {
      for (const result of [create(bad), update(bad)]) {
        expect(result.valid).toBe(false);
        if (!result.valid) {
          expect(result.errors.map((e) => e.field)).toContain("legalName");
        }
        expectNoEcho(result);
      }
    }
  });

  test("an @ inside an ordinary name is accepted", () => {
    for (const ok of ["Kopi @ Corner", "Warung @Bu Rina", "A@B Holdings"]) {
      expect(create(ok)).toMatchObject({
        valid: true,
        value: { legalName: ok }
      });
      expect(update(ok)).toEqual({ valid: true, value: { legalName: ok } });
    }
  });

  test("existing behaviour holds: null and blank clear, bound of 200, non-strings", () => {
    expect(create(null)).toMatchObject({
      valid: true,
      value: { legalName: null }
    });
    expect(create(undefined)).toMatchObject({
      valid: true,
      value: { legalName: null }
    });
    expect(create("   ")).toMatchObject({
      valid: true,
      value: { legalName: null }
    });
    expect(update(null)).toEqual({ valid: true, value: { legalName: null } });
    expect(update("   ")).toEqual({ valid: true, value: { legalName: null } });
    expect(create("x".repeat(200)).valid).toBe(true);
    expect(create(` ${"x".repeat(200)} `).valid).toBe(true);
    expect(create("x".repeat(201)).valid).toBe(false);
    expect(update("x".repeat(201)).valid).toBe(false);
    expect(create(42).valid).toBe(false);
    expect(update(42).valid).toBe(false);
    expect(update(["a"]).valid).toBe(false);
  });
});

describe("ownerDisplayName of the tenant bootstrap", () => {
  const base = {
    tenantCode: "acme",
    tenantName: "Acme",
    officeCode: "HQ",
    officeName: "Head office",
    ownerLoginIdentifier: "owner@acme.example",
    ownerPassword: "a-long-enough-secret"
  };
  const run = (ownerDisplayName: unknown) =>
    validateSetupInitializeInput({ ...base, ownerDisplayName });

  test("a clean name is stored trimmed", () => {
    expect(run("  Siti Rahayu ")).toMatchObject({
      valid: true,
      value: { ownerDisplayName: "Siti Rahayu" }
    });
  });

  test("bidi, invisible and control characters are removed", () => {
    expect(run(`Siti${RLO} Rahayu${ZWSP}`)).toMatchObject({
      valid: true,
      value: { ownerDisplayName: "Siti Rahayu" }
    });
    for (const raw of WITH_ARBITRARY_CONTROL) {
      expect(run(raw)).toMatchObject({
        valid: true,
        value: { ownerDisplayName: "Siti Rahayu" }
      });
    }
  });

  test("nothing visible is refused", () => {
    for (const bad of NOTHING_VISIBLE) {
      const result = run(bad);

      expect(result.valid).toBe(false);
      if (!result.valid) {
        expect(result.errors.map((e) => e.field)).toEqual(["ownerDisplayName"]);
      }
    }
  });

  test("an address-shaped value is refused and never echoed", () => {
    for (const bad of ADDRESS_SHAPED) {
      const result = run(bad);

      expect(result.valid).toBe(false);
      if (!result.valid) {
        expect(result.errors.map((e) => e.field)).toEqual(["ownerDisplayName"]);
      }
      expectNoEcho(result);
    }
  });

  test("an @ inside an ordinary name is accepted", () => {
    expect(run("Budi @ Kopi")).toMatchObject({
      valid: true,
      value: { ownerDisplayName: "Budi @ Kopi" }
    });
  });

  test("existing behaviour holds: required, a bound of 200, and the other fields", () => {
    for (const missing of [undefined, null, "", "   ", 42]) {
      const result = run(missing);

      expect(result.valid).toBe(false);
      if (!result.valid) {
        expect(result.errors).toEqual([
          {
            field: "ownerDisplayName",
            message: "ownerDisplayName is required."
          }
        ]);
      }
    }
    expect(run("x".repeat(200)).valid).toBe(true);
    expect(run("x".repeat(201)).valid).toBe(false);
    expect(
      validateSetupInitializeInput({
        ...base,
        ownerPassword: "short",
        ownerDisplayName: "Siti"
      }).valid
    ).toBe(false);
    expect(
      validateSetupInitializeInput({ ...base, ownerDisplayName: "Siti" })
    ).toMatchObject({
      valid: true,
      value: { tenantCode: "acme", ownerLoginIdentifier: "owner@acme.example" }
    });
  });
});

describe("displayName of the partner registry", () => {
  const run = (displayName: unknown) =>
    validateRegisterPartnerInput({
      partnerTenantId: "00000000-0000-4000-8000-000000000002",
      partnerCode: "acme-digital",
      displayName
    });

  test("a clean name is stored trimmed", () => {
    expect(run("  Acme Digital ")).toMatchObject({
      valid: true,
      value: { displayName: "Acme Digital" }
    });
  });

  test("bidi, invisible and control characters are removed", () => {
    expect(run(`Acme${RLO} Digital${ZWSP}`)).toMatchObject({
      valid: true,
      value: { displayName: "Acme Digital" }
    });
    for (const raw of WITH_ARBITRARY_CONTROL) {
      expect(run(raw)).toMatchObject({
        valid: true,
        value: { displayName: "Siti Rahayu" }
      });
    }
  });

  test("nothing visible is refused", () => {
    for (const bad of NOTHING_VISIBLE) {
      const result = run(bad);

      expect(result.valid).toBe(false);
      if (!result.valid) {
        expect(result.errors.map((e) => e.field)).toEqual(["displayName"]);
      }
    }
  });

  test("an address-shaped value is refused and never echoed", () => {
    for (const bad of ADDRESS_SHAPED) {
      const result = run(bad);

      expect(result.valid).toBe(false);
      if (!result.valid) {
        expect(result.errors.map((e) => e.field)).toEqual(["displayName"]);
      }
      expectNoEcho(result);
    }
  });

  test("an @ inside an ordinary name is accepted", () => {
    expect(run("Kopi @ Corner")).toMatchObject({
      valid: true,
      value: { displayName: "Kopi @ Corner" }
    });
  });

  test("existing behaviour holds: required, a bound of 160, the other fields", () => {
    for (const missing of [undefined, null, "", "   ", 42]) {
      const result = run(missing);

      expect(result.valid).toBe(false);
      if (!result.valid) {
        expect(result.errors).toEqual([
          { field: "displayName", message: "displayName is required." }
        ]);
      }
    }
    expect(run("x".repeat(160)).valid).toBe(true);
    expect(run(` ${"x".repeat(160)} `).valid).toBe(true);
    expect(run("x".repeat(161)).valid).toBe(false);
    expect(
      validateRegisterPartnerInput({
        partnerTenantId: "x",
        partnerCode: "BAD",
        displayName: "Acme"
      }).valid
    ).toBe(false);
  });
});
