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

// ---------------------------------------------------------------------------
// Audit follow-ups on #1935 (MEDIUM-1/2, LOW-1/2/3/5).
// ---------------------------------------------------------------------------
import {
  MAX_RAW_NAME_LENGTH,
  hasVisibleBaseCharacter,
  stripInvisibleCharacters
} from "../src/modules/_shared/display-name-normalizer";
import { validateRegistrationInput } from "../src/modules/identity-access/domain/self-registration-validation";
import { normalizeIdpNameClaim } from "../src/modules/identity-access/domain/sso-display-name";

describe("public byline: a value that draws nothing is refused (MEDIUM-1)", () => {
  const blank = [
    "‍‌", // ZWJ + ZWNJ only
    "⠀", // BRAILLE PATTERN BLANK
    "️", // variation selector alone
    "឴឵", // Khmer inherent vowels (marks)
    "ㅤﾠᅟᅠ", // Hangul fillers
    "͏" // combining grapheme joiner
  ];

  test("each is refused, not stored as a blank byline", () => {
    for (const value of blank) {
      expect(validatePublicBylineName(value).valid).toBe(false);
      expect(validatePublicBylineName(` ${value} `).valid).toBe(false);
    }
  });

  test("U+2800 padding is stripped and the visible rest is kept", () => {
    expect(validatePublicBylineName("⠀⠀a")).toEqual({
      valid: true,
      value: "a"
    });
  });

  test("joiners and variation selectors are NOT stripped from a real name", () => {
    const persian = "می‌خواهم";
    const emoji = "Budi \u{1F468}‍\u{1F469}️";
    const ivs = "辻\u{E0100}"; // CJK ideograph + variation selector

    for (const value of [persian, emoji, ivs]) {
      expect(validatePublicBylineName(value)).toEqual({
        valid: true,
        value
      });
    }
  });

  test("a pure symbol handle is visible and not an address", () => {
    expect(validatePublicBylineName("@@@")).toEqual({
      valid: true,
      value: "@@@"
    });
  });

  test("hasVisibleBaseCharacter", () => {
    expect(hasVisibleBaseCharacter("a")).toBe(true);
    expect(hasVisibleBaseCharacter("⠀")).toBe(false);
    expect(hasVisibleBaseCharacter("‍")).toBe(false);
    expect(hasVisibleBaseCharacter("️")).toBe(false);
  });
});

describe("public byline: the whole Cc category is refused (LOW-1)", () => {
  test("C1 controls and DEL are refused, not dropped", () => {
    for (const value of ["A\u0090B", "A\u0085B", "A\u009FB", "A\u007FB"]) {
      const result = validatePublicBylineName(value);

      expect(result.valid).toBe(false);
      expect(JSON.stringify(result)).toContain("control characters");
    }
  });
});

describe("public byline: email-shape edges (LOW-2)", () => {
  test("handles and a handle in prose are accepted", () => {
    for (const value of [
      "@budi",
      "@budi.id",
      "Budi (@budi.bsky.social)",
      "Budi @ Acme"
    ]) {
      expect(validatePublicBylineName(value).valid).toBe(true);
    }
  });

  test("ideographic and halfwidth full stops count as the domain dot", () => {
    for (const value of [
      "nama@domain。tld",
      "a@b｡c",
      "nama@domain．tld",
      "nama@domain.tld"
    ]) {
      expect(validatePublicBylineName(value).valid).toBe(false);
    }
  });

  test("one local-part character right before @ is enough, none is not", () => {
    expect(looksLikeEmailAddress("a@b.c")).toBe(true);
    expect(looksLikeEmailAddress("x _a@b.c")).toBe(true);
    expect(looksLikeEmailAddress("(@b.c)")).toBe(false);
    expect(looksLikeEmailAddress(" @b.c")).toBe(false);
  });

  test("disguised spellings are deliberately NOT caught (owner policy: address-shaped only)", () => {
    for (const value of ["nama (at) domain.tld", "nama @ domain.tld", "a@b"]) {
      expect(looksLikeEmailAddress(value)).toBe(false);
    }
  });
});

describe("raw length is refused, never cut (LOW-3)", () => {
  test("a claim longer than the raw bound is null, not its head", () => {
    const hidden = `Budi${" ".repeat(1100)}@x.io`;

    expect(hidden.length).toBeGreaterThan(MAX_RAW_NAME_LENGTH);
    expect(normalizeIdpNameClaim(hidden)).toBeNull();
    // Without the bound this would be the clean name "Budi x" (tail kept) or
    // "Budi" (tail cut); with it the whole claim is unusable.
    expect(normalizeIdpNameClaim(`Budi${" ".repeat(1100)}x`)).toBeNull();
    expect(normalizeOwnDisplayName(hidden)).toBeNull();
    expect(normalizeIdpNameClaim("x".repeat(MAX_RAW_NAME_LENGTH))).toBeNull(); // over the 200 name ceiling
    expect(
      normalizeIdpNameClaim(`Budi${" ".repeat(MAX_RAW_NAME_LENGTH - 4)}`)
    ).toBe("Budi");
  });

  test("the byline refuses an over-long raw value too", () => {
    expect(validatePublicBylineName(`Budi${" ".repeat(1100)}@x.io`).valid).toBe(
      false
    );
  });
});

describe("invisible-character stripping is stateless and complete (INFO, LOW-5)", () => {
  test("repeated calls give the same answer (no sticky lastIndex)", () => {
    for (let i = 0; i < 4; i += 1) {
      expect(stripInvisibleCharacters("a​b⠀c")).toBe("abc");
    }
  });

  test("Hangul fillers, CGJ and U+2800 are dropped from a name", () => {
    for (const char of ["ᅟ", "ᅠ", "ㅤ", "ﾠ", "͏"]) {
      expect(normalizeOwnDisplayName(`Bu${char}di`)).toBe("Budi");
    }
  });

  test("ZWNJ and ZWJ are kept in a name", () => {
    expect(normalizeOwnDisplayName("می‌خواهم")).toBe("می‌خواهم");
    expect(normalizeOwnDisplayName("a‍b")).toBe("a‍b");
  });
});

describe("public self-registration displayName (MEDIUM-2)", () => {
  const base = { loginIdentifier: "x@example.com" };

  test("a clean name is stored normalised", () => {
    expect(
      validateRegistrationInput({ ...base, displayName: `Siti${ZWSP}${RLO}` })
    ).toMatchObject({ valid: true, value: { displayName: "Siti" } });
  });

  test("hostile names are refused without echoing, and the 120 ceiling holds", () => {
    for (const bad of [...HOSTILE, "x".repeat(121)]) {
      const result = validateRegistrationInput({ ...base, displayName: bad });

      expect(result.valid).toBe(false);
      expect(JSON.stringify(result)).not.toContain("domain.tld");
      expect(JSON.stringify(result)).not.toContain("budi");
    }
  });
});
