/**
 * The accepted side of Issue #1973: the web role uses PgBouncer
 * (`DATABASE_PGBOUNCER=true`) and the job has a direct connection. The job first
 * opens one extra connection to ask whether PgBouncer answers. Here PostgreSQL
 * answers, so that connection must close again and the lock must work. The
 * refused side needs no database: `tests/worker-pooler-guard.test.ts`.
 *
 * Gated on `DATABASE_URL` (harness section Gating). It only takes a lock, so it
 * needs no schema.
 */
import { describe, expect, test } from "bun:test";

import { integrationEnabled } from "./harness";
import { buildDedicatedRoleClient } from "../../src/lib/database/client";
import { runJob } from "../../src/lib/jobs/job-runner";

const suite = integrationEnabled ? describe : describe.skip;
const APPLICATION_NAME = "awcms-test-direct-job";

/** The job's pool, built as in a deployment whose web role uses PgBouncer. */
function buildJobPool(): Bun.SQL {
  const url = new URL(process.env.DATABASE_URL!);
  const previous = process.env.DATABASE_PGBOUNCER;

  url.searchParams.set("application_name", APPLICATION_NAME);
  process.env.DATABASE_PGBOUNCER = "true";

  try {
    return buildDedicatedRoleClient(url.toString());
  } finally {
    if (previous === undefined) delete process.env.DATABASE_PGBOUNCER;
    else process.env.DATABASE_PGBOUNCER = previous;
  }
}

suite("a direct job while the web role uses PgBouncer (#1973)", () => {
  test("runs alone and leaves no connection open", async () => {
    const sql = buildJobPool();
    const observer = new Bun.SQL(process.env.DATABASE_URL!, { max: 1 });
    const openConnections = async () => {
      const rows = (await observer`
        SELECT count(*)::int AS open FROM pg_stat_activity
        WHERE application_name = ${APPLICATION_NAME}
      `) as { open: number }[];

      return rows[0]!.open;
    };
    const run = (handler: () => Promise<void>) =>
      runJob(
        { name: "test:direct-job", description: "Takes the lock.", handler },
        { sql }
      );

    try {
      let openDuringRun = 0;
      let second = "not started";
      const first = await run(async () => {
        openDuringRun = await openConnections();
        second = (await run(async () => {})).status;
      });

      expect(first.status).toBe("success");
      expect(second).toBe("skipped");
      expect(openDuringRun).toBeGreaterThan(0);

      await sql.close();

      // A backend ends a moment after its client has closed.
      const deadline = Date.now() + 10_000;
      let open = await openConnections();

      while (open > 0 && Date.now() < deadline) open = await openConnections();

      expect(open).toBe(0);
    } finally {
      await sql.close();
      await observer.close();
    }
  });
});
