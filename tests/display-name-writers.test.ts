/**
 * Issue #1922 — every writer of a person's name goes through the ONE shared
 * normaliser (`_shared/display-name-normalizer.ts`): the administrative profile
 * edit, the invitation name (create and accept) and, with its own two
 * differences, the PUBLIC byline. Pure tests; the HTTP shape is covered by the
 * route's contract.
 */
import { describe, expect, test } from "bun:test";

import {
  looksLikeEmailAddress,
  normalizeOwnDisplayName
} from "../src/modules/_shared/display-name-normalizer";
import { validatePublicBylineName } from "../src/modules/identity-access/application/own-byline";
import {
  validateAcceptInvitationInput,
  validateCreateInvitationInput
} from "../src/modules/identity-access/domain/invitation-policy";
import {
  validateCreatePartyInput,
  validateUpdatePartyInput
} from "../src/modules/profile-identity/domain/party-validation";

const RLO = "‮";
const ZWSP = "​";
const FULLWIDTH_AT = "＠";
const HOSTILE = [
  "nama@domain.tld",
  `nama${FULLWIDTH_AT}domain.tld`,
  "nama﹫domain.tld",
  "@budi",
  ZWSP,
  `${RLO}${ZWSP}`,
  "   ",
  "...",
  "x".repeat(201)
];

describe("administrative profile edit (PATCH /profiles/{id})", () => {
  test("a clean name is stored normalised", () => {
    const result = validateUpdatePartyInput({
      displayName: `  Siti${ZWSP}  Rahayu${RLO} `
    });

    expect(result).toEqual({
      valid: true,
      value: { displayName: "Siti Rahayu" }
    });
  });

  test("hostile names are refused without echoing the value", () => {
    for (const bad of HOSTILE) {
      const result = validateUpdatePartyInput({ displayName: bad });

      expect(result.valid).toBe(false);
      expect(JSON.stringify(result)).not.toContain("domain.tld");
      expect(JSON.stringify(result)).not.toContain("budi");
    }
    expect(validateUpdatePartyInput({ displayName: 42 }).valid).toBe(false);
  });

  test("an absent displayName leaves the name alone", () => {
    expect(validateUpdatePartyInput({ riskLevel: "low" }).valid).toBe(true);
  });

  test("create uses the same rule", () => {
    const base = { profileType: "person", legalName: null };

    expect(
      validateCreatePartyInput({ ...base, displayName: `A${ZWSP}B` })
    ).toMatchObject({ valid: true, value: { displayName: "AB" } });

    for (const bad of HOSTILE) {
      expect(
        validateCreatePartyInput({ ...base, displayName: bad }).valid
      ).toBe(false);
    }
  });
});

describe("invitation display name", () => {
  const base = { loginIdentifier: "x@example.com" };

  test("create: normalised, and the 120 ceiling still holds", () => {
    expect(
      validateCreateInvitationInput({ ...base, displayName: `Budi${ZWSP}` })
    ).toMatchObject({ valid: true, value: { displayName: "Budi" } });
    expect(
      validateCreateInvitationInput({ ...base, displayName: "x".repeat(121) })
        .valid
    ).toBe(false);
  });

  test("create: hostile names are refused without echoing", () => {
    for (const bad of HOSTILE) {
      const result = validateCreateInvitationInput({
        ...base,
        displayName: bad
      });

      expect(result.valid).toBe(false);
      expect(JSON.stringify(result)).not.toContain("domain.tld");
    }
  });

  test("accept: the invitee's own correction is held to the same rule", () => {
    const password = "a-long-enough-secret";
    const ok = () => null;

    expect(
      validateAcceptInvitationInput({ password, displayName: `Ani${RLO}` }, ok)
    ).toMatchObject({ valid: true, value: { displayName: "Ani" } });
    expect(
      validateAcceptInvitationInput({ password, displayName: "ani@x.io" }, ok)
        .valid
    ).toBe(false);
    expect(
      validateAcceptInvitationInput({ password, displayName: ZWSP }, ok).valid
    ).toBe(false);
    expect(validateAcceptInvitationInput({ password }, ok).valid).toBe(true);
  });
});

describe("shared normaliser", () => {
  test("refuses an @ (the display-name rule)", () => {
    expect(normalizeOwnDisplayName("@budi")).toBeNull();
    expect(normalizeOwnDisplayName(`a${FULLWIDTH_AT}b`)).toBeNull();
  });

  test("looksLikeEmailAddress: address-shaped yes, handle no", () => {
    expect(looksLikeEmailAddress("nama@domain.tld")).toBe(true);
    expect(looksLikeEmailAddress(`nama${FULLWIDTH_AT}domain.tld`)).toBe(true);
    expect(looksLikeEmailAddress("@budi")).toBe(false);
    expect(looksLikeEmailAddress("Siti @ Acme")).toBe(false);
  });
});

describe("public byline (ADR-0109, owner decision on #1922)", () => {
  test("bidirectional override and zero-width characters are DROPPED", () => {
    expect(validatePublicBylineName(`Siti${RLO} Rahayu${ZWSP}`)).toEqual({
      valid: true,
      value: "Siti Rahayu"
    });
  });

  test("a value of only invisible characters is refused, not 'no byline'", () => {
    expect(validatePublicBylineName(`${ZWSP}${RLO}`).valid).toBe(false);
  });

  test("email-shaped values are refused, including fullwidth lookalikes", () => {
    for (const bad of [
      "nama@domain.tld",
      `nama${FULLWIDTH_AT}domain.tld`,
      "nama﹫domain.tld",
      `nama@domain${ZWSP}.tld`
    ]) {
      const result = validatePublicBylineName(bad);

      expect(result.valid).toBe(false);
      expect(JSON.stringify(result)).not.toContain("domain");
    }
  });

  test("a handle such as @budi is allowed", () => {
    expect(validatePublicBylineName("@budi")).toEqual({
      valid: true,
      value: "@budi"
    });
  });

  test("existing behaviour holds: null/empty clear, C0 refused, ceiling", () => {
    expect(validatePublicBylineName(null)).toEqual({
      valid: true,
      value: null
    });
    expect(validatePublicBylineName("  ")).toEqual({
      valid: true,
      value: null
    });
    expect(validatePublicBylineName("Siti\nRahayu").valid).toBe(false);
    expect(validatePublicBylineName("Siti\u007fRahayu").valid).toBe(false);
    expect(validatePublicBylineName("x".repeat(121)).valid).toBe(false);
  });
});
