/**
 * A support session of a partner or of the platform never reaches commission
 * (owner decision of 27 December 2026, Issue #957), driven through EVERY real
 * handler under `/api/v1/hr-commission` against a real PostgreSQL.
 *
 * The surface below is compared with the route files, so a route added later
 * fails here until it is listed, and each call is first made by an ordinary
 * member with the same permissions, so a refusal cannot come from a bad request.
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
import { join } from "node:path";

import {
  ensureHandlerDatabaseReady,
  getHandlerAdminSql,
  getHandlerDatabaseClient,
  integrationEnabled,
  invoke,
  resetHandlerDatabase,
  teardownHandlerDatabase
} from "./harness";
import { seedLiveSupportGrant } from "./support-grant-fixture";
import { loadAdminScreen } from "../../src/lib/auth/admin-screen";
import {
  generateSessionToken,
  hashSessionToken
} from "../../src/lib/auth/session-token";
import type { SsrContext } from "../../src/lib/auth/ssr-session";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { HR_COMMISSION_GUARDS } from "../../src/modules/hr-commission/domain/hr-commission-permissions";
import { hrCommissionModule } from "../../src/modules/hr-commission/module";
import { grantRolePolicy } from "../../src/modules/identity-access/application/access-policy-writer";
import { POST as setupInitialize } from "../../src/pages/api/v1/setup/initialize";

const ROUTES = join(import.meta.dir, "../../src/pages/api/v1/hr-commission");
const BASE = "/api/v1/hr-commission";
const ABSENT = "11111111-1111-4111-8111-111111111111";
const ALL = (hrCommissionModule.permissions ?? []).map(
  (permission) =>
    `hr_commission.${permission.activityCode}.${permission.action}`
);

const TERMS = {
  name: "Upsell",
  sourceType: "sale_line",
  calculation: "percent",
  rate: "2.5",
  currencyCode: "XTS",
  roundingMode: "half_up",
  roundingScale: 2,
  effectiveFrom: "2026-01-01"
};
const DIGEST = { expectedContentDigest: "0".repeat(64) };
const DECISION = {
  decision: "proceed",
  legalGround: "law_forbids",
  reason: "Checked against the duty to pay."
};

type Entry = { file: string; method: string; body?: unknown };

/** One valid request per exported handler. */
const SURFACE: readonly Entry[] = [
  { file: "accruals/[id].ts", method: "GET" },
  { file: "accruals/[id]/approve.ts", method: "POST", body: {} },
  { file: "accruals/[id]/pay.ts", method: "POST", body: {} },
  { file: "accruals/[id]/release.ts", method: "POST", body: {} },
  { file: "accruals/[id]/void.ts", method: "POST", body: {} },
  { file: "accruals/index.ts", method: "GET" },
  {
    file: "accruals/index.ts",
    method: "POST",
    body: {
      employmentId: ABSENT,
      ruleKey: "upsell",
      source: { type: "sale_line", ref: "ORD-1", line: "1" },
      baseAmount: "1000.10",
      currencyCode: "XTS",
      occurredAt: "2026-03-10T10:00:00Z",
      occurredOn: "2026-03-10"
    }
  },
  { file: "intake/exceptions.ts", method: "GET" },
  { file: "intake/settings.ts", method: "GET" },
  {
    file: "intake/settings.ts",
    method: "PUT",
    body: { commissionIntakeEnabled: false }
  },
  { file: "my-accruals/[id].ts", method: "GET" },
  { file: "my-accruals/index.ts", method: "GET" },
  { file: "restriction-holds/[id]/decide.ts", method: "POST", body: DECISION },
  { file: "restriction-holds/index.ts", method: "GET" },
  { file: "rules/[id].ts", method: "GET" },
  { file: "rules/[id].ts", method: "PUT", body: { ...TERMS, ...DIGEST } },
  { file: "rules/[id]/publish.ts", method: "POST", body: DIGEST },
  { file: "rules/[id]/retire.ts", method: "POST", body: {} },
  { file: "rules/index.ts", method: "GET" },
  {
    file: "rules/index.ts",
    method: "POST",
    body: { ...TERMS, ruleKey: "upsell" }
  }
];

type Handler = Parameters<typeof invoke>[0];
type Envelope = { data?: unknown; error?: { code: string } };

let handlerReady = false;
let tenantId = "";
let counter = 0;

const admin = () => getHandlerAdminSql();

async function bootstrap(): Promise<string> {
  const setup = await invoke<{ data: { tenantId: string } }>(setupInitialize, {
    method: "POST",
    path: "/api/v1/setup/initialize",
    headers: { "content-type": "application/json" },
    body: {
      tenantName: "Invented Commission Co",
      tenantCode: "invented-commission",
      officeCode: "hq",
      officeName: "HQ",
      ownerLoginIdentifier: "commission-owner@example.com",
      ownerPassword: `${randomBytes(12).toString("hex")}-Aa1!`,
      ownerDisplayName: "Owner"
    }
  });

  expect(setup.status).toBe(200);
  tenantId = setup.body.data.tenantId;
  const owner = (await admin()`
    SELECT id FROM awcms_tenant_users WHERE tenant_id = ${tenantId} LIMIT 1
  `) as { id: string }[];

  return owner[0]!.id;
}

/** A login with every commission permission; `delegated` is a support session. */
async function seedCaller(
  kind: "user" | "delegated"
): Promise<{ token: string; userId: string; identityId: string }> {
  const sql = admin();
  const tag = `${kind}-${(counter += 1)}`;
  const one = async (rows: Promise<unknown>) =>
    ((await rows) as { id: string }[])[0]!.id;
  const profileId = await one(sql`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${tenantId}, 'person', ${`User ${tag}`}) RETURNING id`);
  const identityId = await one(sql`
    INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${tenantId}, ${profileId}, ${`${tag}@example.com`}, 'x') RETURNING id`);
  const userId = await one(sql`
    INSERT INTO awcms_tenant_users (tenant_id, identity_id, principal_kind)
    VALUES (${tenantId}, ${identityId}, ${kind}) RETURNING id`);
  const token = generateSessionToken();
  const roleId = await one(sql`
    INSERT INTO awcms_roles (tenant_id, role_code, role_name)
    VALUES (${tenantId}, ${`role-${tag}`}, ${`Role ${tag}`}) RETURNING id`);

  await sql`
    INSERT INTO awcms_sessions (tenant_id, identity_id, token_hash, expires_at)
    VALUES (${tenantId}, ${identityId}, ${hashSessionToken(token)},
            now() + interval '8 hours')`;
  await sql`
    INSERT INTO awcms_role_permissions (tenant_id, role_id, permission_id)
    SELECT ${tenantId}, ${roleId}, id FROM awcms_permissions
    WHERE module_key = 'hr_commission'`;
  await withTenantOrThrow(getHandlerDatabaseClient(), tenantId, (tx) =>
    grantRolePolicy(tx, tenantId, {
      tenantUserId: userId,
      roleId,
      grantedByTenantUserId: null,
      reason: "support session fixture"
    })
  );

  return { token, userId, identityId };
}

async function call(entry: Entry, token: string) {
  const route = (await import(join(ROUTES, entry.file))) as Record<
    string,
    Handler
  >;
  const hasId = entry.file.includes("[id]");
  const path = entry.file
    .replace(/(\/index)?\.ts$/, "")
    .replace("[id]", ABSENT);

  return invoke<Envelope>(route[entry.method]!, {
    method: entry.method,
    path: `${BASE}/${path}`,
    params: hasId ? { id: ABSENT } : undefined,
    headers: {
      "content-type": "application/json",
      "x-awcms-tenant-id": tenantId,
      authorization: `Bearer ${token}`,
      ...(entry.method === "GET"
        ? {}
        : { "idempotency-key": `commission-${(counter += 1)}` })
    },
    body: entry.body,
    locals: { correlationId: "corr-957-support" }
  });
}

async function rowCounts(): Promise<unknown> {
  const rows = (await admin()`
    SELECT (SELECT count(*)::int FROM awcms_hr_commission_rules) AS rules,
           (SELECT count(*)::int FROM awcms_hr_commission_accruals) AS accruals,
           (SELECT count(*)::int FROM awcms_idempotency_keys) AS keys
  `) as unknown[];

  return rows[0];
}

const suite = integrationEnabled ? describe : describe.skip;

suite("a support session has no access to commission (Issue #957)", () => {
  beforeAll(async () => {
    handlerReady = await ensureHandlerDatabaseReady();
  });

  afterAll(async () => {
    await teardownHandlerDatabase();
  });

  beforeEach(async () => {
    if (!handlerReady) return;
    await resetHandlerDatabase();
  });

  test("the surface below is every exported handler of the module", async () => {
    const found: string[] = [];

    for await (const file of new Bun.Glob("**/*.ts").scan(ROUTES)) {
      const source = await Bun.file(join(ROUTES, file)).text();

      for (const match of source.matchAll(/^export const ([A-Z]+)\b/gm)) {
        found.push(`${match[1]} ${file}`);
      }
    }

    expect(found.sort()).toEqual(
      SURFACE.map((entry) => `${entry.method} ${entry.file}`).sort()
    );
  });

  test("every handler refuses it with a live grant and every permission; a member with the same role gets through", async () => {
    if (!handlerReady) return;
    const approver = await bootstrap();
    const member = await seedCaller("user");
    const support = await seedCaller("delegated");
    await seedLiveSupportGrant(admin(), tenantId, {
      support: support.userId,
      approver
    });
    expect(ALL.length).toBeGreaterThan(0);
    const before = await rowCounts();

    for (const entry of SURFACE) {
      const answer = await call(entry, support.token);

      expect([
        entry.method,
        entry.file,
        answer.status,
        answer.body.error?.code
      ]).toEqual([entry.method, entry.file, 403, "SUPPORT_SESSION_FORBIDDEN"]);
      expect(answer.body.data).toBeUndefined();
    }

    expect(await rowCounts()).toEqual(before);
    const logged = (await admin()`
      SELECT DISTINCT decision, matched_policy FROM awcms_abac_decision_logs
      WHERE tenant_id = ${tenantId} AND tenant_user_id = ${support.userId}
    `) as unknown[];
    expect(logged).toEqual([
      { decision: "deny", matched_policy: "delegated_payroll_forbidden" }
    ]);

    // The control: the same requests are valid and allowed for a member, so the
    // refusals above are about the session and nothing else.
    for (const entry of SURFACE) {
      const answer = await call(entry, member.token);

      expect([400, 401, 403]).not.toContain(answer.status);
    }
  });

  test("the page of a person's own commission is denied to it as well", async () => {
    if (!handlerReady) return;
    const approver = await bootstrap();
    const member = await seedCaller("user");
    const support = await seedCaller("delegated");
    await seedLiveSupportGrant(admin(), tenantId, {
      support: support.userId,
      approver
    });
    const open = async (caller: typeof member) =>
      (
        await loadAdminScreen({
          ssr: {
            tenantId,
            tenantUserId: caller.userId,
            identityId: caller.identityId,
            tokenHash: hashSessionToken(caller.token)
          } as SsrContext,
          workClass: "interactive",
          authorize: HR_COMMISSION_GUARDS.myAccruals.read,
          load: async () => true,
          onError: (error) => {
            throw error;
          },
          sql: getHandlerDatabaseClient()
        })
      ).state;

    expect(await open(member)).toBe("allowed");
    expect(await open(support)).toBe("denied");
  });
});
