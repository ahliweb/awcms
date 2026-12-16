/**
 * The keyed reply-subscription hash and the fingerprint without an address
 * (Issue #1663, ADR-0179 slice 3).
 */
import { describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";

import { commentsEmailHashKeyProblems } from "../scripts/validate-env";
import { computeContentFingerprint } from "../src/modules/comments/domain/anti-abuse";
import {
  buildSubscriberEmailHashes,
  isLegacySubscriberEmailHash,
  resolveCommentsEmailHashRing,
  subscriberEmailHashesFor,
  subscriberEmailHashKeyId
} from "../src/modules/comments/domain/subscriber-email-hash";

const TENANT_A = "11111111-1111-1111-1111-111111111111";
const TENANT_B = "22222222-2222-2222-2222-222222222222";
const ADDRESS = "visitor@example.com";

const k1 = randomBytes(32).toString("base64");
const k2 = randomBytes(32).toString("base64");

const envWith = (ring: string | undefined): NodeJS.ProcessEnv => ({
  COMMENTS_EMAIL_HASH_KEYS: ring
});

const legacyValue = (address: string): string =>
  `sha256:${createHash("sha256").update(address).digest("hex")}`;

describe("subscriber email hash (ADR-0179 slice 3, row 9)", () => {
  test("is keyId:hex, never the unkeyed sha256 of the address", () => {
    const hashes = subscriberEmailHashesFor(
      TENANT_A,
      ADDRESS,
      envWith(`k1:${k1}`)
    )!;

    expect(hashes.primary).toMatch(/^k1:[0-9a-f]{64}$/);
    expect(hashes.primary).not.toBe(legacyValue(ADDRESS));
    expect(hashes.primary).not.toContain(
      createHash("sha256").update(ADDRESS).digest("hex")
    );
  });

  test("with no usable ring there is NO hash to write (fail closed)", () => {
    for (const ring of [undefined, "", "   ", "k1:not-a-key", `k1:${k1}x`]) {
      expect(subscriberEmailHashesFor(TENANT_A, ADDRESS, envWith(ring))).toBe(
        null
      );
    }
  });

  test("a row written under k1 is not matched by candidates that omit k1, nor by the unkeyed value", () => {
    const written = subscriberEmailHashesFor(
      TENANT_A,
      ADDRESS,
      envWith(`k1:${k1}`)
    )!.primary;
    const withoutK1 = subscriberEmailHashesFor(
      TENANT_A,
      ADDRESS,
      envWith(`k2:${k2}`)
    )!;

    expect(withoutK1.keyed).not.toContain(written);
    expect(withoutK1.all).not.toContain(written);
    // Recomputing from the address alone (what a database copy allows) misses.
    expect(legacyValue(ADDRESS)).not.toBe(written);
  });

  test("rotation: the new key writes, every key still matches an old row", () => {
    const before = subscriberEmailHashesFor(
      TENANT_A,
      ADDRESS,
      envWith(`k1:${k1}`)
    )!;
    const after = subscriberEmailHashesFor(
      TENANT_A,
      ADDRESS,
      envWith(`k2:${k2},k1:${k1}`)
    )!;

    expect(after.primary).toMatch(/^k2:/);
    expect(after.keyed).toHaveLength(2);
    expect(after.all).toContain(before.primary);
    expect(after.all).toContain(after.legacy);
    expect(after.all[after.all.length - 1]).toBe(legacyValue(ADDRESS));
  });

  test("is bound to the tenant and to the address", () => {
    const ring = envWith(`k1:${k1}`);
    const a = subscriberEmailHashesFor(TENANT_A, ADDRESS, ring)!.primary;
    const b = subscriberEmailHashesFor(TENANT_B, ADDRESS, ring)!.primary;
    const c = subscriberEmailHashesFor(
      TENANT_A,
      "other@example.com",
      ring
    )!.primary;

    expect(new Set([a, b, c]).size).toBe(3);
  });

  test("recognises its own shapes", () => {
    const ring = resolveCommentsEmailHashRing(envWith(`k1:${k1}`));

    if (!ring.ok) throw new Error("ring expected");

    const hashes = buildSubscriberEmailHashes(TENANT_A, ADDRESS, ring);

    expect(subscriberEmailHashKeyId(hashes.primary)).toBe("k1");
    expect(subscriberEmailHashKeyId(hashes.legacy)).toBe("legacy");
    expect(isLegacySubscriberEmailHash(hashes.legacy)).toBe(true);
    expect(isLegacySubscriberEmailHash(hashes.primary)).toBe(false);
    expect(subscriberEmailHashKeyId("unresolvable")).toBeNull();
  });
});

describe("content fingerprint carries no address (ADR-0179 section 6, row 8)", () => {
  test("the fingerprint input is the account or the hashed IP, so one body from one IP is one author whatever e-mail was typed", () => {
    const body = "Great post";
    const sameIp = (ipHash: string) =>
      computeContentFingerprint({ body, authorKey: ipHash });

    expect(sameIp("iphash")).toBe(sameIp("iphash"));
    expect(sameIp("iphash")).not.toBe(sameIp("otherhash"));
    // The old input (the raw address) is no longer what the service passes.
    expect(sameIp("iphash")).not.toBe(
      computeContentFingerprint({ body, authorKey: ADDRESS })
    );
  });
});

describe("COMMENTS_EMAIL_HASH_KEYS in config:validate", () => {
  test("unset is allowed (optional); a present ring must parse", () => {
    expect(commentsEmailHashKeyProblems({})).toEqual([]);
    expect(
      commentsEmailHashKeyProblems({ COMMENTS_EMAIL_HASH_KEYS: "k1:short" })
        .length
    ).toBe(1);
    expect(
      commentsEmailHashKeyProblems({ COMMENTS_EMAIL_HASH_KEYS: `k1:${k1}` })
    ).toEqual([]);
  });

  test("shares no key with the subscriber encryption key or another ring, and never echoes a value", () => {
    for (const other of [
      "COMMENTS_SUBSCRIBER_ENCRYPTION_KEY",
      "AUTH_IP_HASH_SECRET"
    ]) {
      const problems = commentsEmailHashKeyProblems({
        COMMENTS_EMAIL_HASH_KEYS: `k1:${k1}`,
        [other]: k1
      });

      expect(problems.some((p) => p.includes(other))).toBe(true);
      expect(problems.join(" ")).not.toContain(k1);
    }

    const ringProblems = commentsEmailHashKeyProblems({
      COMMENTS_EMAIL_HASH_KEYS: `k1:${k1}`,
      EMAIL_RECIPIENT_HASH_KEYS: `k9:${k1}`
    });

    expect(
      ringProblems.some((p) => p.includes("EMAIL_RECIPIENT_HASH_KEYS"))
    ).toBe(true);
  });
});
