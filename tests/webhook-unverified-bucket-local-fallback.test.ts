/**
 * The per-address buckets in front of the public Meta and Telegram webhooks
 * count in-process when Redis is down (`onBackendError: "local"`, ADR-0186
 * section 6) instead of failing open, and a verified Meta delivery still gets
 * its unit back from that local counter.
 */
import { beforeEach, describe, expect, test } from "bun:test";

import {
  checkSharedRateLimit,
  rateLimitBucketCountForTests,
  refundSharedRateLimit,
  resetRateLimitForTests
} from "../src/lib/security/rate-limit";

const CONFIG = { maxAttempts: 3, windowMs: 60_000 };
const BROKEN = {
  send: async () => {
    throw new Error("redis unreachable");
  }
};
const LOCAL = { client: BROKEN, onBackendError: "local" as const };

describe("refundSharedRateLimit when the backend fails", () => {
  beforeEach(() => resetRateLimitForTests());

  test('"local" hands the unit back to the in-process bucket', async () => {
    const at = 1000;

    for (let index = 0; index < 3; index += 1) {
      expect((await checkSharedRateLimit("k", CONFIG, at, LOCAL)).allowed).toBe(
        true
      );
    }

    // Bucket is full; a verified delivery refunds its unit...
    await refundSharedRateLimit("k", CONFIG, at, LOCAL);

    // ...so exactly one more request fits, and then the limit holds again.
    expect((await checkSharedRateLimit("k", CONFIG, at, LOCAL)).allowed).toBe(
      true
    );
    expect((await checkSharedRateLimit("k", CONFIG, at, LOCAL)).allowed).toBe(
      false
    );
  });

  test("the default refund still fails open and touches no local bucket", async () => {
    for (let index = 0; index < 3; index += 1) {
      await checkSharedRateLimit("k", CONFIG, 1000, LOCAL);
    }

    await refundSharedRateLimit("k", CONFIG, 1000, { client: BROKEN });

    expect((await checkSharedRateLimit("k", CONFIG, 1000, LOCAL)).allowed).toBe(
      false
    );
  });

  test("a refund never creates a local bucket", async () => {
    await refundSharedRateLimit("never-charged", CONFIG, 1000, LOCAL);

    expect(rateLimitBucketCountForTests()).toBe(0);
  });

  test("unverified traffic past the limit is refused while verified requests keep passing", async () => {
    let refused = 0;

    for (let index = 0; index < 10; index += 1) {
      const gate = await checkSharedRateLimit("ip", CONFIG, 1000, LOCAL);

      if (!gate.allowed) {
        refused += 1;
        continue;
      }

      // Every even request is a verified delivery and is refunded.
      if (index % 2 === 0)
        await refundSharedRateLimit("ip", CONFIG, 1000, LOCAL);
    }

    // 5 verified deliveries were refunded; unverified ones stop at the limit.
    expect(refused).toBeGreaterThan(0);
    expect(refused).toBeLessThan(10);
  });
});

describe("the webhook routes opt the unverified per-address buckets in", () => {
  test("Meta: every charge and refund of an address, and of a tenant's large bodies, passes the local option", async () => {
    const source = await Bun.file(
      "src/pages/api/v1/whatsapp/webhooks/meta/[token].ts"
    ).text();

    expect(source).toContain('onBackendError: "local" as const');
    // POST and GET: one charge and one refund each.
    expect(source.match(/ipBucketKey\(client\)/g)).toHaveLength(4);
    expect(
      source.match(
        /ipBucketKey\(client\),\s*IP_BUCKET,\s*chargedAt,\s*UNVERIFIED_BUCKET_DEPS/g
      )
    ).toHaveLength(4);
    // Large bodies (#2323): one charge and one refund.
    expect(source.match(/largeBucketKey\(tenant\)/g)).toHaveLength(2);
    expect(
      source.match(
        /largeBucketKey\(tenant\),\s*LARGE_BUCKET,\s*largeChargedAt,\s*UNVERIFIED_BUCKET_DEPS/g
      )
    ).toHaveLength(2);
    // Nothing else in the file may use the local fallback by accident.
    expect(source.match(/UNVERIFIED_BUCKET_DEPS/g)).toHaveLength(7);
  });

  test("Telegram: the denied and per-address buckets opt in, the per-chat bucket does not", async () => {
    const source = await Bun.file(
      "src/pages/api/v1/telegram/webhook.ts"
    ).text();

    expect(source).toContain('onBackendError: "local" as const');
    expect(source.match(/PER_ADDRESS_BUCKET_DEPS/g)).toHaveLength(3);
    expect(source).toMatch(
      /telegram-webhook-denied:\$\{client\}`,[\s\S]*?PER_ADDRESS_BUCKET_DEPS/
    );
    expect(source).toMatch(
      /`telegram-webhook:\$\{client\}`,[\s\S]*?PER_ADDRESS_BUCKET_DEPS/
    );
    expect(source).toMatch(/chatBucketKey,\s*chatBucket,\s*chatChargedAt\s*\)/);
  });
});
