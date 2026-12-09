/**
 * Issue #1908 — the two remaining writers of a profile name that could put an
 * address in the column #1901 keeps clean. Pure: no database. The behaviour
 * against PostgreSQL is `tests/partner-delegated-access-e2e.test.ts` (redeem),
 * `tests/integration/delegated-display-name-backfill.integration.test.ts`
 * (repair) and `tests/integration/own-display-name-rename.integration.test.ts`
 * (rename).
 *
 * MUTATION PROOFS (run, not assumed):
 * - Restore `displayName: principal.emailNormalized` in `redeemDelegatedAccess`
 *   -> "the delegated redemption never names the profile after the principal's
 *   email" goes RED (and the e2e assertion with it).
 * - Replace `normalizeOwnDisplayName(trimmed)` in `auth/profile.ts` by `trimmed`
 *   -> "the self-service rename is gated by the shared normaliser" goes RED, and
 *   the integration rename tests with it.
 * - Make `normalizeOwnDisplayName` accept `@` -> the address cases go RED.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import {
  normalizeOwnDisplayName,
  SSO_DISPLAY_NAME_MAX_LENGTH
} from "../src/modules/identity-access/domain/sso-display-name";

const STORE = readFileSync(
  "src/modules/identity-access/application/delegated-access-store.ts",
  "utf8"
);
const PROFILE_ROUTE = readFileSync("src/pages/api/v1/auth/profile.ts", "utf8");

/** The body of one exported function, up to the next top-level export. */
function bodyOf(source: string, name: string): string {
  const start = source.indexOf(`export async function ${name}`);
  expect(start).toBeGreaterThan(-1);
  const next = source.indexOf("\nexport ", start + 1);

  return source.slice(start, next === -1 ? undefined : next);
}

describe("the delegated redemption names the profile", () => {
  const redeem = bodyOf(STORE, "redeemDelegatedAccess");
  // Comments are stripped so the explanation of the old bug cannot satisfy or
  // trip an assertion about the code.
  const code = redeem
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");

  test("never after the principal's email", () => {
    const named = /displayName:\s*([^,\n]+)/.exec(code)?.[1] ?? "";

    expect(named).not.toBe("");
    expect(named).not.toContain("emailNormalized");
    expect(named).not.toContain("email");
  });

  test("with the shared neutral placeholder", () => {
    expect(code).toMatch(/displayName:\s*SSO_PLACEHOLDER_DISPLAY_NAME/);
  });
});

describe("the self-service rename", () => {
  test("is gated by the shared normaliser", () => {
    expect(PROFILE_ROUTE).toContain("normalizeOwnDisplayName(");
    // The stored value is the normaliser's output, never the raw trim.
    expect(PROFILE_ROUTE).toMatch(
      /const displayName =[\s\S]*?normalizeOwnDisplayName\(trimmed\)/
    );
  });
});

describe("normalizeOwnDisplayName", () => {
  test("accepts an ordinary name and stores its normalised form", () => {
    expect(normalizeOwnDisplayName("  Ada   Lovelace ")).toBe("Ada Lovelace");
    expect(normalizeOwnDisplayName("Siti Nur‌ain")).toBe("Siti Nur‌ain");
  });

  test("refuses an address, plain or disguised", () => {
    for (const value of [
      "ada@example.test",
      "ada＠example.test",
      "ada﹫example.test",
      "Ada @ Home"
    ]) {
      expect(normalizeOwnDisplayName(value)).toBeNull();
    }
  });

  test("refuses a name that renders as nothing", () => {
    for (const value of ["​", "‮", "ㅤ", "ᅟᅠ", "͏", "---", "﻿​"]) {
      expect(normalizeOwnDisplayName(value)).toBeNull();
    }
  });

  test("removes invisible and bidirectional characters from an otherwise good name", () => {
    expect(normalizeOwnDisplayName("Ada‮ Lovelace")).toBe("Ada Lovelace");
  });

  test("keeps the ceiling", () => {
    expect(
      normalizeOwnDisplayName("a".repeat(SSO_DISPLAY_NAME_MAX_LENGTH))
    ).not.toBeNull();
    expect(
      normalizeOwnDisplayName("a".repeat(SSO_DISPLAY_NAME_MAX_LENGTH + 1))
    ).toBeNull();
  });

  test("refuses anything that is not a string", () => {
    for (const value of [undefined, null, 7, {}, []]) {
      expect(normalizeOwnDisplayName(value)).toBeNull();
    }
  });
});
