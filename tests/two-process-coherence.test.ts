/**
 * Issue #1508 / ADR-0172 measurement plan item 3 — coherence across two REAL
 * processes (the real supervisor forking two workers over `node:cluster`).
 *
 * Covered here, in real processes:
 * - a tag-link cache change made on A is visible on B within the TTL, and B is
 *   observably STALE before that (the bound is real, not vacuous);
 * - a rate limit holds across processes when Redis is configured, and the same
 *   scenario WITHOUT Redis multiplies the limit by the process count (the
 *   defect the Redis requirement exists for), so the assertion is sensitive.
 *
 * Not covered here (see the PR): the ABAC policy disable and session revocation
 * across two real processes need the database harness and live in
 * `tests/integration/two-process-authz-revocation.integration.test.ts` (the
 * version-check mechanism itself is proven by
 * `tests/integration/abac-policy-cache-cross-process.integration.test.ts`); the
 * scaling measurement needs the #1283 harness.
 *
 * The Redis case needs a real Redis: set `REDIS_TEST_URL` (for example
 * `redis://127.0.0.1:6390`); without it the case is skipped, never faked. CI
 * runs it in the real-Redis step of integration shard 1, which also sets
 * `REQUIRE_REDIS_TEST=1`: a missing address then fails instead of skipping.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  awaitWorkerUp,
  captureStderr,
  WORKER_READY_DEADLINE_MS
} from "./fixtures/app-coherence/worker-ready";

const REDIS_TEST_URL = process.env.REDIS_TEST_URL;
const TTL_SECONDS = 2;

async function portFree(port: number): Promise<boolean> {
  return await new Promise((resolve) => {
    const s = net
      .createServer()
      .once("error", () => resolve(false))
      .listen(port, "127.0.0.1", () => s.close(() => resolve(true)));
  });
}

async function pickPorts(): Promise<{ shared: number; base: number }> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    // Below 32768, where Linux starts to give ports to outgoing connections:
    // such a port passes the check on 127.0.0.1, but the shared listener, which
    // uses all addresses, cannot have it.
    const base = 20000 + Math.floor(Math.random() * 8000);
    const ports = [base, base + 1, base + 2, base + 3];

    if ((await Promise.all(ports.map(portFree))).every(Boolean)) {
      return { shared: base + 3, base };
    }
  }

  throw new Error("no free port range");
}

type Fixture = {
  shared: number;
  stop(): Promise<void>;
  at(worker: number, route: string): Promise<Record<string, unknown>>;
};

const running: Array<() => Promise<void>> = [];
const scratch = mkdtempSync(path.join(tmpdir(), "coherence-"));

afterAll(async () => {
  for (const stop of running) await stop();
  rmSync(scratch, { recursive: true, force: true });
});

async function startFixture(env: Record<string, string>): Promise<Fixture> {
  const { shared, base } = await pickPorts();
  const proc = Bun.spawn(["bun", "tests/fixtures/app-coherence/primary.ts"], {
    env: {
      ...process.env,
      FIXTURE_COUNT: "2",
      FIXTURE_PORT: String(shared),
      FIXTURE_PORT_BASE: String(base),
      ...env
    },
    stdout: "ignore",
    stderr: "pipe"
  });
  const stderr = captureStderr(proc.stderr);
  const stop = async () => {
    proc.kill("SIGTERM");
    await Promise.race([proc.exited, Bun.sleep(5000)]);
    proc.kill("SIGKILL");
  };

  running.push(stop);

  const at = async (worker: number, route: string) =>
    (await (
      await fetch(`http://127.0.0.1:${base + worker}${route}`)
    ).json()) as Record<string, unknown>;

  const deadline = Date.now() + WORKER_READY_DEADLINE_MS;

  for (const worker of [1, 2]) {
    await awaitWorkerUp({
      worker,
      proc,
      stderr,
      deadline,
      probe: () => at(worker, "/who")
    });
  }

  return { stop, at, shared };
}

describe("tag-link candidate cache across two real processes", () => {
  test("a change on A reaches B within the TTL, and B is stale until then", async () => {
    const source = path.join(scratch, "tags.txt");

    writeFileSync(source, "v1");

    const f = await startFixture({
      FIXTURE_SOURCE_FILE: source,
      BLOG_TAG_LINK_CANDIDATE_CACHE_TTL_SECONDS: String(TTL_SECONDS)
    });

    expect((await f.at(1, "/tag?tenant=t")).marker).toBe("v1");
    expect((await f.at(2, "/tag?tenant=t")).marker).toBe("v1");

    // the term mutator ran on process 1: source changes, and process 1's own
    // cache is invalidated (the in-process call). Process 2 never hears of it.
    const changedAt = Date.now();

    writeFileSync(source, "v2");
    await f.at(1, "/tag/invalidate?tenant=t");

    expect((await f.at(1, "/tag?tenant=t")).marker).toBe("v2");
    // B still serves its cached copy: the staleness is real and observable.
    expect((await f.at(2, "/tag?tenant=t")).marker).toBe("v1");

    let convergedAfterMs = -1;

    while (Date.now() - changedAt < (TTL_SECONDS + 3) * 1000) {
      if ((await f.at(2, "/tag?tenant=t")).marker === "v2") {
        convergedAfterMs = Date.now() - changedAt;
        break;
      }

      await Bun.sleep(100);
    }

    console.log(
      `tag-link cache: B converged ${convergedAfterMs} ms after the change on A (TTL ${TTL_SECONDS * 1000} ms; LOCAL, indicative)`
    );
    expect(convergedAfterMs).toBeGreaterThan(0);
    // the bound is the TTL (plus the polling step and scheduling slack)
    expect(convergedAfterMs).toBeLessThanOrEqual(TTL_SECONDS * 1000 + 1500);
  }, 120_000);
});

describe("rate limit across two real processes", () => {
  const MAX = 6;
  const hit = async (f: Fixture, worker: number, key: string, max = MAX) =>
    (await f.at(worker, `/rate?key=${key}&max=${max}&windowMs=60000`))
      .allowed as boolean;

  test("WITHOUT Redis each process counts alone: the limit is multiplied (control)", async () => {
    const f = await startFixture({ REDIS_ENABLED: "false" });
    const key = `ctl-${crypto.randomUUID()}`;
    let allowed = 0;

    // 2 x MAX attempts split across both processes: each admits MAX.
    for (let i = 0; i < MAX; i += 1) {
      if (await hit(f, 1, key)) allowed += 1;
      if (await hit(f, 2, key)) allowed += 1;
    }

    expect(allowed).toBe(2 * MAX);
  }, 120_000);

  test.skipIf(!REDIS_TEST_URL && process.env.REQUIRE_REDIS_TEST !== "1")(
    "WITH Redis the limit holds across processes",
    async () => {
      expect(REDIS_TEST_URL).toBeTruthy();

      const f = await startFixture({
        REDIS_ENABLED: "true",
        REDIS_URL: REDIS_TEST_URL!
      });
      const key = `shared-${crypto.randomUUID()}`;
      let allowed = 0;

      // Wait until each process is connected to Redis. The client is built with
      // `enableOfflineQueue: false` and the limiter FAILS OPEN while Redis is
      // unreachable (ADR-0066), so the very first call of a fresh process can
      // be admitted without being counted. Observed here as 8 allowed instead
      // of 6 without the wait. Only a process that counts refuses a limit of 0.
      for (const worker of [1, 2]) {
        while (await hit(f, worker, `warm-${key}`, 0)) await Bun.sleep(50);
      }

      for (let i = 0; i < MAX; i += 1) {
        if (await hit(f, 1, key)) allowed += 1;
        if (await hit(f, 2, key)) allowed += 1;
      }

      expect(allowed).toBe(MAX);
      // and both processes now refuse
      expect(await hit(f, 1, key)).toBe(false);
      expect(await hit(f, 2, key)).toBe(false);
    },
    120_000
  );
});

describe("request split between two real processes under keep-alive", () => {
  // A MEASUREMENT, not an acceptance threshold (ADR-0172 measurement plan item
  // 2): the kernel spreads connections at accept time, so a keep-alive client
  // population can pin whole connections to one process. The imbalance seen so
  // far (14/16, 23/17) was on short connections only. The numbers are LOCAL and
  // indicative; the assertion only checks that the measurement is sound.
  test("records per-process request counts for a keep-alive population", async () => {
    const f = await startFixture({});
    const CONNECTIONS = 16;
    const PER_CONNECTION = 25;
    const agent = new http.Agent({ keepAlive: true, maxSockets: CONNECTIONS });
    const counts = new Map<number, number>();

    const get = () =>
      new Promise<number>((resolve, reject) => {
        http
          .get(
            `http://127.0.0.1:${f.shared}/who?keepalive=1`,
            { agent },
            (res) => {
              let body = "";

              res.on("data", (chunk) => (body += chunk));
              res.on("end", () =>
                resolve((JSON.parse(body) as { worker: number }).worker)
              );
            }
          )
          .on("error", reject);
      });

    try {
      await Promise.all(
        Array.from({ length: CONNECTIONS }, async () => {
          for (let i = 0; i < PER_CONNECTION; i += 1) {
            const worker = await get();

            counts.set(worker, (counts.get(worker) ?? 0) + 1);
          }
        })
      );
    } finally {
      agent.destroy();
    }

    const total = [...counts.values()].reduce((a, b) => a + b, 0);

    console.log(
      `keep-alive split (${CONNECTIONS} connections x ${PER_CONNECTION} requests; LOCAL, indicative):`,
      [...counts]
    );
    expect(total).toBe(CONNECTIONS * PER_CONNECTION);
  }, 120_000);
});
