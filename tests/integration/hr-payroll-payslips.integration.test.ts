/**
 * Payslips and their notes through the real route handlers against a real
 * PostgreSQL (Issue #961, ADR-0132).
 *
 *   * the database derives a payslip when its run is finalized and releases it when
 *     the payment is recorded; nothing about it can be rewritten or removed;
 *   * an employee reads their own released payslips without a role, and another
 *     person's, an unreleased one and an unknown one are the same 404;
 *   * acknowledging is idempotent and needs its own permission;
 *   * a correction is a note; nobody annotates their own payslip;
 *   * an operator read and every export are recorded, and nothing is returned when
 *     they cannot be;
 *   * no amount and no note text is in an audit row, a stored reply or a log line.
 *
 * The guards of the routes (switched off, no role, office, support session, machine
 * credential) are proved with every route of the module in
 * `hr-payroll-foundation-api.integration.test.ts`. The runs here are written with
 * SQL, through the same triggers and each step by another person.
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
import { recordCalculation } from "./hr-payroll-run-fixtures";
import {
  generateSessionToken,
  hashSessionToken
} from "../../src/lib/auth/session-token";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import * as addendumGate from "../../src/modules/_shared/payroll-dpia-addendum-gate";
import { grantRolePolicy } from "../../src/modules/identity-access/application/access-policy-writer";
import { linkIdentityToPrincipal } from "../../src/modules/identity-access/application/principal-store";
import { POST as authLogin } from "../../src/pages/api/v1/auth/login";
import { POST as acknowledgeRoute } from "../../src/pages/api/v1/hr-payroll/payslips/[id]/acknowledge";
import { GET as payslipsRoute } from "../../src/pages/api/v1/hr-payroll/payslips/index";
import { GET as payslipRoute } from "../../src/pages/api/v1/hr-payroll/payslips/[id]";
import { GET as exportRoute } from "../../src/pages/api/v1/hr-payroll/payslips/export";
import { POST as noteRoute } from "../../src/pages/api/v1/hr-payroll/payslips/[id]/notes";
import { POST as setupInitialize } from "../../src/pages/api/v1/setup/initialize";

const OWNER_PASSWORD = randomBytes(12).toString("hex") + "-Aa1!";
const BASE = "/api/v1/hr-payroll";
/** Nine digits before the point, so that no uuid or timestamp contains them. */
const CANARY = "918273645.5173";
const CANARY_DIGITS = "918273645";
const CANARY_NET_DIGITS = "918273423";
const NOTE = "Invented Quillfeather correction of the meal allowance.";

const ADDENDUM_ENV: Record<string, string> = {
  HR_PAYROLL_DPIA_ADDENDUM_REF: "invented-test-deployment",
  HR_PAYROLL_DPIA_ADDENDUM_APPROVED_ON: "2026-01-02",
  HR_PAYROLL_DPIA_ADDENDUM_SHA256: "a".repeat(64),
  HR_PAYROLL_DPIA_ADOPTED_VERSION: addendumGate.PAYROLL_DPIA_VERSION
};

type Envelope = {
  success: boolean;
  data?: Record<string, unknown>;
  error?: { code: string; message: string };
};
type Answer = { status: number; body: Envelope };
type Person = { token: string; userId: string; profileId: string };
type Employee = Person & { employmentId: string };
type Slip = {
  id: string;
  employmentId?: string;
  totals: Record<string, string>;
  releasedAt: string | null;
  acknowledgedAt: string | null;
  runReversed: boolean;
};

let tenantId = "";
let counter = 0;
let handlerReady = false;
let priorEnv: Record<string, string | undefined> = {};

const admin = () => getHandlerAdminSql();

async function bootstrap(): Promise<void> {
  const loginIdentifier = "payslip-owner@example.com";
  const setup = await invoke<{ data: { tenantId: string } }>(setupInitialize, {
    method: "POST",
    path: "/api/v1/setup/initialize",
    headers: { "content-type": "application/json" },
    body: {
      tenantName: "Invented Payslip Co",
      tenantCode: "invented-payslip",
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

const firstId = async (rows: Promise<unknown>) =>
  ((await rows) as { id: string }[])[0]!.id;

async function seedPerson(
  permissions: readonly string[] = [],
  options: {
    profileId?: string;
    enrolled?: boolean;
    steppedUp?: boolean;
  } = {}
): Promise<Person> {
  const { enrolled = true, steppedUp = true } = options;
  const sql = admin();
  const tag = `payslip-person-${(counter += 1)}`;
  const profileId =
    options.profileId ??
    (await firstId(sql`
      INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
      VALUES (${tenantId}, 'person', ${`User ${tag}`}) RETURNING id`));
  const identityId = await firstId(sql`
    INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${tenantId}, ${profileId}, ${`${tag}@example.com`}, 'x') RETURNING id`);
  const userId = await firstId(sql`
    INSERT INTO awcms_tenant_users (tenant_id, identity_id)
    VALUES (${tenantId}, ${identityId}) RETURNING id`);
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
      VALUES (${principalId}, 'totp', 'ciphertext-not-read', 'active', -1,
              now())`;
  }
  await sql`
    INSERT INTO awcms_sessions
      (tenant_id, identity_id, token_hash, expires_at, assurance_level,
       last_authenticated_at, stepped_up_at, stepped_up_method)
    VALUES (${tenantId}, ${identityId}, ${hashSessionToken(token)},
            now() + interval '8 hours', ${steppedUp ? "aal2" : "aal1"}, now(),
            ${steppedUp ? new Date() : null}, ${steppedUp ? "totp" : null})`;

  if (permissions.length > 0) {
    const roleId = await firstId(sql`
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

      expect(seeded).toHaveLength(1);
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

/** An employment linked to a login of its own. */
async function seedEmployee(
  permissions: readonly string[] = []
): Promise<Employee> {
  const person = await seedPerson(permissions);
  const employmentId = await firstId(admin()`
    INSERT INTO awcms_hr_employments
      (tenant_id, profile_id, employee_no, hired_on, tenant_user_id)
    VALUES (${tenantId}, ${person.profileId}, ${`P-${(counter += 1)}`},
            '2025-01-01', ${person.userId})
    RETURNING id`);

  return { ...person, employmentId };
}

function asPayrollActor<T>(
  actor: string,
  write: (tx: Bun.TransactionSQL) => Promise<T>
): Promise<T> {
  return admin().begin(async (tx) => {
    await tx`SELECT set_config('awcms.hr_payroll.actor_user_id', ${actor}, true)`;

    return await write(tx);
  }) as Promise<T>;
}

/** A calculated run: canary pay and two other kinds for each employment. */
async function seedRun(employees: readonly Employee[]): Promise<string> {
  const month = `${2200 + (counter += 1)}-01`;
  const actor = (await seedPerson()).userId;

  return await asPayrollActor(actor, async (tx) => {
    const periodId = await firstId(tx`
      INSERT INTO awcms_hr_payroll_periods
        (tenant_id, period_key, starts_on, ends_on, pay_date)
      VALUES (${tenantId}, ${month}, ${`${month}-01`}::date,
              ${`${month}-28`}::date, ${`${month}-28`}::date)
      RETURNING id`);
    const runId = await firstId(tx`
      INSERT INTO awcms_hr_payroll_runs (tenant_id, period_id, kind, currency_code)
      VALUES (${tenantId}, ${periodId}, 'regular', 'XTS')
      RETURNING id`);

    for (const employee of employees) {
      for (const [kind, code, amount] of [
        ["earning", "base_pay", CANARY],
        ["withholding", "sample_tax", "222.2200"],
        ["employer_contribution", "sample_fund", "333.3300"]
      ] as const) {
        await tx`
          INSERT INTO awcms_hr_payroll_run_lines
            (tenant_id, run_id, employment_id, element_kind, element_code,
             amount, basis)
          VALUES (${tenantId}, ${runId}, ${employee.employmentId}, ${kind},
                  ${code}, ${amount}::numeric, 'fixed')`;
      }
    }

    await tx`UPDATE awcms_hr_payroll_runs SET status = 'calculated' WHERE id = ${runId}`;
    await recordCalculation(tx, runId);

    return runId;
  });
}

async function advanceRun(
  runId: string,
  to: "finalized" | "paid"
): Promise<void> {
  const [run] = (await admin()`
    SELECT status FROM awcms_hr_payroll_runs WHERE id = ${runId}
  `) as { status: string }[];
  const steps = [
    ["approved", "approved_revision = calculation_revision,"],
    ["finalized", "finalized_revision = calculation_revision,"],
    ["paid", ""]
  ] as const;
  const done = steps.findIndex(([status]) => status === run!.status);

  for (const [status, column] of steps.slice(done + 1)) {
    const actor = (await seedPerson()).userId;

    await asPayrollActor(actor, async (tx) => {
      await tx.unsafe(
        `UPDATE awcms_hr_payroll_runs SET ${column} status = '${status}'
         WHERE id = '${runId}'`
      );
    });

    if (status === to) return;
  }
}

async function slipIdOf(runId: string, employee: Employee): Promise<string> {
  return await firstId(admin()`
    SELECT id FROM awcms_hr_payslips
    WHERE run_id = ${runId} AND employment_id = ${employee.employmentId}`);
}

function call(
  handler: Parameters<typeof invoke>[0],
  method: "GET" | "POST",
  path: string,
  person: Person,
  options: {
    id?: string;
    query?: string;
    body?: unknown;
    key?: string;
  } = {}
): Promise<Answer> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "x-awcms-tenant-id": tenantId,
    authorization: `Bearer ${person.token}`
  };

  if (method === "POST") {
    headers["idempotency-key"] = options.key ?? crypto.randomUUID();
  }

  return invoke<Envelope>(handler, {
    method,
    path: `${BASE}/${path}${options.query ? `?${options.query}` : ""}`,
    headers,
    body: options.body,
    params: options.id ? { id: options.id } : undefined,
    locals: { correlationId: "corr-961" }
  });
}

const mine = (person: Person) =>
  call(payslipsRoute, "GET", "payslips", person, { query: "mine=true" });
const acknowledge = (person: Person, id: string) =>
  call(acknowledgeRoute, "POST", `payslips/${id}/acknowledge`, person, { id });
const ofRun = (person: Person, runId: string) =>
  call(payslipsRoute, "GET", "payslips", person, { query: `runId=${runId}` });
const one = (person: Person, id: string) =>
  call(payslipRoute, "GET", `payslips/${id}`, person, { id });
const exportRun = (person: Person, runId: string) =>
  call(exportRoute, "GET", "payslips/export", person, {
    query: `runId=${runId}`
  });
const addNote = (
  person: Person,
  id: string,
  key?: string,
  body: unknown = { note: NOTE }
) => call(noteRoute, "POST", `payslips/${id}/notes`, person, { id, key, body });

const slips = (answer: Answer) => answer.body.data!.payslips as Slip[];
const refusalOf = (answer: Answer) => [answer.status, answer.body.error?.code];

async function audits(
  action: string
): Promise<{ severity: string; text: string }[]> {
  return (await admin()`
    SELECT severity, row_to_json(e)::text AS text FROM awcms_audit_events e
    WHERE tenant_id = ${tenantId} AND action = ${action}
    ORDER BY created_at
  `) as { severity: string; text: string }[];
}

async function everyAuditRow(): Promise<string> {
  const rows = (await admin()`
    SELECT row_to_json(e)::text AS text FROM awcms_audit_events e
    WHERE tenant_id = ${tenantId}
  `) as { text: string }[];

  return rows.map((row) => row.text).join("\n");
}

const suite = integrationEnabled ? describe : describe.skip;

suite("payslips (Issue #961)", () => {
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
    Object.assign(process.env, ADDENDUM_ENV);
    await resetHandlerDatabase();
    await bootstrap();
  });

  test("finalizing derives payslips no employee sees yet; recording the payment releases each to its own employee", async () => {
    if (!handlerReady) return;
    const alice = await seedEmployee();
    const bob = await seedEmployee();
    const operator = await seedPerson(["hr_payroll.payslips.read"]);
    const runId = await seedRun([alice, bob]);

    expect(slips(await ofRun(operator, runId))).toEqual([]);

    await advanceRun(runId, "finalized");

    const derived = slips(await ofRun(operator, runId));
    const aliceSlip = await slipIdOf(runId, alice);
    const bobSlip = await slipIdOf(runId, bob);

    expect(derived.map((slip) => slip.id).sort()).toEqual(
      [aliceSlip, bobSlip].sort()
    );
    expect(derived[0]!.totals).toEqual({
      gross: CANARY,
      deductions: "0.0000",
      withholding: "222.2200",
      employerContributions: "333.3300",
      recoveries: "0.0000",
      net: "918273423.2973"
    });
    expect(derived.map((slip) => slip.releasedAt)).toEqual([null, null]);
    expect(slips(await mine(alice))).toEqual([]);
    expect(refusalOf(await one(alice, aliceSlip))).toEqual([
      404,
      "RESOURCE_NOT_FOUND"
    ]);

    await advanceRun(runId, "paid");

    // The list of a run is for a role, never for somebody it pays.
    expect((await ofRun(alice, runId)).status).toBe(403);

    const listed = slips(await mine(alice));

    expect(listed.map((slip) => slip.id)).toEqual([aliceSlip]);
    expect(listed[0]!.releasedAt).not.toBeNull();

    const detail = (await one(alice, aliceSlip)).body.data!;
    const lines = detail.lines as Record<string, unknown>[];

    expect(lines.map((line) => line.elementCode).sort()).toEqual([
      "base_pay",
      "sample_fund",
      "sample_tax"
    ]);
    expect(Object.keys(lines[0]!).sort()).toEqual([
      "amount",
      "basis",
      "claimOpenNow",
      "elementCode",
      "elementKind",
      "units",
      "workedMinutes"
    ]);

    // Another person's payslip and one that does not exist answer alike.
    const others = await one(alice, bobSlip);
    const unknown = await one(alice, crypto.randomUUID());

    expect(others.status).toBe(404);
    expect(others.body.error).toEqual(unknown.body.error!);
    expect(slips(await mine(bob)).map((slip) => slip.id)).toEqual([bobSlip]);
  });

  test("a link moved to another login moves the payslips with it, and none is left behind", async () => {
    if (!handlerReady) return;
    const alice = await seedEmployee();
    const second = await seedPerson([], { profileId: alice.profileId });
    const runId = await seedRun([alice]);
    await advanceRun(runId, "paid");
    const id = await slipIdOf(runId, alice);

    await admin()`
      UPDATE awcms_hr_employments SET tenant_user_id = ${second.userId}
      WHERE id = ${alice.employmentId}`;

    expect((await one(second, id)).status).toBe(200);
    // No link and no role: not even the empty list.
    expect((await mine(alice)).status).toBe(403);
  });

  test("an employee acknowledges their own released payslip once", async () => {
    if (!handlerReady) return;
    const permission = ["hr_payroll.payslip_acknowledgements.create"];
    const alice = await seedEmployee(permission);
    const bob = await seedEmployee(permission);
    const carol = await seedEmployee();
    const runId = await seedRun([alice, bob, carol]);
    await advanceRun(runId, "finalized");
    const aliceSlip = await slipIdOf(runId, alice);

    expect((await acknowledge(alice, aliceSlip)).status).toBe(404);

    await advanceRun(runId, "paid");

    expect((await acknowledge(bob, aliceSlip)).status).toBe(404);
    // A write does not come from the ownership grant.
    expect(
      (await acknowledge(carol, await slipIdOf(runId, carol))).status
    ).toBe(403);

    const first = await acknowledge(alice, aliceSlip);
    const again = await acknowledge(alice, aliceSlip);

    expect(first.status).toBe(200);
    expect(Object.keys(first.body.data!).sort()).toEqual([
      "acknowledgedAt",
      "id",
      "masked",
      "releasedAt"
    ]);
    expect(again.body.data).toEqual(first.body.data!);
    expect(await audits("hr_payroll.payslip.acknowledged")).toHaveLength(1);
  });

  test("the database refuses to rewrite or remove a payslip or a note", async () => {
    if (!handlerReady) return;
    const alice = await seedEmployee();
    const writer = await seedPerson(["hr_payroll.payslip_notes.create"]);
    const runId = await seedRun([alice]);
    await advanceRun(runId, "paid");
    const id = await slipIdOf(runId, alice);
    expect((await addNote(writer, id)).status).toBe(201);
    const actor = (await seedPerson()).userId;

    for (const [statement, refusal] of [
      [
        "UPDATE awcms_hr_payslips SET net_total = 1, gross_total = 1",
        /immutable/
      ],
      [
        "UPDATE awcms_hr_payslips SET released_at = now() + interval '1 day'",
        /released once/
      ],
      ["UPDATE awcms_hr_payslips SET released_at = NULL", /released once/],
      ["UPDATE awcms_hr_payslips SET acknowledged_at = now()", /only the/],
      ["DELETE FROM awcms_hr_payslips", /never deleted/],
      [
        "UPDATE awcms_hr_payslip_notes SET correction_note = 'rewritten'",
        /never changed or removed/
      ],
      ["DELETE FROM awcms_hr_payslip_notes", /never changed or removed/],
      [
        `INSERT INTO awcms_hr_payslips (tenant_id, run_id, employment_id, net_total)
         VALUES ('${tenantId}', '${runId}', '${alice.employmentId}', 1)`,
        /written by the database only/
      ]
    ] as const) {
      await expect(
        asPayrollActor(actor, async (tx) => {
          await tx.unsafe(statement);
        })
      ).rejects.toThrow(refusal);
    }

    // The TRUNCATE guard lets a superuser through (an operator act), and the
    // fixtures connect as one: ask as the runtime role, given the privilege
    // it does not hold for this one transaction, which rolls back.
    await expect(
      asPayrollActor(actor, async (tx) => {
        await tx.unsafe(
          "GRANT TRUNCATE ON awcms_hr_payslips, awcms_hr_payslip_notes TO awcms_app"
        );
        await tx.unsafe("SET LOCAL ROLE awcms_app");
        await tx.unsafe("TRUNCATE awcms_hr_payslips, awcms_hr_payslip_notes");
      })
    ).rejects.toThrow(/never deleted/);
    expect(await slipIdOf(runId, alice)).toBe(id);
  });

  test("a correction is an appended note: the payslip does not change, and nobody annotates their own", async () => {
    if (!handlerReady) return;
    const permission = [
      "hr_payroll.payslip_notes.create",
      "hr_payroll.payslips.read"
    ];
    const alice = await seedEmployee();
    const writer = await seedPerson(permission);
    const aliceAsWriter = await seedPerson(permission, {
      profileId: alice.profileId
    });
    const stale = await seedPerson(permission, { steppedUp: false });
    const runId = await seedRun([alice]);
    await advanceRun(runId, "finalized");
    const id = await slipIdOf(runId, alice);

    expect(refusalOf(await addNote(writer, id))).toEqual([
      409,
      "PAYSLIP_NOT_RELEASED"
    ]);
    await advanceRun(runId, "paid");
    expect(refusalOf(await addNote(aliceAsWriter, id))).toEqual([
      403,
      "OWN_PAYSLIP_FORBIDDEN"
    ]);
    expect(refusalOf(await addNote(stale, id))).toEqual([
      403,
      "STEP_UP_REQUIRED"
    ]);
    expect(
      (await addNote(writer, id, undefined, { note: "x\ny" })).status
    ).toBe(400);

    const before = (await one(alice, id)).body.data!;
    const key = crypto.randomUUID();
    const added = await addNote(writer, id, key);

    expect(added.status).toBe(201);
    expect(Object.keys(added.body.data!).sort()).toEqual([
      "createdAt",
      "id",
      "masked",
      "payslipId"
    ]);
    expect((await addNote(writer, id, key)).body.data).toEqual(
      added.body.data!
    );

    const after = (await one(alice, id)).body.data!;

    expect(after.totals).toEqual(before.totals);
    expect(after.lines).toEqual(before.lines);
    expect(after.notes).toEqual([
      {
        id: added.body.data!.id,
        note: NOTE,
        createdAt: added.body.data!.createdAt
      }
    ]);
    expect(
      ((await one(writer, id)).body.data!.notes as { createdBy: string }[])[0]!
        .createdBy
    ).toBe(writer.userId);

    const [stored] = (await admin()`
      SELECT response_body::text AS body FROM awcms_idempotency_keys
      WHERE tenant_id = ${tenantId} AND idempotency_key = ${key}
    `) as { body: string }[];

    expect(stored!.body).not.toContain("Quillfeather");
    expect(stored!.body).not.toContain(CANARY_DIGITS);
    expect(await audits("hr_payroll.payslip.note_added")).toHaveLength(1);
    expect(await everyAuditRow()).not.toContain("Quillfeather");

    for (let count = 1; count < 20; count += 1) {
      expect((await addNote(writer, id)).status).toBe(201);
    }

    expect(refusalOf(await addNote(writer, id))).toEqual([
      409,
      "PAYSLIP_NOTE_LIMIT"
    ]);
  });

  test("every export is recorded, needs an enrolled factor and a fresh step-up, and no amount reaches an audit row or a log line", async () => {
    if (!handlerReady) return;
    const alice = await seedEmployee(["hr_payroll.payslips.read"]);
    const exporter = await seedPerson(["hr_payroll.payslips.export"]);
    const stale = await seedPerson(["hr_payroll.payslips.export"], {
      steppedUp: false
    });
    const plain = await seedPerson(["hr_payroll.payslips.export"], {
      enrolled: false,
      steppedUp: false
    });
    const runId = await seedRun([alice]);
    const lines: string[] = [];
    const methods = ["log", "info", "warn", "error", "debug"] as const;
    const originals = methods.map((name) => console[name]);

    for (const name of methods) {
      console[name] = (...parts: unknown[]) => {
        lines.push(parts.map((part) => Bun.inspect(part)).join(" "));
      };
    }

    try {
      await advanceRun(runId, "paid");
      const id = await slipIdOf(runId, alice);

      expect(refusalOf(await exportRun(plain, runId))).toEqual([
        403,
        "MFA_ENROLMENT_REQUIRED"
      ]);
      expect(refusalOf(await exportRun(stale, runId))).toEqual([
        403,
        "STEP_UP_REQUIRED"
      ]);
      expect(await audits("sensitive_read.export")).toHaveLength(0);

      for (let count = 0; count < 2; count += 1) {
        const answer = await exportRun(exporter, runId);

        expect(answer.status).toBe(200);
        expect(slips(answer).map((slip) => slip.id)).toEqual([id]);
      }

      const exports = await audits("sensitive_read.export");

      expect(exports.map((row) => row.severity)).toEqual([
        "warning",
        "warning"
      ]);
      expect(exports[0]!.text).toContain(id);

      // Reading one's own pay is not recorded, also for a role holder; reading
      // another person's is.
      expect((await mine(alice)).status).toBe(200);
      expect((await one(alice, id)).body.data!.lines).toBeDefined();
      expect(await audits("sensitive_read.payslip")).toHaveLength(0);

      const reader = await seedPerson(["hr_payroll.payslips.read"]);
      const read = await one(reader, id);

      expect(read.status).toBe(200);
      expect(read.body.data!.lines).toBeUndefined();
      expect(await audits("sensitive_read.payslip")).toHaveLength(1);

      const rows = await everyAuditRow();

      expect(rows).not.toContain(CANARY_DIGITS);
      expect(rows).not.toContain(CANARY_NET_DIGITS);
    } finally {
      methods.forEach((name, index) => {
        console[name] = originals[index]!;
      });
    }

    expect(lines.join("\n")).not.toContain(CANARY_DIGITS);
  });

  test("when a read or an export cannot be recorded, nothing is returned", async () => {
    if (!handlerReady) return;
    const alice = await seedEmployee();
    const operator = await seedPerson([
      "hr_payroll.payslips.read",
      "hr_payroll.payslips.export"
    ]);
    const runId = await seedRun([alice]);
    await advanceRun(runId, "paid");
    const id = await slipIdOf(runId, alice);

    await admin()`
      ALTER TABLE awcms_audit_events ADD CONSTRAINT hr_payroll_test_probe
      CHECK (action NOT LIKE 'sensitive_read.%') NOT VALID`;

    try {
      for (const read of [
        () => ofRun(operator, runId),
        () => one(operator, id),
        () => exportRun(operator, runId)
      ]) {
        const answer = await read().catch(() => null);

        if (answer) {
          expect(answer.status).toBeGreaterThanOrEqual(500);
          expect(JSON.stringify(answer.body)).not.toContain(CANARY_DIGITS);
        }
      }
    } finally {
      await admin()`
        ALTER TABLE awcms_audit_events DROP CONSTRAINT hr_payroll_test_probe`;
    }
  });
});
