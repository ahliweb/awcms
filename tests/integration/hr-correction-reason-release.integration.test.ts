/**
 * A correction reason reaches the person's data export only after a reviewer
 * declared it releasable (Issue #2407, ADR-0142 amendment, sql/1270), through
 * the real route handlers against a real PostgreSQL.
 *
 * Gated on `DATABASE_URL` (harness section Gating). Synthetic data only.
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
import { withTemporaryFactor } from "./erasure-session";
import { seedLiveSupportGrant } from "./support-grant-fixture";
import {
  generateSessionToken,
  hashSessionToken
} from "../../src/lib/auth/session-token";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { grantRolePolicy } from "../../src/modules/identity-access/application/access-policy-writer";
import { POST as setupInitialize } from "../../src/pages/api/v1/setup/initialize";
import { POST as authLogin } from "../../src/pages/api/v1/auth/login";
import { POST as createEmployment } from "../../src/pages/api/v1/hr-workforce/employments/index";
import { PUT as assignAccount } from "../../src/pages/api/v1/hr-workforce/employments/[id]/account";
import { POST as createCorrection } from "../../src/pages/api/v1/hr-workforce/attendance-corrections/index";
import { GET as getCorrection } from "../../src/pages/api/v1/hr-workforce/attendance-corrections/[id]";
import { POST as releaseReason } from "../../src/pages/api/v1/hr-workforce/attendance-corrections/[id]/release-reason";
import { POST as withholdReason } from "../../src/pages/api/v1/hr-workforce/attendance-corrections/[id]/withhold-reason";
import { POST as exportSubject } from "../../src/pages/api/v1/data-lifecycle/subject-requests/export";

// Built at runtime: GitGuardian scans every committed literal.
const OWNER_PASSWORD = randomBytes(12).toString("hex") + "-Aa1!";
// Sentinels that must never appear in a log, an audit row or a stored answer.
const REASON = "SENTINEL-reason-first my child was ill";
const OTHER_REASON = "SENTINEL-reason-second a relative was in hospital";
const COLLEAGUE_REASON = "SENTINEL-reason-colleague";

const READ = "hr_workforce.corrections.read";
const RELEASE = "hr_workforce.corrections.release";
const EXPORT = "data_lifecycle.subject_request.export";

type Env = { tenantId: string; token: string; ownerTenantUserId: string };

type Envelope<T = unknown> = {
  success: boolean;
  data?: T;
  error?: { code: string; message: string };
};

type ExportTable = {
  tableName: string;
  redactedColumns: string[];
  withheldValues?: { column: string; rows: number }[];
  rows: Record<string, unknown>[];
};

let env: Env;
let keyCounter = 0;
let userCounter = 0;
let numberCounter = 0;

function nextKey(): string {
  keyCounter += 1;

  return `idem-${keyCounter}-${crypto.randomUUID()}`;
}

const admin = () => getHandlerAdminSql();

async function bootstrap(): Promise<Env> {
  const loginIdentifier = "reason-owner@example.com";
  const setup = await invoke<{ data: { tenantId: string } }>(setupInitialize, {
    method: "POST",
    path: "/api/v1/setup/initialize",
    headers: { "content-type": "application/json" },
    body: {
      tenantName: "Reason Co",
      tenantCode: "reason-co",
      officeCode: "hq",
      officeName: "HQ",
      ownerLoginIdentifier: loginIdentifier,
      ownerPassword: OWNER_PASSWORD,
      ownerDisplayName: "Owner"
    }
  });
  expect(setup.status).toBe(200);

  const tenantId = setup.body.data.tenantId;
  const login = await invoke<{ data: { token: string } }>(authLogin, {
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

  const owner = (await admin()`
    SELECT id FROM awcms_tenant_users WHERE tenant_id = ${tenantId} LIMIT 1
  `) as { id: string }[];

  return {
    tenantId,
    token: login.body.data.token,
    ownerTenantUserId: owner[0]!.id
  };
}

async function seedProfile(tenantId: string, tag: string): Promise<string> {
  const rows = (await admin()`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${tenantId}, 'person', ${`Person ${tag}`})
    RETURNING id
  `) as { id: string }[];

  return rows[0]!.id;
}

async function seedUser(
  tenantId: string,
  label: string,
  permissionKeys: readonly string[],
  existingProfileId?: string
): Promise<{
  token: string;
  tenantUserId: string;
  profileId: string;
  identityId: string;
}> {
  userCounter += 1;
  const sql = admin();
  const tag = `${label}-${userCounter}`;
  const profile = existingProfileId
    ? [{ id: existingProfileId }]
    : ((await sql`
        INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
        VALUES (${tenantId}, 'person', ${`User ${tag}`})
        RETURNING id
      `) as { id: string }[]);
  const identity = (await sql`
    INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${tenantId}, ${profile[0]!.id}, ${`${tag}@example.com`}, 'x')
    RETURNING id
  `) as { id: string }[];
  const tenantUser = (await sql`
    INSERT INTO awcms_tenant_users (tenant_id, identity_id)
    VALUES (${tenantId}, ${identity[0]!.id})
    RETURNING id
  `) as { id: string }[];
  const token = generateSessionToken();

  await sql`
    INSERT INTO awcms_sessions (tenant_id, identity_id, token_hash, expires_at)
    VALUES (${tenantId}, ${identity[0]!.id}, ${hashSessionToken(token)},
            now() + interval '8 hours')
  `;

  if (permissionKeys.length > 0) {
    const role = (await sql`
      INSERT INTO awcms_roles (tenant_id, role_code, role_name)
      VALUES (${tenantId}, ${`role-${tag}`}, ${`Role ${tag}`})
      RETURNING id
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
        reason: "partial-permission fixture"
      })
    );
  }

  return {
    token,
    tenantUserId: tenantUser[0]!.id,
    profileId: profile[0]!.id,
    identityId: identity[0]!.id
  };
}

function call<T = unknown>(
  handler: Parameters<typeof invoke>[0],
  options: {
    method?: string;
    path: string;
    body?: unknown;
    params?: Record<string, string>;
    token?: string | null;
    idempotencyKey?: string | null;
    query?: string;
    tenantId?: string;
  }
) {
  const token = options.token === undefined ? env.token : options.token;
  const mutating = (options.method ?? "GET") !== "GET";
  const key =
    options.idempotencyKey === undefined && mutating
      ? nextKey()
      : options.idempotencyKey;
  const requestHeaders: Record<string, string> = {
    "content-type": "application/json",
    "x-awcms-tenant-id": options.tenantId ?? env.tenantId
  };

  if (token) requestHeaders.authorization = `Bearer ${token}`;
  if (key) requestHeaders["idempotency-key"] = key;

  return invoke<Envelope<T>>(handler, {
    method: options.method,
    path: options.query ? `${options.path}?${options.query}` : options.path,
    headers: requestHeaders,
    body: options.body,
    params: options.params,
    locals: { correlationId: "corr-2407" }
  });
}

/** An employment (no login yet). */
async function hire(
  tag: string,
  managerId?: string,
  existingProfileId?: string
): Promise<string> {
  const profileId = existingProfileId ?? (await seedProfile(env.tenantId, tag));
  numberCounter += 1;
  const response = await call<{ id: string }>(createEmployment, {
    method: "POST",
    path: "/api/v1/hr-workforce/employments",
    body: {
      profileId,
      employeeNo: `R-${numberCounter}`,
      hiredOn: "2026-01-05",
      employmentType: "permanent",
      status: "active",
      jobTitle: "Barista",
      ...(managerId ? { managerEmploymentId: managerId } : {})
    }
  });
  expect(response.status).toBe(201);

  return response.body.data!.id;
}

async function link(employmentId: string, tenantUserId: string) {
  // The action requires an enrolled factor (ADR-0141 section 9).
  const response = await withTemporaryFactor(env.token, () =>
    call(assignAccount, {
      method: "PUT",
      path: `/api/v1/hr-workforce/employments/${employmentId}/account`,
      params: { id: employmentId },
      body: { tenantUserId }
    })
  );
  expect(response.status).toBe(200);
}

/** A login linked to a fresh employment: an employee. */
async function employee(
  label: string,
  permissions: readonly string[],
  managerId?: string
) {
  const user = await seedUser(env.tenantId, label, permissions);
  // The employment is the PERSON of the login (#979: the link must match).
  const employmentId = await hire(label, managerId, user.profileId);

  await link(employmentId, user.tenantUserId);

  return { ...user, employmentId };
}

/** Publishes the tenant's correction workflow: one approval node, the given approvers. */
async function publishWorkflow(approvers: string[]) {
  await admin()`
    INSERT INTO awcms_workflow_definitions
      (tenant_id, workflow_key, name, version, lifecycle_status, graph, facts_schema)
    VALUES (${env.tenantId}, 'hr.attendance_correction', 'Attendance correction',
            1, 'active',
            ${{
              startNodeId: "approval",
              nodes: [
                {
                  id: "approval",
                  type: "approval",
                  name: "Approval",
                  assigneeTenantUserIds: approvers,
                  quorumRule: "any",
                  onApprove: "end_approved",
                  onReject: "end_rejected"
                },
                { id: "end_approved", type: "end", outcome: "approved" },
                { id: "end_rejected", type: "end", outcome: "rejected" }
              ]
            }}::jsonb,
            '[]'::jsonb)
  `;
}

async function requestCorrection(
  employmentId: string,
  reason: string
): Promise<string> {
  const response = await call<{ id: string }>(createCorrection, {
    method: "POST",
    path: "/api/v1/hr-workforce/attendance-corrections",
    body: {
      employmentId,
      kind: "add",
      proposedKind: "clock_out",
      // Whole seconds, a different one for each request.
      proposedOccurredAt: new Date(Date.now() - 3_600_000 - keyCounter * 60_000)
        .toISOString()
        .replace(/\.\d{3}Z$/, "Z"),
      reason
    }
  });
  expect(response.status).toBe(201);

  return response.body.data!.id;
}

function step(
  handler: Parameters<typeof invoke>[0],
  name: "release-reason" | "withhold-reason",
  id: string,
  token?: string,
  idempotencyKey?: string
) {
  return call<{ reasonReleasedAt: string | null }>(handler, {
    method: "POST",
    path: `/api/v1/hr-workforce/attendance-corrections/${id}/${name}`,
    params: { id },
    token,
    idempotencyKey
  });
}

const release = (id: string, token?: string, key?: string) =>
  step(releaseReason, "release-reason", id, token, key);
const withhold = (id: string, token?: string) =>
  step(withholdReason, "withhold-reason", id, token);

async function exportOf(
  tenantUserId: string,
  token: string,
  key: string = nextKey()
) {
  const response = await call<{ tables: ExportTable[] }>(exportSubject, {
    method: "POST",
    path: "/api/v1/data-lifecycle/subject-requests/export",
    body: { tenantUserId, reason: "subject access request #2407" },
    token,
    idempotencyKey: key
  });
  expect(response.status).toBe(200);

  return response.body.data!.tables.find(
    (table) => table.tableName === "awcms_hr_attendance_corrections"
  )!;
}

const reasonsIn = (table: ExportTable) =>
  table.rows.flatMap((row) => (row.reason ? [String(row.reason)] : [])).sort();

const suite = integrationEnabled ? describe : describe.skip;
let handlerReady = false;

suite("release of an attendance correction reason (Issue #2407)", () => {
  let subject: Awaited<ReturnType<typeof employee>>;
  let reviewer: Awaited<ReturnType<typeof seedUser>>;
  let exporter: Awaited<ReturnType<typeof seedUser>>;
  let first = "";
  let second = "";
  let colleagues = "";

  beforeAll(async () => {
    handlerReady = await ensureHandlerDatabaseReady();
  });

  afterAll(async () => {
    await teardownHandlerDatabase();
  });

  beforeEach(async () => {
    if (!handlerReady) return;
    await resetHandlerDatabase();
    env = await bootstrap();
    await publishWorkflow([env.ownerTenantUserId]);
    subject = await employee("subject", [READ]);
    const colleague = await employee("colleague", []);
    reviewer = await seedUser(env.tenantId, "reviewer", [READ, RELEASE]);
    exporter = await seedUser(env.tenantId, "exporter", [EXPORT]);
    first = await requestCorrection(subject.employmentId, REASON);
    second = await requestCorrection(subject.employmentId, OTHER_REASON);
    colleagues = await requestCorrection(
      colleague.employmentId,
      COLLEAGUE_REASON
    );
  });

  test("an unreviewed reason is not exported, and the export counts what it holds back", async () => {
    if (!handlerReady) return;
    const table = await exportOf(subject.tenantUserId, exporter.token);

    expect(table.rows).toHaveLength(2);
    expect(table.rows.some((row) => "reason" in row)).toBe(false);
    expect(table.redactedColumns).toEqual(["reason"]);
    expect(table.withheldValues).toEqual([{ column: "reason", rows: 2 }]);
    expect(JSON.stringify(table)).not.toContain("SENTINEL");
  });

  test("a released reason is exported, the other stays, and nobody else's appears", async () => {
    if (!handlerReady) return;
    expect((await release(first, reviewer.token)).status).toBe(200);
    expect((await release(colleagues, reviewer.token)).status).toBe(200);

    const table = await exportOf(subject.tenantUserId, exporter.token);
    expect(reasonsIn(table)).toEqual([REASON]);
    expect(table.withheldValues).toEqual([{ column: "reason", rows: 1 }]);
    expect(table.redactedColumns).toEqual(["reason"]);
    expect(JSON.stringify(table)).not.toContain(COLLEAGUE_REASON);

    expect((await release(second, reviewer.token)).status).toBe(200);
    const both = await exportOf(subject.tenantUserId, exporter.token);
    expect(reasonsIn(both)).toEqual([REASON, OTHER_REASON]);
    expect(both.withheldValues).toEqual([{ column: "reason", rows: 0 }]);
    expect(both.redactedColumns).toEqual([]);
  });

  test("who and when are stored, and a standing declaration is not rewritten", async () => {
    if (!handlerReady) return;
    await release(first, reviewer.token);

    const read = await call<{
      reason?: string;
      reasonReleasedAt?: string | null;
      reasonReleasedByTenantUserId?: string | null;
    }>(getCorrection, {
      path: `/api/v1/hr-workforce/attendance-corrections/${first}`,
      params: { id: first },
      token: reviewer.token
    });
    expect(read.body.data!.reasonReleasedByTenantUserId).toBe(
      reviewer.tenantUserId
    );
    expect(read.body.data!.reasonReleasedAt).toBeTruthy();

    const again = await release(first);
    expect(again.status).toBe(409);
    expect(again.body.error!.code).toBe("REASON_ALREADY_RELEASED");
    await expect(
      (async () =>
        await admin()`
          UPDATE awcms_hr_attendance_corrections
             SET reason_released_by = ${env.ownerTenantUserId}
           WHERE id = ${first}`)()
    ).rejects.toThrow("HR_REASON_ALREADY_RELEASED");
  });

  test("taking it back withholds the reason again, in a new export and in a replay", async () => {
    if (!handlerReady) return;
    await release(first, reviewer.token);
    const key = nextKey();
    expect(
      reasonsIn(await exportOf(subject.tenantUserId, exporter.token, key))
    ).toEqual([REASON]);

    expect((await withhold(first, reviewer.token)).status).toBe(200);

    const replay = await exportOf(subject.tenantUserId, exporter.token, key);
    expect(reasonsIn(replay)).toEqual([]);
    expect(replay.withheldValues).toEqual([{ column: "reason", rows: 2 }]);
    expect((await withhold(first, reviewer.token)).body.error!.code).toBe(
      "REASON_NOT_RELEASED"
    );
  });

  test("export permission, or no permission to read corrections, cannot declare", async () => {
    if (!handlerReady) return;
    const requester = await seedUser(env.tenantId, "requester", [
      "hr_workforce.corrections.create",
      EXPORT
    ]);

    for (const token of [exporter.token, requester.token]) {
      for (const answer of [
        await release(first, token),
        await withhold(first, token)
      ]) {
        expect(answer.status).toBe(403);
      }
    }
    const [row] = (await admin()`
      SELECT reason_released_at FROM awcms_hr_attendance_corrections
       WHERE id = ${first}`) as { reason_released_at: Date | null }[];
    expect(row!.reason_released_at).toBeNull();
  });

  test("reading alone, or releasing alone, is not enough", async () => {
    if (!handlerReady) return;
    const reader = await seedUser(env.tenantId, "reader", [READ]);
    const releaser = await seedUser(env.tenantId, "releaser", [RELEASE]);

    for (const token of [reader.token, releaser.token]) {
      const answer = await release(first, token);
      expect(answer.status).toBe(403);
    }

    expect((await release(first, reviewer.token)).status).toBe(200);

    for (const token of [reader.token, releaser.token]) {
      expect((await withhold(first, token)).status).toBe(403);
    }
    expect(
      reasonsIn(await exportOf(subject.tenantUserId, exporter.token))
    ).toEqual([REASON]);
  });

  test("the person the correction is about takes a release back with the read permission alone", async () => {
    if (!handlerReady) return;
    expect((await release(first, reviewer.token)).status).toBe(200);
    expect((await withhold(first, subject.token)).status).toBe(200);
    expect(
      reasonsIn(await exportOf(subject.tenantUserId, exporter.token))
    ).toEqual([]);
  });

  test("the author of a reason may release it", async () => {
    if (!handlerReady) return;
    // The owner filed the corrections in `beforeEach`, so wrote the reasons.
    expect((await release(first)).status).toBe(200);
  });

  test("the employee the correction is about cannot declare, in the route or in the database", async () => {
    if (!handlerReady) return;
    // Both permissions, so that the refusal is the rule and not a missing one.
    const both = await employee("self-reviewer", [READ, RELEASE]);
    const mine = await requestCorrection(both.employmentId, REASON);
    const own = await release(mine, both.token);
    expect(own.status).toBe(409);
    expect(own.body.error!.code).toBe("REASON_SELF_RELEASE");

    await expect(
      (async () =>
        await admin()`
          UPDATE awcms_hr_attendance_corrections
             SET reason_released_by = ${both.tenantUserId},
                 reason_released_at = now()
           WHERE id = ${mine}`)()
    ).rejects.toThrow("HR_REASON_SELF_RELEASE");
  });

  test("a support session cannot declare", async () => {
    if (!handlerReady) return;
    await admin()`
      UPDATE awcms_tenant_users SET principal_kind = 'delegated'
       WHERE id = ${reviewer.tenantUserId}`;
    await seedLiveSupportGrant(admin(), env.tenantId, {
      support: reviewer.tenantUserId,
      approver: env.ownerTenantUserId
    });

    const answer = await release(first, reviewer.token);
    expect(answer.status).toBe(403);
    expect(answer.body.error!.code).toBe("SUPPORT_SESSION_FORBIDDEN");
  });

  test("audit rows, stored answers and reports hold ids and counts, never the reason", async () => {
    if (!handlerReady) return;
    await release(first, reviewer.token);
    await exportOf(subject.tenantUserId, exporter.token);
    await withhold(first, reviewer.token);

    const audits = (await admin()`
      SELECT action, attributes, message FROM awcms_audit_events
       WHERE tenant_id = ${env.tenantId}
    `) as { action: string; attributes: unknown; message: string }[];
    const actions = audits.map((row) => row.action);
    expect(actions).toContain(
      "hr_workforce.attendance_correction.reason_released"
    );
    expect(actions).toContain(
      "hr_workforce.attendance_correction.reason_withheld"
    );
    expect(JSON.stringify(audits)).not.toContain("SENTINEL");

    for (const table of [
      "awcms_idempotency_keys",
      "awcms_subject_requests",
      "awcms_abac_decision_logs",
      "awcms_domain_events"
    ]) {
      const rows = (await admin().unsafe(
        `SELECT * FROM ${table} WHERE tenant_id = $1`,
        [env.tenantId]
      )) as unknown[];
      expect(JSON.stringify(rows)).not.toContain("SENTINEL");
    }
  });

  test("the status guard still fires for every column of the table but the two release columns", async () => {
    if (!handlerReady) return;
    const unguarded = (await admin()`
      SELECT a.attname AS name
        FROM pg_attribute a
        JOIN pg_trigger t ON t.tgrelid = a.attrelid
       WHERE t.tgname = 'awcms_hr_attendance_corrections_guard'
         AND a.attnum > 0 AND NOT a.attisdropped
         AND NOT (a.attnum = ANY(t.tgattr::int2[]))
       ORDER BY a.attname
    `) as { name: string }[];

    expect(unguarded.map((row) => row.name)).toEqual([
      "reason_released_at",
      "reason_released_by"
    ]);
    await expect(
      (async () =>
        await admin()`
          UPDATE awcms_hr_attendance_corrections
             SET reason = 'changed', reason_released_at = NULL
           WHERE id = ${first}`)()
    ).rejects.toThrow("immutable");
  });
});
