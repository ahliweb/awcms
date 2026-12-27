/**
 * Requests whose transaction the database rolls back, forced here with a
 * trigger that raises a retryable SQLSTATE: no session cookie leaves with the
 * answer, the failed sign-in is still audited, and a request that already did
 * part of its work does not invite a repeat.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolveStatementTimeoutMs } from "../../src/lib/database/client";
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

  test("sign-out answers 503 and keeps the cookies", async () => {
    const cookies = createCookieJar();
    const session = await signIn(cookies);

    expect(session.status).toBe(200);

    const result = await failing(
      {
        table: "awcms_sessions",
        event: "UPDATE",
        when: "NEW.revoked_at IS NOT NULL"
      },
      "40001",
      () =>
        invoke(logout, {
          method: "POST",
          path: "/api/v1/auth/logout",
          headers: { "x-awcms-tenant-id": tenantId },
          cookies
        })
    );

    expect(result.status).toBe(503);
    expect(cookies.has("awcms_session")).toBe(true);
    expect(cookies.has("awcms_tenant_id")).toBe(true);
  });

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
});
