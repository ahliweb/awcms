/**
 * Issue #1506 / ADR-0172 Decision 3.5 — process label on logs and metric series,
 * and a health view that does not hide a dead sibling.
 */
import { afterEach, describe, expect, test } from "bun:test";
import net from "node:net";

import { log } from "../src/lib/logging/logger";
import {
  createNoopMetricsPort,
  recordGauge,
  resetMetricsPortForTests,
  setMetricsPort,
  type MetricLabels
} from "../src/lib/observability/metrics-port";
import {
  acceptSupervisorMessage,
  currentWorkerId,
  describeProcessHealth,
  resetSupervisorSnapshotForTests,
  SUPERVISOR_MESSAGE_TYPE
} from "../src/lib/server/supervisor-status";

afterEach(() => {
  delete process.env.APP_WORKER_ID;
  resetSupervisorSnapshotForTests();
  resetMetricsPortForTests();
});

describe("currentWorkerId", () => {
  test("accepts only a small decimal slot number", () => {
    expect(currentWorkerId({})).toBeUndefined();
    expect(currentWorkerId({ APP_WORKER_ID: "2" })).toBe("2");

    for (const bad of [
      "",
      "0",
      "02",
      "-1",
      "a",
      "1 2",
      "1e1",
      "12345",
      "x\n1"
    ]) {
      expect(currentWorkerId({ APP_WORKER_ID: bad }), bad).toBeUndefined();
    }
  });
});

describe("log label", () => {
  function capture(fn: () => void): Record<string, unknown> {
    const original = console.log;
    let line = "";

    console.log = (value: string) => {
      line = value;
    };

    try {
      fn();
    } finally {
      console.log = original;
    }

    return JSON.parse(line) as Record<string, unknown>;
  }

  test("a supervised worker's line carries workerId and processRole; no label at count 1", () => {
    const plain = capture(() => log("info", "x.y"));

    expect(plain).not.toHaveProperty("workerId");
    expect(plain).not.toHaveProperty("processRole");

    process.env.APP_WORKER_ID = "2";

    const labelled = capture(() => log("info", "x.y"));

    expect(labelled.workerId).toBe("2");
    expect(labelled.processRole).toBe("worker");
  });

  test("a caller cannot spoof the label, and redaction still applies", () => {
    process.env.APP_WORKER_ID = "1";

    const line = capture(() =>
      log("info", "x.y", { workerId: "99", password: "hunter2" })
    );

    expect(line.workerId).toBe("1");
    expect(JSON.stringify(line)).not.toContain("hunter2");
  });
});

describe("metric series label", () => {
  test("every series carries workerId when supervised, and a caller cannot override it", () => {
    const seen: MetricLabels[] = [];

    setMetricsPort({
      ...createNoopMetricsPort(),
      setGauge: (_n, _v, labels) => {
        seen.push(labels);
      }
    });

    recordGauge("db_pool_work_class_active", 3, { workClass: "interactive" });
    process.env.APP_WORKER_ID = "2";
    recordGauge("db_pool_work_class_active", 3, {
      workClass: "interactive",
      workerId: "evil"
    });

    expect(seen[0]).toEqual({ workClass: "interactive" });
    expect(seen[1]).toEqual({ workClass: "interactive", workerId: "2" });
  });
});

describe("describeProcessHealth", () => {
  const msg = (workers: Array<[number, string]>, count = 2) => ({
    type: SUPERVISOR_MESSAGE_TYPE,
    snapshot: {
      count,
      workers: workers.map(([workerId, state]) => ({ workerId, state }))
    }
  });

  test("an unsupervised process is ok with today's shape", () => {
    expect(describeProcessHealth({})).toEqual({ status: "ok" });
  });

  test("supervised and all up is ok; a non-up slot or a missing slot is degraded", () => {
    process.env.APP_WORKER_ID = "1";
    acceptSupervisorMessage(
      msg([
        [1, "up"],
        [2, "up"]
      ])
    );
    expect(describeProcessHealth().status).toBe("ok");

    acceptSupervisorMessage(
      msg([
        [1, "up"],
        [2, "restarting"]
      ])
    );
    expect(describeProcessHealth().status).toBe("degraded");

    acceptSupervisorMessage(
      msg([
        [1, "up"],
        [2, "starting"]
      ])
    );
    expect(describeProcessHealth().status).toBe("degraded");

    acceptSupervisorMessage(msg([[1, "up"]]));
    expect(describeProcessHealth().status).toBe("degraded");
  });

  test("supervised but never told is degraded, never ok (fail closed)", () => {
    process.env.APP_WORKER_ID = "1";
    expect(describeProcessHealth().status).toBe("degraded");
  });

  test("malformed messages are ignored", () => {
    process.env.APP_WORKER_ID = "1";
    expect(acceptSupervisorMessage(null)).toBe(false);
    expect(acceptSupervisorMessage({ type: "other" })).toBe(false);
    expect(
      acceptSupervisorMessage({
        type: SUPERVISOR_MESSAGE_TYPE,
        snapshot: { count: 2, workers: [{ workerId: 1, state: "bogus" }] }
      })
    ).toBe(false);
    expect(describeProcessHealth().status).toBe("degraded");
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

async function health(port: number) {
  const body = (await (
    await fetch(`http://127.0.0.1:${port}/health`)
  ).json()) as {
    status: string;
    processes?: {
      up: number;
      workers: Array<{ workerId: number; state: string }>;
    };
  };

  return body;
}

describe("two real processes", () => {
  test("log lines carry distinct worker ids; killing one worker makes health degraded until it is restarted", async () => {
    const port = await freePort();
    const proc = Bun.spawn(
      ["bun", "tests/fixtures/app-supervisor/primary.ts"],
      {
        env: {
          ...process.env,
          FIXTURE_PORT: String(port),
          FIXTURE_COUNT: "2",
          APP_WORKER_ID: "",
          LOG_LEVEL: "info",
          FIXTURE_LISTEN_DELAY_MS: "800"
        },
        stdout: "pipe",
        stderr: "ignore"
      }
    );
    const stdout: string[] = [];
    const reader = (async () => {
      const decoder = new TextDecoder();

      for await (const chunk of proc.stdout) {
        stdout.push(decoder.decode(chunk));
      }
    })();

    try {
      const deadline = Date.now() + 15_000;
      let ready = false;

      while (Date.now() < deadline && !ready) {
        try {
          const h = await health(port);

          ready = h.status === "ok" && h.processes?.up === 2;
        } catch {
          // not listening yet
        }

        if (!ready) await Bun.sleep(100);
      }

      expect(ready).toBe(true);

      // distinct worker ids in log lines
      for (let i = 0; i < 40; i += 1) {
        await fetch(`http://127.0.0.1:${port}/log`);
      }

      await Bun.sleep(200);

      const ids = new Set(
        stdout
          .join("")
          .split("\n")
          .filter((l) => l.includes("fixture.hello"))
          .map((l) => (JSON.parse(l) as { workerId?: string }).workerId)
      );

      expect([...ids].sort()).toEqual(["1", "2"]);

      // kill one worker: health goes degraded, then recovers after the restart
      const pids = new Set<number>();

      for (let i = 0; i < 40; i += 1) {
        const b = (await (await fetch(`http://127.0.0.1:${port}/`)).json()) as {
          pid: number;
        };

        pids.add(b.pid);
      }

      process.kill([...pids][0]!, "SIGKILL");

      // the survivor must report degraded after the kill: the replacement needs
      // 800 ms (FIXTURE_LISTEN_DELAY_MS) before it listens, which is the window.
      let sawDegraded = false;
      let recovered = false;
      const until = Date.now() + 20_000;

      while (Date.now() < until && !recovered) {
        try {
          const h = await health(port);

          if (h.status === "degraded") sawDegraded = true;
          else if (sawDegraded && h.processes?.up === 2) recovered = true;
        } catch {
          // a worker mid-restart
        }

        await Bun.sleep(20);
      }

      expect(sawDegraded).toBe(true);
      expect(recovered).toBe(true);
    } finally {
      proc.kill("SIGTERM");
      await proc.exited;
      await reader;
    }
  }, 60_000);
});
