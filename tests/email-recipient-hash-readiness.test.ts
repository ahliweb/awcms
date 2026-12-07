/**
 * The verdict of the email recipient-hash readiness check (Issue #1663,
 * ADR-0179 sections 3 and 5). Pure: the counts and the ring are handed in.
 * The counting SQL and the material probe against real tables are
 * `tests/integration/email-recipient-hash-keyed.integration.test.ts`.
 *
 * Each case is a way the control can be broken, and goes RED if the verdict
 * stops saying so: a row on a key id the ring lacks (a suppression that stops
 * suppressing), an id reused for different material, keyed rows with no ring, a
 * production deployment that sends mail with no ring.
 */
import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";

import {
  parseKeyRing,
  STRICT_KEY_RING_OPTIONS
} from "../src/lib/security/field-encryption";
import { evaluateEmailRecipientHashReadiness } from "../scripts/lib/email-recipient-hash-readiness";
import { checkEmailRecipientHashKeyIds } from "../scripts/security-readiness";

const key = () => randomBytes(32).toString("base64");

function ring(spec: string) {
  const parsed = parseKeyRing(spec, "TEST", STRICT_KEY_RING_OPTIONS);

  if (!parsed.ok) throw new Error(parsed.reason);

  return parsed;
}

const NO_RING = { ok: false, reason: "unset" } as const;
const verdict = (
  input: Partial<Parameters<typeof evaluateEmailRecipientHashReadiness>[0]>
) =>
  evaluateEmailRecipientHashReadiness({
    ring: ring(`k2:${key()},k1:${key()}`),
    counts: {},
    mismatchedKeyIds: [],
    ringRequired: false,
    ...input
  });

describe("evaluateEmailRecipientHashReadiness", () => {
  test("every row under the active key passes", () => {
    const result = verdict({ counts: { k2: 12 } });

    expect(result.status).toBe("pass");
    expect(result.evidence).toContain('active key "k2"');
  });

  test("rows still on the legacy value or a non-active key pass, and the evidence says how many stand between the operator and retiring the key", () => {
    const result = verdict({ counts: { k2: 5, k1: 3, legacy: 4, other: 9 } });

    expect(result.status).toBe("pass");
    // 3 + 4: the erased bucket is neither.
    expect(result.evidence).toContain(
      "7 row(s) are on the legacy value or a non-active key"
    );
  });

  test("a row on a key id the ring does NOT carry fails: it can never match again", () => {
    const result = verdict({ counts: { k2: 5, k9: 2 } });

    expect(result.status).toBe("fail");
    expect(result.evidence).toContain("k9");
    expect(result.evidence).toContain("missing from EMAIL_RECIPIENT_HASH_KEYS");
  });

  test("a key id reused for different material fails even though every id is in the ring", () => {
    const result = verdict({
      counts: { k2: 5, k1: 1 },
      mismatchedKeyIds: ["k1"]
    });

    expect(result.status).toBe("fail");
    expect(result.evidence).toContain("reused for different material");
    expect(result.evidence).toContain("k1");
  });

  test("keyed rows with no usable ring fail, whether or not the ring is required", () => {
    for (const ringRequired of [false, true]) {
      const result = verdict({
        ring: NO_RING,
        counts: { k1: 2, legacy: 1 },
        ringRequired
      });

      expect(result.status).toBe("fail");
      expect(result.evidence).toContain("k1");
    }
  });

  test("no ring and no keyed rows: a failure only where the ring is required (production with email on)", () => {
    expect(
      verdict({ ring: NO_RING, counts: { legacy: 3 }, ringRequired: true })
        .status
    ).toBe("fail");
    expect(
      verdict({ ring: NO_RING, counts: { legacy: 3 }, ringRequired: false })
        .status
    ).toBe("pass");
  });

  test("an erasure sentinel is not a key id and never fails the check", () => {
    expect(verdict({ counts: { k2: 1, other: 40 } }).status).toBe("pass");
  });

  test("the evidence carries key ids and counts only, never a hash or a key", () => {
    const secret = key();
    const result = verdict({
      ring: ring(`k2:${secret}`),
      counts: { k2: 1, k7: 1 }
    });

    expect(result.evidence).not.toContain(secret);
    expect(result.evidence).not.toMatch(/[0-9a-f]{64}/);
  });
});

describe("checkEmailRecipientHashKeyIds is registered before the shared pool is closed", () => {
  test("it exists, is critical, and runs before checkEntitlementBlastRadius", async () => {
    const source = await Bun.file("scripts/security-readiness.ts").text();
    const body = source.slice(
      source.indexOf("export async function runSecurityReadinessChecks")
    );
    const ours = body.indexOf("checkEmailRecipientHashKeyIds");

    expect(typeof checkEmailRecipientHashKeyIds).toBe("function");
    expect(ours).toBeGreaterThan(0);
    expect(ours).toBeLessThan(body.indexOf("checkEntitlementBlastRadius"));
    expect(source).toContain('const severity: CheckSeverity = "critical";');
  });
});
