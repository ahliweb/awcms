/**
 * The keyed email recipient hash (Issue #1663, ADR-0179). Pure: no database.
 * The behaviour on a real table (dual-read, upgrade on touch, isolation, the
 * 503 without a ring) is `tests/integration/email-test-recipients.integration.test.ts`.
 *
 * The control under test is "a stored recipient hash cannot be recomputed
 * without the key", so each test here is written to go RED if the hash falls
 * back to a plain `sha256(address)`.
 */
import { createHash, randomBytes } from "node:crypto";
import { describe, expect, test } from "bun:test";

import {
  keyedHash,
  parseKeyRing,
  STRICT_KEY_RING_OPTIONS
} from "../src/lib/security/field-encryption";
import {
  buildEmailRecipientHashes,
  emailRecipientHashListParam,
  emailRecipientHashesFor,
  EMAIL_RECIPIENT_HASH_PURPOSE,
  isLegacyEmailRecipientHash,
  resolveEmailRecipientRing
} from "../src/modules/email/domain/email-recipient-hash";
import {
  emailRecipientKeyProblems,
  validateEnv
} from "../scripts/validate-env";

const TENANT_A = "11111111-1111-4111-8111-111111111111";
const TENANT_B = "22222222-2222-4222-8222-222222222222";
const ADDRESS = "person@example.com";

const newKey = () => randomBytes(32).toString("base64");
const plainSha256 = (value: string) =>
  createHash("sha256").update(value).digest("hex");

function ringOf(spec: string) {
  const parsed = parseKeyRing(spec, "TEST_RING", STRICT_KEY_RING_OPTIONS);

  if (!parsed.ok) throw new Error(parsed.reason);

  return parsed;
}

describe("a stored email recipient hash is keyed", () => {
  const k1 = newKey();
  const ring = ringOf(`k1:${k1}`);

  test("a new row's hash is keyId:hex and is NOT the plain SHA-256 of the address", () => {
    const hashes = buildEmailRecipientHashes(TENANT_A, ADDRESS, ring);

    expect(hashes.primary).toMatch(/^k1:[0-9a-f]{64}$/);
    expect(hashes.primary).not.toBe(plainSha256(ADDRESS));
    expect(hashes.primary).not.toContain(plainSha256(ADDRESS));
    expect(isLegacyEmailRecipientHash(hashes.primary)).toBe(false);
  });

  test("without the key the hash cannot be recomputed: a dictionary of plain and tenant-salted hashes finds nothing", () => {
    const { primary } = buildEmailRecipientHashes(TENANT_A, ADDRESS, ring);
    const dictionary = [
      plainSha256(ADDRESS),
      plainSha256(`${TENANT_A}:${ADDRESS}`),
      plainSha256(
        `${TENANT_A}\u0000${EMAIL_RECIPIENT_HASH_PURPOSE}\u0000${ADDRESS}`
      )
    ].flatMap((digest) => [digest, `k1:${digest}`]);

    expect(dictionary).not.toContain(primary);
  });

  test("the key is what makes it: another key gives an unrelated value", () => {
    const other = ringOf(`k1:${newKey()}`);

    expect(
      buildEmailRecipientHashes(TENANT_A, ADDRESS, other).primary
    ).not.toBe(buildEmailRecipientHashes(TENANT_A, ADDRESS, ring).primary);
  });

  test("tenant-bound and purpose-bound", () => {
    const a = buildEmailRecipientHashes(TENANT_A, ADDRESS, ring).primary;
    const b = buildEmailRecipientHashes(TENANT_B, ADDRESS, ring).primary;
    const otherPurpose = keyedHash(
      ADDRESS,
      { purpose: "whatsapp.recipient", tenantId: TENANT_A },
      ring.keys[0]!
    );

    expect(a).not.toBe(b);
    expect(a).not.toBe(otherPurpose);
    expect(a).toBe(
      keyedHash(
        ADDRESS,
        { purpose: EMAIL_RECIPIENT_HASH_PURPOSE, tenantId: TENANT_A },
        ring.keys[0]!
      )
    );
  });

  test("deterministic (an equality lookup and a unique index still work)", () => {
    expect(buildEmailRecipientHashes(TENANT_A, ADDRESS, ring)).toEqual(
      buildEmailRecipientHashes(TENANT_A, ADDRESS, ring)
    );
  });
});

describe("rotation and dual-read", () => {
  const k1 = newKey();
  const k2 = newKey();

  test("a row written under k1 is matched while k1 is in the ring, and not once it is not", () => {
    const writtenUnderK1 = buildEmailRecipientHashes(
      TENANT_A,
      ADDRESS,
      ringOf(`k1:${k1}`)
    ).primary;
    const rotated = buildEmailRecipientHashes(
      TENANT_A,
      ADDRESS,
      ringOf(`k2:${k2},k1:${k1}`)
    );
    const retired = buildEmailRecipientHashes(
      TENANT_A,
      ADDRESS,
      ringOf(`k2:${k2}`)
    );

    // New writes use the first key; lookups still reach the old row.
    expect(rotated.primary.startsWith("k2:")).toBe(true);
    expect(rotated.keyed).toHaveLength(2);
    expect(rotated.all).toContain(writtenUnderK1);
    // A candidate list that omits k1 cannot match it.
    expect(retired.all).not.toContain(writtenUnderK1);
  });

  test("the candidate count is the ring's size, whichever key wrote the row", () => {
    expect(
      buildEmailRecipientHashes(TENANT_A, ADDRESS, ringOf(`k2:${k2},k1:${k1}`))
        .keyed
    ).toHaveLength(2);
    expect(
      buildEmailRecipientHashes(TENANT_A, ADDRESS, ringOf(`k1:${k1}`)).keyed
    ).toHaveLength(1);
  });

  test("the legacy unkeyed value is matched on READ only: it is in `all`, never `primary`", () => {
    const hashes = buildEmailRecipientHashes(
      TENANT_A,
      ADDRESS,
      ringOf(`k1:${k1}`)
    );

    expect(hashes.legacy).toBe(plainSha256(ADDRESS));
    expect(isLegacyEmailRecipientHash(hashes.legacy)).toBe(true);
    expect(hashes.all).toContain(hashes.legacy);
    expect(hashes.primary).not.toBe(hashes.legacy);
    expect(hashes.keyed).not.toContain(hashes.legacy);
  });

  test("the list parameter carries every candidate and cannot be split wrongly", () => {
    const hashes = buildEmailRecipientHashes(
      TENANT_A,
      ADDRESS,
      ringOf(`k2:${k2},k1:${k1}`)
    );
    const parts = emailRecipientHashListParam(hashes).split(",");

    expect(parts).toEqual(hashes.all);
    expect(parts).toHaveLength(3);
  });
});

describe("no usable ring fails closed", () => {
  test("no ring: no hashes at all, never an unkeyed fallback", () => {
    expect(emailRecipientHashesFor(TENANT_A, ADDRESS, {})).toBeNull();
    expect(
      emailRecipientHashesFor(TENANT_A, ADDRESS, {
        EMAIL_RECIPIENT_HASH_KEYS: "   "
      })
    ).toBeNull();
  });

  test("a malformed, short, placeholder or duplicate ring is refused", () => {
    for (const value of [
      "not-a-ring",
      `k1:${randomBytes(16).toString("base64")}`,
      "k1:changeme-changeme-changeme-changeme=",
      `K1:${newKey()}`,
      (() => {
        const key = newKey();
        return `k1:${key},k2:${key}`;
      })()
    ]) {
      const env = { EMAIL_RECIPIENT_HASH_KEYS: value };

      expect(resolveEmailRecipientRing(env).ok).toBe(false);
      expect(emailRecipientHashesFor(TENANT_A, ADDRESS, env)).toBeNull();
    }
  });

  test("a valid ring hashes", () => {
    const hashes = emailRecipientHashesFor(TENANT_A, ADDRESS, {
      EMAIL_RECIPIENT_HASH_KEYS: `k1:${newKey()}`
    });

    expect(hashes?.primary).toMatch(/^k1:[0-9a-f]{64}$/);
  });
});

describe("config:validate on EMAIL_RECIPIENT_HASH_KEYS", () => {
  test("unset is not a problem on its own (the allow-list fails closed)", () => {
    expect(emailRecipientKeyProblems({})).toEqual([]);
  });

  test("a present but malformed ring is a problem, and the value is never echoed", () => {
    const secret = "k1:changeme-this-looks-like-a-placeholder-value";
    const problems = emailRecipientKeyProblems({
      EMAIL_RECIPIENT_HASH_KEYS: secret
    });

    expect(problems).toHaveLength(1);
    expect(problems.join(" ")).not.toContain("changeme-this");
  });

  test("a ring that shares a key with another dataset's ring or secret is refused", () => {
    const shared = newKey();

    for (const other of [
      "WHATSAPP_RECIPIENT_HASH_KEYS",
      "CRM_LEADS_HASH_KEYS",
      "TELEGRAM_CHAT_HASH_KEYS"
    ]) {
      const problems = emailRecipientKeyProblems({
        EMAIL_RECIPIENT_HASH_KEYS: `k1:${shared}`,
        [other]: `x1:${shared}`
      });

      expect(problems.some((p) => p.includes(other))).toBe(true);
    }

    for (const single of [
      "AUTH_IP_HASH_SECRET",
      "COMMENTS_SUBSCRIBER_ENCRYPTION_KEY"
    ]) {
      expect(
        emailRecipientKeyProblems({
          EMAIL_RECIPIENT_HASH_KEYS: `k1:${shared}`,
          [single]: shared
        }).some((p) => p.includes(single))
      ).toBe(true);
    }
  });

  test("a distinct, valid ring passes and is reached by validateEnv", () => {
    expect(
      emailRecipientKeyProblems({
        EMAIL_RECIPIENT_HASH_KEYS: `k1:${newKey()}`,
        WHATSAPP_RECIPIENT_HASH_KEYS: `k1:${newKey()}`
      })
    ).toEqual([]);

    const problems = validateEnv({
      APP_ENV: "development",
      EMAIL_RECIPIENT_HASH_KEYS: "garbage"
    });

    expect(problems.some((p) => p.includes("EMAIL_RECIPIENT_HASH_KEYS"))).toBe(
      true
    );
  });
});
