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

  test("refuses a name over the ceiling, accepts one exactly at it", () => {
    expect(
      normalizeIdpNameClaim("a".repeat(SSO_DISPLAY_NAME_MAX_LENGTH))
    ).toHaveLength(SSO_DISPLAY_NAME_MAX_LENGTH);
    expect(
      normalizeIdpNameClaim("a".repeat(SSO_DISPLAY_NAME_MAX_LENGTH + 1))
    ).toBeNull();
  });

  test("counts characters, not UTF-16 units", () => {
    expect(
      normalizeIdpNameClaim("😀".repeat(SSO_DISPLAY_NAME_MAX_LENGTH))
    ).not.toBeNull();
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
      { name: "x", givenName: "a@b" },
      { givenName: "a@b", familyName: "c@d" },
      { name: 5, givenName: {}, familyName: [] }
    ]) {
      expect(resolveSsoDisplayName(claims)).not.toContain("@");
    }
  });
});
