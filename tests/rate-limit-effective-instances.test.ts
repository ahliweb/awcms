/**
 * Issue #1503 / ADR-0172 Decision 3.2 — the number of independent rate-limit
 * counters is replicas x processes, and above 1 it needs a shared store.
 *
 * The two-real-process test needs a real Redis, which CI's unit job does not
 * provide: it runs only when `REDIS_TEST_URL` is set (a throwaway server, e.g.
 * `docker run --network host redis:7-alpine --port <p>`), and says so when it
 * does not. Everything else here is pure.
 */
import { randomBytes } from "node:crypto";
import { describe, expect, test } from "bun:test";

import { effectiveInstanceCount } from "../src/lib/server/app-process-count";
import { declaredInstanceCount } from "../src/lib/security/rate-limit";
import { validateEnv } from "../scripts/validate-env";

const REDIS_ON = {
  REDIS_ENABLED: "true",
  REDIS_URL: "redis://127.0.0.1:6379/0",
  // More than one effective instance also requires the per-instance secrets
  // to be shared (#1577, #1578); this file tests only the Redis rule.
  AUTH_IP_HASH_SECRET: randomBytes(16).toString("hex"),
  COMMENTS_TIMING_SECRET: randomBytes(16).toString("hex")
};

const needsRedis = (env: Record<string, string | undefined>, vcpus = 8) =>
  validateEnv(env, vcpus).some((p) => p.includes("APP_PROCESS_COUNT = "));

describe("effective instance count = replicas x processes", () => {
  test("defaults and malformed values read as 1", () => {
    expect(effectiveInstanceCount({})).toBe(1);
    expect(effectiveInstanceCount({ APP_PROCESS_COUNT: "x" })).toBe(1);
    expect(effectiveInstanceCount({ APP_INSTANCE_COUNT: "0" })).toBe(1);
  });

  test("multiplies replicas by processes", () => {
    expect(effectiveInstanceCount({ APP_PROCESS_COUNT: "2" })).toBe(2);
    expect(effectiveInstanceCount({ APP_INSTANCE_COUNT: "3" })).toBe(3);
    expect(
      effectiveInstanceCount({
        APP_INSTANCE_COUNT: "3",
        APP_PROCESS_COUNT: "4"
      })
    ).toBe(12);
  });

  test("the runtime limiter reads the same number", () => {
    expect(declaredInstanceCount({ APP_PROCESS_COUNT: "2" })).toBe(2);
    expect(
      declaredInstanceCount({ APP_INSTANCE_COUNT: "2", APP_PROCESS_COUNT: "2" })
    ).toBe(4);
  });
});

describe("config:validate requires a shared store when the effective count is above 1", () => {
  test("count 1 never needs Redis", () => {
    expect(needsRedis({})).toBe(false);
    expect(
      needsRedis({ APP_PROCESS_COUNT: "1", APP_INSTANCE_COUNT: "1" })
    ).toBe(false);
  });

  test("two processes in one replica without Redis is rejected", () => {
    expect(needsRedis({ APP_PROCESS_COUNT: "2" })).toBe(true);
    expect(needsRedis({ APP_PROCESS_COUNT: "2", REDIS_ENABLED: "false" })).toBe(
      true
    );
    expect(needsRedis({ APP_PROCESS_COUNT: "2", REDIS_ENABLED: "true" })).toBe(
      true
    );
  });

  test("replicas x processes counts (1 x 2 and 2 x 1 are both above 1)", () => {
    expect(needsRedis({ APP_INSTANCE_COUNT: "2" })).toBe(true);
    expect(
      needsRedis({ APP_INSTANCE_COUNT: "2", APP_PROCESS_COUNT: "2" })
    ).toBe(true);
  });

  test("with Redis configured it passes", () => {
    expect(needsRedis({ APP_PROCESS_COUNT: "2", ...REDIS_ON })).toBe(false);
    expect(
      needsRedis({
        APP_INSTANCE_COUNT: "2",
        APP_PROCESS_COUNT: "4",
        ...REDIS_ON
      })
    ).toBe(false);
  });

  test("an above-cap count without Redis reports BOTH problems (the cap error does not hide it)", () => {
    const problems = validateEnv({ APP_PROCESS_COUNT: "9" }, 2);

    expect(problems.some((p) => p.includes("vCPU"))).toBe(true);
    expect(problems.some((p) => p.includes("APP_PROCESS_COUNT = 9"))).toBe(
      true
    );
  });
});

const REDIS_TEST_URL = process.env.REDIS_TEST_URL;

describe("two real processes", () => {
  const run = async (env: Record<string, string>) => {
    const procs = [0, 1].map(() =>
      Bun.spawn(["bun", "tests/fixtures/rate-limit/limiter.ts"], {
        env: { ...process.env, ...env },
        stdout: "pipe",
        stderr: "ignore"
      })
    );
    const outs = await Promise.all(
      procs.map(async (p) => {
        const text = await new Response(p.stdout).text();

        await p.exited;

        // The client also logs (e.g. "Redis connection closed"): take the
        // line that carries the verdicts.
        const line = text
          .trim()
          .split("\n")
          .find((l) => l.includes('"verdicts"'));

        return JSON.parse(line!) as { pid: number; verdicts: boolean[] };
      })
    );

    return outs.flatMap((o) => o.verdicts).filter(Boolean).length;
  };

  // Where the pipeline requires Redis (REQUIRE_REDIS_TEST=1, Issue #1705) a
  // missing URL must fail, not skip.
  test.skipIf(!REDIS_TEST_URL && process.env.REQUIRE_REDIS_TEST !== "1")(
    "with Redis the limit holds across both processes",
    async () => {
      expect(REDIS_TEST_URL).toBeTruthy();

      const key = `eff-${crypto.randomUUID()}`;
      const allowed = await run({
        REDIS_ENABLED: "true",
        REDIS_URL: REDIS_TEST_URL!,
        // The shipped ACL (deploy/redis/docker-compose.yml) only allows keys
        // under `~awcms:*`, and `buildRedisKey` puts REDIS_KEY_PREFIX first.
        // A prefix of its own (as this used to pass) is denied by the ACL, the
        // limiter fails open by design (ADR-0066) and no verdict is printed.
        // Isolation comes from the unique FIXTURE_KEY instead.
        REDIS_KEY_PREFIX: "awcms",
        FIXTURE_KEY: key,
        FIXTURE_ATTEMPTS: "3",
        FIXTURE_MAX: "3"
      });

      // 6 attempts in total against a limit of 3.
      expect(allowed).toBe(3);
    },
    30_000
  );

  test("control: without Redis each process counts alone, so the limit is multiplied (the defect the gate prevents)", async () => {
    const allowed = await run({
      REDIS_ENABLED: "false",
      FIXTURE_KEY: `ctl-${crypto.randomUUID()}`,
      FIXTURE_ATTEMPTS: "3",
      FIXTURE_MAX: "3"
    });

    expect(allowed).toBe(6);
  }, 30_000);
});
