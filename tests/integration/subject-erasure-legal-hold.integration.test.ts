/**
 * A legal hold stops the approval of a subject erasure, run through the decide
 * route as `awcms_app` against PostgreSQL (world 1 of `harness.ts`).
 *
 * A hold names a lifecycle descriptor, or none (tenant-wide). It reaches the
 * approval when the erasure would write a row of this person in the held
 * table. The approval is then refused as a whole, and the request stays
 * pending.
 *
 * Gated on `DATABASE_URL`.
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test
} from "bun:test";

import {
  appRoleUrlForDatabase,
  createCookieJar,
  EPHEMERAL_DATABASE_NAME,
  getAdminSql,
  getRuntimeSql,
  integrationEnabled,
  invoke,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase
} from "./harness";
import {
  generateSessionToken,
  hashSessionToken
} from "../../src/lib/auth/session-token";
import { closeDatabaseClients } from "../../src/lib/database/client";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import {
  createLegalHold,
  releaseLegalHold
} from "../../src/modules/data-lifecycle/application/legal-hold-service";
import { createErasureRequest } from "../../src/modules/data-lifecycle/application/subject-request-service";
import { grantRolePolicy } from "../../src/modules/identity-access/application/access-policy-writer";
import { POST as decideRoute } from "../../src/pages/api/v1/data-lifecycle/subject-requests/[id]/decide";

const TENANT = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

type User = { id: string; identityId: string; profileId: string };

let checker: User & { token: string };
let maker: User;
let subject: User;
let requestId = "";

async function seedUser(label: string): Promise<User> {
  const admin = getAdminSql();
  const [profile] = (await admin`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${TENANT}, 'person', ${`Name of ${label}`}) RETURNING id
  `) as { id: string }[];
  const [identity] = (await admin`
    INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${TENANT}, ${profile!.id}, ${`${label}@example.test`}, 'hash')
    RETURNING id
  `) as { id: string }[];
  const [user] = (await admin`
    INSERT INTO awcms_tenant_users (tenant_id, identity_id)
    VALUES (${TENANT}, ${identity!.id}) RETURNING id
  `) as { id: string }[];

  return { id: user!.id, identityId: identity!.id, profileId: profile!.id };
}

async function seed(): Promise<void> {
  const admin = getAdminSql();

  await admin`
    INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
    VALUES (${TENANT}, 'hold-tenant', 'Hold Tenant')
  `;
  maker = await seedUser("maker");
  subject = await seedUser("subject");
  const user = await seedUser("checker");
  const token = generateSessionToken();

  checker = { ...user, token };
  await admin`
    INSERT INTO awcms_sessions (tenant_id, identity_id, token_hash, expires_at)
    VALUES (${TENANT}, ${user.identityId}, ${hashSessionToken(token)}, now() + interval '1 hour'),
           (${TENANT}, ${subject.identityId}, 'subject-session', now() + interval '1 day')
  `;
  const [role] = (await admin`
    INSERT INTO awcms_roles (tenant_id, role_code, role_name)
    VALUES (${TENANT}, 'erasure-checker', 'Erasure checker') RETURNING id
  `) as { id: string }[];
  await admin`
    INSERT INTO awcms_role_permissions (tenant_id, role_id, permission_id)
    SELECT ${TENANT}, ${role!.id}, id FROM awcms_permissions
    WHERE module_key = 'data_lifecycle' AND activity_code = 'subject_erasure'
      AND action = 'approve'
  `;
  await withTenantOrThrow(getRuntimeSql(), TENANT, async (tx) => {
    await grantRolePolicy(tx, TENANT, {
      tenantUserId: user.id,
      roleId: role!.id,
      grantedByTenantUserId: null,
      reason: "erasure checker fixture"
    });
    const created = await createErasureRequest(tx, TENANT, {
      subjectTenantUserId: subject.id,
      requestedBy: maker.id,
      reason: "the person asked for erasure",
      correlationId: null
    });

    requestId = created.id;
  });
}

async function hold(
  tx: Bun.SQL,
  descriptorKey: string | null
): Promise<string> {
  const result = await createLegalHold(tx, TENANT, maker.id, {
    descriptorKey,
    scopeDescription: "records asked for in an open dispute",
    reason: "open dispute, keep the records",
    authorityReference: "CASE-2026-001",
    endsAt: null
  });

  if (!result.ok) throw new Error(JSON.stringify(result.errors));
  return result.hold.id;
}

function placeHold(descriptorKey: string | null): Promise<string> {
  return withTenantOrThrow(getRuntimeSql(), TENANT, (tx) =>
    hold(tx, descriptorKey)
  );
}

let keys = 0;

function approve() {
  keys += 1;

  return invoke<{
    data?: { request: { status: string } };
    error?: {
      code: string;
      details?: { descriptorKeys: string[]; tenantWide: boolean };
    };
  }>(decideRoute, {
    method: "POST",
    path: `/api/v1/data-lifecycle/subject-requests/${requestId}/decide`,
    params: { id: requestId },
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${checker.token}`,
      "x-awcms-tenant-id": TENANT,
      "idempotency-key": `hold-approval-${keys}`
    },
    cookies: createCookieJar(),
    body: { decision: "approve", reason: "verified the request" }
  });
}

async function state() {
  const [row] = (await getAdminSql()`
    SELECT
      (SELECT status FROM awcms_subject_requests WHERE id = ${requestId}) AS status,
      (SELECT count(*)::int FROM awcms_sessions
        WHERE identity_id = ${subject.identityId}) AS sessions,
      (SELECT display_name FROM awcms_profiles WHERE id = ${subject.profileId}) AS name,
      (SELECT count(*)::int FROM awcms_audit_events
        WHERE resource_id = ${requestId}
          AND action = 'subject_erasure.blocked') AS blocked
  `) as {
    status: string;
    sessions: number;
    name: string;
    blocked: number;
  }[];

  return row!;
}

const UNTOUCHED = {
  status: "pending_approval",
  sessions: 1,
  name: "Name of subject"
};

const previous = {
  DATABASE_URL: process.env.DATABASE_URL,
  SETUP_DATABASE_URL: process.env.SETUP_DATABASE_URL
};

describe.skipIf(!integrationEnabled)(
  "subject erasure under a legal hold",
  () => {
    beforeAll(async () => {
      await setupIntegrationDatabase();
      // The route runs as the runtime role too, not as the handler superuser.
      await closeDatabaseClients();
      process.env.DATABASE_URL = appRoleUrlForDatabase(EPHEMERAL_DATABASE_NAME);
      process.env.SETUP_DATABASE_URL = process.env.DATABASE_URL;
    }, 120_000);

    afterAll(async () => {
      await closeDatabaseClients();
      for (const [name, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      await teardownIntegrationDatabase();
    });

    beforeEach(async () => {
      await resetDatabase();
      await seed();
    });

    test("a hold on a table the erasure writes refuses the whole approval", async () => {
      const holdId = await placeHold("identity_access.sessions");

      const refused = await approve();

      expect(refused.status).toBe(409);
      expect(refused.body.error!.code).toBe("ERASURE_BLOCKED");
      expect(refused.body.error!.details).toEqual({
        descriptorKeys: ["identity_access.sessions"],
        tenantWide: false
      });
      expect(await state()).toEqual({ ...UNTOUCHED, blocked: 1 });

      await withTenantOrThrow(getRuntimeSql(), TENANT, (tx) =>
        releaseLegalHold(tx, TENANT, maker.id, holdId, {
          releaseReason: "the dispute is closed and the data may go"
        })
      );
      const approved = await approve();

      expect(approved.status).toBe(200);
      expect((await state()).status).toBe("completed");
      expect((await state()).sessions).toBe(0);
    });

    test("a tenant-wide hold refuses the approval", async () => {
      await placeHold(null);

      const refused = await approve();

      expect(refused.status).toBe(409);
      expect(refused.body.error!.details).toEqual({
        descriptorKeys: [],
        tenantWide: true
      });
      expect(await state()).toEqual({ ...UNTOUCHED, blocked: 1 });
    });

    test("a hold on a table where the person has no row does not refuse it", async () => {
      await placeHold("form_drafts.form_drafts");

      const approved = await approve();

      expect(approved.status).toBe(200);
      expect((await state()).sessions).toBe(0);
    });

    test("a hold placed while the approval runs wins", async () => {
      let commit!: () => void;
      let placed!: () => void;
      const held = new Promise<void>((resolve) => (placed = resolve));
      const release = new Promise<void>((resolve) => (commit = resolve));
      const holder = withTenantOrThrow(getRuntimeSql(), TENANT, async (tx) => {
        await hold(tx, "identity_access.sessions");
        placed();
        await release;
      });

      await held;
      const pending = approve();

      // Long enough for the approval to reach the retention lock and wait on it.
      await Bun.sleep(1000);
      commit();
      await holder;

      expect((await pending).status).toBe(409);
      expect(await state()).toEqual({ ...UNTOUCHED, blocked: 1 });
    });
  }
);
