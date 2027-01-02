/**
 * The subject-access export route and the payroll data boundary (Issue #1018),
 * driven through the REAL handler against a real PostgreSQL.
 *
 * `hr_commission.accruals` is a person's earnings and is exportable to the
 * person (ADR-0142 join through the employment). The route may not hand it out
 * on `data_lifecycle.subject_request.export` alone, so this proves:
 *
 *   1. a caller with ONLY the export permission gets the report WITHOUT the
 *      accruals, the response names the table under `withheld` with the reason,
 *      and no sensitive-read row is written (nothing was read);
 *   2. a caller with BOTH permissions gets the subject's own accruals, nothing
 *      of a colleague's, and one `sensitive_read.commission_accrual` audit row
 *      naming the ids and carrying no amount;
 *   3. the stored Idempotency-Key replay is a READ too: it records again, and
 *      once the second permission is revoked it withholds instead of replaying
 *      the earnings;
 *   4. holding ONLY accruals.read is still a 403 on the export;
 *   5. compensation (Issue #957) follows the same four rules with its own
 *      permission, and is withheld while payroll is switched off (Issue #1449).
 *
 * Gated on `DATABASE_URL` (harness section Gating).
 */
import {
  afterAll,
  afterEach,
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
import { seedLiveSupportGrant } from "./support-grant-fixture";
import {
  generateSessionToken,
  hashSessionToken
} from "../../src/lib/auth/session-token";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import * as addendumGate from "../../src/modules/_shared/payroll-dpia-addendum-gate";
import { grantRolePolicy } from "../../src/modules/identity-access/application/access-policy-writer";
import { POST as setupInitialize } from "../../src/pages/api/v1/setup/initialize";
import { POST as authLogin } from "../../src/pages/api/v1/auth/login";
import { POST as exportSubject } from "../../src/pages/api/v1/data-lifecycle/subject-requests/export";
import { POST as requestErasure } from "../../src/pages/api/v1/data-lifecycle/subject-requests/erase";
import { POST as decideErasure } from "../../src/pages/api/v1/data-lifecycle/subject-requests/[id]/decide";

// Built at runtime: GitGuardian scans every committed literal.
const OWNER_PASSWORD = randomBytes(12).toString("hex") + "-Aa1!";
const READ_KIND = "sensitive_read.commission_accrual";
const EXPORT = "data_lifecycle.subject_request.export";
const ACCRUALS_READ = "hr_commission.accruals.read";
const PAY_READ = "hr_payroll.compensation.read";
const PAY_KIND = "sensitive_read.compensation";
const SUPPORT_REASON =
  "payroll_boundary: a support session has no access to payroll or commission";
const CONFINED_REASON =
  "payroll_boundary: the caller is confined to a business scope";
const LINES_READ = "hr_payroll.run_lines.read";
const LINES_KIND = "sensitive_read.run_lines";
/** Issue #961: payslips and their notes are read with one permission. */
const PAYSLIPS_READ = "hr_payroll.payslips.read";
const PAYSLIPS_KIND = "sensitive_read.payslip";
/** Issue #959: withheld from every caller, whatever they hold, and named. */
const PAYOUT_WITHHELD = {
  key: "hr_payroll.payout_accounts",
  reason: "payroll_boundary: no read permission is registered for this table"
};
const SWITCHED_OFF =
  "payroll_boundary: payroll is switched off in this deployment";
const PAY_SWITCHED_OFF = [
  { key: "hr_payroll.compensation", reason: SWITCHED_OFF },
  PAYOUT_WITHHELD,
  { key: "hr_payroll.payslip_notes", reason: SWITCHED_OFF },
  { key: "hr_payroll.payslips", reason: SWITCHED_OFF },
  { key: "hr_payroll.run_lines", reason: SWITCHED_OFF }
];

type Envelope<T = unknown> = {
  success: boolean;
  data?: T;
  error?: { code: string; message: string };
};
type ExportData = {
  tables: { tableName: string; rows: Record<string, unknown>[] }[];
  withheld: { key: string; reason: string }[];
};

let tenantId = "";
let keyCounter = 0;
let userCounter = 0;
let handlerReady = false;
let subjectUserId = "";
let subjectEmployment = "";
let colleagueEmployment = "";

const admin = () => getHandlerAdminSql();

async function bootstrap(): Promise<void> {
  const loginIdentifier = "pb-owner@example.com";
  const setup = await invoke<{ data: { tenantId: string } }>(setupInitialize, {
    method: "POST",
    path: "/api/v1/setup/initialize",
    headers: { "content-type": "application/json" },
    body: {
      tenantName: "PB Co",
      tenantCode: "pb-co",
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
  label: string
): Promise<{ profileId: string; tenantUserId: string; identityId: string }> {
  userCounter += 1;
  const sql = admin();
  const tag = `${label}-${userCounter}`;
  const profile = (await sql`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${tenantId}, 'person', ${`User ${tag}`})
    RETURNING id
  `) as { id: string }[];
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

  return {
    profileId: profile[0]!.id,
    identityId: identity[0]!.id,
    tenantUserId: tenantUser[0]!.id
  };
}

/** A caller holding exactly `permissionKeys`. */
async function seedCaller(
  label: string,
  permissionKeys: readonly string[]
): Promise<{ token: string; tenantUserId: string; roleId: string }> {
  const person = await seedPerson(label);
  const sql = admin();
  const token = generateSessionToken();

  await sql`
    INSERT INTO awcms_sessions (tenant_id, identity_id, token_hash, expires_at)
    VALUES (${tenantId}, ${person.identityId}, ${hashSessionToken(token)},
            now() + interval '8 hours')
  `;

  const role = (await sql`
    INSERT INTO awcms_roles (tenant_id, role_code, role_name)
    VALUES (${tenantId}, ${`role-${label}-${userCounter}`}, ${`Role ${label}`})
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
      tenantUserId: person.tenantUserId,
      roleId: role[0]!.id,
      grantedByTenantUserId: null,
      reason: "payroll-boundary fixture"
    })
  );

  return {
    token,
    tenantUserId: person.tenantUserId,
    roleId: role[0]!.id
  };
}

async function seedEmployment(profileId: string, no: string): Promise<string> {
  const rows = (await admin()`
    INSERT INTO awcms_hr_employments (tenant_id, profile_id, employee_no, hired_on)
    VALUES (${tenantId}, ${profileId}, ${no}, '2026-01-01')
    RETURNING id
  `) as { id: string }[];

  return rows[0]!.id;
}

/** Two accruals per employment; written with triggers off (fixtures for a READ). */
async function seedAccruals(employmentId: string, tag: string): Promise<void> {
  await admin().begin(async (tx) => {
    await tx`SET LOCAL session_replication_role = replica`;
    await tx`
      INSERT INTO awcms_hr_commission_accruals
        (tenant_id, employment_id, rule_id, rule_key, rule_version, source_type,
         source_ref, calculation, base_amount, rate, amount, currency_code,
         occurred_at, occurred_on, request_digest)
      VALUES
        (${tenantId}, ${employmentId}, ${crypto.randomUUID()}, 'upsell', 1,
         'sale_line', ${`${tag}-1`}, 'percent', 100, 2.5, 2.5, 'XTS',
         '2026-07-01T01:00:00Z', '2026-07-01', ${"a".repeat(64)}),
        (${tenantId}, ${employmentId}, ${crypto.randomUUID()}, 'upsell', 1,
         'sale_line', ${`${tag}-2`}, 'percent', 777, 2.5, 19.425, 'XTS',
         '2026-07-02T01:00:00Z', '2026-07-02', ${"b".repeat(64)})
    `;
  });
}

function nextKey(): string {
  keyCounter += 1;

  return `pb-idem-${keyCounter}-${crypto.randomUUID()}`;
}

function exportAs(token: string, key: string = nextKey()) {
  return invoke<Envelope<ExportData>>(exportSubject, {
    method: "POST",
    path: "/api/v1/data-lifecycle/subject-requests/export",
    headers: {
      "content-type": "application/json",
      "x-awcms-tenant-id": tenantId,
      authorization: `Bearer ${token}`,
      "idempotency-key": key
    },
    body: {
      tenantUserId: subjectUserId,
      reason: "subject access request #1018"
    },
    locals: { correlationId: "corr-1018" }
  });
}

async function readAudits(): Promise<
  { attributes: string; actor: string; resource: string }[]
> {
  return (await admin()`
    SELECT attributes::text AS attributes,
           actor_tenant_user_id AS actor,
           resource_type AS resource
    FROM awcms_audit_events
    WHERE tenant_id = ${tenantId} AND action = ${READ_KIND}
  `) as { attributes: string; actor: string; resource: string }[];
}

/** Reads recorded in the actor's current sensitive-read window for the accrual kind. */
async function readWindowCount(actor: string): Promise<number> {
  const rows = (await admin()`
    SELECT read_count FROM awcms_sensitive_read_windows
    WHERE tenant_id = ${tenantId} AND actor_tenant_user_id = ${actor}
      AND kind = ${READ_KIND}
  `) as { read_count: number }[];

  return rows[0] ? Number(rows[0].read_count) : 0;
}

const suite = integrationEnabled ? describe : describe.skip;

suite("subject export vs the payroll boundary (Issue #1018)", () => {
  beforeAll(async () => {
    handlerReady = await ensureHandlerDatabaseReady();
  });

  afterAll(async () => {
    await teardownHandlerDatabase();
  });

  beforeEach(async () => {
    if (!handlerReady) return;
    await resetHandlerDatabase();
    keyCounter = 0;
    await bootstrap();

    const subject = await seedPerson("subject");
    const colleague = await seedPerson("colleague");
    subjectUserId = subject.tenantUserId;
    subjectEmployment = await seedEmployment(subject.profileId, "S-1");
    colleagueEmployment = await seedEmployment(colleague.profileId, "C-1");
    await seedAccruals(subjectEmployment, "subj");
    await seedAccruals(colleagueEmployment, "col");
  });

  test("export permission alone: the earnings are WITHHELD, said so, and no read is recorded", async () => {
    if (!handlerReady) return;
    const caller = await seedCaller("export-only", [EXPORT]);
    const result = await exportAs(caller.token);

    expect(result.status).toBe(200);
    const tables = result.body.data!.tables.map((table) => table.tableName);
    expect(tables).not.toContain("awcms_hr_commission_accruals");
    expect(result.body.data!.withheld).toEqual([
      {
        key: "hr_commission.accruals",
        reason:
          "payroll_boundary: the caller does not hold hr_commission.accruals.read"
      },
      {
        key: "hr_commission.restriction_holds",
        reason:
          "payroll_boundary: the caller does not hold hr_commission.accruals.read"
      },
      ...PAY_SWITCHED_OFF
    ]);
    expect(await readAudits()).toHaveLength(0);
    // The disclosure itself is still audited, with the withheld table named.
    const disclosed = (await admin()`
      SELECT attributes::text AS attributes FROM awcms_audit_events
      WHERE tenant_id = ${tenantId} AND action = 'subject_data.disclosed'
    `) as { attributes: string }[];
    expect(disclosed[0]!.attributes).toContain("hr_commission.accruals");
  });

  test("both permissions: the subject's own accruals, never a colleague's, with ONE read audit that carries ids and no amount", async () => {
    if (!handlerReady) return;
    const caller = await seedCaller("both", [EXPORT, ACCRUALS_READ]);
    const result = await exportAs(caller.token);

    expect(result.status).toBe(200);
    expect(result.body.data!.withheld).toEqual(PAY_SWITCHED_OFF);
    const accruals = result.body.data!.tables.find(
      (table) => table.tableName === "awcms_hr_commission_accruals"
    )!;
    expect(accruals.rows).toHaveLength(2);
    // The SoD snapshot is internal and, after a corrected mislink, may be
    // somebody else's login: never handed out.
    for (const row of accruals.rows) {
      expect(Object.keys(row)).not.toContain("beneficiary_tenant_user_id");
    }
    expect(new Set(accruals.rows.map((row) => row.employment_id))).toEqual(
      new Set([subjectEmployment])
    );
    expect(accruals.rows.map((row) => row.employment_id)).not.toContain(
      colleagueEmployment
    );

    const audits = await readAudits();
    expect(audits).toHaveLength(1);
    expect(audits[0]!.actor).toBe(caller.tenantUserId);
    expect(audits[0]!.resource).toBe("commission_accrual");
    for (const row of accruals.rows) {
      expect(audits[0]!.attributes).toContain(String(row.id));
    }
    expect(audits[0]!.attributes).not.toContain("19.425");
    expect(audits[0]!.attributes).not.toContain("subj-1");
  });

  test("the stored replay is a read: it is recorded again, and withholds once the permission is revoked", async () => {
    if (!handlerReady) return;
    const caller = await seedCaller("replay", [EXPORT, ACCRUALS_READ]);
    const key = nextKey();

    expect((await exportAs(caller.token, key)).status).toBe(200);
    expect(await readAudits()).toHaveLength(1);

    const replay = await exportAs(caller.token, key);
    expect(replay.status).toBe(200);
    expect(
      replay.body.data!.tables.some(
        (table) => table.tableName === "awcms_hr_commission_accruals"
      )
    ).toBe(true);
    // The replay re-read the earnings, with their amounts (L2/M2): a different
    // mechanism from replaying a stored body.
    const replayed = replay.body.data!.tables.find(
      (table) => table.tableName === "awcms_hr_commission_accruals"
    )!;
    expect(replayed.rows.map((row) => String(row.amount)).sort()).toEqual([
      "19.425000",
      "2.500000"
    ]);
    expect(new Set(replayed.rows.map((row) => row.employment_id))).toEqual(
      new Set([subjectEmployment])
    );
    // And it is its own READ: the window counter, which every recorded read
    // increments (even when the audit row itself is coalesced), went 1 -> 2.
    expect(await readWindowCount(caller.tenantUserId)).toBe(2);

    // M2: the 30-day idempotency record holds the ids and a marker, never an
    // amount.
    const storedBody = (await admin()`
      SELECT response_body::text AS body FROM awcms_idempotency_keys
      WHERE tenant_id = ${tenantId} AND idempotency_key = ${key}
    `) as { body: string }[];
    expect(storedBody).toHaveLength(1);
    expect(storedBody[0]!.body).not.toContain("19.425");
    expect(storedBody[0]!.body).not.toContain("subj-1");
    expect(storedBody[0]!.body).toContain("rowsStripped");

    // Revoke accruals.read: the same key must no longer replay the earnings.
    await admin()`
      DELETE FROM awcms_role_permissions
      WHERE tenant_id = ${tenantId} AND role_id = ${caller.roleId}
        AND permission_id = (
          SELECT id FROM awcms_permissions
          WHERE module_key = 'hr_commission' AND activity_code = 'accruals'
            AND action = 'read')
    `;
    const after = await exportAs(caller.token, key);
    expect(after.status).toBe(200);
    expect(
      after.body.data!.tables.some(
        (table) => table.tableName === "awcms_hr_commission_accruals"
      )
    ).toBe(false);
    expect(after.body.data!.withheld.map((entry) => entry.key)).toContain(
      "hr_commission.accruals"
    );
    expect(JSON.stringify(after.body)).not.toContain("19.425");
  });

  test("a support session gets no commission, also when it repeats a request of its time as a member", async () => {
    if (!handlerReady) return;
    const caller = await seedCaller("support-commission", [
      EXPORT,
      ACCRUALS_READ
    ]);
    const key = nextKey();
    const first = await exportAs(caller.token, key);

    expect(first.body.data!.tables.map((table) => table.tableName)).toContain(
      "awcms_hr_commission_accruals"
    );
    const readsBefore = await readWindowCount(caller.tenantUserId);
    await admin()`
      UPDATE awcms_tenant_users SET principal_kind = 'delegated'
      WHERE id = ${caller.tenantUserId}`;
    await seedLiveSupportGrant(admin(), tenantId, {
      support: caller.tenantUserId,
      approver: subjectUserId
    });

    for (const result of [
      await exportAs(caller.token, key),
      await exportAs(caller.token)
    ]) {
      expect(result.status).toBe(200);
      expect(
        result.body.data!.tables.map((table) => table.tableName)
      ).not.toContain("awcms_hr_commission_accruals");
      expect(result.body.data!.withheld).toContainEqual({
        key: "hr_commission.accruals",
        reason: SUPPORT_REASON
      });
    }

    expect(await readWindowCount(caller.tenantUserId)).toBe(readsBefore);
  });

  test("accruals.read alone does not open the export", async () => {
    if (!handlerReady) return;
    const caller = await seedCaller("read-only", [ACCRUALS_READ]);
    const result = await exportAs(caller.token);

    expect(result.status).toBe(403);
  });

  /** Everything the idempotency store holds for this tenant, as one text. */
  async function storedText(): Promise<string> {
    const rows = (await admin()`
      SELECT response_body::text AS body FROM awcms_idempotency_keys
      WHERE tenant_id = ${tenantId}
    `) as { body: string }[];

    return rows.map((row) => row.body).join("\n");
  }

  /** The strings of the subject that the export carries. */
  async function subjectMarkers(): Promise<string[]> {
    const rows = (await admin()`
      SELECT p.display_name, i.login_identifier
      FROM awcms_tenant_users tu
      JOIN awcms_identities i ON i.id = tu.identity_id
      JOIN awcms_profiles p ON p.id = i.profile_id
      WHERE tu.id = ${subjectUserId}
    `) as { display_name: string; login_identifier: string }[];

    return [rows[0]!.display_name, rows[0]!.login_identifier];
  }

  async function eraseSubject(): Promise<void> {
    const maker = await seedCaller("maker", [
      "data_lifecycle.subject_erasure.create"
    ]);
    const checker = await seedCaller("checker", [
      "data_lifecycle.subject_erasure.approve"
    ]);
    const headers = (token: string) => ({
      "content-type": "application/json",
      "x-awcms-tenant-id": tenantId,
      authorization: `Bearer ${token}`,
      "idempotency-key": nextKey()
    });
    const made = await invoke<Envelope<{ request: { id: string } }>>(
      requestErasure,
      {
        method: "POST",
        path: "/api/v1/data-lifecycle/subject-requests/erase",
        headers: headers(maker.token),
        body: {
          tenantUserId: subjectUserId,
          reason: "erasure request #2417"
        }
      }
    );
    expect(made.status).toBe(200);
    const id = made.body.data!.request.id;
    const decided = await invoke(decideErasure, {
      method: "POST",
      path: `/api/v1/data-lifecycle/subject-requests/${id}/decide`,
      params: { id },
      headers: headers(checker.token),
      body: { decision: "approve", reason: "erasure request #2417" }
    });
    expect(decided.status).toBe(200);
  }

  const NO_ID_TABLES = [
    "awcms_crm_lead_contact_reveal_budgets",
    "awcms_sensitive_read_windows",
    "awcms_tenant_auth_policies"
  ];

  async function disclosures(): Promise<
    { resource_id: string; attributes: Record<string, unknown> }[]
  > {
    return (await admin()`
      SELECT resource_id, attributes FROM awcms_audit_events
      WHERE tenant_id = ${tenantId} AND action = 'subject_data.disclosed'
      ORDER BY created_at, id
    `) as { resource_id: string; attributes: Record<string, unknown> }[];
  }

  test("#2417: the stored record of an export holds no row, and a replay reads the same rows again", async () => {
    if (!handlerReady) return;
    const caller = await seedCaller("receipt", [EXPORT]);
    const key = nextKey();
    // A table with no `id` column, with a row in it (the other such tables of
    // this subject are empty).
    await admin()`
      INSERT INTO awcms_sensitive_read_windows
        (tenant_id, actor_tenant_user_id, module_key, kind, window_start,
         read_count, item_count, seen_ids)
      VALUES (${tenantId}, ${subjectUserId}, 'hr_commission',
              'sensitive_read.example', now(), 1, 1, '{}')
    `;

    const first = await exportAs(caller.token, key);
    expect(first.status).toBe(200);
    const markers = await subjectMarkers();
    const stored = await storedText();

    for (const marker of markers) {
      expect(JSON.stringify(first.body)).toContain(marker);
      expect(stored).not.toContain(marker);
    }
    expect(JSON.stringify(first.body)).toContain("sensitive_read.example");
    expect(stored).not.toContain("sensitive_read.example");
    expect(stored).not.toContain("subject access request #1018");

    const replay = await exportAs(caller.token, key);
    expect(replay.status).toBe(200);

    // A table without row ids is not read again, empty at first or not: it is
    // named under `withheld`.
    const noId = first.body.data!.tables.filter((table) =>
      NO_ID_TABLES.includes(table.tableName)
    );
    expect(noId.length).toBeGreaterThan(1);
    expect(replay.body.data!.tables).toEqual(
      first.body.data!.tables.filter(
        (table) => !NO_ID_TABLES.includes(table.tableName)
      )
    );
    const withheld = replay.body.data!.withheld.filter(
      (entry) => entry.reason === "rows carry no id; make a new request"
    );
    expect(withheld).toHaveLength(noId.length);
    expect(JSON.stringify(replay.body)).not.toContain("sensitive_read.example");
  });

  test("#2417: a replay is recorded as a disclosure of the same request", async () => {
    if (!handlerReady) return;
    const caller = await seedCaller("recorded", [EXPORT]);
    const key = nextKey();

    const first = await exportAs(caller.token, key);
    const replay = await exportAs(caller.token, key);
    expect(replay.status).toBe(200);

    const events = await disclosures();
    expect(events).toHaveLength(2);
    expect(events[1]!.resource_id).toBe(events[0]!.resource_id);
    expect(events[0]!.attributes.replay).toBeUndefined();
    expect(events[1]!.attributes.replay).toBe(true);
    expect(events[1]!.attributes.rowCount).toBe(events[0]!.attributes.rowCount);
    expect(events[1]!.attributes.tablesWithheld).toEqual(
      (replay.body.data as ExportData).withheld.map((entry) => entry.key)
    );
    expect(first.status).toBe(200);
  });

  test("#2417: the loser of two concurrent first requests gets a 409, never the receipt", async () => {
    if (!handlerReady) return;
    const one = await seedCaller("concurrent", [EXPORT]);
    // A second session of the same user, so the two do not queue on one session.
    const token = generateSessionToken();
    await admin()`
      INSERT INTO awcms_sessions (tenant_id, identity_id, token_hash, expires_at)
      SELECT tenant_id, identity_id, ${hashSessionToken(token)},
             now() + interval '1 hour'
      FROM awcms_sessions WHERE token_hash = ${hashSessionToken(one.token)}
    `;
    const key = nextKey();
    const gate = await admin().reserve();
    let both: Promise<Awaited<ReturnType<typeof exportAs>>[]>;

    try {
      // Holds both requests after they looked the key up and before they write.
      await gate`BEGIN`;
      await gate`LOCK TABLE awcms_subject_requests IN EXCLUSIVE MODE`;
      both = Promise.all([exportAs(one.token, key), exportAs(token, key)]);

      let waiting = 0;
      for (let attempt = 0; attempt < 200 && waiting < 2; attempt += 1) {
        await Bun.sleep(25);
        const rows = (await admin()`
          SELECT count(*)::int AS count FROM pg_locks
          WHERE NOT granted
            AND relation = 'awcms_subject_requests'::regclass
        `) as { count: number }[];
        waiting = rows[0]!.count;
      }
      expect(waiting).toBe(2);
    } finally {
      await gate`COMMIT`;
      gate.release();
    }

    const results = await both;
    expect(results.map((result) => result.status).sort()).toEqual([200, 409]);
    const loser = results.find((result) => result.status === 409)!;
    expect(loser.body.error!.code).toBe("IDEMPOTENCY_CONFLICT");
    expect(JSON.stringify(loser.body)).not.toContain("rowsStripped");
    expect(await disclosures()).toHaveLength(1);

    const retry = await exportAs(token, key);
    expect(retry.status).toBe(200);
    expect(JSON.stringify(retry.body)).not.toContain("rowsStripped");
  });

  test("#2417: a record stored before this change is never served from the store", async () => {
    if (!handlerReady) return;
    const caller = await seedCaller("legacy", [EXPORT]);
    const key = nextKey();
    const first = await exportAs(caller.token, key);
    expect(first.status).toBe(200);

    // The shape the previous release stored: rows kept, a payroll marker, and a
    // redaction list of its day. `sql/1170` removes these and forbids them, so
    // the constraint is lifted to plant one.
    const legacy = structuredClone(first.body) as {
      data: { tables: Record<string, unknown>[] };
    };
    for (const table of legacy.data.tables) {
      table.redactedColumns = ["outdated_column"];
      table.payrollRowsStripped = true;
      table.rows = (table.rows as Record<string, unknown>[]).map((row) => ({
        ...row,
        stored_marker: "from-the-store"
      }));
    }
    // The handler database outlives this test: the planted row goes and the
    // constraint comes back whatever happens.
    const constraint = (await admin()`
      SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint
      WHERE conname = 'awcms_idempotency_keys_export_receipt_only'
    `) as { definition: string }[];
    expect(constraint).toHaveLength(1);

    try {
      await admin()`
      ALTER TABLE awcms_idempotency_keys
      DROP CONSTRAINT IF EXISTS awcms_idempotency_keys_export_receipt_only
    `;
      await admin()`
      UPDATE awcms_idempotency_keys SET response_body = ${legacy}
      WHERE tenant_id = ${tenantId} AND idempotency_key = ${key}
    `;

      const replay = await exportAs(caller.token, key);
      expect(replay.status).toBe(200);
      expect(JSON.stringify(replay.body)).not.toContain("from-the-store");
      expect(JSON.stringify(replay.body)).not.toContain("outdated_column");
    } finally {
      await admin()`
        DELETE FROM awcms_idempotency_keys
        WHERE tenant_id = ${tenantId} AND idempotency_key = ${key}
      `;
      await admin().unsafe(`
        ALTER TABLE awcms_idempotency_keys
        DROP CONSTRAINT IF EXISTS awcms_idempotency_keys_export_receipt_only;
        ALTER TABLE awcms_idempotency_keys
        ADD CONSTRAINT awcms_idempotency_keys_export_receipt_only
        ${constraint[0]!.definition}
      `);
    }
  });

  test("#2417: after an erasure, neither the store nor a replay holds the erased values", async () => {
    if (!handlerReady) return;
    const caller = await seedCaller("erased", [EXPORT]);
    const key = nextKey();
    const markers = await subjectMarkers();

    expect((await exportAs(caller.token, key)).status).toBe(200);
    await eraseSubject();

    const after = await storedText();
    const replay = await exportAs(caller.token, key);
    expect(replay.status).toBe(200);

    for (const marker of markers) {
      expect(after).not.toContain(marker);
      expect(JSON.stringify(replay.body)).not.toContain(marker);
    }
  });

  describe("compensation (Issue #957)", () => {
    const ENV: Record<string, string> = {
      HR_PAYROLL_DPIA_ADDENDUM_REF: "invented-test-deployment",
      HR_PAYROLL_DPIA_ADDENDUM_APPROVED_ON: "2026-01-02",
      HR_PAYROLL_DPIA_ADDENDUM_SHA256: "a".repeat(64),
      HR_PAYROLL_DPIA_ADOPTED_VERSION: addendumGate.PAYROLL_DPIA_VERSION
    };
    const prior = Object.fromEntries(
      Object.keys(ENV).map((name) => [name, process.env[name]])
    );
    const payIds: string[] = [];

    beforeEach(async () => {
      Object.assign(process.env, ENV);
      if (!handlerReady) return;
      payIds.length = 0;

      for (const [employmentId, amount] of [
        [subjectEmployment, "43210.9876"],
        [colleagueEmployment, "11111.2222"]
      ] as const) {
        await admin().begin(async (tx) => {
          await tx`SET LOCAL session_replication_role = replica`;
          const rows = (await tx`
            INSERT INTO awcms_hr_compensation
              (tenant_id, employment_id, version, effective_from, pay_basis,
               base_amount, currency_code, status, proposed_at, proposed_by)
            VALUES (${tenantId}, ${employmentId}, 1, '2099-01-01', 'monthly',
                    ${amount}::numeric, 'XTS', 'proposed', now(),
                    ${subjectUserId})
            RETURNING id`) as { id: string }[];

          payIds.push(rows[0]!.id);
        });
      }
    });

    afterEach(() => {
      for (const [name, value] of Object.entries(prior)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    });

    const payAudits = async () =>
      (await admin()`
        SELECT attributes::text AS attributes, actor_tenant_user_id AS actor
        FROM awcms_audit_events
        WHERE tenant_id = ${tenantId} AND action = ${PAY_KIND}
      `) as { attributes: string; actor: string }[];
    const payTable = (result: { body: Envelope<ExportData> }) =>
      result.body.data!.tables.find(
        (table) => table.tableName === "awcms_hr_compensation"
      );

    test("is withheld, and said so, without its own permission", async () => {
      if (!handlerReady) return;
      const caller = await seedCaller("no-pay", [EXPORT, ACCRUALS_READ]);
      const result = await exportAs(caller.token);

      expect(result.status).toBe(200);
      expect(payTable(result)).toBeUndefined();
      expect(result.body.data!.withheld).toEqual([
        {
          key: "hr_payroll.compensation",
          reason: `payroll_boundary: the caller does not hold ${PAY_READ}`
        },
        PAYOUT_WITHHELD,
        {
          key: "hr_payroll.payslip_notes",
          reason: `payroll_boundary: the caller does not hold ${PAYSLIPS_READ}`
        },
        {
          key: "hr_payroll.payslips",
          reason: `payroll_boundary: the caller does not hold ${PAYSLIPS_READ}`
        },
        {
          key: "hr_payroll.run_lines",
          reason: `payroll_boundary: the caller does not hold ${LINES_READ}`
        }
      ]);
      expect(JSON.stringify(result.body)).not.toContain("43210");
      expect(await payAudits()).toHaveLength(0);
    });

    test("with it: the subject's own rows, one recorded read, ids only in the stored body, and a replay is a new read", async () => {
      if (!handlerReady) return;
      const caller = await seedCaller("pay", [EXPORT, PAY_READ]);
      const key = nextKey();
      const result = await exportAs(caller.token, key);

      expect(payTable(result)!.rows.map((row) => row.id)).toEqual([payIds[0]!]);
      expect(String(payTable(result)!.rows[0]!.base_amount)).toBe("43210.9876");
      expect(JSON.stringify(result.body)).not.toContain("11111.2222");

      const audits = await payAudits();

      expect(audits).toHaveLength(1);
      expect(audits[0]!.actor).toBe(caller.tenantUserId);
      expect(audits[0]!.attributes).toContain(payIds[0]!);
      expect(audits[0]!.attributes).not.toContain("43210");

      const stored = (await admin()`
        SELECT response_body::text AS body FROM awcms_idempotency_keys
        WHERE tenant_id = ${tenantId} AND idempotency_key = ${key}
      `) as { body: string }[];

      expect(stored[0]!.body).not.toContain("43210");
      expect(payTable(await exportAs(caller.token, key))!.rows).toHaveLength(1);
      const reads = (await admin()`
        SELECT read_count FROM awcms_sensitive_read_windows
        WHERE tenant_id = ${tenantId} AND kind = ${PAY_KIND}
          AND actor_tenant_user_id = ${caller.tenantUserId}
      `) as { read_count: number }[];

      expect(Number(reads[0]!.read_count)).toBe(2);
    });

    test("is withheld from a support session that holds every permission for it", async () => {
      if (!handlerReady) return;
      await seedPayslips();
      const caller = await seedCaller("support", [
        EXPORT,
        PAY_READ,
        LINES_READ,
        PAYSLIPS_READ
      ]);
      await admin()`
        UPDATE awcms_tenant_users SET principal_kind = 'delegated'
        WHERE id = ${caller.tenantUserId}`;
      await seedLiveSupportGrant(admin(), tenantId, {
        support: caller.tenantUserId,
        approver: subjectUserId
      });
      const result = await exportAs(caller.token);

      expect(result.status).toBe(200);
      expect(payTable(result)).toBeUndefined();
      // It holds the permission, so "does not hold" would be untrue.
      for (const key of [
        "hr_payroll.compensation",
        "hr_payroll.run_lines",
        "hr_payroll.payslips",
        "hr_payroll.payslip_notes"
      ]) {
        expect(result.body.data!.withheld).toContainEqual({
          key,
          reason: SUPPORT_REASON
        });
      }
      expectNoPayslipData(result);
      expect(JSON.stringify(result.body)).not.toContain("43210");
      expect(await payAudits()).toHaveLength(0);
    });

    for (const [how, confine] of [
      [
        "is assigned to an office",
        async (userId: string) => {
          await admin()`
            INSERT INTO awcms_business_scope_assignments
              (tenant_id, tenant_user_id, scope_type, scope_id,
               granted_by_tenant_user_id, effective_from)
            SELECT ${tenantId}, ${userId}, 'office', o.id, ${userId},
                   now() - interval '1 minute'
            FROM awcms_offices o WHERE o.tenant_id = ${tenantId} LIMIT 1`;
        }
      ],
      [
        "holds the read permissions for one office only",
        async (userId: string, roleId: string) => {
          // The export permission stays tenant-wide; the two reads do not.
          await admin().begin(async (tx) => {
            const role = (await tx`
              INSERT INTO awcms_roles (tenant_id, role_code, role_name)
              VALUES (${tenantId}, 'office-pay-reader', 'Office pay reader')
              RETURNING id`) as { id: string }[];
            const moved = (await tx`
              UPDATE awcms_role_permissions rp SET role_id = ${role[0]!.id}
              FROM awcms_permissions p
              WHERE p.id = rp.permission_id AND rp.role_id = ${roleId}
                AND p.module_key = 'hr_payroll'
              RETURNING rp.role_id`) as unknown[];
            expect(moved).toHaveLength(3);
            await tx`
              INSERT INTO awcms_access_policies
                (tenant_id, subject_type, tenant_user_id, role_id, scope_type, scope_id)
              SELECT ${tenantId}, 'tenant_user', ${userId}, ${role[0]!.id}, 'office', o.id
              FROM awcms_offices o WHERE o.tenant_id = ${tenantId} LIMIT 1`;
          });
        }
      ]
    ] as const) {
      test(`is withheld from a caller who ${how}, also on a replay`, async () => {
        if (!handlerReady) return;
        await seedLines();
        await seedPayslips();
        const caller = await seedCaller("confined", [
          EXPORT,
          PAY_READ,
          LINES_READ,
          PAYSLIPS_READ
        ]);
        const key = nextKey();
        const before = await exportAs(caller.token, key);

        expect(payTable(before)).toBeDefined();
        expect(lineTable(before)).toBeDefined();
        expect(slipTable(before)!.rows).toHaveLength(1);
        expect(noteTable(before)!.rows).toHaveLength(1);
        const recorded = [
          await payAudits(),
          await lineAudits(),
          await slipAudits()
        ].map((rows) => rows.length);
        await confine(caller.tenantUserId, caller.roleId);

        for (const result of [
          await exportAs(caller.token, key),
          await exportAs(caller.token)
        ]) {
          expect(result.status).toBe(200);
          expect(payTable(result)).toBeUndefined();
          expect(lineTable(result)).toBeUndefined();
          expectNoPayslipData(result);
          for (const table of [
            "compensation",
            "run_lines",
            "payslips",
            "payslip_notes"
          ]) {
            expect(result.body.data!.withheld).toContainEqual({
              key: `hr_payroll.${table}`,
              reason: CONFINED_REASON
            });
          }
          expect(JSON.stringify(result.body)).not.toContain("43210");
          expect(JSON.stringify(result.body)).not.toContain("54321");
        }
        expect(
          [await payAudits(), await lineAudits(), await slipAudits()].map(
            (rows) => rows.length
          )
        ).toEqual(recorded);
        // The refusal is in the decision log, like that of a payroll route: once for
        // each table of the replay and of the new request.
        const denied = (await admin()`
          SELECT activity_code, matched_policy, count(*)::int AS times
          FROM awcms_abac_decision_logs
          WHERE tenant_id = ${tenantId} AND tenant_user_id = ${caller.tenantUserId}
            AND module_key = 'hr_payroll' AND decision = 'deny'
          GROUP BY 1, 2 ORDER BY 1`) as unknown[];
        expect(denied).toEqual(
          (
            [
              ["compensation", 2],
              // Two tables share the permission: payslips and their notes.
              ["payslips", 4],
              ["run_lines", 2]
            ] as const
          ).map(([activity, times]) => ({
            activity_code: activity,
            matched_policy: "business_scope_unresolved",
            times
          }))
        );
      });
    }

    test("is withheld from everybody while payroll is switched off, also on a replay", async () => {
      if (!handlerReady) return;
      await seedPayslips();
      // Holds every read permission, so that the switch alone withholds: a
      // replay keeps the reason of anything the first answer already withheld.
      const caller = await seedCaller("off", [
        EXPORT,
        PAY_READ,
        LINES_READ,
        PAYSLIPS_READ
      ]);
      const key = nextKey();
      const before = await exportAs(caller.token, key);

      expect(payTable(before)).toBeDefined();
      expect(slipTable(before)!.rows).toHaveLength(1);
      expect(noteTable(before)!.rows).toHaveLength(1);

      for (const name of Object.keys(ENV)) delete process.env[name];

      for (const result of [
        await exportAs(caller.token, key),
        await exportAs(caller.token)
      ]) {
        expect(result.status).toBe(200);
        expect(payTable(result)).toBeUndefined();
        expectNoPayslipData(result);
        for (const entry of PAY_SWITCHED_OFF) {
          expect(result.body.data!.withheld).toContainEqual(entry);
        }
        expect(JSON.stringify(result.body)).not.toContain("43210");
      }
    });

    /**
     * A released payslip and a note for each of the two people, both notes
     * written by the subject; triggers off, for a READ.
     */
    async function seedPayslips(): Promise<{ slip: string; note: string }> {
      return await admin().begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        const written: { slip: string; note: string }[] = [];

        for (const [employmentId, amount, text] of [
          [subjectEmployment, "65432.1987", "Invented Quillfeather note"],
          [colleagueEmployment, "33333.4444", "Invented Marblewren note"]
        ] as const) {
          const [slip] = (await tx`
            INSERT INTO awcms_hr_payslips
              (tenant_id, run_id, employment_id, currency_code, gross_total,
               deduction_total, withholding_total, employer_total,
               recovery_total, net_total, released_at)
            VALUES (${tenantId}, ${crypto.randomUUID()}, ${employmentId}, 'XTS',
                    ${amount}::numeric, 0, 0, 0, 0, ${amount}::numeric, now())
            RETURNING id`) as { id: string }[];
          const [note] = (await tx`
            INSERT INTO awcms_hr_payslip_notes
              (tenant_id, payslip_id, employment_id, correction_note, noted_by)
            VALUES (${tenantId}, ${slip!.id}, ${employmentId}, ${text},
                    ${subjectUserId})
            RETURNING id`) as { id: string }[];

          written.push({ slip: slip!.id, note: note!.id });
        }

        return written[0]!;
      });
    }
    const slipTable = (result: { body: Envelope<ExportData> }) =>
      result.body.data!.tables.find(
        (table) => table.tableName === "awcms_hr_payslips"
      );
    const noteTable = (result: { body: Envelope<ExportData> }) =>
      result.body.data!.tables.find(
        (table) => table.tableName === "awcms_hr_payslip_notes"
      );
    const slipAudits = async () =>
      (await admin()`
        SELECT attributes::text AS attributes FROM awcms_audit_events
        WHERE tenant_id = ${tenantId} AND action = ${PAYSLIPS_KIND}
      `) as { attributes: string }[];
    function expectNoPayslipData(result: { body: Envelope<ExportData> }): void {
      expect(slipTable(result)).toBeUndefined();
      expect(noteTable(result)).toBeUndefined();
      const body = JSON.stringify(result.body);

      for (const canary of ["65432", "33333.4444", "Quillfeather"]) {
        expect(body).not.toContain(canary);
      }
    }

    test("payslips and notes: withheld without their own permission, every other pay permission is not enough", async () => {
      if (!handlerReady) return;
      await seedPayslips();
      const caller = await seedCaller("no-slip", [
        EXPORT,
        PAY_READ,
        LINES_READ
      ]);
      const result = await exportAs(caller.token);

      expect(result.status).toBe(200);
      expectNoPayslipData(result);

      for (const table of ["payslips", "payslip_notes"]) {
        expect(result.body.data!.withheld).toContainEqual({
          key: `hr_payroll.${table}`,
          reason: `payroll_boundary: the caller does not hold ${PAYSLIPS_READ}`
        });
      }

      expect(await slipAudits()).toHaveLength(0);
    });

    test("payslips and notes: the subject's own, never a colleague's, with recorded reads and no amount or note text kept", async () => {
      if (!handlerReady) return;
      const own = await seedPayslips();
      const caller = await seedCaller("slips", [EXPORT, PAYSLIPS_READ]);
      const key = nextKey();
      const result = await exportAs(caller.token, key);

      expect(slipTable(result)!.rows.map((row) => row.id)).toEqual([own.slip]);
      expect(noteTable(result)!.rows.map((row) => row.id)).toEqual([own.note]);
      expect(String(slipTable(result)!.rows[0]!.net_total)).toBe("65432.1987");
      // The subject wrote the colleague's note; it is still not the subject's.
      expect(JSON.stringify(result.body)).not.toContain("33333.4444");
      expect(JSON.stringify(result.body)).not.toContain("Marblewren");

      const recorded = (await slipAudits())
        .map((row) => row.attributes)
        .join("\n");

      expect(recorded).toContain(own.slip);
      for (const kept of [recorded, await storedText()]) {
        expect(kept).not.toContain("65432");
        expect(kept).not.toContain("Quillfeather");
      }

      const replay = await exportAs(caller.token, key);

      expect(slipTable(replay)!.rows).toHaveLength(1);
      expect(noteTable(replay)!.rows).toHaveLength(1);
    });

    /** A line for each of the two people; written with triggers off, for a READ. */
    async function seedLines(): Promise<string[]> {
      return await admin().begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        const rows = (await tx`
          INSERT INTO awcms_hr_payroll_run_lines
            (tenant_id, run_id, employment_id, payee_tenant_user_id,
             element_kind, element_code, amount, basis, created_by)
          VALUES
            (${tenantId}, ${crypto.randomUUID()}, ${subjectEmployment},
             ${subjectUserId}, 'earning', 'base_pay', 54321.6789, 'fixed',
             ${subjectUserId}),
            (${tenantId}, ${crypto.randomUUID()}, ${colleagueEmployment},
             ${subjectUserId}, 'earning', 'base_pay', 22222.3333, 'fixed',
             ${subjectUserId})
          RETURNING id`) as { id: string }[];

        return rows.map((row) => row.id);
      });
    }
    const lineTable = (result: { body: Envelope<ExportData> }) =>
      result.body.data!.tables.find(
        (table) => table.tableName === "awcms_hr_payroll_run_lines"
      );
    const lineAudits = async () =>
      (await admin()`
        SELECT attributes::text AS attributes FROM awcms_audit_events
        WHERE tenant_id = ${tenantId} AND action = ${LINES_KIND}
      `) as { attributes: string }[];

    test("run lines: withheld without their own permission, compensation.read is not enough", async () => {
      if (!handlerReady) return;
      await seedLines();
      const caller = await seedCaller("pay-only", [EXPORT, PAY_READ]);
      const result = await exportAs(caller.token);

      expect(result.status).toBe(200);
      expect(payTable(result)).toBeDefined();
      expect(lineTable(result)).toBeUndefined();
      expect(result.body.data!.withheld).toContainEqual({
        key: "hr_payroll.run_lines",
        reason: `payroll_boundary: the caller does not hold ${LINES_READ}`
      });
      expect(JSON.stringify(result.body)).not.toContain("54321");
      expect(await lineAudits()).toHaveLength(0);
    });

    test("run lines: the subject's own, also when the subject wrote a colleague's, with one recorded read and no amount kept", async () => {
      if (!handlerReady) return;
      const [own] = await seedLines();
      const caller = await seedCaller("lines", [EXPORT, LINES_READ]);
      const key = nextKey();
      const result = await exportAs(caller.token, key);

      expect(lineTable(result)!.rows.map((row) => row.id)).toEqual([own!]);
      expect(String(lineTable(result)!.rows[0]!.amount)).toBe("54321.6789");
      expect(JSON.stringify(result.body)).not.toContain("22222.3333");

      const audits = await lineAudits();

      expect(audits).toHaveLength(1);
      expect(audits[0]!.attributes).toContain(own!);
      expect(audits[0]!.attributes).not.toContain("54321");
      expect(await storedText()).not.toContain("54321");
      expect(lineTable(await exportAs(caller.token, key))!.rows).toHaveLength(
        1
      );
    });

    test("a removed run line is exported and says when it was removed, also on a replay", async () => {
      if (!handlerReady) return;
      const [own] = await seedLines();
      await admin().begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`
          UPDATE awcms_hr_payroll_run_lines
          SET removed_at = '2027-01-02T03:04:05Z', removed_by = ${subjectUserId}
          WHERE tenant_id = ${tenantId} AND id = ${own!}`;
      });
      const caller = await seedCaller("removed", [EXPORT, LINES_READ]);
      const key = nextKey();

      for (const result of [
        await exportAs(caller.token, key),
        await exportAs(caller.token, key)
      ]) {
        const [row, ...others] = lineTable(result)!.rows;

        expect(others).toEqual([]);
        expect(row!.id).toBe(own!);
        expect(new Date(String(row!.removed_at)).toISOString()).toBe(
          "2027-01-02T03:04:05.000Z"
        );
      }
    });

    test("payout accounts are withheld from a caller who holds every permission for them (Issue #959)", async () => {
      if (!handlerReady) return;
      const caller = await seedCaller("payout", [
        EXPORT,
        "hr_payroll.payout_accounts.read",
        "hr_payroll.payout_accounts.reveal"
      ]);
      const { data } = (await exportAs(caller.token)).body;

      expect(data!.withheld).toContainEqual(PAYOUT_WITHHELD);
      expect(data!.tables.map((table) => table.tableName)).not.toContain(
        "awcms_hr_payout_accounts"
      );
    });

    test("no other table of a run is part of an export", async () => {
      if (!handlerReady) return;
      const caller = await seedCaller("runs", [
        EXPORT,
        LINES_READ,
        "hr_payroll.runs.read"
      ]);
      const names = (await exportAs(caller.token)).body.data!.tables.map(
        (table) => table.tableName
      );

      expect(names).toContain("awcms_hr_payroll_run_lines");

      for (const table of [
        "runs",
        "run_events",
        "recovery_approvals",
        "deduction_types",
        "rule_publications",
        "rule_run_decisions"
      ]) {
        expect(names).not.toContain(`awcms_hr_payroll_${table}`);
      }
    });
  });
});
