/**
 * The management API of `tenant_domain` when two tenants want one hostname:
 * the real handlers, two real tenants, and a stubbed DNS answer.
 *
 * WORLD 2 (see harness.ts): skipped unless `DATABASE_URL` is set and carries
 * the schema.
 */
import { randomBytes } from "node:crypto";
import { promises as dns } from "node:dns";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test
} from "bun:test";

import {
  createCookieJar,
  ensureHandlerDatabaseReady,
  getHandlerAdminSql,
  integrationEnabled,
  invoke,
  resetHandlerDatabase,
  teardownHandlerDatabase
} from "./harness";
import { POST as setupInitialize } from "../../src/pages/api/v1/setup/initialize";
import { POST as authLogin } from "../../src/pages/api/v1/auth/login";
import { POST as provision } from "../../src/pages/api/v1/tenants/index";
import { POST as createDomain } from "../../src/pages/api/v1/tenant/domains/index";
import { PATCH as updateDomain } from "../../src/pages/api/v1/tenant/domains/[id]";
import { POST as verifyDomain } from "../../src/pages/api/v1/tenant/domains/[id]/verify";

const PASSWORD = `${randomBytes(12).toString("hex")}-Own1!`;
const suite = integrationEnabled ? describe : describe.skip;

type Session = { tenantId: string; token: string };
type DomainBody = {
  data?: {
    id: string;
    status: string;
    verificationRecordName: string;
    verificationRecordValue: string;
    verifiedAt: string | null;
  };
  error?: { code: string; message: string };
};

let ready = false;
/** Record name to published values: the zone both tenants publish into. */
const zone = new Map<string, string[]>();

function tenantBody(code: string) {
  return {
    tenantName: code,
    tenantCode: code,
    officeCode: "hq",
    officeName: "HQ",
    ownerLoginIdentifier: `${code}@example.com`,
    ownerPassword: PASSWORD,
    ownerDisplayName: "Owner"
  };
}

async function signIn(tenantId: string, code: string): Promise<Session> {
  const response = await invoke<{ data?: { token: string } }>(authLogin, {
    method: "POST",
    path: "/api/v1/auth/login",
    headers: { "x-awcms-tenant-id": tenantId },
    body: { loginIdentifier: `${code}@example.com`, password: PASSWORD },
    cookies: createCookieJar()
  });
  expect(response.status).toBe(200);

  return { tenantId, token: response.body.data!.token };
}

function headers(
  session: Session,
  key: string = crypto.randomUUID()
): Record<string, string> {
  return {
    "content-type": "application/json",
    "x-awcms-tenant-id": session.tenantId,
    authorization: `Bearer ${session.token}`,
    "idempotency-key": key
  };
}

const create = (session: Session, hostname: string) =>
  invoke<DomainBody>(createDomain, {
    method: "POST",
    path: "/api/v1/tenant/domains",
    headers: headers(session),
    body: { hostname, domainType: "custom_domain" }
  });

const patch = (session: Session, id: string, status: string) =>
  invoke<DomainBody>(updateDomain, {
    method: "PATCH",
    path: `/api/v1/tenant/domains/${id}`,
    params: { id },
    headers: headers(session),
    body: { status }
  });

const verify = (session: Session, id: string, key?: string) =>
  invoke<DomainBody>(verifyDomain, {
    method: "POST",
    path: `/api/v1/tenant/domains/${id}/verify`,
    params: { id },
    headers: headers(session, key)
  });

function publish(domain: DomainBody["data"]) {
  zone.set(domain!.verificationRecordName, [
    ...(zone.get(domain!.verificationRecordName) ?? []),
    domain!.verificationRecordValue
  ]);
}

suite("tenant domain API: one hostname, two tenants", () => {
  let first: Session;
  let second: Session;
  let resolver: ReturnType<typeof spyOn>;

  beforeAll(async () => {
    ready = await ensureHandlerDatabaseReady();
  });

  beforeEach(async () => {
    zone.clear();
    resolver = spyOn(dns, "resolveTxt").mockImplementation(async (name) =>
      (zone.get(name) ?? []).map((value) => [value])
    );
    if (!ready) return;
    await resetHandlerDatabase();
    // The reset empties the plan tables; a customer tenant needs `custom_domain`.
    const admin = getHandlerAdminSql();
    await admin`
      INSERT INTO awcms_entitlements (entitlement_key, name, description)
      VALUES ('custom_domain', 'Custom domain', 'Test plan.')
      ON CONFLICT (entitlement_key) DO NOTHING
    `;
    await admin`
      INSERT INTO awcms_plans (plan_code, name, description, is_default)
      VALUES ('test', 'Test', 'Test plan.', true)
    `;
    await admin`
      INSERT INTO awcms_plan_entitlements (plan_code, entitlement_key)
      VALUES ('test', 'custom_domain')
    `;

    const setup = await invoke<{ data?: { tenantId: string } }>(
      setupInitialize,
      {
        method: "POST",
        path: "/api/v1/setup/initialize",
        headers: { "content-type": "application/json" },
        body: tenantBody("first")
      }
    );
    expect(setup.status).toBe(200);
    first = await signIn(setup.body.data!.tenantId, "first");

    const provisioned = await invoke<{ data?: { tenant: { id: string } } }>(
      provision,
      {
        method: "POST",
        path: "/api/v1/tenants",
        headers: headers(first),
        body: tenantBody("second")
      }
    );
    expect(provisioned.status).toBe(200);
    second = await signIn(provisioned.body.data!.tenant.id, "second");
  });

  afterEach(() => {
    resolver.mockRestore();
  });

  afterAll(async () => {
    if (!integrationEnabled) return;
    await teardownHandlerDatabase();
  });

  test("claiming a hostname says nothing about other tenants, and only the own duplicate conflicts", async () => {
    if (!ready) return;

    const held = await create(first, "shop.example.com");
    publish(held.body.data);
    expect((await verify(first, held.body.data!.id)).status).toBe(200);

    const claim = await create(second, "shop.example.com");
    expect(claim.status).toBe(200);
    expect(claim.body.data!.status).toBe("pending_verification");

    const duplicate = await create(second, "SHOP.example.com");
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.error!.code).toBe("HOSTNAME_CONFLICT");
  });

  test("a proof of a hostname that is held answers 409, is audited and stays retryable", async () => {
    if (!ready) return;

    const held = await create(first, "shop.example.com");
    publish(held.body.data);
    await verify(first, held.body.data!.id);

    const claim = await create(second, "shop.example.com");
    publish(claim.body.data);
    const key = crypto.randomUUID();
    const refused = await verify(second, claim.body.data!.id, key);

    expect(refused.status).toBe(409);
    expect(refused.body.error!.code).toBe("HOSTNAME_CONFLICT");
    expect(JSON.stringify(refused.body)).not.toContain(first.tenantId);

    const audit = (await getHandlerAdminSql()`
      SELECT tenant_id FROM awcms_audit_events
      WHERE action = 'tenant_domain.domain.verification_conflict'
    `) as { tenant_id: string }[];
    expect(audit.map((row) => row.tenant_id)).toEqual([second.tenantId]);

    // The holder gives the hostname up: the same row verifies, also with the
    // key of the refused attempt.
    expect((await patch(first, held.body.data!.id, "failed")).status).toBe(200);
    const verified = await verify(second, claim.body.data!.id, key);
    expect(verified.status).toBe(200);
    expect(verified.body.data!.status).toBe("active");

    // The former holder can pause its own row, and that answer is the same
    // whether or not somebody else holds the hostname by now.
    const back = await patch(first, held.body.data!.id, "suspended");
    expect(back.status).toBe(200);
    expect(back.body.data!.verifiedAt).toBeNull();
    const [row] = (await getHandlerAdminSql()`
      SELECT status FROM awcms_tenant_domains WHERE id = ${claim.body.data!.id}
    `) as { status: string }[];
    expect(row!.status).toBe("active");
  });

  test("a row that left the verified state holds nothing until it is proved again", async () => {
    if (!ready) return;

    for (const [hostname, left] of [
      ["one.example.com", "failed"],
      ["two.example.com", "pending_verification"]
    ] as const) {
      const former = await create(first, hostname);
      publish(former.body.data);
      expect((await verify(first, former.body.data!.id)).status).toBe(200);

      for (const status of [left, "suspended", "suspended"]) {
        const changed = await patch(first, former.body.data!.id, status);
        expect(changed.status).toBe(200);
        expect(changed.body.data!.verifiedAt).toBeNull();
      }

      const claim = await create(second, hostname);
      publish(claim.body.data);
      const verified = await verify(second, claim.body.data!.id);
      expect(verified.status, hostname).toBe(200);
      expect(verified.body.data!.status).toBe("active");
    }
  });

  test("a check that no longer finds the record, then a pause, holds nothing either", async () => {
    if (!ready) return;

    const former = await create(first, "shop.example.com");
    publish(former.body.data);
    await verify(first, former.body.data!.id);
    await patch(first, former.body.data!.id, "pending_verification");
    zone.clear();
    expect((await verify(first, former.body.data!.id)).status).toBe(409);
    expect((await patch(first, former.body.data!.id, "suspended")).status).toBe(
      200
    );

    const claim = await create(second, "shop.example.com");
    publish(claim.body.data);
    expect((await verify(second, claim.body.data!.id)).status).toBe(200);
  });

  test("a row from before this rule, unproved but with an old proof date, holds nothing when paused", async () => {
    if (!ready) return;

    const former = await create(first, "shop.example.com");
    await getHandlerAdminSql()`
      UPDATE awcms_tenant_domains SET status = 'failed', verified_at = now()
      WHERE id = ${former.body.data!.id}
    `;
    const paused = await patch(first, former.body.data!.id, "suspended");
    expect(paused.body.data!.verifiedAt).toBeNull();

    const claim = await create(second, "shop.example.com");
    publish(claim.body.data);
    expect((await verify(second, claim.body.data!.id)).status).toBe(200);
  });

  test("pausing a verified mapping keeps the hostname", async () => {
    if (!ready) return;

    const held = await create(first, "shop.example.com");
    publish(held.body.data);
    await verify(first, held.body.data!.id);
    const paused = await patch(first, held.body.data!.id, "suspended");
    expect(paused.status).toBe(200);
    expect(paused.body.data!.verifiedAt).not.toBeNull();

    const claim = await create(second, "shop.example.com");
    publish(claim.body.data);
    expect((await verify(second, claim.body.data!.id)).status).toBe(409);
  });
});
