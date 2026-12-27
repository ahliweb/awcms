/**
 * Requests whose transaction the database rolls back, forced here with a
 * trigger that raises a retryable SQLSTATE: no session cookie leaves with the
 * answer, the failed sign-in is still audited, and a request that already did
 * part of its work does not invite a repeat.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolveStatementTimeoutMs } from "../../src/lib/database/client";
import {
  getDatabaseCircuitBreaker,
  resetDatabaseCircuitBreakerForTests
} from "../../src/lib/database/circuit-breaker";
import { resetRateLimitForTests } from "../../src/lib/security/rate-limit";
import { POST as login } from "../../src/pages/api/v1/auth/login";
import { POST as logout } from "../../src/pages/api/v1/auth/logout";
import { POST as triggerExport } from "../../src/pages/api/v1/reports/exports/trigger";
import { POST as setupInitialize } from "../../src/pages/api/v1/setup/initialize";
import {
  createCookieJar,
  ensureHandlerDatabaseReady,
  getHandlerAdminSql,
  integrationEnabled,
  invoke,
  resetHandlerDatabase,
  teardownHandlerDatabase,
  type CookieJar
} from "./harness";

const suite = integrationEnabled ? describe : describe.skip;

// Built at runtime: GitGuardian scans every committed literal.
const PASSWORD = randomBytes(12).toString("hex") + "-Aa1!";
const EMAIL = "rollback-owner@example.com";

let tenantId = "";
let exportRoot = "";
const savedExportRoot = process.env.REPORTING_EXPORT_ROOT_PATH;

const admin = () => getHandlerAdminSql();

/** Raises `sqlstate` at COMMIT, or at once when `deferred` is false. */
async function failing<T>(
  target: { table: string; event: string; when?: string; deferred?: boolean },
  sqlstate: string,
  run: () => Promise<T>
): Promise<T> {
  const sql = admin();
  await sql.unsafe(`
    CREATE OR REPLACE FUNCTION rollback_probe() RETURNS trigger LANGUAGE plpgsql AS
    $$ BEGIN RAISE EXCEPTION 'probe' USING ERRCODE = '${sqlstate}'; END $$;
    CREATE CONSTRAINT TRIGGER rollback_probe AFTER ${target.event} ON ${target.table}
      ${target.deferred === false ? "" : "DEFERRABLE INITIALLY DEFERRED"}
      FOR EACH ROW ${target.when ? `WHEN (${target.when})` : ""}
      EXECUTE FUNCTION rollback_probe();
  `);

  try {
    return await run();
  } finally {
    await sql.unsafe(`DROP TRIGGER rollback_probe ON ${target.table}`);
  }
}

function exportRequest(token: string, key: string) {
  return invoke<{ data?: unknown }>(triggerExport, {
    method: "POST",
    path: "/api/v1/reports/exports/trigger",
    routePattern: "/api/v1/reports/exports/trigger",
    headers: {
      "content-type": "application/json",
      "x-awcms-tenant-id": tenantId,
      authorization: `Bearer ${token}`,
      "idempotency-key": key
    },
    body: {
      projectionKey: "reporting.access_audit_summary",
      format: "csv"
    },
    locals: { correlationId: crypto.randomUUID() }
  });
}

/**
 * Holds every export run at its insert, the step before the route's last
 * transaction, until `count` of them wait there.
 */
async function whileExportRunsWait<T>(
  count: number,
  run: () => Promise<T>,
  meanwhile: () => void = () => {}
): Promise<T> {
  const sql = admin();
  await sql.unsafe(`
    CREATE OR REPLACE FUNCTION export_gate() RETURNS trigger LANGUAGE plpgsql AS
    $$ BEGIN PERFORM pg_advisory_xact_lock_shared(4242); RETURN NEW; END $$;
    CREATE TRIGGER export_gate BEFORE INSERT ON awcms_reporting_export_runs
      FOR EACH ROW EXECUTE FUNCTION export_gate();
  `);
  const holder = await sql.reserve();

  try {
    await holder`SELECT pg_advisory_lock(4242)`;
    const pending = run();

    for (let waiting = 0; waiting < count;) {
      await Bun.sleep(20);
      const rows = await sql`
        SELECT count(*)::int AS n FROM pg_locks
        WHERE locktype = 'advisory' AND objid = 4242 AND NOT granted
      `;
      waiting = (rows[0] as { n: number }).n;
    }

    meanwhile();
    await holder`SELECT pg_advisory_unlock(4242)`;

    return await pending;
  } finally {
    await holder`SELECT pg_advisory_unlock_all()`;
    holder.release();
    await sql`DROP TRIGGER export_gate ON awcms_reporting_export_runs`;
  }
}

function signIn(cookies: CookieJar = createCookieJar()) {
  resetRateLimitForTests();

  return invoke<{ data?: { token: string }; error?: { code: string } }>(login, {
    method: "POST",
    path: "/api/v1/auth/login",
    headers: {
      "content-type": "application/json",
      "x-awcms-tenant-id": tenantId
    },
    body: { loginIdentifier: EMAIL, password: PASSWORD },
    cookies
  });
}

suite("a request whose transaction is rolled back", () => {
  beforeAll(async () => {
    await ensureHandlerDatabaseReady();
    await resetHandlerDatabase();
    exportRoot = await mkdtemp(join(tmpdir(), "rolled-back-exports-"));
    process.env.REPORTING_EXPORT_ROOT_PATH = exportRoot;

    const setup = await invoke<{ data: { tenantId: string } }>(
      setupInitialize,
      {
        method: "POST",
        path: "/api/v1/setup/initialize",
        headers: { "content-type": "application/json" },
        body: {
          tenantName: "Rollback Co",
          tenantCode: "rollback-co",
          officeCode: "hq",
          officeName: "HQ",
          ownerLoginIdentifier: EMAIL,
          ownerPassword: PASSWORD,
          ownerDisplayName: "Owner"
        }
      }
    );

    tenantId = setup.body.data.tenantId;
  });

  afterAll(async () => {
    if (savedExportRoot === undefined) {
      delete process.env.REPORTING_EXPORT_ROOT_PATH;
    } else process.env.REPORTING_EXPORT_ROOT_PATH = savedExportRoot;
    await rm(exportRoot, { recursive: true, force: true });
    await resetHandlerDatabase();
    await teardownHandlerDatabase();
  });

  test("sign-in answers 503 without cookies and audits the failure", async () => {
    const cookies = createCookieJar();
    const result = await failing(
      { table: "awcms_sessions", event: "INSERT" },
      "40001",
      () => signIn(cookies)
    );

    expect(result.status).toBe(503);
    expect(cookies.has("awcms_session")).toBe(false);
    expect(cookies.has("awcms_tenant_id")).toBe(false);

    const rows = await admin()`
      SELECT attributes->>'reason' AS reason FROM awcms_audit_events
      WHERE tenant_id = ${tenantId} AND action = 'login_failed'
    `;

    expect(rows.map((row: { reason: string }) => row.reason)).toEqual([
      "internal_error"
    ]);
  });

  test("a statement timeout asks for a wait at least as long as the timeout", async () => {
    const result = await failing(
      { table: "awcms_sessions", event: "INSERT", deferred: false },
      "57014",
      () => signIn()
    );

    expect(result.status).toBe(503);
    expect(
      Number(result.response.headers.get("retry-after"))
    ).toBeGreaterThanOrEqual(Math.ceil(resolveStatementTimeoutMs() / 1000));
  });

  for (const [sqlstate, status] of [
    ["40001", 503],
    ["P0001", 500]
  ] as const) {
    test(`sign-out that fails with ${sqlstate} answers ${status} and still clears the cookies`, async () => {
      const cookies = createCookieJar();
      expect((await signIn(cookies)).status).toBe(200);

      const result = await failing(
        {
          table: "awcms_sessions",
          event: "UPDATE",
          when: "NEW.revoked_at IS NOT NULL"
        },
        sqlstate,
        () =>
          invoke(logout, {
            method: "POST",
            path: "/api/v1/auth/logout",
            headers: { "x-awcms-tenant-id": tenantId },
            cookies
          })
      );

      expect(result.status).toBe(status);
      expect(cookies.has("awcms_session")).toBe(false);
      expect(cookies.has("awcms_tenant_id")).toBe(false);
    });
  }

  test("an export whose file is already written does not ask for a repeat", async () => {
    const session = await signIn();

    await expect(
      failing(
        {
          table: "awcms_audit_events",
          event: "INSERT",
          when: "NEW.action = 'reporting.export.triggered'"
        },
        "40001",
        () =>
          invoke(triggerExport, {
            method: "POST",
            path: "/api/v1/reports/exports/trigger",
            routePattern: "/api/v1/reports/exports/trigger",
            headers: {
              "content-type": "application/json",
              "x-awcms-tenant-id": tenantId,
              authorization: `Bearer ${session.body.data!.token}`,
              "idempotency-key": "rollback-export-1"
            },
            body: {
              projectionKey: "reporting.access_audit_summary",
              format: "csv"
            },
            locals: { correlationId: crypto.randomUUID() }
          })
      )
    ).rejects.toMatchObject({ errno: "40001" });

    const runs = await admin()`
      SELECT count(*)::int AS n FROM awcms_reporting_export_runs
      WHERE tenant_id = ${tenantId}
    `;

    expect((runs[0] as { n: number }).n).toBe(1);
  });

  test("two requests with one key get one answer", async () => {
    const token = (await signIn()).body.data!.token;
    const both = await whileExportRunsWait(2, () =>
      Promise.all([
        exportRequest(token, "rollback-export-race"),
        exportRequest(token, "rollback-export-race")
      ])
    );

    expect(both.map((answer) => answer.status)).toEqual([200, 200]);
    expect(both[0]!.body).toEqual(both[1]!.body);
  });

  test("a refusal after the file is written does not say to try again", async () => {
    const token = (await signIn()).body.data!.token;

    try {
      const answer = await whileExportRunsWait(
        1,
        () => exportRequest(token, "rollback-export-refused"),
        () => {
          // Opens once the export run has committed, before the transaction
          // that follows it.
          const breaker = getDatabaseCircuitBreaker();
          spyOn(breaker, "recordSuccess").mockImplementationOnce(() => {
            for (let failure = 0; failure < 20; failure += 1) {
              breaker.recordFailure(new Date());
            }
          });
        }
      );

      expect(answer.status).toBe(500);
      expect(answer.response.headers.get("retry-after")).toBeNull();
      expect(JSON.stringify(answer.body)).not.toMatch(/try again/i);
    } finally {
      resetDatabaseCircuitBreakerForTests();
    }
  });
});
