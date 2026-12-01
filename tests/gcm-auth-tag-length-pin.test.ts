import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

/**
 * Issue #1548 — every AES-GCM decipher pins `authTagLength` in the call itself.
 * Bun already rejects non-16-byte tags at runtime (Node does not), so this is a
 * source pin: it is the only thing that goes red if the option is removed.
 */
const FILES = [
  "../src/lib/security/field-encryption.ts",
  "../src/lib/auth/mfa-secret-crypto.ts",
  "../src/lib/auth/sso-credential-crypto.ts",
  "../src/lib/security/secure-url-params.ts",
  "../src/modules/comments/domain/subscriber-crypto.ts"
];

describe("AES-GCM decipher pins authTagLength", () => {
  test.each(FILES)("%s", (file) => {
    const source = readFileSync(new URL(file, import.meta.url), "utf8");
    const calls = [...source.matchAll(/createDecipheriv\(/g)];

    expect(calls.length).toBeGreaterThan(0);
    expect(/const TAG_BYTE_LENGTH = 16;/.test(source)).toBe(true);
    expect([
      ...source.matchAll(
        /createDecipheriv\([^;]*?\{\s*authTagLength:\s*TAG_BYTE_LENGTH\s*\}\s*\)/gs
      )
    ]).toHaveLength(calls.length);
  });
});
