/**
 * `/api/v1/hr-payroll/*` through the real route handlers against a real
 * PostgreSQL (Issue #957, ADR-0132, ADR-0136).
 *
 * What this proves that the database test and the unit tests cannot:
 *
 *   * the module is OFF: without an approved DPIA addendum every route refuses
 *     every caller, also for a tenant with no row in `awcms_tenant_modules`
 *     (which counts as enabled) and for a caller who holds every permission. The
 *     list of routes is read from the source tree, so a new route cannot be left
 *     out;
 *   * every guard bites: all permissions but one is refused, only that one works;
 *   * an amount leaves through ONE route. It is in no list, no receipt, no
 *     replay, no stored idempotency body, no audit row and no log line;
 *   * every read of compensation is audited, and when the audit row cannot be
 *     written nothing is returned;
 *   * relaxing the segregation mode needs a fresh step-up, tightening does not,
 *     and a support session can do neither.
 *
 * Every person, amount and addendum is invented. Gated on `DATABASE_URL`.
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
import { readFileSync } from "node:fs";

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
import { REPO_ROOT, listFilesRecursive } from "../../scripts/lib/repo-files";
import {
  generateSessionToken,
  hashSessionToken
} from "../../src/lib/auth/session-token";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import * as addendumGate from "../../src/modules/_shared/payroll-dpia-addendum-gate";
import { hrPayrollModule } from "../../src/modules/hr-payroll/module";
import { grantRolePolicy } from "../../src/modules/identity-access/application/access-policy-writer";
import { linkIdentityToPrincipal } from "../../src/modules/identity-access/application/principal-store";
import { POST as authLogin } from "../../src/pages/api/v1/auth/login";
import {
  GET as listVersions,
  POST as proposeVersion
} from "../../src/pages/api/v1/hr-payroll/compensation/index";
import { GET as readVersion } from "../../src/pages/api/v1/hr-payroll/compensation/[id]";
import { POST as approveVersion } from "../../src/pages/api/v1/hr-payroll/compensation/[id]/approve";
import { POST as rejectVersion } from "../../src/pages/api/v1/hr-payroll/compensation/[id]/reject";
import {
  GET as listPeriods,
  POST as createPeriod
} from "../../src/pages/api/v1/hr-payroll/periods";
import {
  GET as readPolicy,
  PUT as writePolicy
} from "../../src/pages/api/v1/hr-payroll/sod-policy";
import { POST as setupInitialize } from "../../src/pages/api/v1/setup/initialize";

const OWNER_PASSWORD = randomBytes(12).toString("hex") + "-Aa1!";
const BASE = "/api/v1/hr-payroll";
/** Must never be found outside the one route that returns it. */
const AMOUNT = "98765.4321";
const PERSON = "Canary Quillfeather";
const FUTURE = "2099-01-01";

const ALL = (hrPayrollModule.permissions ?? []).map(
  (permission) => `hr_payroll.${permission.activityCode}.${permission.action}`
);

const ADDENDUM_ENV: Record<string, string> = {
  HR_PAYROLL_DPIA_ADDENDUM_REF: "invented-test-deployment",
  HR_PAYROLL_DPIA_ADDENDUM_APPROVED_ON: "2026-01-02",
  HR_PAYROLL_DPIA_ADDENDUM_SHA256: "a".repeat(64),
  // Issue #1449 adds the adopted DPIA version to the record.
  HR_PAYROLL_DPIA_ADOPTED_VERSION: String(
    (addendumGate as Record<string, unknown>).PAYROLL_DPIA_VERSION ?? "1.0"
  )
};

type Envelope = {
  success: boolean;
  data?: Record<string, unknown>;
  error?: { code: string; message: string };
};
type Person = { token: string; userId: string; profileId: string };
type Answer = { status: number; body: Envelope };

let tenantId = "";
let counter = 0;
let handlerReady = false;
let priorEnv: Record<string, string | undefined> = {};

const admin = () => getHandlerAdminSql();
const nextKey = () => `payroll-key-${(counter += 1)}-${crypto.randomUUID()}`;

function setAddendum(approved: boolean): void {
  for (const [name, value] of Object.entries(ADDENDUM_ENV)) {
    if (approved) process.env[name] = value;
    else delete process.env[name];
  }
}

async function bootstrap(): Promise<void> {
  const loginIdentifier = "payroll-owner@example.com";
  const setup = await invoke<{ data: { tenantId: string } }>(setupInitialize, {
    method: "POST",
    path: "/api/v1/setup/initialize",
    headers: { "content-type": "application/json" },
    body: {
      tenantName: "Invented Payroll Co",
      tenantCode: "invented-payroll",
      officeCode: "hq",
      officeName: "HQ",
      ownerLoginIdentifier: loginIdentifier,
      ownerPassword: OWNER_PASSWORD,
      ownerDisplayName: "Owner"
    }
  });
  expect(setup.status).toBe(200);
  tenantId = setup.body.data.tenantId;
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

async function seedPerson(
  permissions: readonly string[],
  options: {
    enrolled?: boolean;
    steppedUp?: boolean;
    profileId?: string;
    delegated?: boolean;
  } = {}
): Promise<Person> {
  const { enrolled = true, steppedUp = true, delegated = false } = options;
  const sql = admin();
  const tag = `person-${(counter += 1)}`;
  const one = async (rows: Promise<unknown>) =>
    ((await rows) as { id: string }[])[0]!.id;
  const profileId =
    options.profileId ??
    (await one(sql`
      INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
      VALUES (${tenantId}, 'person', ${`User ${tag}`}) RETURNING id`));
  const identityId = await one(sql`
    INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${tenantId}, ${profileId}, ${`${tag}@example.com`}, 'x') RETURNING id`);
  const userId = await one(sql`
    INSERT INTO awcms_tenant_users (tenant_id, identity_id, principal_kind)
    VALUES (${tenantId}, ${identityId}, ${delegated ? "delegated" : "user"})
    RETURNING id`);
  const token = generateSessionToken();
  const principalId = await linkIdentityToPrincipal(
    sql,
    identityId,
    `${tag}@example.com`
  );

  if (enrolled) {
    await sql`
      INSERT INTO awcms_principal_mfa_factors
        (principal_id, factor_type, secret_ciphertext, status, last_used_step,
         activated_at)
      VALUES (${principalId}, 'totp', 'ciphertext-not-read', 'active', -1, now())`;
  }

  await sql`
    INSERT INTO awcms_sessions
      (tenant_id, identity_id, token_hash, expires_at, assurance_level,
       last_authenticated_at, stepped_up_at, stepped_up_method)
    VALUES (${tenantId}, ${identityId}, ${hashSessionToken(token)},
            now() + interval '8 hours', ${steppedUp ? "aal2" : "aal1"}, now(),
            ${steppedUp ? new Date() : null}, ${steppedUp ? "totp" : null})`;

  if (permissions.length > 0) {
    const roleId = await one(sql`
      INSERT INTO awcms_roles (tenant_id, role_code, role_name)
      VALUES (${tenantId}, ${`role-${tag}`}, ${`Role ${tag}`}) RETURNING id`);

    for (const key of permissions) {
      const [moduleKey, activityCode, action] = key.split(".");
      const seeded = (await sql`
        INSERT INTO awcms_role_permissions (tenant_id, role_id, permission_id)
        SELECT ${tenantId}, ${roleId}, id FROM awcms_permissions
        WHERE module_key = ${moduleKey!} AND activity_code = ${activityCode!}
          AND action = ${action!}
        RETURNING role_id`) as unknown[];

      if (seeded.length !== 1) {
        throw new Error(`fixture: permission ${key} is not in the catalogue`);
      }
    }

    await withTenantOrThrow(getHandlerDatabaseClient(), tenantId, (tx) =>
      grantRolePolicy(tx, tenantId, {
        tenantUserId: userId,
        roleId,
        grantedByTenantUserId: null,
        reason: "invented fixture"
      })
    );
  }

  return { token, userId, profileId };
}

/**
 * The grant behind a support session. Without it the general guard refuses the
 * session first, and a test of a payroll rule would pass without that rule.
 */
async function seedLiveSupportGrant(supportUserId: string): Promise<void> {
  const sql = admin();
  const approver = await seedPerson([]);
  const tag = `partner-${(counter += 1)}`;
  const partner = (await sql`
    INSERT INTO awcms_tenants (tenant_code, tenant_name)
    VALUES (${tag}, 'Invented Partner') RETURNING id`) as { id: string }[];
  const role = (await sql`
    INSERT INTO awcms_roles (tenant_id, role_code, role_name)
    VALUES (${tenantId}, ${tag}, 'Support') RETURNING id`) as { id: string }[];

  await sql`
    INSERT INTO awcms_partners
      (tenant_id, partner_tenant_id, partner_code, display_name)
    VALUES (${tenantId}, ${partner[0]!.id}, ${tag}, 'Invented Partner')`;
  await sql`
    INSERT INTO awcms_partner_managed_tenants
      (tenant_id, partner_tenant_id, engaged_by_tenant_user_id)
    VALUES (${tenantId}, ${partner[0]!.id}, ${approver.userId})`;
  await sql`
    INSERT INTO awcms_delegated_access_grants
      (tenant_id, partner_tenant_id, role_id, approved_by_tenant_user_id,
       purpose, granted_tenant_user_id, redeemed_at, expires_at)
    VALUES (${tenantId}, ${partner[0]!.id}, ${role[0]!.id}, ${approver.userId},
            'support', ${supportUserId}, now(), now() + interval '7 days')`;
}

async function seedEmployment(
  values: { profileId?: string; terminatedOn?: string } = {}
): Promise<string> {
  const sql = admin();
  const profileId =
    values.profileId ??
    (
      (await sql`
        INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
        VALUES (${tenantId}, 'person', ${PERSON}) RETURNING id`) as {
        id: string;
      }[]
    )[0]!.id;
  const rows = (await sql`
    INSERT INTO awcms_hr_employments
      (tenant_id, profile_id, employee_no, hired_on, terminated_on)
    VALUES (${tenantId}, ${profileId}, ${`E-${(counter += 1)}`}, '2025-01-01',
            ${values.terminatedOn ?? null}::date)
    RETURNING id`) as { id: string }[];

  return rows[0]!.id;
}

type CallOptions = {
  body?: unknown;
  key?: string | null;
  query?: string;
  id?: string;
};

function call(
  handler: Parameters<typeof invoke>[0],
  method: "GET" | "POST" | "PUT",
  path: string,
  token: string | null,
  options: CallOptions = {}
): Promise<Answer> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "x-awcms-tenant-id": tenantId
  };
  const key =
    options.key === undefined && method !== "GET" ? nextKey() : options.key;

  if (token) headers.authorization = `Bearer ${token}`;
  if (key) headers["idempotency-key"] = key;

  return invoke<Envelope>(handler, {
    method,
    path: `${BASE}/${path}${options.query ? `?${options.query}` : ""}`,
    headers,
    body: options.body,
    params: options.id ? { id: options.id } : undefined,
    locals: { correlationId: "corr-957" }
  });
}

const propose = (
  token: string | null,
  employmentId: string,
  extra: Record<string, unknown> = {},
  key?: string | null
) =>
  call(proposeVersion, "POST", "compensation", token, {
    key,
    body: {
      employmentId,
      effectiveFrom: FUTURE,
      payBasis: "monthly",
      baseAmount: AMOUNT,
      currencyCode: "XTS",
      ...extra
    }
  });
const approve = (token: string | null, id: string, key?: string | null) =>
  call(approveVersion, "POST", `compensation/${id}/approve`, token, {
    id,
    key
  });
const reject = (token: string | null, id: string, key?: string | null) =>
  call(rejectVersion, "POST", `compensation/${id}/reject`, token, { id, key });
const readOne = (token: string | null, id: string) =>
  call(readVersion, "GET", `compensation/${id}`, token, { id });
const list = (token: string | null, query?: string) =>
  call(listVersions, "GET", "compensation", token, { query });
const addPeriod = (
  token: string | null,
  month: string,
  extra: Record<string, unknown> = {},
  key?: string | null
) =>
  call(createPeriod, "POST", "periods", token, {
    key,
    body: {
      periodKey: month,
      startsOn: `${month}-01`,
      endsOn: `${month}-28`,
      payDate: `${month}-28`,
      ...extra
    }
  });
const periods = (token: string | null, from?: { cursor: string }) =>
  call(listPeriods, "GET", "periods", token, {
    query: from && `cursor=${from.cursor}`
  });
const policy = (token: string | null) =>
  call(readPolicy, "GET", "sod-policy", token);
const setPolicy = (
  token: string | null,
  mode: string,
  key?: string | null,
  reasonCode = "small_team"
) =>
  call(writePolicy, "PUT", "sod-policy", token, {
    key,
    body: { mode, reasonCode }
  });

/** Every handler of the module: what it needs and one valid call of it. */
const SURFACE: {
  route: string;
  permission: string;
  success: number;
  run: (token: string | null, proposal: string) => Promise<Answer>;
}[] = [
  {
    route: "compensation/index GET",
    permission: "hr_payroll.compensation.read",
    success: 200,
    run: (token) => list(token)
  },
  {
    route: "compensation/index POST",
    permission: "hr_payroll.compensation.create",
    success: 201,
    run: async (token) => propose(token, await seedEmployment())
  },
  {
    route: "compensation/[id] GET",
    permission: "hr_payroll.compensation.read",
    success: 200,
    run: (token, proposal) => readOne(token, proposal)
  },
  {
    route: "compensation/[id]/approve POST",
    permission: "hr_payroll.compensation.approve",
    success: 200,
    run: (token, proposal) => approve(token, proposal)
  },
  {
    route: "compensation/[id]/reject POST",
    permission: "hr_payroll.compensation.approve",
    success: 200,
    run: (token, proposal) => reject(token, proposal)
  },
  {
    route: "periods GET",
    permission: "hr_payroll.periods.read",
    success: 200,
    run: (token) => periods(token)
  },
  {
    route: "periods POST",
    permission: "hr_payroll.periods.create",
    success: 201,
    run: (token) => addPeriod(token, "2098-02")
  },
  {
    route: "sod-policy GET",
    permission: "hr_payroll.sod_policy.read",
    success: 200,
    run: (token) => policy(token)
  },
  {
    route: "sod-policy PUT",
    permission: "hr_payroll.sod_policy.configure",
    success: 200,
    run: (token) => setPolicy(token, "relaxed")
  }
];

async function rowCounts(): Promise<unknown> {
  return (
    (await admin()`
      SELECT (SELECT count(*)::int FROM awcms_hr_compensation) AS versions,
             (SELECT count(*)::int FROM awcms_hr_compensation
              WHERE status <> 'proposed') AS decided,
             (SELECT count(*)::int FROM awcms_hr_payroll_periods) AS periods,
             (SELECT count(*)::int FROM awcms_hr_payroll_settings) AS settings
    `) as unknown[]
  )[0];
}

async function audits(
  action: string
): Promise<
  { severity: string; attributes: Record<string, unknown>; text: string }[]
> {
  return (await admin()`
    SELECT severity, attributes, row_to_json(e)::text AS text
    FROM awcms_audit_events e
    WHERE tenant_id = ${tenantId} AND action = ${action}
    ORDER BY created_at
  `) as {
    severity: string;
    attributes: Record<string, unknown>;
    text: string;
  }[];
}

async function lockPeriod(id: string, actor: string): Promise<void> {
  await admin().begin(async (tx) => {
    await tx`SELECT set_config('awcms.hr_payroll.actor_user_id', ${actor}, true)`;
    await tx`UPDATE awcms_hr_payroll_periods SET status = 'locked' WHERE id = ${id}`;
  });
}

const suite = integrationEnabled ? describe : describe.skip;

suite("hr_payroll HTTP surface (Issue #957)", () => {
  beforeAll(async () => {
    handlerReady = await ensureHandlerDatabaseReady();
    priorEnv = Object.fromEntries(
      [...Object.keys(ADDENDUM_ENV), "AUTH_MFA_ENABLED"].map((name) => [
        name,
        process.env[name]
      ])
    );
    process.env.AUTH_MFA_ENABLED = "true";
  });

  afterAll(async () => {
    for (const [name, value] of Object.entries(priorEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }

    await teardownHandlerDatabase();
  });

  beforeEach(async () => {
    if (!handlerReady) return;
    setAddendum(true);
    await resetHandlerDatabase();
    await bootstrap();
  });

  test("the list of handlers under test is the source tree", () => {
    const root = "src/pages/api/v1/hr-payroll";
    const found = listFilesRecursive(root, {
      extensions: [".ts"],
      relativeTo: `${REPO_ROOT}/${root}`
    }).flatMap((file) =>
      [
        ...readFileSync(`${REPO_ROOT}/${root}/${file}`, "utf8").matchAll(
          /^export const ([A-Z]+)\b/gm
        )
      ].map((match) => `${file.replace(/\.ts$/, "")} ${match[1]}`)
    );

    expect(found.sort()).toEqual(SURFACE.map((entry) => entry.route).sort());
  });

  test("switched off: without an approved addendum every handler refuses a caller who holds everything", async () => {
    if (!handlerReady) return;
    const hr = await seedPerson(ALL);
    const other = await seedPerson(ALL);
    const proposal = (await propose(hr.token, await seedEmployment())).body
      .data!.id as string;
    const before = await rowCounts();
    const rows = (await admin()`
      SELECT 1 FROM awcms_tenant_modules
      WHERE tenant_id = ${tenantId} AND module_key = 'hr_payroll'
    `) as unknown[];

    // No row counts as ENABLED (sql/008): the module state refuses nothing here.
    expect(rows).toHaveLength(0);
    setAddendum(false);

    for (const entry of SURFACE) {
      const answer = await entry.run(other.token, proposal);

      expect([entry.route, answer.status, answer.body.error?.code]).toEqual([
        entry.route,
        403,
        "PAYROLL_DPIA_ADDENDUM_REQUIRED"
      ]);
      expect(answer.body.data).toBeUndefined();
    }

    expect(await rowCounts()).toEqual(before);
  });

  test("no session is 401 and no role is 403, on every handler, and nothing is written", async () => {
    if (!handlerReady) return;
    const hr = await seedPerson(ALL);
    const nobody = await seedPerson([]);
    const proposal = (await propose(hr.token, await seedEmployment())).body
      .data!.id as string;
    const before = await rowCounts();

    for (const entry of SURFACE) {
      expect((await entry.run(null, proposal)).status).toBe(401);
      expect((await entry.run(nobody.token, proposal)).status).toBe(403);
    }

    expect(await rowCounts()).toEqual(before);
  });

  for (const entry of SURFACE) {
    test(`the guard of ${entry.route} is ${entry.permission} and nothing else`, async () => {
      if (!handlerReady) return;
      const hr = await seedPerson(["hr_payroll.compensation.create"]);
      const proposal = (await propose(hr.token, await seedEmployment())).body
        .data!.id as string;
      const without = await seedPerson(
        ALL.filter((permission) => permission !== entry.permission)
      );
      const only = await seedPerson([entry.permission]);

      expect((await entry.run(without.token, proposal)).status).toBe(403);
      expect((await entry.run(only.token, proposal)).status).toBe(
        entry.success
      );
    });
  }

  test("deciding on pay and changing the mode need an enrolled factor", async () => {
    if (!handlerReady) return;
    const hr = await seedPerson(ALL);
    const plain = await seedPerson(ALL, { enrolled: false, steppedUp: false });
    const proposal = (await propose(hr.token, await seedEmployment())).body
      .data!.id as string;

    for (const answer of [
      await approve(plain.token, proposal),
      await reject(plain.token, proposal),
      await setPolicy(plain.token, "strict")
    ]) {
      expect(answer.status).toBe(403);
      expect(answer.body.error?.code).toBe("MFA_ENROLMENT_REQUIRED");
    }
  });

  describe("compensation", () => {
    test("one person proposes, another approves; the amount is in one answer only", async () => {
      if (!handlerReady) return;
      const hr = await seedPerson(ALL);
      const boss = await seedPerson(ALL);
      const employmentId = await seedEmployment();
      const proposed = await propose(hr.token, employmentId);

      expect(proposed.status).toBe(201);
      expect(Object.keys(proposed.body.data!).sort()).toEqual([
        "approvedAt",
        "currencyCode",
        "effectiveFrom",
        "id",
        "masked",
        "payBasis",
        "proposedAt",
        "rejectedAt",
        "status"
      ]);
      expect(proposed.body.data!.status).toBe("proposed");

      const id = proposed.body.data!.id as string;
      const approved = await approve(boss.token, id);

      expect(approved.status).toBe(200);
      expect(approved.body.data!.status).toBe("approved");
      expect(JSON.stringify([proposed.body, approved.body])).not.toContain(
        employmentId
      );

      const listed = await list(hr.token);
      const row = (
        listed.body.data!.compensation as Record<string, unknown>[]
      )[0]!;

      expect(row.id).toBe(id);
      expect(row.employmentId).toBe(employmentId);
      expect(Object.keys(row)).not.toContain("baseAmount");
      expect(JSON.stringify([listed.body, approved.body])).not.toContain(
        AMOUNT
      );

      const read = await readOne(hr.token, id);

      expect(read.body.data!.baseAmount).toBe(AMOUNT);
      expect(read.body.data!.approvedBy).toBe(boss.userId);
      expect(read.body.data!.proposedBy).toBe(hr.userId);
    });

    test("nobody proposes or decides their own pay, also with a second login", async () => {
      if (!handlerReady) return;
      const hr = await seedPerson(ALL);
      const payee = await seedPerson(ALL);
      const secondLogin = await seedPerson(ALL, {
        profileId: payee.profileId
      });
      const employmentId = await seedEmployment({ profileId: payee.profileId });
      const id = (await propose(hr.token, employmentId)).body.data!
        .id as string;

      for (const answer of [
        await propose(payee.token, employmentId, {
          effectiveFrom: "2099-02-01"
        }),
        await approve(payee.token, id),
        await reject(payee.token, id),
        await approve(secondLogin.token, id)
      ]) {
        expect(answer.status).toBe(403);
        expect(answer.body.error?.code).toBe("OWN_COMPENSATION_FORBIDDEN");
      }
    });

    test("the proposer cannot approve but may withdraw", async () => {
      if (!handlerReady) return;
      const hr = await seedPerson(ALL);
      const id = (await propose(hr.token, await seedEmployment())).body.data!
        .id as string;
      const own = await approve(hr.token, id);

      expect(own.status).toBe(403);
      expect(own.body.error?.code).toBe("APPROVE_OWN_PROPOSAL_FORBIDDEN");
      expect((await reject(hr.token, id)).body.data!.status).toBe("rejected");
    });

    test("each refusal has its own code", async () => {
      if (!handlerReady) return;
      const hr = await seedPerson(ALL);
      const boss = await seedPerson(ALL);
      const employmentId = await seedEmployment();
      const id = (await propose(hr.token, employmentId)).body.data!
        .id as string;
      const period = (await addPeriod(hr.token, "2098-02")).body.data!
        .id as string;
      const expectRefusal = async (
        answer: Promise<Answer>,
        status: number,
        code: string
      ) => {
        const { status: actual, body } = await answer;

        expect([actual, body.error?.code]).toEqual([status, code]);
      };

      await expectRefusal(
        propose(hr.token, crypto.randomUUID()),
        404,
        "EMPLOYMENT_NOT_FOUND"
      );
      await expectRefusal(
        propose(hr.token, employmentId),
        409,
        "PROPOSAL_ALREADY_OPEN"
      );
      await expectRefusal(
        propose(hr.token, employmentId, { effectiveFrom: "2025-02-01" }),
        400,
        "REASON_CODE_REQUIRED"
      );
      await expectRefusal(
        propose(hr.token, employmentId, { effectiveFrom: "2024-12-31" }),
        409,
        "EMPLOYMENT_NOT_ELIGIBLE"
      );
      await expectRefusal(
        propose(hr.token, employmentId, { baseAmount: 5 }),
        400,
        "VALIDATION_ERROR"
      );
      await lockPeriod(period, boss.userId);
      await expectRefusal(
        propose(hr.token, employmentId, { effectiveFrom: "2098-02-10" }),
        409,
        "PERIOD_LOCKED"
      );
      await expectRefusal(
        approve(boss.token, crypto.randomUUID()),
        404,
        "RESOURCE_NOT_FOUND"
      );
      expect((await approve(boss.token, id)).status).toBe(200);
      await expectRefusal(
        reject(boss.token, id),
        409,
        "COMPENSATION_INVALID_STATE"
      );
      await expectRefusal(
        readOne(hr.token, crypto.randomUUID()),
        404,
        "RESOURCE_NOT_FOUND"
      );
    });

    test("a version waiting for approval is refused once its period is locked", async () => {
      if (!handlerReady) return;
      const hr = await seedPerson(ALL);
      const boss = await seedPerson(ALL);
      const id = (
        await propose(hr.token, await seedEmployment(), {
          effectiveFrom: "2098-02-10"
        })
      ).body.data!.id as string;
      const period = (await addPeriod(hr.token, "2098-02")).body.data!
        .id as string;

      await lockPeriod(period, boss.userId);
      const answer = await approve(boss.token, id);

      expect([answer.status, answer.body.error?.code]).toEqual([
        409,
        "PERIOD_LOCKED"
      ]);
      expect((await reject(boss.token, id)).status).toBe(200);
    });

    test("filters and pages the list", async () => {
      if (!handlerReady) return;
      const hr = await seedPerson(ALL);
      const boss = await seedPerson(ALL);
      const one = await seedEmployment();
      const two = await seedEmployment();
      const first = (await propose(hr.token, one)).body.data!.id as string;
      const second = (await propose(hr.token, two)).body.data!.id as string;

      await approve(boss.token, first);
      const ids = async (query: string) =>
        (
          (await list(hr.token, query)).body.data!.compensation as {
            id: string;
          }[]
        ).map((row) => row.id);

      expect(await ids("")).toEqual([second, first]);
      expect(await ids(`employmentId=${one}`)).toEqual([first]);
      expect(await ids("status=proposed")).toEqual([second]);

      for (const query of [
        "employmentId=nope",
        "status=paid",
        "cursor=not-a-cursor"
      ]) {
        expect((await list(hr.token, query)).status).toBe(400);
      }

      await admin().begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`
          INSERT INTO awcms_hr_compensation
            (tenant_id, employment_id, effective_from, pay_basis, base_amount,
             currency_code, status, proposed_at, proposed_by, rejected_at,
             rejected_by)
          SELECT ${tenantId}, ${one}, DATE '2099-03-01' + n, 'monthly', 1,
                 'XTS', 'rejected', now() - n * interval '1 minute',
                 ${hr.userId}, now(), ${boss.userId}
          FROM generate_series(1, 60) AS n`;
      });
      const page = (await list(hr.token)).body.data!;
      const next = (
        await list(
          hr.token,
          `cursor=${encodeURIComponent(page.nextCursor as string)}`
        )
      ).body.data!;
      const seen = [page, next].flatMap((part) =>
        (part.compensation as { id: string }[]).map((row) => row.id)
      );

      expect((page.compensation as unknown[]).length).toBe(50);
      expect(next.nextCursor).toBeNull();
      expect(seen.length).toBe(62);
      expect(new Set(seen).size).toBe(62);
    });
  });

  describe("idempotency", () => {
    test("a replay changes nothing and stays masked, whatever the stored row holds", async () => {
      if (!handlerReady) return;
      const hr = await seedPerson(ALL);
      const boss = await seedPerson(ALL);
      const employmentId = await seedEmployment();
      const key = nextKey();
      const first = await propose(hr.token, employmentId, {}, key);
      const id = first.body.data!.id as string;

      await admin()`
        UPDATE awcms_idempotency_keys
        SET response_body = jsonb_set(response_body::jsonb, '{data,baseAmount}',
                                      to_jsonb(${AMOUNT}::text))
        WHERE tenant_id = ${tenantId} AND idempotency_key = ${key}`;
      const replay = await propose(hr.token, employmentId, {}, key);

      expect(replay.status).toBe(201);
      expect(replay.body.data).toEqual(first.body.data!);

      const decisionKey = nextKey();
      const decided = await approve(boss.token, id, decisionKey);

      expect((await approve(boss.token, id, decisionKey)).body).toEqual(
        decided.body
      );
      expect(await audits("hr_payroll.compensation.approved")).toHaveLength(1);
      expect(await rowCounts()).toMatchObject({ versions: 1, decided: 1 });
    });

    test("a missing key is 400, a key reused for another request is 409, a refusal is not stored", async () => {
      if (!handlerReady) return;
      const hr = await seedPerson(ALL);
      const employmentId = await seedEmployment();
      const key = nextKey();

      for (const answer of [
        await propose(hr.token, employmentId, {}, null),
        await approve(hr.token, crypto.randomUUID(), null),
        await reject(hr.token, crypto.randomUUID(), null),
        await addPeriod(hr.token, "2098-02", {}, null),
        await setPolicy(hr.token, "relaxed", null)
      ]) {
        expect([answer.status, answer.body.error?.code]).toEqual([
          400,
          "IDEMPOTENCY_REQUIRED"
        ]);
      }

      expect(
        (await propose(hr.token, crypto.randomUUID(), {}, key)).status
      ).toBe(404);
      expect((await propose(hr.token, employmentId, {}, key)).status).toBe(201);
      expect(
        (await propose(hr.token, employmentId, { baseAmount: "1" }, key)).body
          .error?.code
      ).toBe("IDEMPOTENCY_CONFLICT");
    });
  });

  describe("what is recorded", () => {
    test("no amount and no name in an audit row, a stored body or a log line", async () => {
      if (!handlerReady) return;
      const lines: string[] = [];
      const methods = ["log", "info", "warn", "error", "debug"] as const;
      const originals = methods.map((name) => console[name]);

      for (const name of methods) {
        console[name] = (...parts: unknown[]) => {
          lines.push(parts.map((part) => Bun.inspect(part)).join(" "));
        };
      }

      try {
        const hr = await seedPerson(ALL);
        const boss = await seedPerson(ALL);
        const employmentId = await seedEmployment();
        const id = (
          await propose(hr.token, employmentId, { reasonCode: "annual_review" })
        ).body.data!.id as string;

        await approve(boss.token, id);
        await readOne(hr.token, id);
        await list(hr.token);
        await propose(hr.token, employmentId, { effectiveFrom: "2024-01-01" });
      } finally {
        methods.forEach((name, index) => {
          console[name] = originals[index]!;
        });
      }

      const stored = (await admin()`
        SELECT (SELECT string_agg(row_to_json(e)::text, ' ')
                FROM awcms_audit_events e) AS audits,
               (SELECT string_agg(row_to_json(k)::text, ' ')
                FROM awcms_idempotency_keys k) AS keys
      `) as { audits: string; keys: string }[];

      for (const text of [
        stored[0]!.audits,
        stored[0]!.keys,
        lines.join("\n")
      ]) {
        expect(text).not.toContain("98765");
        expect(text).not.toContain("Quillfeather");
        expect(text).not.toContain("annual_review");
      }

      const [proposed] = await audits("hr_payroll.compensation.proposed");
      const [approved] = await audits("hr_payroll.compensation.approved");

      for (const event of [proposed!, approved!]) {
        expect(event.severity).toBe("warning");
        expect(Object.keys(event.attributes).sort()).toEqual([
          "effectiveFrom",
          "employmentId"
        ]);
      }
    });

    test("a list and a single read are each recorded; a write records none", async () => {
      if (!handlerReady) return;
      const hr = await seedPerson(ALL);
      const lister = await seedPerson(["hr_payroll.compensation.read"]);
      const reader = await seedPerson(["hr_payroll.compensation.read"]);
      const id = (await propose(hr.token, await seedEmployment())).body.data!
        .id as string;

      expect(await audits("sensitive_read.compensation")).toHaveLength(0);
      await list(lister.token);
      await readOne(reader.token, id);
      const reads = await audits("sensitive_read.compensation");

      expect(reads).toHaveLength(2);
      expect(reads[0]!.text).toContain(lister.userId);
      expect(reads[1]!.text).toContain(reader.userId);

      for (const read of reads) expect(read.text).toContain(id);
    });

    test("when the read cannot be recorded, nothing is returned", async () => {
      if (!handlerReady) return;
      const hr = await seedPerson(ALL);
      const reader = await seedPerson(["hr_payroll.compensation.read"]);
      const id = (await propose(hr.token, await seedEmployment())).body.data!
        .id as string;

      await admin()`
        ALTER TABLE awcms_audit_events ADD CONSTRAINT hr_payroll_test_probe
        CHECK (action <> 'sensitive_read.compensation') NOT VALID`;

      try {
        for (const run of [
          () => readOne(reader.token, id),
          () => list(reader.token)
        ]) {
          const answer = await run().catch(() => null);

          if (answer) {
            expect(answer.status).toBeGreaterThanOrEqual(500);
            expect(answer.body.data).toBeUndefined();
          }
        }
      } finally {
        await admin()`
          ALTER TABLE awcms_audit_events DROP CONSTRAINT hr_payroll_test_probe`;
      }

      expect((await readOne(reader.token, id)).status).toBe(200);
    });
  });

  describe("periods", () => {
    test("creates and lists the calendar; a used month or an overlap is refused", async () => {
      if (!handlerReady) return;
      const hr = await seedPerson(ALL);

      expect((await addPeriod(hr.token, "2098-02")).status).toBe(201);
      expect((await addPeriod(hr.token, "2098-03")).status).toBe(201);

      for (const answer of [
        await addPeriod(hr.token, "2098-02"),
        await addPeriod(hr.token, "2098-04", { startsOn: "2098-03-20" })
      ]) {
        expect([answer.status, answer.body.error?.code]).toEqual([
          409,
          "PERIOD_CONFLICT"
        ]);
      }

      const page = (await periods(hr.token)).body.data!;

      expect(
        (page.periods as { periodKey: string }[]).map((row) => row.periodKey)
      ).toEqual(["2098-03", "2098-02"]);
      expect(page.nextCursor).toBeNull();
      expect(
        (
          (await periods(hr.token, { cursor: "2098-03-01" })).body.data!
            .periods as {
            periodKey: string;
          }[]
        ).map((row) => row.periodKey)
      ).toEqual(["2098-02"]);
      expect((await periods(hr.token, { cursor: "2098-13-01" })).status).toBe(
        400
      );

      const [event] = await audits("hr_payroll.period.created");

      expect(event!.severity).toBe("info");
      expect(event!.attributes).toEqual({ periodKey: "2098-02" });
    });
  });

  describe("segregation mode", () => {
    test("strict without a row; a change is critical and names both modes; the same mode writes nothing", async () => {
      if (!handlerReady) return;
      const hr = await seedPerson(ALL);

      expect((await policy(hr.token)).body.data).toEqual({
        mode: "strict",
        reasonCode: null,
        updatedAt: null
      });
      expect((await setPolicy(hr.token, "strict")).body.data!.changed).toBe(
        false
      );
      expect(await rowCounts()).toMatchObject({ settings: 0 });
      expect((await setPolicy(hr.token, "relaxed")).body.data).toMatchObject({
        changed: true,
        mode: "relaxed"
      });
      expect((await policy(hr.token)).body.data!.mode).toBe("relaxed");

      const events = await audits("hr_payroll.sod_policy.configured");

      expect(events).toHaveLength(1);
      expect(events[0]!.severity).toBe("critical");
      expect(events[0]!.attributes).toEqual({
        modeBefore: "strict",
        modeAfter: "relaxed",
        reasonCode: "small_team"
      });
    });

    test("relaxing needs a fresh step-up; tightening does not", async () => {
      if (!handlerReady) return;
      const fresh = await seedPerson(ALL);
      const stale = await seedPerson(ALL, { steppedUp: false });
      const refused = await setPolicy(stale.token, "relaxed");

      expect([refused.status, refused.body.error?.code]).toEqual([
        403,
        "STEP_UP_REQUIRED"
      ]);
      expect(await rowCounts()).toMatchObject({ settings: 0 });
      expect((await setPolicy(fresh.token, "relaxed")).status).toBe(200);
      expect((await setPolicy(stale.token, "strict")).status).toBe(200);
      expect((await policy(fresh.token)).body.data!.mode).toBe("strict");
    });

    test("a support session with a live grant may read it, not change it", async () => {
      if (!handlerReady) return;
      const support = await seedPerson(ALL, { delegated: true });
      await seedLiveSupportGrant(support.userId);

      expect((await policy(support.token)).status).toBe(200);
      const answer = await setPolicy(support.token, "relaxed");

      expect(answer.status).toBe(403);
      expect(answer.body.error?.code).toBe("SUPPORT_SESSION_FORBIDDEN");
      expect(await rowCounts()).toMatchObject({ settings: 0 });
    });
  });
});
