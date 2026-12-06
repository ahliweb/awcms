/**
 * Issue #1540 — counter lifecycle and refund safety against a REAL Redis.
 *
 * Skipped locally unless `REDIS_TEST_URL` is set (run a throwaway Redis,
 * `export REDIS_TEST_URL=redis://user:pass@127.0.0.1:PORT`). CI shard 1 runs
 * it against an ACL-restricted Redis and sets `REQUIRE_REDIS_TEST=1`, which
 * makes a missing `REDIS_TEST_URL` a FAILURE instead of a silent skip. It is meant to be run
 * against the ACL the deployment ships (`deploy/redis/docker-compose.yml`:
 * `+@read +@write -@dangerous`), which does NOT grant EVAL or MULTI — that is
 * why the limiter is built from plain read/write commands only.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { RedisClient } from "bun";

import {
  checkSharedRateLimit,
  refundSharedRateLimit
} from "../src/lib/security/rate-limit";

const URL = process.env.REDIS_TEST_URL;
const suite = URL ? describe : describe.skip;

// A skip that CI cannot tell from a pass is how this suite went unrun before
// Issue #1540: the pipeline step that owns it sets REQUIRE_REDIS_TEST=1, and
// then a missing URL must fail rather than skip.
describe("Redis suite is not silently skipped where it is required", () => {
  test("REDIS_TEST_URL is set whenever REQUIRE_REDIS_TEST=1", () => {
    if (process.env.REQUIRE_REDIS_TEST === "1") {
      expect(URL).toBeTruthy();
    }
  });
});

const CONFIG = { maxAttempts: 3, windowMs: 60_000 };
const NOW = 1_800_000_040_000; // mid-window: 40 s in, 20 s left
const PREFIX = `awcms:t1540:${process.pid}:`;

let redis: RedisClient;

const buildKey = (raw: string) => `${PREFIX}${raw}`;
const keyFor = (key: string, at: number) =>
  buildKey(`${key}:${Math.floor(at / CONFIG.windowMs)}`);

type Client = { send(command: string, args: string[]): Promise<unknown> };

function wrap(
  failOn: (command: string, args: string[]) => boolean = () => false
): Client {
  return {
    send: async (command, args) => {
      if (failOn(command, args)) throw new Error("injected failure");

      return redis.send(command, args);
    }
  };
}

const deps = (client: Client) => ({ client, buildKey });
const ttl = async (key: string) => Number(await redis.send("PTTL", [key]));
const value = async (key: string) => {
  const raw = await redis.send("GET", [key]);

  return raw === null ? null : Number(raw);
};

suite("shared rate limit on a real Redis (#1540)", () => {
  beforeAll(async () => {
    redis = new RedisClient(URL!);
    await redis.connect();
  });

  afterAll(async () => {
    // SCAN, not KEYS: the shipped ACL denies `-@dangerous`, and it is the
    // honest way to clean up a prefix on a shared server.
    let cursor = "0";

    do {
      const [next, keys] = (await redis.send("SCAN", [
        cursor,
        "MATCH",
        `${PREFIX}*`,
        "COUNT",
        "100"
      ])) as [string, string[]];

      for (const key of keys) await redis.send("DEL", [key]);
      cursor = String(next);
    } while (cursor !== "0");

    redis.close();
  });

  test("a counter key carries a bounded lifetime on the first hit", async () => {
    await checkSharedRateLimit("ttl-basic", CONFIG, NOW, deps(wrap()));

    const t = await ttl(keyFor("ttl-basic", NOW));

    expect(t).toBeGreaterThan(0);
    expect(t).toBeLessThanOrEqual(CONFIG.windowMs);
  });

  test("the key has its TTL after the FIRST hit even when PEXPIRE is unavailable", async () => {
    // Every PEXPIRE fails; the TTL must come from the creating command itself.
    const noExpire = wrap((command) => command === "PEXPIRE");

    await checkSharedRateLimit("ttl-first", CONFIG, NOW, deps(noExpire));

    const key = keyFor("ttl-first", NOW);

    expect(await value(key)).toBe(1);
    expect(await ttl(key)).toBeGreaterThan(0);
    expect(await ttl(key)).toBeLessThanOrEqual(CONFIG.windowMs);
  });

  test("a counter written by an earlier release keeps counting (no flush, no break)", async () => {
    const key = keyFor("ttl-legacy", NOW);

    await redis.send("SET", [key, "1"]);

    const next = await checkSharedRateLimit(
      "ttl-legacy",
      CONFIG,
      NOW,
      deps(wrap())
    );

    expect(next.allowed).toBe(true);
    expect(await value(key)).toBe(2);
  });

  test("the TTL is not re-armed on later hits (a steady attacker cannot slide the window)", async () => {
    await checkSharedRateLimit("ttl-slide", CONFIG, NOW, deps(wrap()));

    const key = keyFor("ttl-slide", NOW);

    await redis.send("PEXPIRE", [key, "5000"]);
    await checkSharedRateLimit("ttl-slide", CONFIG, NOW, deps(wrap()));

    expect(await ttl(key)).toBeLessThanOrEqual(5000);
  });

  test("a refund never creates a key, never goes below zero", async () => {
    // Refunds never create keys and never leave a counter below zero.
    await refundSharedRateLimit("refund-missing", CONFIG, NOW, deps(wrap()));
    expect(await value(keyFor("refund-missing", NOW))).toBeNull();

    await checkSharedRateLimit("refund-floor", CONFIG, NOW, deps(wrap()));
    for (let i = 0; i < 5; i += 1) {
      await refundSharedRateLimit("refund-floor", CONFIG, NOW, deps(wrap()));
    }

    const key = keyFor("refund-floor", NOW);

    expect(await value(key)).toBe(0);
    expect(await ttl(key)).toBeGreaterThan(0);

    // Capacity is exactly the configured one: three allowed, fourth refused.
    for (let i = 0; i < 3; i += 1) {
      expect(
        (await checkSharedRateLimit("refund-floor", CONFIG, NOW, deps(wrap())))
          .allowed
      ).toBe(true);
    }
    expect(
      (await checkSharedRateLimit("refund-floor", CONFIG, NOW, deps(wrap())))
        .allowed
    ).toBe(false);
  });

  test("a key that expires between the refund's read and write is left at zero with a TTL", async () => {
    await checkSharedRateLimit("refund-race", CONFIG, NOW, deps(wrap()));

    const key = keyFor("refund-race", NOW);
    // The key vanishes right after the refund reads it, as an expiry would.
    const racing: Client = {
      send: async (command, args) => {
        const result = await redis.send(command, args);

        if (command === "GET" && args[0] === key)
          await redis.send("DEL", [key]);

        return result;
      }
    };

    await refundSharedRateLimit("refund-race", CONFIG, NOW, deps(racing));

    expect(await value(key)).toBe(0);
    expect(await ttl(key)).toBeGreaterThan(0);
  });

  test("a refund charged in one window cannot change the next window's capacity", async () => {
    const chargedAt = NOW;
    const nextWindow = NOW + CONFIG.windowMs;

    await checkSharedRateLimit(
      "refund-window",
      CONFIG,
      chargedAt,
      deps(wrap())
    );
    await checkSharedRateLimit(
      "refund-window",
      CONFIG,
      nextWindow,
      deps(wrap())
    );
    await checkSharedRateLimit(
      "refund-window",
      CONFIG,
      nextWindow,
      deps(wrap())
    );

    // The refund is for the charge made in the FIRST window.
    await refundSharedRateLimit(
      "refund-window",
      CONFIG,
      chargedAt,
      deps(wrap())
    );

    expect(await value(keyFor("refund-window", nextWindow))).toBe(2);
    expect(await value(keyFor("refund-window", chargedAt))).toBe(0);
  });

  test("two clients charging concurrently agree on the count", async () => {
    const a = wrap();
    const b = wrap();
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        checkSharedRateLimit("concurrent", CONFIG, NOW, deps(i % 2 ? a : b))
      )
    );

    expect(results.filter((r) => r.allowed)).toHaveLength(3);
    expect(await value(keyFor("concurrent", NOW))).toBe(10);
    expect(await ttl(keyFor("concurrent", NOW))).toBeGreaterThan(0);
  });

  test("a counter that expired is a fresh window, and a late refund cannot resurrect it", async () => {
    const short = { maxAttempts: 2, windowMs: 200 };
    const at = 1_800_000_000_100;
    const key = buildKey(`expiry:${Math.floor(at / short.windowMs)}`);

    await checkSharedRateLimit("expiry", short, at, deps(wrap()));
    await Bun.sleep(260);
    expect(await value(key)).toBeNull();

    await refundSharedRateLimit("expiry", short, at, deps(wrap()));
    expect(await value(key)).toBeNull();
  });

  test("a Redis failure still fails OPEN", async () => {
    const broken = wrap(() => true);

    expect(
      (await checkSharedRateLimit("open", CONFIG, NOW, deps(broken))).allowed
    ).toBe(true);
    await refundSharedRateLimit("open", CONFIG, NOW, deps(broken));
  });
});
