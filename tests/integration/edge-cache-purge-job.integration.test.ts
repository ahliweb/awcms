/**
 * `bun run edge-cache:purge` against a real PostgreSQL and a real HTTP server
 * (Issues #2236 and #2248).
 *
 * The defect sat between two halves that are each correct alone. The queue
 * hands a failed row back as `pending`, and the job keeps claiming until
 * nothing is `pending`: so one run claimed the same row five times and parked
 * it in `failed`, and an outage that lasted a single run threw away every
 * invalidation that was waiting. A test of either half stays green. This one
 * runs the job as its own process, logged in as `awcms_worker`, and reads the
 * rows back.
 *
 * A refused token (#2248) emptied the queue in the same way, one attempt per
 * row, and the job still exited 0. So did an endpoint that answers 404 (#2270),
 * which is what a wrong address gives.
 *
 * What each test would catch is in its name. Two of them pin behavior that
 * must NOT change with the fix: a rejected request still parks its row at once,
 * and retention still runs when nothing can be sent.
 *
 * Gated on `DATABASE_URL` (harness section Gating).
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test
} from "bun:test";

import {
  EPHEMERAL_DATABASE_NAME,
  getAdminSql,
  integrationEnabled,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase,
  workerRoleUrlForDatabase
} from "./harness";
import { PURGE_KEY_HEADER } from "../../src/lib/edge-cache/varnish-client";

const suite = integrationEnabled ? describe : describe.skip;

const TENANT_A = "e2236000-0000-4000-8000-00000000000a";
const TENANT_B = "e2236000-0000-4000-8000-00000000000b";

/** Each test starts one or two processes of the job. */
const TIMEOUT_MS = 30_000;

type FakeEdge = { url: string; keys: string[]; stop: () => void };

const running: FakeEdge[] = [];

/** Stands in for Varnish: `answer` picks the status, `keys` is what arrived. */
function startVarnish(answer: (key: string, nth: number) => number): FakeEdge {
  const keys: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const key = request.headers.get(PURGE_KEY_HEADER) ?? "";

      keys.push(key);

      return new Response(null, { status: answer(key, keys.length) });
    }
  });
  const edge = {
    url: `http://127.0.0.1:${server.port}`,
    keys,
    stop: () => server.stop(true)
  };

  running.push(edge);

  return edge;
}

/** Runs the real entrypoint with only the job's own login in its environment. */
async function runJob(
  endpoint: string,
  env: Record<string, string> = {}
): Promise<{ code: number; summary: string }> {
  const proc = Bun.spawn([process.execPath, "scripts/edge-cache-purge.ts"], {
    cwd: process.cwd(),
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      WORKER_DATABASE_URL: workerRoleUrlForDatabase(EPHEMERAL_DATABASE_NAME),
      EDGE_CACHE_MODE: "on",
      EDGE_CACHE_PURGE_ENDPOINT: endpoint,
      EDGE_CACHE_CDN_PURGE: "off",
      ...env
    },
    stdout: "pipe",
    stderr: "pipe"
  });
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text()
  ]);
  const code = await proc.exited;
  const summary = stdout
    .split("\n")
    .find((line) => line.startsWith("edge-cache:purge complete"));

  if (summary === undefined) {
    throw new Error(`no summary line (exit ${code}): ${stdout}${stderr}`);
  }

  return { code, summary };
}

async function enqueue(
  tenant: string,
  key: string,
  minutesAgo: number,
  attempts = 0
): Promise<void> {
  await getAdminSql()`
    INSERT INTO awcms_edge_cache_purges
      (tenant_id, surrogate_key, reason, attempts, created_at)
    VALUES (${tenant}, ${key}, 'integration', ${attempts},
            now() - make_interval(mins => ${minutesAgo}))
  `;
}

type QueueRow = { surrogate_key: string; status: string; attempts: number };

async function queue(): Promise<QueueRow[]> {
  return (await getAdminSql()`
    SELECT surrogate_key, status, attempts
    FROM awcms_edge_cache_purges
    ORDER BY created_at
  `) as QueueRow[];
}

const statuses = (rows: QueueRow[]) => rows.map((row) => row.status);

const totalAttempts = (rows: QueueRow[]) =>
  rows.reduce((total, row) => total + row.attempts, 0);

/** Three rows for one tenant and one for another, so the stop crosses tenants. */
async function enqueueFour(): Promise<string[]> {
  await enqueue(TENANT_A, "t:a:m:one", 4);
  await enqueue(TENANT_A, "t:a:m:two", 3);
  await enqueue(TENANT_A, "t:a:m:three", 2);
  await enqueue(TENANT_B, "t:b:m:one", 1);

  return ["t:a:m:one", "t:a:m:two", "t:a:m:three", "t:b:m:one"];
}

suite(
  "edge-cache:purge when Varnish takes no purge (#2236, #2248, #2270)",
  () => {
    beforeAll(async () => {
      await setupIntegrationDatabase();
      await resetDatabase();
      await getAdminSql()`
      INSERT INTO awcms_tenants (id, tenant_code, tenant_name, status)
      VALUES (${TENANT_A}, 'purge-a', 'Purge A', 'active'),
             (${TENANT_B}, 'purge-b', 'Purge B', 'active')
    `;
    });

    afterAll(async () => {
      await teardownIntegrationDatabase();
    });

    beforeEach(async () => {
      await getAdminSql()`DELETE FROM awcms_edge_cache_purges`;
    });

    afterEach(() => {
      for (const edge of running.splice(0)) edge.stop();
    });

    test(
      "a Varnish that answers 500 costs one attempt per run, and no row is parked",
      async () => {
        const varnish = startVarnish(() => 500);

        await enqueueFour();

        const run = await runJob(varnish.url);
        const rows = await queue();

        expect(varnish.keys).toHaveLength(1);
        expect(statuses(rows)).toEqual(Array(4).fill("pending"));
        expect(totalAttempts(rows)).toBe(1);
        expect(run.code).toBe(0);
        expect(run.summary).toContain("sent=0 failed=1 ");
        expect(run.summary).toContain("varnishHalt=unavailable");
      },
      TIMEOUT_MS
    );

    test(
      "a refused connection costs one attempt per run, and no row is parked",
      async () => {
        const closed = startVarnish(() => 200);

        closed.stop();
        await enqueueFour();

        const run = await runJob(closed.url);
        const rows = await queue();

        expect(statuses(rows)).toEqual(Array(4).fill("pending"));
        expect(totalAttempts(rows)).toBe(1);
        expect(run.summary).toContain("sent=0 failed=1 ");
      },
      TIMEOUT_MS
    );

    test(
      "the run after the outage sends every row that was waiting",
      async () => {
        let status = 500;
        const varnish = startVarnish(() => status);
        const keys = await enqueueFour();

        await runJob(varnish.url);
        status = 200;
        varnish.keys.length = 0;

        const run = await runJob(varnish.url);

        expect([...varnish.keys].sort()).toEqual([...keys].sort());
        expect(statuses(await queue())).toEqual(Array(4).fill("done"));
        expect(run.summary).toContain("sent=4 failed=0 ");
        expect(run.summary).toContain("varnishHalt=none");
      },
      TIMEOUT_MS
    );

    test(
      "an outage in the middle of a batch keeps what was sent and hands the rest back uncounted",
      async () => {
        const varnish = startVarnish((_key, nth) => (nth === 1 ? 200 : 500));

        await enqueueFour();

        const run = await runJob(varnish.url);
        const rows = await queue();
        const waiting = rows.filter((row) => row.status === "pending");

        expect(varnish.keys).toHaveLength(2);
        expect(rows.filter((row) => row.status === "done")).toHaveLength(1);
        expect(waiting).toHaveLength(3);
        expect(waiting.map((row) => row.attempts).sort()).toEqual([0, 0, 1]);
        expect(run.summary).toContain("sent=1 failed=1 ");
      },
      TIMEOUT_MS
    );

    test(
      "the fifth run that fails a row parks it, so a dead endpoint still surfaces",
      async () => {
        const varnish = startVarnish(() => 500);

        await enqueue(TENANT_A, "t:a:m:one", 1, 4);
        await runJob(varnish.url);

        expect(await queue()).toEqual([
          { surrogate_key: "t:a:m:one", status: "failed", attempts: 5 }
        ]);
      },
      TIMEOUT_MS
    );

    test(
      "a refused token keeps every row, counts no attempt and fails the run",
      async () => {
        const varnish = startVarnish(() => 403);

        await enqueueFour();

        const run = await runJob(varnish.url);
        const rows = await queue();

        expect(varnish.keys).toHaveLength(1);
        expect(statuses(rows)).toEqual(Array(4).fill("pending"));
        expect(totalAttempts(rows)).toBe(0);
        expect(run.code).toBe(1);
        expect(run.summary).toContain("sent=0 failed=0 ");
        expect(run.summary).toContain("varnishHalt=auth");
      },
      TIMEOUT_MS
    );

    test(
      "the run after the token is repaired sends every row that was waiting",
      async () => {
        let status = 403;
        const varnish = startVarnish(() => status);
        const keys = await enqueueFour();

        await runJob(varnish.url);
        status = 200;
        varnish.keys.length = 0;

        const run = await runJob(varnish.url);

        expect([...varnish.keys].sort()).toEqual([...keys].sort());
        expect(statuses(await queue())).toEqual(Array(4).fill("done"));
        expect(run.code).toBe(0);
        expect(run.summary).toContain("varnishHalt=none");
      },
      TIMEOUT_MS
    );

    test(
      "an endpoint that answers 404 keeps every row, counts no attempt and fails the run",
      async () => {
        const wrong = startVarnish(() => 404);

        await enqueueFour();

        const run = await runJob(wrong.url);
        const rows = await queue();

        expect(wrong.keys).toHaveLength(1);
        expect(statuses(rows)).toEqual(Array(4).fill("pending"));
        expect(totalAttempts(rows)).toBe(0);
        expect(run.code).toBe(1);
        expect(run.summary).toContain("sent=0 failed=0 ");
        // The three claimed rows of one tenant; the fourth was never claimed.
        expect(run.summary).toContain("varnishReleased=3 ");
        expect(run.summary).toContain("varnishHalt=unexpected");
      },
      TIMEOUT_MS
    );

    test(
      "the run after the address is repaired sends every row that was waiting",
      async () => {
        const wrong = startVarnish(() => 404);
        const keys = await enqueueFour();

        await runJob(wrong.url);

        const right = startVarnish(() => 200);
        const run = await runJob(right.url);

        expect([...right.keys].sort()).toEqual([...keys].sort());
        expect(statuses(await queue())).toEqual(Array(4).fill("done"));
        expect(run.code).toBe(0);
        expect(run.summary).toContain("sent=4 failed=0 ");
      },
      TIMEOUT_MS
    );

    test(
      "a rejected key still parks its row at once and does not stop the run",
      async () => {
        const varnish = startVarnish((key) =>
          key === "t:a:m:two" ? 400 : 200
        );

        await enqueueFour();

        const run = await runJob(varnish.url);
        const rows = await queue();

        expect(varnish.keys).toHaveLength(4);
        expect(rows.filter((row) => row.status === "failed")).toEqual([
          { surrogate_key: "t:a:m:two", status: "failed", attempts: 1 }
        ]);
        expect(rows.filter((row) => row.status === "done")).toHaveLength(3);
        expect(run.summary).toContain("sent=3 failed=1 ");
        expect(run.summary).toContain("varnishHalt=none");
      },
      TIMEOUT_MS
    );

    test(
      "retention still runs for every tenant when nothing can be sent",
      async () => {
        const varnish = startVarnish(() => 500);

        await enqueueFour();
        await getAdminSql()`
        INSERT INTO awcms_edge_cache_purges
          (tenant_id, surrogate_key, reason, status, attempts, created_at,
           completed_at)
        SELECT id, 'old', 'integration', 'done', 1, now() - interval '9 days',
               now() - interval '9 days'
        FROM awcms_tenants
      `;

        const run = await runJob(varnish.url);

        expect(run.summary).toContain("prunedCompleted=2 ");
        expect(await queue()).toHaveLength(4);
      },
      TIMEOUT_MS
    );

    test(
      "with the CDN on, a row banned before the outage still gets its CDN purge",
      async () => {
        const varnish = startVarnish((_key, nth) => (nth === 1 ? 200 : 500));
        const tags: string[] = [];
        const cdn = Bun.serve({
          hostname: "127.0.0.1",
          port: 0,
          async fetch(request) {
            const body = (await request.json()) as { tags: string[] };

            tags.push(...body.tags);

            return Response.json({ success: true });
          }
        });

        try {
          await enqueueFour();

          const run = await runJob(varnish.url, {
            EDGE_CACHE_CDN_PURGE: "on",
            EDGE_CACHE_CDN_ZONE_ID: "zone0example0id",
            EDGE_CACHE_CDN_API_TOKEN: "credential-under-test",
            EDGE_CACHE_CDN_API_BASE: `http://127.0.0.1:${cdn.port}/client/v4`
          });
          const rows = await queue();
          const done = rows.filter((row) => row.status === "done");

          expect(tags).toEqual([varnish.keys[0]!]);
          expect(done.map((row) => row.surrogate_key)).toEqual(tags);
          expect(rows.filter((row) => row.status === "pending")).toHaveLength(
            3
          );
          expect(run.summary).toContain("cdnPurged=1 ");
        } finally {
          cdn.stop(true);
        }
      },
      TIMEOUT_MS
    );
  }
);
