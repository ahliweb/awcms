/**
 * Issue #1505 / ADR-0172 Decision 3.4 — graceful shutdown and the bounded
 * restart budget, with two REAL processes (primary + workers over node:cluster).
 */
import { describe, expect, test } from "bun:test";
import net from "node:net";

import {
  restartDelayMs,
  RESTART_BACKOFF_BASE_MS,
  RESTART_BACKOFF_MAX_MS
} from "../src/lib/server/app-supervisor";
import {
  installGracefulShutdown,
  parseShutdownTimeoutMs,
  resolveShutdownTimeoutMs
} from "../src/lib/server/graceful-shutdown";
import { validateEnv } from "../scripts/validate-env";

async function freePort(): Promise<number> {
  return await new Promise((resolve) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address() as net.AddressInfo;

      s.close(() => resolve(port));
    });
  });
}

function spawnPrimary(env: Record<string, string>) {
  return Bun.spawn(["bun", "tests/fixtures/app-supervisor/primary.ts"], {
    env: { ...process.env, ...env },
    stdout: "ignore",
    stderr: "ignore"
  });
}

async function waitUp(port: number): Promise<void> {
  const deadline = Date.now() + 15_000;

  while (Date.now() < deadline) {
    try {
      await fetch(`http://127.0.0.1:${port}/`);

      return;
    } catch {
      await Bun.sleep(100);
    }
  }

  throw new Error("primary never answered");
}

async function workerPids(port: number, samples = 40): Promise<Set<number>> {
  const pids = new Set<number>();

  for (let i = 0; i < samples; i += 1) {
    try {
      const body = (await (
        await fetch(`http://127.0.0.1:${port}/`)
      ).json()) as { pid: number };

      pids.add(body.pid);
    } catch {
      // a worker may be mid-restart
    }

    await Bun.sleep(5);
  }

  return pids;
}

describe("restart back-off schedule", () => {
  test("doubles from the base and is capped", () => {
    expect(restartDelayMs(1)).toBe(RESTART_BACKOFF_BASE_MS);
    expect(restartDelayMs(2)).toBe(RESTART_BACKOFF_BASE_MS * 2);
    expect(restartDelayMs(3)).toBe(RESTART_BACKOFF_BASE_MS * 4);
    expect(restartDelayMs(50)).toBe(RESTART_BACKOFF_MAX_MS);
    expect(restartDelayMs(1, 10, 100)).toBe(10);
    expect(restartDelayMs(9, 10, 100)).toBe(100);
  });
});

describe("APP_SHUTDOWN_TIMEOUT_MS", () => {
  test("unset is the default; in-bounds integers are accepted", () => {
    expect(parseShutdownTimeoutMs(undefined)).toEqual({ ok: true, ms: 30_000 });
    expect(parseShutdownTimeoutMs("1000")).toEqual({ ok: true, ms: 1000 });
    expect(parseShutdownTimeoutMs("120000")).toEqual({ ok: true, ms: 120000 });
  });

  test("refuses out-of-bounds and exotic values, and the boot resolver throws", () => {
    for (const bad of [
      "999",
      "120001",
      "0",
      "-5",
      "1e4",
      "2.5",
      "abc",
      "0x10"
    ]) {
      expect(parseShutdownTimeoutMs(bad).ok, bad).toBe(false);
    }

    expect(() =>
      resolveShutdownTimeoutMs({ APP_SHUTDOWN_TIMEOUT_MS: "5" })
    ).toThrow();
  });

  test("config:validate refuses the same values", () => {
    const base = {
      APP_ENV: "development",
      APP_URL: "http://localhost:4321",
      DATABASE_URL: "postgres://u:p@127.0.0.1:5432/db"
    };
    const bad = validateEnv({ ...base, APP_SHUTDOWN_TIMEOUT_MS: "5" });
    const ok = validateEnv({ ...base, APP_SHUTDOWN_TIMEOUT_MS: "15000" });

    expect(bad.some((m) => m.includes("APP_SHUTDOWN_TIMEOUT_MS"))).toBe(true);
    expect(ok.some((m) => m.includes("APP_SHUTDOWN_TIMEOUT_MS"))).toBe(false);
  });
});

describe("worker drain (unit)", () => {
  function fakeServer() {
    let closeCb: ((e?: Error) => void) | undefined;
    const calls = { closeAll: 0, idle: 0 };

    return {
      calls,
      finishClose: () => closeCb?.(),
      server: {
        close: (cb?: (e?: Error) => void) => {
          closeCb = cb;
        },
        closeIdleConnections: () => {
          calls.idle += 1;
        },
        closeAllConnections: () => {
          calls.closeAll += 1;
        }
      }
    };
  }

  test("a clean drain closes the pool and exits 0; a second signal is ignored", async () => {
    const f = fakeServer();
    const exits: number[] = [];
    let pools = 0;
    const h = installGracefulShutdown({
      server: f.server,
      closeResources: async () => {
        pools += 1;
      },
      timeoutMs: 5000,
      exit: (c) => exits.push(c),
      signalSource: { on: () => process }
    });
    const first = h.drain("SIGTERM");

    void h.drain("SIGTERM");
    expect(exits).toEqual([]);
    f.finishClose();
    await first;
    expect(exits).toEqual([0]);
    expect(pools).toBe(1);
  });

  test("a stuck request hits the hard timeout: connections destroyed, exit 1", async () => {
    const f = fakeServer();
    const exits: number[] = [];
    const h = installGracefulShutdown({
      server: f.server,
      closeResources: async () => {},
      timeoutMs: 30,
      exit: (c) => exits.push(c),
      signalSource: { on: () => process }
    });

    await h.drain("SIGTERM");
    expect(exits).toEqual([1]);
    expect(f.calls.closeAll).toBe(1);
  });

  test("a pool that fails to close does not block the exit", async () => {
    const f = fakeServer();
    const exits: number[] = [];
    const h = installGracefulShutdown({
      server: f.server,
      closeResources: async () => {
        throw new Error("boom");
      },
      timeoutMs: 5000,
      exit: (c) => exits.push(c),
      signalSource: { on: () => process }
    });
    const p = h.drain("SIGTERM");

    f.finishClose();
    await p;
    expect(exits).toEqual([0]);
  });
});

describe("failure tests with two real processes", () => {
  test("kill -9 a worker: it is restarted and the primary stays up", async () => {
    const port = await freePort();
    const proc = spawnPrimary({
      FIXTURE_PORT: String(port),
      FIXTURE_COUNT: "2",
      FIXTURE_BACKOFF_BASE_MS: "50"
    });

    try {
      await waitUp(port);

      const before = await workerPids(port);

      expect(before.size).toBe(2);

      const victim = [...before][0]!;

      process.kill(victim, "SIGKILL");

      const deadline = Date.now() + 15_000;
      let after = new Set<number>();

      while (Date.now() < deadline) {
        after = await workerPids(port, 30);

        if (after.size === 2 && !after.has(victim)) break;
      }

      expect(after.size).toBe(2);
      expect(after.has(victim)).toBe(false);
      expect(proc.exitCode).toBeNull();
    } finally {
      proc.kill("SIGTERM");
      await proc.exited;
    }
  }, 40_000);

  test("SIGTERM the primary under load: in-flight requests complete, exit 0", async () => {
    const port = await freePort();
    const proc = spawnPrimary({
      FIXTURE_PORT: String(port),
      FIXTURE_COUNT: "2",
      FIXTURE_SLOW_MS: "1200"
    });

    try {
      await waitUp(port);

      const inflight = Array.from({ length: 6 }, () =>
        fetch(`http://127.0.0.1:${port}/slow`).then((r) => r.status)
      );

      await Bun.sleep(300);
      proc.kill("SIGTERM");

      const statuses = await Promise.all(inflight);

      expect(statuses).toEqual([200, 200, 200, 200, 200, 200]);
      expect(await proc.exited).toBe(0);
    } finally {
      proc.kill("SIGKILL");
    }
  }, 40_000);

  test("a crash loop spends the budget and the primary exits non-zero", async () => {
    const port = await freePort();
    const proc = spawnPrimary({
      FIXTURE_PORT: String(port),
      FIXTURE_COUNT: "2",
      FIXTURE_CRASH: "1",
      FIXTURE_BUDGET: "3",
      FIXTURE_BACKOFF_BASE_MS: "10",
      FIXTURE_BACKOFF_MAX_MS: "40"
    });

    try {
      const code = await Promise.race([
        proc.exited,
        Bun.sleep(20_000).then(() => "still-running" as const)
      ]);

      expect(code).not.toBe("still-running");
      expect(code).not.toBe(0);
    } finally {
      proc.kill("SIGKILL");
    }
  }, 40_000);

  test("a worker that ignores the drain is killed at the hard timeout; primary exits 1", async () => {
    const port = await freePort();
    // Worker's own timeout (60 s) is far above the primary's (1 s + grace), so
    // the PRIMARY's SIGKILL path is the one under test.
    const proc = spawnPrimary({
      FIXTURE_PORT: String(port),
      FIXTURE_COUNT: "2",
      FIXTURE_SLOW_MS: "60000",
      FIXTURE_WORKER_TIMEOUT_MS: "60000",
      FIXTURE_SHUTDOWN_TIMEOUT_MS: "1000"
    });

    try {
      await waitUp(port);

      const pids = await workerPids(port, 30);

      void fetch(`http://127.0.0.1:${port}/slow`).catch(() => {});
      void fetch(`http://127.0.0.1:${port}/slow`).catch(() => {});
      await Bun.sleep(300);
      proc.kill("SIGTERM");

      const code = await Promise.race([
        proc.exited,
        Bun.sleep(15_000).then(() => "still-running" as const)
      ]);

      expect(code).toBe(1);

      // The stragglers were SIGKILLed, not orphaned.
      await Bun.sleep(300);

      for (const pid of pids) {
        let alive = true;

        try {
          process.kill(pid, 0);
        } catch {
          alive = false;
        }

        expect(alive, `worker ${pid} must be gone`).toBe(false);
      }
    } finally {
      proc.kill("SIGKILL");
    }
  }, 40_000);
});
