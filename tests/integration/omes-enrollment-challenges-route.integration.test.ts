/**
 * `POST /api/v1/omes/servers/{id}/enrollment-challenges` driven through the
 * REAL route handler against a real PostgreSQL (audit of #1765, Issue #1771).
 *
 * Before this file the route was never exercised: the sibling integration test
 * re-assembles its sequence by hand and the unit pin is a static regex. Pinned
 * here, each by a mutation (see the PR body):
 *
 *   * M-1a  403 before 400: every invalid-body variant, sent by a caller with no
 *           permission, is ONE identical 403 body and writes no row;
 *   * M-1b  409 when the same Idempotency-Key is replayed with another scheme;
 *   * M-1c  the replay is redacted (`[REDACTED_ALREADY_SHOWN_ONCE]` +
 *           `signatureScheme`), never the raw challenge;
 *   * M-1d  neither the idempotency row nor the audit row nor the enrollment row
 *           holds the raw challenge;
 *   * L-1   a non-default scheme is audited at `critical`, the default at `warning`;
 *   * L-3   a server with an `enrolled` worker is refused with the SAME 409 body
 *           as a decommissioned one; a revoked one is eligible again.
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
import { hashSessionToken } from "../../src/lib/auth/session-token";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { grantRolePolicy } from "../../src/modules/identity-access/application/access-policy-writer";
import { omesControlModule } from "../../src/modules/omes-control/module";
import { POST as authLogin } from "../../src/pages/api/v1/auth/login";
import { POST as setupInitialize } from "../../src/pages/api/v1/setup/initialize";
import { POST as issueChallenge } from "../../src/pages/api/v1/omes/servers/[id]/enrollment-challenges/index";

const OWNER_PASSWORD = randomBytes(12).toString("hex") + "-Aa1!";
const MANAGE = "omes_control.enrollments.manage";
const REDACTED = "[REDACTED_ALREADY_SHOWN_ONCE]";
const NOT_ELIGIBLE_MESSAGE =
  "Server cannot be issued a new enrollment challenge in its current state.";

type Envelope = {
  success: boolean;
  data?: any;
  error?: { code: string; message: string; details?: any };
};

const admin = () => getHandlerAdminSql();
let tenantId = "";
let userCounter = 0;
let serverCounter = 0;

async function bootstrap(): Promise<void> {
  const loginIdentifier = "omes-owner@example.com";
  const setup = await invoke<{ data: { tenantId: string } }>(setupInitialize, {
    method: "POST",
    path: "/api/v1/setup/initialize",
    headers: { "content-type": "application/json" },
    body: {
      tenantName: "Omes Co",
      tenantCode: "omes-co",
      officeCode: "hq",
      officeName: "HQ",
      ownerLoginIdentifier: loginIdentifier,
      ownerPassword: OWNER_PASSWORD,
      ownerDisplayName: "Owner"
    }
  });

  expect(setup.status).toBe(200);
  tenantId = setup.body.data.tenantId;

  // The login exercises the same bootstrap the sibling API tests use; the
  // tokens used below come from `seedUser`.
  const login = await invoke(authLogin, {
    method: "POST",
    path: "/api/v1/auth/login",
    headers: {
      "content-type": "application/json",
      "x-awcms-tenant-id": tenantId
    },
    body: { loginIdentifier, password: OWNER_PASSWORD },
    cookies: createCookieJar()
  });

  expect(login.status).toBe(200);
}

async function seedUser(
  label: string,
  permissionKeys: readonly string[]
): Promise<{ token: string; tenantUserId: string }> {
  userCounter += 1;
  const sql = admin();
  const tag = `${label}-${userCounter}`;
  const profile = (await sql`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${tenantId}, 'person', ${`User ${tag}`}) RETURNING id
  `) as { id: string }[];
  const identity = (await sql`
    INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${tenantId}, ${profile[0]!.id}, ${`${tag}@example.com`}, 'x') RETURNING id
  `) as { id: string }[];
  const tenantUser = (await sql`
    INSERT INTO awcms_tenant_users (tenant_id, identity_id)
    VALUES (${tenantId}, ${identity[0]!.id}) RETURNING id
  `) as { id: string }[];
  const token = `omes-${tag}-${Math.random().toString(36).slice(2)}`;

  await sql`
    INSERT INTO awcms_sessions
      (tenant_id, identity_id, token_hash, expires_at, assurance_level, last_authenticated_at)
    VALUES (${tenantId}, ${identity[0]!.id}, ${hashSessionToken(token)},
            now() + interval '8 hours', 'aal1', now())
  `;

  if (permissionKeys.length > 0) {
    const role = (await sql`
      INSERT INTO awcms_roles (tenant_id, role_code, role_name)
      VALUES (${tenantId}, ${`role-${tag}`}, ${`Role ${tag}`}) RETURNING id
    `) as { id: string }[];

    for (const key of permissionKeys) {
      const [moduleKey, activityCode, action] = key.split(".");
      const permission = (await sql`
        SELECT id FROM awcms_permissions
        WHERE module_key = ${moduleKey!} AND activity_code = ${activityCode!}
          AND action = ${action!}
      `) as { id: string }[];

      if (!permission[0]) {
        throw new Error(`fixture: permission ${key} is not in the catalogue`);
      }

      await sql`
        INSERT INTO awcms_role_permissions (tenant_id, role_id, permission_id)
        VALUES (${tenantId}, ${role[0]!.id}, ${permission[0].id})
      `;
    }

    await withTenantOrThrow(getHandlerDatabaseClient(), tenantId, (tx) =>
      grantRolePolicy(tx, tenantId, {
        tenantUserId: tenantUser[0]!.id,
        roleId: role[0]!.id,
        grantedByTenantUserId: null,
        reason: "omes enrollment fixture"
      })
    );
  }

  return { token, tenantUserId: tenantUser[0]!.id };
}

async function seedServer(status = "offline"): Promise<string> {
  serverCounter += 1;
  const rows = (await admin()`
    INSERT INTO awcms_omes_servers (tenant_id, server_id, hostname, status)
    VALUES (${tenantId}, ${`srv-${serverCounter}`}, ${`h${serverCounter}.example.test`}, ${status})
    RETURNING id
  `) as { id: string }[];

  return rows[0]!.id;
}

function issue(
  serverRowId: string,
  token: string | null,
  options: { body?: unknown; key?: string | null } = {}
) {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "x-awcms-tenant-id": tenantId
  };

  if (token) headers.authorization = `Bearer ${token}`;

  const key =
    options.key === undefined ? `idem-${crypto.randomUUID()}` : options.key;

  if (key) headers["idempotency-key"] = key;

  return invoke<Envelope>(issueChallenge, {
    method: "POST",
    path: `/api/v1/omes/servers/${serverRowId}/enrollment-challenges`,
    headers,
    body: options.body,
    params: { id: serverRowId },
    locals: { correlationId: "corr-omes-1771" }
  });
}

async function enrollmentCount(): Promise<number> {
  const rows = (await admin()`
    SELECT count(*)::int AS n FROM awcms_omes_enrollments WHERE tenant_id = ${tenantId}
  `) as { n: number }[];

  return rows[0]!.n;
}

const suite = integrationEnabled ? describe : describe.skip;

suite(
  "POST /api/v1/omes/servers/{id}/enrollment-challenges (real route)",
  () => {
    let handlerReady = false;

    beforeAll(async () => {
      handlerReady = await ensureHandlerDatabaseReady();
    }, 120000);

    afterAll(async () => {
      await teardownHandlerDatabase();
    });

    beforeEach(async () => {
      if (!handlerReady) return;

      await resetHandlerDatabase();
      await bootstrap();
    });

    test("M-1a: a caller without the permission gets ONE identical 403 for every invalid body, before any 400, and writes nothing", async () => {
      const nobody = await seedUser("nobody", []);
      const serverRowId = await seedServer();
      const variants: unknown[] = [
        undefined,
        { signatureScheme: "omes-worker-sig-v3" },
        { signatureScheme: 7 },
        { signatureScheme: null },
        { somethingElse: true },
        [],
        "a string"
      ];
      const bodies: string[] = [];

      for (const body of variants) {
        const res = await issue(serverRowId, nobody.token, { body });

        expect(res.status).toBe(403);
        bodies.push(JSON.stringify(res.body));
      }

      // The ids differ per request only through correlation, which the
      // envelope does not carry; the bodies must be byte-identical.
      expect(new Set(bodies).size).toBe(1);
      expect(await enrollmentCount()).toBe(0);

      // The guard names THIS permission: a caller holding every other omes
      // permission is refused too, even with a valid body.
      const allButManage = await seedUser(
        "allbut",
        (omesControlModule.permissions ?? [])
          .map((p) => `omes_control.${p.activityCode}.${p.action}`)
          .filter((key) => key !== MANAGE)
      );
      const refusedAllBut = await issue(serverRowId, allButManage.token);

      expect(refusedAllBut.status).toBe(403);
      expect(await enrollmentCount()).toBe(0);

      // The SAME invalid body from the authorised caller is a 400: the 403
      // above was the guard, not a lenient validator.
      const owner = await seedUser("manager", [MANAGE]);
      const invalid = await issue(serverRowId, owner.token, {
        body: { signatureScheme: "omes-worker-sig-v3" }
      });

      expect(invalid.status).toBe(400);
      expect(invalid.body.error?.code).toBe("VALIDATION_ERROR");
      expect(await enrollmentCount()).toBe(0);
    });

    test("M-1b: replaying an Idempotency-Key with a different scheme is a 409, and issues nothing", async () => {
      const manager = await seedUser("manager", [MANAGE]);
      const serverRowId = await seedServer();
      const key = `idem-${crypto.randomUUID()}`;

      const first = await issue(serverRowId, manager.token, { key });

      expect(first.status).toBe(201);
      expect(first.body.data.signatureScheme).toBe("omes-worker-sig-v2");

      const other = await issue(serverRowId, manager.token, {
        key,
        body: { signatureScheme: "omes-worker-legacy" }
      });

      expect(other.status).toBe(409);
      expect(other.body.error?.code).toBe("IDEMPOTENCY_CONFLICT");
      expect(await enrollmentCount()).toBe(1);
    });

    test("M-1c/M-1d: the replay is redacted and no table stores the raw challenge", async () => {
      const manager = await seedUser("manager", [MANAGE]);
      const serverRowId = await seedServer();
      const key = `idem-${crypto.randomUUID()}`;

      const first = await issue(serverRowId, manager.token, { key });

      expect(first.status).toBe(201);

      const raw = first.body.data.enrollmentChallenge as string;

      expect(raw.length).toBeGreaterThan(16);
      expect(raw).not.toBe(REDACTED);

      const replay = await issue(serverRowId, manager.token, { key });

      expect(replay.status).toBe(201);
      expect(replay.body.data.enrollmentChallenge).toBe(REDACTED);
      expect(replay.body.data.signatureScheme).toBe("omes-worker-sig-v2");
      expect(replay.body.data.workerId).toBe(first.body.data.workerId);
      expect(JSON.stringify(replay.body)).not.toContain(raw);
      expect(await enrollmentCount()).toBe(1);

      const tables = {
        idempotency:
          await admin()`SELECT t::text AS j FROM awcms_idempotency_keys t WHERE tenant_id = ${tenantId}`,
        audit:
          await admin()`SELECT t::text AS j FROM awcms_audit_events t WHERE tenant_id = ${tenantId}`,
        enrollments:
          await admin()`SELECT t::text AS j FROM awcms_omes_enrollments t WHERE tenant_id = ${tenantId}`
      };

      for (const [name, rows] of Object.entries(tables)) {
        expect({ name, leaked: JSON.stringify(rows).includes(raw) }).toEqual({
          name,
          leaked: false
        });
      }

      // And the stored idempotency body is itself the redacted stand-in.
      expect(JSON.stringify(tables.idempotency)).toContain(REDACTED);
    });

    test("L-1: the default scheme is audited at warning, a non-default one at critical", async () => {
      const manager = await seedUser("manager", [MANAGE]);
      const serverA = await seedServer();
      const serverB = await seedServer();
      const serverC = await seedServer();

      const def = await issue(serverA, manager.token);
      const v1 = await issue(serverB, manager.token, {
        body: { signatureScheme: "omes-worker-sig-v1" }
      });
      const legacy = await issue(serverC, manager.token, {
        body: { signatureScheme: "omes-worker-legacy" }
      });

      expect([def.status, v1.status, legacy.status]).toEqual([201, 201, 201]);

      const severityOf = async (workerId: string) => {
        const rows = (await admin()`
        SELECT severity, attributes FROM awcms_audit_events
        WHERE tenant_id = ${tenantId} AND resource_id = ${workerId}
          AND action = 'omes_control.enrollments.manage'
      `) as { severity: string; attributes: any }[];

        expect(rows).toHaveLength(1);

        return rows[0]!;
      };

      expect((await severityOf(def.body.data.workerId)).severity).toBe(
        "warning"
      );
      expect((await severityOf(v1.body.data.workerId)).severity).toBe(
        "critical"
      );
      const legacyRow = await severityOf(legacy.body.data.workerId);

      expect(legacyRow.severity).toBe("critical");
      expect(legacyRow.attributes.nonDefaultScheme).toBe(true);
      expect(legacyRow.attributes.signatureScheme).toBe("omes-worker-legacy");
    });

    test("L-3: a server with an enrolled worker is refused (same 409 body as decommissioned); a revoked one is eligible again", async () => {
      const manager = await seedUser("manager", [MANAGE]);
      const serverRowId = await seedServer();
      const issued = await issue(serverRowId, manager.token);

      expect(issued.status).toBe(201);

      // The worker redeems: the row becomes `enrolled`, the server stays
      // `offline` (no heartbeat yet), which is exactly the gap.
      await admin()`
      UPDATE awcms_omes_enrollments
      SET status = 'enrolled', public_key = 'pk', enrolled_at = now()
      WHERE tenant_id = ${tenantId} AND worker_id = ${issued.body.data.workerId}
    `;

      const refused = await issue(serverRowId, manager.token);

      expect(refused.status).toBe(409);
      expect(refused.body.error?.code).toBe("SERVER_NOT_ELIGIBLE");
      expect(refused.body.error?.message).toBe(NOT_ELIGIBLE_MESSAGE);
      expect(await enrollmentCount()).toBe(1);

      const decommissioned = await seedServer("decommissioned");
      const refusedDecom = await issue(decommissioned, manager.token);

      expect(refusedDecom.status).toBe(409);
      expect(JSON.stringify(refusedDecom.body)).toBe(
        JSON.stringify(refused.body)
      );

      await admin()`
      UPDATE awcms_omes_enrollments
      SET status = 'revoked', revoked_at = now()
      WHERE tenant_id = ${tenantId} AND worker_id = ${issued.body.data.workerId}
    `;

      const again = await issue(serverRowId, manager.token);

      expect(again.status).toBe(201);
    });
  }
);
