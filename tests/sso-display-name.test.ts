/**
 * The name an SSO-provisioned profile gets (Issue #1901). Pure: no database.
 * The persistence side is `tests/integration/sso-jit-display-name.integration.test.ts`.
 */
import { describe, expect, test } from "bun:test";

import {
  normalizeIdpNameClaim,
  resolveSsoDisplayName,
  SSO_DISPLAY_NAME_MAX_LENGTH,
  SSO_PLACEHOLDER_DISPLAY_NAME
} from "../src/modules/identity-access/domain/sso-display-name";

describe("normalizeIdpNameClaim", () => {
  test("keeps an ordinary name and trims it", () => {
    expect(normalizeIdpNameClaim("  Ada Lovelace  ")).toBe("Ada Lovelace");
  });

  test("returns null for anything that is not a non-empty string", () => {
    for (const value of [undefined, null, 42, {}, [], "", "   ", "\n\t"]) {
      expect(normalizeIdpNameClaim(value)).toBeNull();
    }
  });

  test("turns control characters into a space and collapses runs", () => {
    expect(normalizeIdpNameClaim("Ada\nLovelace\t\u0000X")).toBe(
      "Ada Lovelace X"
    );
  });

  test("drops bidirectional overrides and zero-width invisibles but keeps ZWNJ", () => {
    expect(normalizeIdpNameClaim("‮Ada​ Love⁦lace﻿")).toBe("Ada Lovelace");
    expect(normalizeIdpNameClaim("می‌خواهم")).toBe("می‌خواهم");
  });

  test("refuses a value shaped like an address, and any value with an @", () => {
    for (const value of [
      "ada@example.test",
      "Ada <ada@example.test>",
      "Ada @ Acme"
    ]) {
      expect(normalizeIdpNameClaim(value)).toBeNull();
    }
  });

  test("refuses the Unicode lookalikes of @ too (fullwidth, small), checked on a folded copy", () => {
    for (const at of ["\uFF20", "\uFE6B"]) {
      expect(normalizeIdpNameClaim(`ada${at}example.test`)).toBeNull();
      expect(normalizeIdpNameClaim(`Ada ${at} Acme`)).toBeNull();
    }
    // The fullwidth form of the whole address, which NFKC folds to a plain one.
    expect(
      normalizeIdpNameClaim("ａｄａ＠ｅｘａｍｐｌｅ．ｔｅｓｔ")
    ).toBeNull();
  });

  test("keeps the stored value NFC, not the folded copy", () => {
    // Fullwidth letters survive: only the @ check looks at the folded copy.
    expect(normalizeIdpNameClaim("Ａｄａ")).toBe("Ａｄａ");
  });

  test("a name that draws as nothing is refused: invisible letters and format characters", () => {
    for (const blank of [
      "\u3164",
      "\u115F\u1160",
      "\uFFA0",
      "\u00AD",
      "\u034F",
      "\u200B\u2060\uFEFF",
      "\u{E0020}\u{E0041}\u{E007F}",
      "\u3164 \u00AD \u034F"
    ]) {
      expect(normalizeIdpNameClaim(blank), JSON.stringify(blank)).toBeNull();
    }
  });

  test("invisible characters inside a real name are dropped, the name survives", () => {
    expect(normalizeIdpNameClaim("Ada\u00AD Love\u034Flace\u3164")).toBe(
      "Ada Lovelace"
    );
    expect(normalizeIdpNameClaim("Ada\u{E0041}")).toBe("Ada");
  });

  test("a name with no letter or digit is refused", () => {
    for (const value of ["---", "...", "()", "\u2800", "  *  ", "\u{1F600}"]) {
      expect(normalizeIdpNameClaim(value), JSON.stringify(value)).toBeNull();
    }
    expect(normalizeIdpNameClaim("R2-D2")).toBe("R2-D2");
    expect(normalizeIdpNameClaim("李小龍")).toBe("李小龍");
  });

  test("refuses a name over the ceiling, accepts one exactly at it", () => {
    expect(
      normalizeIdpNameClaim("a".repeat(SSO_DISPLAY_NAME_MAX_LENGTH))
    ).toHaveLength(SSO_DISPLAY_NAME_MAX_LENGTH);
    expect(
      normalizeIdpNameClaim("a".repeat(SSO_DISPLAY_NAME_MAX_LENGTH + 1))
    ).toBeNull();
  });

  test("counts characters, not UTF-16 units", () => {
    // 200 code points but 300 UTF-16 units: accepted. One more: refused.
    const atCeiling = "a😀".repeat(SSO_DISPLAY_NAME_MAX_LENGTH / 2);

    expect(normalizeIdpNameClaim(atCeiling)).not.toBeNull();
    expect(normalizeIdpNameClaim(`${atCeiling}a`)).toBeNull();
  });

  test("a hostile megabyte-long claim is cut before any pattern runs on it", () => {
    expect(normalizeIdpNameClaim("a".repeat(5_000_000))).toBeNull();
  });
});

describe("resolveSsoDisplayName", () => {
  test("no claims at all is the placeholder", () => {
    expect(resolveSsoDisplayName(undefined)).toBe(SSO_PLACEHOLDER_DISPLAY_NAME);
    expect(resolveSsoDisplayName({})).toBe(SSO_PLACEHOLDER_DISPLAY_NAME);
  });

  test("the placeholder carries no address", () => {
    expect(SSO_PLACEHOLDER_DISPLAY_NAME).not.toContain("@");
  });

  test("a blank-looking name claim is the placeholder, and a blank part is dropped", () => {
    expect(resolveSsoDisplayName({ name: "\u3164" })).toBe(
      SSO_PLACEHOLDER_DISPLAY_NAME
    );
    expect(
      resolveSsoDisplayName({ givenName: "Ada", familyName: "\u3164" })
    ).toBe("Ada");
  });

  test("the name claim wins over given_name and family_name", () => {
    expect(
      resolveSsoDisplayName({
        name: "Ada Lovelace",
        givenName: "Augusta",
        familyName: "King"
      })
    ).toBe("Ada Lovelace");
  });

  test("given_name and family_name are joined when there is no name", () => {
    expect(
      resolveSsoDisplayName({ givenName: "Ada", familyName: "Lovelace" })
    ).toBe("Ada Lovelace");
    expect(resolveSsoDisplayName({ givenName: "Ada" })).toBe("Ada");
    expect(resolveSsoDisplayName({ familyName: "Lovelace" })).toBe("Lovelace");
  });

  test("an address-shaped name claim is not used, and falls through to the parts", () => {
    expect(
      resolveSsoDisplayName({
        name: "ada@example.test",
        givenName: "Ada",
        familyName: "Lovelace"
      })
    ).toBe("Ada Lovelace");
  });

  test("an address-shaped name with nothing else is the placeholder", () => {
    expect(resolveSsoDisplayName({ name: "ada@example.test" })).toBe(
      SSO_PLACEHOLDER_DISPLAY_NAME
    );
    expect(
      resolveSsoDisplayName({
        givenName: "ada@example.test",
        familyName: "b@c.d"
      })
    ).toBe(SSO_PLACEHOLDER_DISPLAY_NAME);
  });

  test("only the unusable part is dropped", () => {
    expect(
      resolveSsoDisplayName({ givenName: "Ada", familyName: "x@y.z" })
    ).toBe("Ada");
  });

  test("two parts that are each fine but together too long fall back to the placeholder", () => {
    const half = "a".repeat(SSO_DISPLAY_NAME_MAX_LENGTH - 10);

    expect(resolveSsoDisplayName({ givenName: half, familyName: half })).toBe(
      SSO_PLACEHOLDER_DISPLAY_NAME
    );
  });

  test("no resolved name ever contains an @, whatever the claims", () => {
    for (const claims of [
      { name: "a@b" },
      { name: "a\uFF20b" },
      { givenName: "a\uFE6Bb", familyName: "\u3164" },
      { name: "x", givenName: "a@b" },
      { givenName: "a@b", familyName: "c@d" },
      { name: 5, givenName: {}, familyName: [] }
    ]) {
      expect(resolveSsoDisplayName(claims).normalize("NFKC")).not.toContain(
        "@"
      );
    }
  });
});
