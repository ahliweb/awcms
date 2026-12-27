/**
 * Ending a tenant's service (Issue #1698, ADR-0201 section 3) through the REAL
 * handlers against a real PostgreSQL. The row level security of the runtime role
 * is proved by `tenant-end-of-service-runtime-role.integration.test.ts`.
 *
 * The date of the end is what a later anonymization counts from, so this proves
 * that only the explicit platform action records it, that suspension never
 * does, that a restore removes it, and that the lifecycle engine counts a tenant
 * as due only 4018 days after it.
 *
 * Gated on `DATABASE_URL` (harness section Gating).
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test
} from "bun:test";
import { randomBytes } from "node:crypto";

import {
  createCookieJar,
  ensureHandlerDatabaseReady,
  getHandlerAdminSql,
  getHandlerDatabaseClient,
  integrationEnabled,
  invoke,
  resetHandlerDatabase,
  teardownHandlerDatabase
} from "./harness";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { listModules } from "../../src/modules";
import { planLifecycleDryRun } from "../../src/modules/data-lifecycle/application/dry-run-planner";
import { fetchActiveLegalHoldsForPlanning } from "../../src/modules/data-lifecycle/application/legal-hold-service";
import { POST as setupInitialize } from "../../src/pages/api/v1/setup/initialize";
import { POST as authLogin } from "../../src/pages/api/v1/auth/login";
import { POST as createTenant } from "../../src/pages/api/v1/tenants/index";
import { POST as endService } from "../../src/pages/api/v1/tenants/[id]/end-service";
import { POST as suspendTenantRoute } from "../../src/pages/api/v1/tenants/[id]/suspend";
import { POST as restoreTenantRoute } from "../../src/pages/api/v1/tenants/[id]/restore";

// Built at runtime: GitGuardian scans every committed literal.
const PASSWORD = randomBytes(12).toString("hex") + "-Aa1!";
const DAY = 24 * 60 * 60 * 1000;
const REASON = "contract ended";

type Envelope = {
  success: boolean;
  data?: { status: string; changed: boolean; serviceEndedAt?: string };
  error?: { code: string; message: string };
};

let platformTenantId = "";
let targetTenantId = "";
let token = "";
let keyCounter = 0;
let ready = false;

const admin = () => getHandlerAdminSql();

async function login(
  tenantId: string,
  loginIdentifier: string
): Promise<{ status: number; token: string }> {
  const result = await invoke<{ data?: { token?: string } }>(authLogin, {
    method: "POST",
    path: "/api/v1/auth/login",
    headers: {
      "content-type": "application/json",
      "x-awcms-tenant-id": tenantId
    },
    body: { loginIdentifier, password: PASSWORD },
    cookies: createCookieJar()
  });

  return { status: result.status, token: result.body.data?.token ?? "" };
}

async function call(
  route: typeof endService,
  action: string,
  id: string,
  options: { token?: string; tenantId?: string; key?: string } = {}
) {
  keyCounter += 1;

  return invoke<Envelope>(route, {
    method: "POST",
    path: `/api/v1/tenants/${id}/${action}`,
    params: { id },
    headers: {
      "content-type": "application/json",
      "x-awcms-tenant-id": options.tenantId ?? platformTenantId,
      authorization: `Bearer ${options.token ?? token}`,
      "idempotency-key": options.key ?? `end-of-service-${keyCounter}`
    },
    body: { reason: REASON }
  });
}

async function row(): Promise<{ status: string; ended: Date | null }> {
  const rows = (await admin()`
    SELECT status, service_ended_at AS ended FROM awcms_tenants
    WHERE id = ${targetTenantId}
  `) as { status: string; ended: Date | null }[];

  return rows[0]!;
}

async function duePlan(daysFromNow: number) {
  const descriptor = listModules()
    .flatMap((module) => module.dataLifecycle ?? [])
    .find((entry) => entry.key === "tenant_admin.tenants")!;

  return withTenantOrThrow(
    getHandlerDatabaseClient(),
    targetTenantId,
    async (tx) =>
      planLifecycleDryRun(
        tx,
        descriptor,
        targetTenantId,
        await fetchActiveLegalHoldsForPlanning(tx, targetTenantId),
        new Date(Date.now() + daysFromNow * DAY)
      )
  );
}

const suite = integrationEnabled ? describe : describe.skip;

suite("end of a tenant's service (Issue #1698)", () => {
  beforeAll(async () => {
    ready = await ensureHandlerDatabaseReady();
  });

  afterAll(async () => {
    await teardownHandlerDatabase();
  });

  beforeEach(async () => {
    if (!ready) return;
    await resetHandlerDatabase();
    const setup = await invoke<{ data: { tenantId: string } }>(
      setupInitialize,
      {
        method: "POST",
        path: "/api/v1/setup/initialize",
        headers: { "content-type": "application/json" },
        body: {
          tenantName: "Platform Co",
          tenantCode: "platform-co",
          officeCode: "hq",
          officeName: "HQ",
          ownerLoginIdentifier: "operator@example.com",
          ownerPassword: PASSWORD,
          ownerDisplayName: "Operator"
        }
      }
    );
    platformTenantId = setup.body.data.tenantId;
    token = (await login(platformTenantId, "operator@example.com")).token;
    const created = await invoke<{ data: { tenant: { id: string } } }>(
      createTenant,
      {
        method: "POST",
        path: "/api/v1/tenants",
        headers: {
          "content-type": "application/json",
          "x-awcms-tenant-id": platformTenantId,
          authorization: `Bearer ${token}`,
          "idempotency-key": "create-target"
        },
        body: {
          tenantCode: "customer-co",
          tenantName: "Customer Co",
          officeCode: "hq",
          officeName: "HQ",
          ownerDisplayName: "Customer",
          ownerLoginIdentifier: "customer@example.com",
          ownerPassword: PASSWORD
        }
      }
    );
    targetTenantId = created.body.data.tenant.id;
  });

  test("records the date, stops service and leaves a trail in the tenant", async () => {
    if (!ready) return;
    const before = Date.now();
    const result = await call(endService, "end-service", targetTenantId);

    expect(result.status).toBe(200);
    expect(result.body.data!.status).toBe("inactive");
    expect(result.body.data!.changed).toBe(true);
    const stored = await row();
    expect(stored.status).toBe("inactive");
    expect(stored.ended!.getTime()).toBeGreaterThan(before - 60_000);
    expect(result.body.data!.serviceEndedAt).toBe(stored.ended!.toISOString());

    const transitions = (await admin()`
      SELECT to_status, reason FROM awcms_tenant_status_transitions
      WHERE tenant_id = ${targetTenantId}
    `) as { to_status: string; reason: string }[];
    expect([...transitions]).toEqual([
      { to_status: "inactive", reason: REASON }
    ]);
    const audits = (await admin()`
      SELECT severity FROM awcms_audit_events
      WHERE tenant_id = ${targetTenantId}
        AND action = 'tenant_admin.tenant.service_ended'
    `) as { severity: string }[];
    expect([...audits]).toEqual([{ severity: "critical" }]);
    expect(
      (await login(targetTenantId, "customer@example.com")).status
    ).not.toBe(200);
  });

  test("asking again keeps the first date", async () => {
    if (!ready) return;
    await call(endService, "end-service", targetTenantId);
    const first = (await row()).ended!;

    const again = await call(endService, "end-service", targetTenantId);

    expect(again.status).toBe(200);
    expect(again.body.data!.changed).toBe(false);
    expect((await row()).ended).toEqual(first);
  });

  test("suspension records no end, and an ended tenant cannot be suspended", async () => {
    if (!ready) return;
    const suspended = await call(suspendTenantRoute, "suspend", targetTenantId);
    expect(suspended.status).toBe(200);
    expect((await row()).ended).toBeNull();

    expect((await call(endService, "end-service", targetTenantId)).status).toBe(
      200
    );
    const ended = (await row()).ended;

    const refused = await call(suspendTenantRoute, "suspend", targetTenantId);
    expect(refused.status).toBe(409);
    expect(refused.body.error!.code).toBe("TENANT_SERVICE_ENDED");
    expect((await row()).ended).toEqual(ended);
  });

  test("a restore removes the date", async () => {
    if (!ready) return;
    await call(endService, "end-service", targetTenantId);

    const restored = await call(restoreTenantRoute, "restore", targetTenantId);

    expect(restored.status).toBe(200);
    expect(await row()).toEqual({ status: "active", ended: null });
  });

  test("restoring an ended tenant needs the authority that ends one", async () => {
    if (!ready) return;
    const revokeRetire = () => admin()`
      DELETE FROM awcms_role_permissions
      WHERE tenant_id = ${platformTenantId} AND permission_id IN (
        SELECT id FROM awcms_permissions
        WHERE activity_code = 'tenant_lifecycle' AND action = 'retire'
      )
    `;
    await call(suspendTenantRoute, "suspend", targetTenantId);
    await revokeRetire();
    // A suspension without an end is lifted with `restore` alone.
    expect(
      (await call(restoreTenantRoute, "restore", targetTenantId)).status
    ).toBe(200);

    await admin()`
      UPDATE awcms_tenants SET status = 'inactive', service_ended_at = now()
      WHERE id = ${targetTenantId}
    `;
    const refused = await call(restoreTenantRoute, "restore", targetTenantId);

    expect(refused.status).toBe(403);
    expect(refused.body.error!.code).toBe("SERVICE_END_AUTHORITY_REQUIRED");
    expect((await row()).status).toBe("inactive");
    expect((await row()).ended).not.toBeNull();
  });

  test("the platform tenant is protected, and another tenant may not end anyone", async () => {
    if (!ready) return;
    const own = await call(endService, "end-service", platformTenantId);
    expect(own.status).toBe(409);
    expect(own.body.error!.code).toBe("PLATFORM_TENANT_PROTECTED");

    const customer = await login(targetTenantId, "customer@example.com");
    const other = await call(endService, "end-service", platformTenantId, {
      tenantId: targetTenantId,
      token: customer.token
    });
    expect(other.status).toBe(403);
  });

  test("the tenant row is due 4018 days after the end, never before, and a hold stops it", async () => {
    if (!ready) return;
    // An active tenant is never due, however old.
    expect((await duePlan(100 * 365)).eligibleCount).toBe(0);

    await call(endService, "end-service", targetTenantId);
    expect((await duePlan(4017)).eligibleCount).toBe(0);
    expect((await duePlan(4019)).purgeableCount).toBe(1);

    await admin()`
      INSERT INTO awcms_data_lifecycle_legal_holds
        (tenant_id, scope_description, reason, authority_reference, requested_by)
      VALUES (${targetTenantId}, 'all', 'dispute', 'ref-1', ${crypto.randomUUID()})
    `;
    const held = await duePlan(4019);
    expect(held.heldCount).toBe(1);
    expect(held.purgeableCount).toBe(0);
  });
});
