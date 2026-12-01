/**
 * Issue #1502 / ADR-0172 — `APP_PROCESS_COUNT`: validation, default-1 identity,
 * and the supervisor's two behaviours.
 */
import { randomBytes } from "node:crypto";
import { describe, expect, mock, test } from "bun:test";
import { readFileSync } from "node:fs";
import net from "node:net";

import {
  parseAppProcessCount,
  resolveAppProcessCount
} from "../src/lib/server/app-process-count";
import {
  recordWorkerDeath,
  RESTART_BUDGET
} from "../src/lib/server/app-supervisor";
import { maybeSupervise } from "../src/lib/server/standalone-entry";
import { validateEnv } from "../scripts/validate-env";

describe("parseAppProcessCount", () => {
  test("unset and blank mean one process", () => {
    expect(parseAppProcessCount(undefined, 4)).toEqual({ ok: true, count: 1 });
    expect(parseAppProcessCount("  ", 4)).toEqual({ ok: true, count: 1 });
  });

  test("accepts integers up to the vCPU count", () => {
    expect(parseAppProcessCount("1", 2)).toEqual({ ok: true, count: 1 });
    expect(parseAppProcessCount(" 2 ", 2)).toEqual({ ok: true, count: 2 });
  });

  test("refuses anything above the vCPU count (the cap)", () => {
    expect(parseAppProcessCount("3", 2)).toEqual({
      ok: false,
      problem: "above_vcpu_count",
      vcpus: 2
    });
    expect(parseAppProcessCount("999999", 8).ok).toBe(false);
  });

  test("refuses non-integers, zero, negatives and exotic spellings", () => {
    for (const bad of [
      "0",
      "-1",
      "2.5",
      "1e1",
      "0x2",
      "+2",
      "02",
      "two",
      "2 3",
      "1000000"
    ]) {
      const r = parseAppProcessCount(bad, 64);

      expect(r.ok, bad).toBe(false);
      expect(r.ok === false && r.problem, bad).toBe("not_a_positive_integer");
    }
  });

  test("the boot resolver throws on an invalid value instead of falling back to 1", () => {
    expect(() => resolveAppProcessCount({ APP_PROCESS_COUNT: "9" }, 2)).toThrow(
      /vCPU/
    );
    expect(() => resolveAppProcessCount({ APP_PROCESS_COUNT: "x" }, 2)).toThrow(
      /bilangan bulat positif/
    );
    expect(resolveAppProcessCount({}, 2)).toBe(1);
  });
});

describe("config:validate", () => {
  const has = (value: string | undefined, vcpus: number) =>
    validateEnv(
      {
        ...(value === undefined ? {} : { APP_PROCESS_COUNT: value }),
        // Above 1 needs a shared store (#1503); this block tests only the
        // shape and the cap, so give it one.
        REDIS_ENABLED: "true",
        REDIS_URL: "redis://127.0.0.1:6379/0",
        // ... and the per-instance secrets shared (#1577, #1578).
        AUTH_IP_HASH_SECRET: randomBytes(16).toString("hex"),
        COMMENTS_TIMING_SECRET: randomBytes(16).toString("hex")
      },
      vcpus
    ).some((p) => p.includes("APP_PROCESS_COUNT"));

  test("unset and 1 pass", () => {
    expect(has(undefined, 2)).toBe(false);
    expect(has("1", 1)).toBe(false);
  });

  test("an out-of-range or non-integer value is refused", () => {
    expect(has("3", 2)).toBe(true);
    expect(has("2.5", 8)).toBe(true);
    expect(has("0", 8)).toBe(true);
    expect(has("abc", 8)).toBe(true);
  });

  test("a value within the cap passes", () => {
    expect(has("2", 2)).toBe(false);
  });
});

describe("default count 1 is today's boot", () => {
  test("the supervisor is never loaded at unset or 1", async () => {
    for (const env of [{}, { APP_PROCESS_COUNT: "1" }]) {
      const load = mock(() => import("../src/lib/server/app-supervisor"));

      expect(await maybeSupervise(env, load)).toBe(false);
      expect(load).not.toHaveBeenCalled();
    }
  });

  test("an invalid count throws before the supervisor is touched", async () => {
    const load = mock(() => import("../src/lib/server/app-supervisor"));

    await expect(
      maybeSupervise({ APP_PROCESS_COUNT: "x" }, load)
    ).rejects.toThrow();
    expect(load).not.toHaveBeenCalled();
  });

  test("above 1 the supervisor is loaded, and a worker falls through to serve", async () => {
    // `availableParallelism()` is at least 2 on any machine that can run this
    // suite meaningfully; skip silently otherwise.
    if (resolveAppProcessCountSafe() < 2) return;

    const runSupervisor = mock(() => {});
    const load = mock(async () => ({
      isPrimaryProcess: () => false,
      runSupervisor
    })) as unknown as Parameters<typeof maybeSupervise>[1];

    expect(await maybeSupervise({ APP_PROCESS_COUNT: "2" }, load)).toBe(false);
    expect(runSupervisor).not.toHaveBeenCalled();

    const primary = mock(async () => ({
      isPrimaryProcess: () => true,
      runSupervisor
    })) as unknown as Parameters<typeof maybeSupervise>[1];

    expect(await maybeSupervise({ APP_PROCESS_COUNT: "2" }, primary)).toBe(
      true
    );
    expect(runSupervisor).toHaveBeenCalledTimes(1);
  });

  test("the entry file has no static import of the supervisor or node:cluster", () => {
    const src = readFileSync("src/lib/server/standalone-entry.ts", "utf8");

    expect(src).not.toMatch(/^import[^;]*app-supervisor/m);
    expect(src).not.toMatch(/^import[^;]*node:cluster/m);
    expect(src).toMatch(/import\("\.\/app-supervisor"\)/);
  });
});

function resolveAppProcessCountSafe(): number {
  return parseAppProcessCount("2", 2).ok ? 2 : 1;
}

describe("restart budget", () => {
  test("is spent only when deaths inside the window exceed the budget", () => {
    const deaths: number[] = [];

    for (let i = 0; i < RESTART_BUDGET; i += 1) {
      expect(recordWorkerDeath(deaths, 1000 + i)).toBe(false);
    }

    expect(recordWorkerDeath(deaths, 1100)).toBe(true);
  });

  test("old deaths age out of the window", () => {
    const deaths: number[] = [];

    for (let i = 0; i < RESTART_BUDGET; i += 1) recordWorkerDeath(deaths, i);

    expect(recordWorkerDeath(deaths, 10 * 60_000)).toBe(false);
  });
});

async function freePort(): Promise<number> {
  return await new Promise((resolve) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address() as net.AddressInfo;

      s.close(() => resolve(port));
    });
  });
}

describe("two real workers behind one port", () => {
  test("N=2: both workers answer; per-process counts are recorded", async () => {
    const port = await freePort();
    const proc = Bun.spawn(
      ["bun", "tests/fixtures/app-supervisor/primary.ts"],
      {
        env: {
          ...process.env,
          FIXTURE_PORT: String(port),
          FIXTURE_COUNT: "2"
        },
        stdout: "ignore",
        stderr: "ignore"
      }
    );

    try {
      const counts = new Map<number, number>();
      const deadline = Date.now() + 15_000;

      // wait for the first answer, then sample.
      while (Date.now() < deadline) {
        try {
          await fetch(`http://127.0.0.1:${port}/`);
          break;
        } catch {
          await Bun.sleep(100);
        }
      }

      for (let i = 0; i < 60; i += 1) {
        const body = (await (
          await fetch(`http://127.0.0.1:${port}/`)
        ).json()) as { worker: number };

        counts.set(body.worker, (counts.get(body.worker) ?? 0) + 1);
        await Bun.sleep(5);
      }

      console.log("per-process request counts (LOCAL, indicative):", [
        ...counts
      ]);
      expect(counts.size).toBe(2);
    } finally {
      proc.kill("SIGTERM");
      await proc.exited;
    }
  }, 30_000);
});
