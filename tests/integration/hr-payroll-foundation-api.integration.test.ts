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
 *   * a salary leaves through ONE route. It is in no list, no receipt, no
 *     replay, no stored idempotency body, no audit row and no log line;
 *   * every read of compensation is audited, and when the audit row cannot be
 *     written nothing is returned;
 *   * relaxing the segregation mode needs a fresh step-up, tightening does not;
 *   * the lines of a run need their own permission, every read of a run and of its
 *     lines is audited, and a caller confined to one office gets no pay at all;
 *   * a support session and a machine credential get nothing from any route,
 *     whatever role they were given;
 *   * an amount in a row that a constraint refuses does not reach the server log;
 *   * privacy acceptance (Issue #1450), for the routes that exist: the masked
 *     receipts match the published contract, every stored idempotency row is read
 *     back, and a canary salary is searched for in every table, log line and
 *     refusal. Routes that calculate, approve or pay a run, payout accounts and
 *     payslips are not built (#958 to #961), so nothing here covers them;
 *   * a pay rule version is drafted by one person and published by another, who
 *     names the revision and decides on every affected run that is finalized by then
 *     (Issue #958).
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
import { seedLiveSupportGrant } from "./support-grant-fixture";
import {
  createContractValidator,
  loadBundledContract
} from "../../scripts/api-contract-lint";
import { REPO_ROOT, listFilesRecursive } from "../../scripts/lib/repo-files";
import {
  generateSessionToken,
  hashSessionToken
} from "../../src/lib/auth/session-token";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { sanitizeErrorForLog } from "../../src/lib/logging/error-sanitizer";
import { log } from "../../src/lib/logging/logger";
import * as addendumGate from "../../src/modules/_shared/payroll-dpia-addendum-gate";
import { COMPENSATION_RECEIPT_KEYS } from "../../src/modules/hr-payroll/application/hr-payroll-compensation-receipt";
import { hrPayrollModule } from "../../src/modules/hr-payroll/module";
import { grantRolePolicy } from "../../src/modules/identity-access/application/access-policy-writer";
import { issueMachineCredential } from "../../src/modules/identity-access/application/machine-credential-directory";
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
import { POST as voidPeriodRoute } from "../../src/pages/api/v1/hr-payroll/periods/[id]/void";
import {
  GET as readPolicy,
  PUT as writePolicy
} from "../../src/pages/api/v1/hr-payroll/sod-policy";
import { POST as publishTypeRoute } from "../../src/pages/api/v1/hr-payroll/deduction-types/[id]/publish";
import { POST as retireTypeRoute } from "../../src/pages/api/v1/hr-payroll/deduction-types/[id]/retire";
import {
  GET as listTypes,
  POST as draftTypeRoute
} from "../../src/pages/api/v1/hr-payroll/deduction-types/index";
import {
  GET as listRuleVersions,
  POST as draftRuleRoute
} from "../../src/pages/api/v1/hr-payroll/pay-rule-sets/[id]/versions/index";
import {
  GET as readRuleRoute,
  PUT as editRuleRoute
} from "../../src/pages/api/v1/hr-payroll/pay-rule-sets/[id]/versions/[versionId]";
import { GET as affectedRunsRoute } from "../../src/pages/api/v1/hr-payroll/pay-rule-sets/[id]/versions/[versionId]/affected-runs";
import { POST as publishRuleRoute } from "../../src/pages/api/v1/hr-payroll/pay-rule-sets/[id]/versions/[versionId]/publish";
import {
  GET as listRuleSets,
  POST as createRuleSetRoute
} from "../../src/pages/api/v1/hr-payroll/pay-rule-sets/index";
import { GET as readRun } from "../../src/pages/api/v1/hr-payroll/runs/[id]";
import { GET as readRunLines } from "../../src/pages/api/v1/hr-payroll/runs/[id]/lines";
import { GET as listRuns } from "../../src/pages/api/v1/hr-payroll/runs/index";
import { POST as setupInitialize } from "../../src/pages/api/v1/setup/initialize";

const OWNER_PASSWORD = randomBytes(12).toString("hex") + "-Aa1!";
const BASE = "/api/v1/hr-payroll";
/** Must never be found outside the one route that returns it. */
const AMOUNT = "98765.4321";
const PERSON = "Canary Quillfeather";
/**
 * The canary salary of the privacy tests. Nine digits before the point, so that a
 * uuid, a hash or a timestamp cannot contain them by chance.
 */
const CANARY = "918273645.5173";
const CANARY_DIGITS = "918273645";
const FUTURE = "2099-01-01";

const ALL = (hrPayrollModule.permissions ?? []).map(
  (permission) => `hr_payroll.${permission.activityCode}.${permission.action}`
);

const ADDENDUM_ENV: Record<string, string> = {
  HR_PAYROLL_DPIA_ADDENDUM_REF: "invented-test-deployment",
  HR_PAYROLL_DPIA_ADDENDUM_APPROVED_ON: "2026-01-02",
  HR_PAYROLL_DPIA_ADDENDUM_SHA256: "a".repeat(64),
  HR_PAYROLL_DPIA_ADOPTED_VERSION: addendumGate.PAYROLL_DPIA_VERSION
};

type Envelope = {
  success: boolean;
  data?: Record<string, unknown>;
  error?: { code: string; message: string; details?: unknown };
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

/** An open period outside the months the tests name, so it counts nowhere. */
async function seedPeriod(
  month = `${2200 + (counter += 1)}-01`
): Promise<string> {
  const actor = await seedPerson([]);

  return await admin().begin(async (tx) => {
    await tx`SELECT set_config('awcms.hr_payroll.actor_user_id', ${actor.userId}, true)`;
    const rows = (await tx`
      INSERT INTO awcms_hr_payroll_periods
        (tenant_id, period_key, starts_on, ends_on, pay_date)
      VALUES (${tenantId}, ${month}, ${`${month}-01`}::date,
              ${`${month}-28`}::date, ${`${month}-28`}::date)
      RETURNING id`) as { id: string }[];

    return rows[0]!.id;
  });
}

/** A calculated run that pays `employmentId`, prepared by somebody else. */
async function seedRun(
  employmentId?: string,
  periodId?: string,
  amount = AMOUNT
): Promise<{ runId: string; lineId: string; actor: string }> {
  const payee = employmentId ?? (await seedEmployment());
  const period = periodId ?? (await seedPeriod());
  const actor = (await seedPerson([])).userId;

  return await admin().begin(async (tx) => {
    await tx`SELECT set_config('awcms.hr_payroll.actor_user_id', ${actor}, true)`;
    const runs = (await tx`
      INSERT INTO awcms_hr_payroll_runs (tenant_id, period_id, kind, currency_code)
      VALUES (${tenantId}, ${period}, 'regular', 'XTS')
      RETURNING id`) as { id: string }[];
    const runId = runs[0]!.id;
    const lines = (await tx`
      INSERT INTO awcms_hr_payroll_run_lines
        (tenant_id, run_id, employment_id, element_kind, element_code, amount, basis)
      VALUES (${tenantId}, ${runId}, ${payee}, 'earning', 'base_pay',
              ${amount}::numeric, 'fixed')
      RETURNING id`) as { id: string }[];
    await tx`UPDATE awcms_hr_payroll_runs SET status = 'calculated' WHERE id = ${runId}`;

    return { runId, lineId: lines[0]!.id, actor };
  });
}

/** A draft of its own code, by somebody else, whatever the switch says. */
async function seedDraftType(): Promise<string> {
  const actor = (await seedPerson([])).userId;

  return await admin().begin(async (tx) => {
    await tx`SELECT set_config('awcms.hr_payroll.actor_user_id', ${actor}, true)`;
    const rows = (await tx`
      INSERT INTO awcms_hr_payroll_deduction_types
        (tenant_id, code, legal_ground, evidence_scope)
      VALUES (${tenantId}, ${`seeded_${(counter += 1)}`}, 'Invented Act', 'line')
      RETURNING id`) as { id: string }[];

    return rows[0]!.id;
  });
}

/** A finalized run of an invented month, approved by a second person. */
async function seedFinalizedRun(
  month: string
): Promise<{ runId: string; periodId: string }> {
  const periodId = await seedPeriod(month);
  const { runId } = await seedRun(undefined, periodId);
  const approver = (await seedPerson([])).userId;

  await admin().begin(async (tx) => {
    await tx`SELECT set_config('awcms.hr_payroll.actor_user_id', ${approver}, true)`;
    await tx`
      UPDATE awcms_hr_payroll_runs SET status = 'approved', approved_revision = 1
      WHERE id = ${runId}`;
    await tx`
      UPDATE awcms_hr_payroll_runs SET status = 'finalized', finalized_revision = 1
      WHERE id = ${runId}`;
  });

  return { runId, periodId };
}

type Rule = { setId: string; versionId: string };

/** A pay rule set of its own code with one draft, by somebody else. */
async function seedRule(
  options: { author?: string; parameters?: Record<string, unknown> } = {}
): Promise<Rule> {
  const author = options.author ?? (await seedPerson([])).userId;
  const parameters = options.parameters ?? { rate: "0.5" };

  return await admin().begin(async (tx) => {
    await tx`SELECT set_config('awcms.hr_payroll.actor_user_id', ${author}, true)`;
    const sets = (await tx`
      INSERT INTO awcms_hr_pay_rule_sets (tenant_id, code, selection_basis)
      VALUES (${tenantId}, ${`seeded-${(counter += 1)}`}, 'work_period')
      RETURNING id`) as { id: string }[];
    const versions = (await tx`
      INSERT INTO awcms_hr_pay_rule_versions
        (tenant_id, rule_set_id, calculation_kind, parameters,
         result_rounding_mode, result_rounding_unit, effective_from, citation)
      VALUES (${tenantId}, ${sets[0]!.id}, 'percent', ${parameters}::jsonb,
              'down', 1, ${FUTURE}::date, 'Invented clause 1')
      RETURNING id`) as { id: string }[];

    return { setId: sets[0]!.id, versionId: versions[0]!.id };
  });
}

/** The user behind a session, or somebody else for a caller without one. */
async function callerOf(token: string | null): Promise<string> {
  const rows = (await admin()`
    SELECT u.id FROM awcms_sessions s
    JOIN awcms_tenant_users u
      ON u.tenant_id = s.tenant_id AND u.identity_id = s.identity_id
    WHERE s.token_hash = ${hashSessionToken(token ?? "")}`) as { id: string }[];

  return rows[0]?.id ?? (await seedPerson([])).userId;
}

/** Confines a person to the head office, as an access administrator would. */
async function confineToOffice(userId: string): Promise<void> {
  await admin()`
    INSERT INTO awcms_business_scope_assignments
      (tenant_id, tenant_user_id, scope_type, scope_id,
       granted_by_tenant_user_id, effective_from)
    SELECT ${tenantId}, ${userId}, 'office', o.id, ${userId},
           now() - interval '1 minute'
    FROM awcms_offices o WHERE o.tenant_id = ${tenantId} LIMIT 1`;
}

/** Turns every tenant-wide grant of a person into one for the head office. */
async function scopeGrantsToOffice(userId: string): Promise<void> {
  await admin().begin(async (tx) => {
    // A grant is never rewritten in production; here it only sets the scene.
    await tx`SET LOCAL session_replication_role = replica`;
    const scoped = (await tx`
      UPDATE awcms_access_policies p SET scope_type = 'office', scope_id = o.id
      FROM awcms_offices o
      WHERE o.tenant_id = p.tenant_id AND p.tenant_id = ${tenantId}
        AND p.tenant_user_id = ${userId}
      RETURNING p.id`) as unknown[];
    expect(scoped).toHaveLength(1);
  });
}

/** A real credential of a service account that holds every payroll permission. */
async function seedMachineCredential(): Promise<string> {
  const account = await seedPerson(ALL);
  const issuer = await seedPerson([]);
  const issued = await withTenantOrThrow(
    getHandlerDatabaseClient(),
    tenantId,
    (tx) =>
      issueMachineCredential(
        tx,
        tenantId,
        issuer.userId,
        {
          name: "invented integration",
          tenantUserId: account.userId,
          allowedPermissionKeys: ALL,
          allowedWriteActions: ["create"],
          allowedIpCidrs: ["127.0.0.1/32"],
          expiresAt: new Date(Date.now() + 3_600_000)
        },
        new Date()
      )
  );

  if (issued.outcome !== "issued") throw new Error(issued.outcome);

  return issued.token;
}

type CallOptions = {
  body?: unknown;
  key?: string | null;
  query?: string;
  id?: string;
  versionId?: string;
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
    params: options.id
      ? {
          id: options.id,
          ...(options.versionId ? { versionId: options.versionId } : {})
        }
      : undefined,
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
    query: from && `cursor=${encodeURIComponent(from.cursor)}`
  });
const voidPeriod = (
  token: string | null,
  id: string,
  body: unknown = { reasonCode: "typed_wrong_dates" },
  key?: string | null
) =>
  call(voidPeriodRoute, "POST", `periods/${id}/void`, token, { id, key, body });
const runs = (token: string | null, query?: string) =>
  call(listRuns, "GET", "runs", token, { query });
const oneRun = (token: string | null, id: string) =>
  call(readRun, "GET", `runs/${id}`, token, { id });
const runLines = (token: string | null, id: string, query?: string) =>
  call(readRunLines, "GET", `runs/${id}/lines`, token, { id, query });
const types = (token: string | null, query?: string) =>
  call(listTypes, "GET", "deduction-types", token, { query });
const draftType = (
  token: string | null,
  extra: Record<string, unknown> = {},
  key?: string | null
) =>
  call(draftTypeRoute, "POST", "deduction-types", token, {
    key,
    body: {
      code: "staff_loan",
      legalGround: "Invented Act, article 1",
      evidenceScope: "line",
      ...extra
    }
  });
const publishType = (token: string | null, id: string, key?: string | null) =>
  call(publishTypeRoute, "POST", `deduction-types/${id}/publish`, token, {
    id,
    key
  });
const retireType = (token: string | null, id: string, key?: string | null) =>
  call(retireTypeRoute, "POST", `deduction-types/${id}/retire`, token, {
    id,
    key
  });
/** An invented rule: no scheme of any country has these numbers. */
const RULE = {
  calculationKind: "percent",
  parameters: { rate: "0.5" },
  resultRounding: { mode: "down", unit: "0.01" },
  effectiveFrom: FUTURE,
  citation: "Invented clause 1"
};
const ruleSets = (token: string | null, query?: string) =>
  call(listRuleSets, "GET", "pay-rule-sets", token, { query });
const createRuleSet = (
  token: string | null,
  extra: Record<string, unknown> = {},
  key?: string | null
) =>
  call(createRuleSetRoute, "POST", "pay-rule-sets", token, {
    key,
    body: { code: "sample-levy", selectionBasis: "work_period", ...extra }
  });
const ruleVersions = (token: string | null, id: string, query?: string) =>
  call(listRuleVersions, "GET", `pay-rule-sets/${id}/versions`, token, {
    id,
    query
  });
const draftRule = (
  token: string | null,
  id: string,
  extra: Record<string, unknown> = {},
  key?: string | null
) =>
  call(draftRuleRoute, "POST", `pay-rule-sets/${id}/versions`, token, {
    id,
    key,
    body: { ...RULE, ...extra }
  });
const ofRule = (rule: Rule) => ({ id: rule.setId, versionId: rule.versionId });
const rulePath = (rule: Rule) =>
  `pay-rule-sets/${rule.setId}/versions/${rule.versionId}`;
const readRule = (token: string | null, rule: Rule) =>
  call(readRuleRoute, "GET", rulePath(rule), token, ofRule(rule));
const editRule = (
  token: string | null,
  rule: Rule,
  extra: Record<string, unknown> = {},
  key?: string | null
) =>
  call(editRuleRoute, "PUT", rulePath(rule), token, {
    ...ofRule(rule),
    key,
    body: { revision: 1, ...RULE, ...extra }
  });
const affectedRuns = (token: string | null, rule: Rule) =>
  call(
    affectedRunsRoute,
    "GET",
    `${rulePath(rule)}/affected-runs`,
    token,
    ofRule(rule)
  );
const publishRule = (
  token: string | null,
  rule: Rule,
  body: Record<string, unknown> = {},
  key?: string | null
) =>
  call(publishRuleRoute, "POST", `${rulePath(rule)}/publish`, token, {
    ...ofRule(rule),
    key,
    body: { revision: 1, decisions: [], ...body }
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
    route: "periods/[id]/void POST",
    permission: "hr_payroll.periods.create",
    success: 200,
    run: async (token) => voidPeriod(token, await seedPeriod())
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
  },
  {
    route: "runs/index GET",
    permission: "hr_payroll.runs.read",
    success: 200,
    run: (token) => runs(token)
  },
  {
    route: "runs/[id] GET",
    permission: "hr_payroll.runs.read",
    success: 200,
    run: async (token) => oneRun(token, (await seedRun()).runId)
  },
  {
    route: "runs/[id]/lines GET",
    permission: "hr_payroll.run_lines.read",
    success: 200,
    run: async (token) => runLines(token, (await seedRun()).runId)
  },
  {
    route: "deduction-types/index GET",
    permission: "hr_payroll.deduction_types.read",
    success: 200,
    run: (token) => types(token)
  },
  {
    route: "deduction-types/index POST",
    permission: "hr_payroll.deduction_types.create",
    success: 201,
    run: (token) => draftType(token, { code: "refused_probe" })
  },
  {
    route: "deduction-types/[id]/publish POST",
    permission: "hr_payroll.deduction_types.publish",
    success: 200,
    run: async (token) => publishType(token, await seedDraftType())
  },
  {
    route: "deduction-types/[id]/retire POST",
    permission: "hr_payroll.deduction_types.publish",
    success: 200,
    run: async (token) => retireType(token, await seedDraftType())
  },
  {
    route: "pay-rule-sets/index GET",
    permission: "hr_payroll.rules.read",
    success: 200,
    run: (token) => ruleSets(token)
  },
  {
    route: "pay-rule-sets/index POST",
    permission: "hr_payroll.rules.create",
    success: 201,
    run: (token) => createRuleSet(token, { code: "refused-probe" })
  },
  {
    route: "pay-rule-sets/[id]/versions/index GET",
    permission: "hr_payroll.rules.read",
    success: 200,
    run: async (token) => ruleVersions(token, (await seedRule()).setId)
  },
  {
    route: "pay-rule-sets/[id]/versions/index POST",
    permission: "hr_payroll.rules.create",
    success: 201,
    run: async (token) => draftRule(token, (await seedRule()).setId)
  },
  {
    route: "pay-rule-sets/[id]/versions/[versionId] GET",
    permission: "hr_payroll.rules.read",
    success: 200,
    run: async (token) => readRule(token, await seedRule())
  },
  {
    route: "pay-rule-sets/[id]/versions/[versionId] PUT",
    permission: "hr_payroll.rules.create",
    success: 200,
    // Only the author edits, so the caller is the author.
    run: async (token) =>
      editRule(token, await seedRule({ author: await callerOf(token) }))
  },
  {
    route: "pay-rule-sets/[id]/versions/[versionId]/affected-runs GET",
    permission: "hr_payroll.rules.publish",
    success: 200,
    run: async (token) => affectedRuns(token, await seedRule())
  },
  {
    route: "pay-rule-sets/[id]/versions/[versionId]/publish POST",
    permission: "hr_payroll.rules.publish",
    success: 200,
    run: async (token) => publishRule(token, await seedRule())
  }
];

async function rowCounts(): Promise<unknown> {
  return (
    (await admin()`
      SELECT (SELECT count(*)::int FROM awcms_hr_compensation) AS versions,
             (SELECT count(*)::int FROM awcms_hr_compensation
              WHERE status <> 'proposed') AS decided,
             (SELECT count(*)::int FROM awcms_hr_payroll_periods
              WHERE period_key < '2200' OR status <> 'open') AS periods,
             (SELECT count(*)::int FROM awcms_hr_payroll_settings) AS settings,
             (SELECT count(*)::int FROM awcms_hr_payroll_deduction_types
              WHERE code NOT LIKE 'seeded%' OR status <> 'draft') AS types,
             (SELECT count(*)::int FROM awcms_hr_pay_rule_sets
              WHERE code NOT LIKE 'seeded%') AS rule_sets,
             (SELECT count(*)::int FROM awcms_hr_pay_rule_versions
              WHERE version > 1 OR revision > 1 OR status <> 'draft') AS rules,
             (SELECT count(*)::int FROM awcms_hr_payroll_rule_publications)
               AS publications,
             (SELECT count(*)::int FROM awcms_hr_payroll_rule_run_decisions)
               AS decisions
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

/** Nobody can insert this: the date was in the future when it was proposed. */
async function seedWaitingProposal(
  employmentId: string,
  proposer: string
): Promise<string> {
  return await admin().begin(async (tx) => {
    await tx`SET LOCAL session_replication_role = replica`;
    const rows = (await tx`
      INSERT INTO awcms_hr_compensation
        (tenant_id, employment_id, version, effective_from, pay_basis,
         base_amount, currency_code, proposed_by)
      VALUES (${tenantId}, ${employmentId}, 1, '2025-02-01', 'monthly', 1,
              'XTS', ${proposer})
      RETURNING id`) as { id: string }[];

    return rows[0]!.id;
  });
}

async function lockPeriod(id: string, actor: string): Promise<void> {
  await admin().begin(async (tx) => {
    await tx`SELECT set_config('awcms.hr_payroll.actor_user_id', ${actor}, true)`;
    await tx`UPDATE awcms_hr_payroll_periods SET status = 'locked' WHERE id = ${id}`;
  });
}

function captureConsole(): { lines: string[]; restore: () => void } {
  const lines: string[] = [];
  const methods = ["log", "info", "warn", "error", "debug"] as const;
  const originals = methods.map((name) => console[name]);

  for (const name of methods) {
    console[name] = (...parts: unknown[]) => {
      lines.push(parts.map((part) => Bun.inspect(part)).join(" "));
    };
  }

  return {
    lines,
    restore: () => {
      methods.forEach((name, index) => {
        console[name] = originals[index]!;
      });
    }
  };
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

  test("a caller confined to an office, or holding the permission for one office only, is refused on every route", async () => {
    if (!handlerReady) return;
    const maker = await seedPerson(ALL);
    const assigned = await seedPerson(ALL);
    await confineToOffice(assigned.userId);
    const scoped = await seedPerson(ALL);
    await scopeGrantsToOffice(scoped.userId);
    const proposal = (await propose(maker.token, await seedEmployment())).body
      .data!.id as string;
    const before = await rowCounts();

    for (const caller of [assigned, scoped]) {
      for (const entry of SURFACE) {
        const answer = await entry.run(caller.token, proposal);

        expect({
          route: entry.route,
          status: answer.status,
          code: answer.body.error?.code
        }).toEqual({
          route: entry.route,
          status: 403,
          code: "SCOPE_CONFINED"
        });
      }
    }

    expect(await rowCounts()).toEqual(before);
    // Nobody's separation of duties was relaxed, and the proposal still waits.
    expect((await policy(maker.token)).body.data!.mode).toBe("strict");
    expect((await readOne(maker.token, proposal)).body.data!.status).toBe(
      "proposed"
    );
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

  test("a support session with a live grant and every permission gets nothing, from any handler", async () => {
    if (!handlerReady) return;
    const hr = await seedPerson(ALL);
    const support = await seedPerson(ALL, { delegated: true });
    await seedLiveSupportGrant(admin(), tenantId, {
      support: support.userId,
      approver: hr.userId
    });
    const proposal = (await propose(hr.token, await seedEmployment())).body
      .data!.id as string;
    const before = await rowCounts();

    for (const entry of SURFACE) {
      const answer = await entry.run(support.token, proposal);

      expect([entry.route, answer.status, answer.body.error?.code]).toEqual([
        entry.route,
        403,
        "SUPPORT_SESSION_FORBIDDEN"
      ]);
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
  });

  test("a machine credential that names every permission gets nothing, from any handler", async () => {
    if (!handlerReady) return;
    const hr = await seedPerson(ALL);
    const machine = await seedMachineCredential();
    const proposal = (await propose(hr.token, await seedEmployment())).body
      .data!.id as string;
    const before = await rowCounts();

    for (const entry of SURFACE) {
      const answer = await entry.run(machine, proposal);

      expect([entry.route, answer.status]).toEqual([entry.route, 403]);
      expect(answer.body.data).toBeUndefined();
    }

    expect(await rowCounts()).toEqual(before);
  });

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
        "status",
        "version"
      ]);
      expect(proposed.body.data!.status).toBe("proposed");
      expect(proposed.body.data!.version).toBe(1);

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

    test("a proposal whose date passed while it waited is rejected, not approved", async () => {
      if (!handlerReady) return;
      const hr = await seedPerson(ALL);
      const boss = await seedPerson(ALL);
      const id = await seedWaitingProposal(await seedEmployment(), hr.userId);
      const answer = await approve(boss.token, id);

      expect([answer.status, answer.body.error?.code]).toEqual([
        409,
        "COMPENSATION_DATE_PASSED"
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
            (tenant_id, employment_id, version, effective_from, pay_basis,
             base_amount, currency_code, status, proposed_at, proposed_by,
             rejected_at, rejected_by)
          SELECT ${tenantId}, ${one}, 1 + n, DATE '2099-03-01' + n, 'monthly', 1,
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

  test("handler and trigger agree on today when the zone of the tenant is stored in lower case", async () => {
    if (!handlerReady) return;
    const hr = await seedPerson(ALL);

    for (const zone of ["Pacific/Kiritimati", "Etc/GMT+12", "Asia/Makassar"]) {
      await admin()`
        INSERT INTO awcms_tenant_settings (tenant_id, timezone)
        VALUES (${tenantId}, ${zone.toLowerCase()})
        ON CONFLICT (tenant_id) DO UPDATE SET timezone = EXCLUDED.timezone`;
      const day = (offset: number) =>
        new Intl.DateTimeFormat("en-CA", { timeZone: zone }).format(
          Date.now() - offset * 86_400_000
        );
      const employmentId = await seedEmployment();
      const late = await propose(hr.token, employmentId, {
        effectiveFrom: day(1)
      });

      expect([zone, late.status, late.body.error?.code]).toEqual([
        zone,
        400,
        "REASON_CODE_REQUIRED"
      ]);
      // The trigger judges this row again, so 201 means that both agree.
      const onTime = await propose(hr.token, employmentId, {
        effectiveFrom: day(0)
      });

      expect([zone, onTime.status]).toEqual([zone, 201]);
    }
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
        await voidPeriod(hr.token, crypto.randomUUID(), undefined, null),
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
      const { lines, restore } = captureConsole();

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
        restore();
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

    test("an amount in a row the database refuses unexpectedly does not reach a log", async () => {
      if (!handlerReady) return;
      const hr = await seedPerson(ALL);
      const employmentId = await seedEmployment();
      const { lines, restore } = captureConsole();
      let thrown: unknown = null;

      // A rule the store does not know, so its error is an unexpected 500.
      await admin()`
        ALTER TABLE awcms_hr_compensation ADD CONSTRAINT hr_payroll_test_probe
        CHECK (base_amount <> ${admin().unsafe(AMOUNT)}) NOT VALID`;

      try {
        const answer = await propose(hr.token, employmentId).catch(
          (error: unknown) => {
            thrown = error;
            return null;
          }
        );

        expect(answer).toBeNull();
      } finally {
        restore();
        await admin()`
          ALTER TABLE awcms_hr_compensation DROP CONSTRAINT hr_payroll_test_probe`;
      }

      const error = thrown as Error & { detail?: string; constraint?: string };

      // The canary is really there: PostgreSQL prints the row in DETAIL.
      expect(error.constraint).toBe("hr_payroll_test_probe");
      expect(error.detail).toContain(AMOUNT);

      // What the server prints for a handler that throws (Astro logs the stack,
      // else the message), what log() prints for a caught one, and our own lines.
      for (const text of [
        error.stack ?? "",
        error.message,
        String(error),
        JSON.stringify(sanitizeErrorForLog(error)),
        lines.join("\n")
      ]) {
        expect(text).not.toContain("98765");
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

  describe("privacy acceptance (Issue #1450)", () => {
    test("the receipts of propose, approve and reject match the published contract, replays included", async () => {
      if (!handlerReady) return;
      const doc = await loadBundledContract();
      const receipt = createContractValidator(
        doc,
        "/components/schemas/HrPayrollCompensationReceipt"
      );
      const paths = (
        doc as {
          paths: Record<
            string,
            {
              post: {
                responses: Record<
                  string,
                  {
                    content: Record<
                      string,
                      { schema: { properties: { data: unknown } } }
                    >;
                  }
                >;
              };
            }
          >;
        }
      ).paths;

      // The three operations publish that schema and no other.
      for (const [path, status] of [
        ["compensation", "201"],
        ["compensation/{id}/approve", "200"],
        ["compensation/{id}/reject", "200"]
      ] as const) {
        const { schema } =
          paths[`/api/v1/hr-payroll/${path}`]!.post.responses[status]!.content[
            "application/json"
          ]!;

        expect(schema.properties.data).toEqual({
          $ref: "#/components/schemas/HrPayrollCompensationReceipt"
        });
      }

      const hr = await seedPerson(ALL);
      const boss = await seedPerson(ALL);
      const [proposeKey, approveKey, rejectKey] = [
        nextKey(),
        nextKey(),
        nextKey()
      ];
      const first = await seedEmployment();
      const second = await seedEmployment();
      const salary = { baseAmount: CANARY };
      const proposed = await propose(hr.token, first, salary, proposeKey);
      const other = await propose(hr.token, second, salary);
      const id = proposed.body.data!.id as string;
      const otherId = other.body.data!.id as string;
      const answers = [
        proposed,
        other,
        await approve(boss.token, id, approveKey),
        await reject(boss.token, otherId, rejectKey),
        await propose(hr.token, first, salary, proposeKey),
        await approve(boss.token, id, approveKey),
        await reject(boss.token, otherId, rejectKey)
      ];

      for (const answer of answers) {
        expect([200, 201]).toContain(answer.status);
        expect(receipt(answer.body.data)).toEqual({ valid: true, errors: "" });
        expect(JSON.stringify(answer.body)).not.toContain(CANARY_DIGITS);
      }

      // The schema is closed, so the check above means something.
      for (const extra of [
        { baseAmount: CANARY },
        { employmentId: first },
        { accountNumber: "0000000000" }
      ]) {
        expect(receipt({ ...answers[0]!.body.data, ...extra }).valid).toBe(
          false
        );
      }
    });

    test("no stored idempotency row of any payroll mutation holds an amount or account data", async () => {
      if (!handlerReady) return;
      const hr = await seedPerson(ALL);
      const boss = await seedPerson(ALL);
      const salary = { baseAmount: CANARY };
      const first = await seedEmployment();
      const second = await seedEmployment();
      const id = (await propose(hr.token, first, salary)).body.data!
        .id as string;
      const otherId = (await propose(hr.token, second, salary)).body.data!
        .id as string;
      const typeId = (await draftType(hr.token)).body.data!.id as string;
      const periodId = (await addPeriod(hr.token, "2098-02")).body.data!
        .id as string;
      const setId = (await createRuleSet(hr.token)).body.data!.id as string;
      const rule = {
        setId,
        versionId: (await draftRule(hr.token, setId)).body.data!.id as string
      };

      for (const answer of [
        await editRule(hr.token, rule),
        await publishRule(boss.token, rule, { revision: 2 }),
        await approve(boss.token, id),
        await reject(boss.token, otherId),
        await publishType(boss.token, typeId),
        await retireType(boss.token, typeId),
        await voidPeriod(hr.token, periodId),
        await setPolicy(hr.token, "relaxed")
      ]) {
        expect(answer.status).toBe(200);
      }

      const rows = (await admin()`
        SELECT request_scope, response_body, row_to_json(k)::text AS text
        FROM awcms_idempotency_keys k
        WHERE tenant_id = ${tenantId} AND request_scope LIKE 'hr_payroll%'
      `) as { request_scope: string; response_body: unknown; text: string }[];
      const root = "src/pages/api/v1/hr-payroll";
      const scopes = listFilesRecursive(root, {
        extensions: [".ts"],
        relativeTo: `${REPO_ROOT}/${root}`
      }).flatMap((file) =>
        [
          ...readFileSync(`${REPO_ROOT}/${root}/${file}`, "utf8").matchAll(
            /"(hr_payroll_[a-z_]+)"/g
          )
        ].map((match) => match[1]!)
      );

      // A new idempotent route has to be added above.
      expect([...new Set(rows.map((row) => row.request_scope))].sort()).toEqual(
        scopes.sort()
      );

      const keysOf = (value: unknown): string[] =>
        typeof value === "object" && value !== null
          ? Object.entries(value).flatMap(([key, child]) => [
              key,
              ...keysOf(child)
            ])
          : [];

      for (const row of rows) {
        expect(row.text).not.toContain(CANARY_DIGITS);
        expect(row.text).not.toContain("Quillfeather");
        expect(
          keysOf(row.response_body).filter((key) =>
            /amount|account|salary|gross|totals|^net/i.test(key)
          )
        ).toEqual([]);

        if (row.request_scope.startsWith("hr_payroll_compensation_")) {
          const { data } = row.response_body as { data: object };

          expect(["masked", ...COMPENSATION_RECEIPT_KEYS]).toEqual(
            expect.arrayContaining(Object.keys(data))
          );
          expect(row.text).not.toContain(first);
          expect(row.text).not.toContain(second);
        }
      }
    });

    test("a canary salary stays in the pay tables: no other table, log line or refusal holds it", async () => {
      if (!handlerReady) return;
      const priorLevel = process.env.LOG_LEVEL;
      const { lines, restore } = captureConsole();
      const refusals: Answer[] = [];

      process.env.LOG_LEVEL = "debug";

      try {
        log("info", "payroll_canary_capture_probe");

        const hr = await seedPerson(ALL);
        const boss = await seedPerson(ALL);
        const payee = await seedPerson(ALL);
        const salary = { baseAmount: CANARY };
        const employmentId = await seedEmployment();
        const own = await seedEmployment({ profileId: payee.profileId });
        const key = nextKey();
        const id = (await propose(hr.token, employmentId, salary, key)).body
          .data!.id as string;

        refusals.push(
          await propose(hr.token, employmentId, salary),
          await propose(
            hr.token,
            employmentId,
            { ...salary, effectiveFrom: "2099-02-01" },
            key
          ),
          await propose(hr.token, employmentId, {
            baseAmount: Number(CANARY)
          }),
          await propose(hr.token, employmentId, {
            ...salary,
            effectiveFrom: "2025-02-01"
          }),
          await propose(payee.token, own, salary),
          await approve(hr.token, id)
        );
        await approve(boss.token, id);
        refusals.push(await approve(boss.token, id));

        const period = (await addPeriod(hr.token, "2098-02")).body.data!
          .id as string;

        await lockPeriod(period, boss.userId);
        refusals.push(
          await propose(hr.token, employmentId, {
            ...salary,
            effectiveFrom: "2098-02-10"
          })
        );

        const { runId } = await seedRun(employmentId, undefined, CANARY);

        await list(hr.token);
        await readOne(hr.token, id);
        await runs(hr.token);
        await oneRun(hr.token, runId);
        await runLines(hr.token, runId);
      } finally {
        restore();
        if (priorLevel === undefined) delete process.env.LOG_LEVEL;
        else process.env.LOG_LEVEL = priorLevel;
      }

      expect(refusals.map((answer) => answer.status)).toEqual([
        409, 409, 400, 400, 403, 403, 409, 409
      ]);
      expect(JSON.stringify(refusals)).not.toContain(CANARY_DIGITS);
      expect(lines.join("\n")).toContain("payroll_canary_capture_probe");
      expect(lines.join("\n")).not.toContain(CANARY_DIGITS);

      // Every table of the schema, so that an audit, decision log, event or
      // outbox table added later is searched without being named here.
      const tables = (await admin()`
        SELECT tablename FROM pg_tables WHERE schemaname = 'public'
        ORDER BY tablename
      `) as { tablename: string }[];
      const holding: string[] = [];

      for (const { tablename } of tables) {
        const hit = (await admin().unsafe(
          `SELECT 1 FROM "${tablename}" AS r
           WHERE row_to_json(r)::text LIKE '%${CANARY_DIGITS}%' LIMIT 1`
        )) as unknown[];

        if (hit.length > 0) holding.push(tablename);
      }

      expect(holding).toEqual([
        "awcms_hr_compensation",
        "awcms_hr_payroll_run_lines",
        "awcms_hr_payroll_runs"
      ]);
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
      expect((await periods(hr.token, { cursor: "2098-03-01" })).status).toBe(
        400
      );

      const [event] = await audits("hr_payroll.period.created");

      expect(event!.severity).toBe("info");
      expect(event!.attributes).toEqual({ periodKey: "2098-02" });
    });
  });

  describe("voiding a period", () => {
    test("a mistyped period is voided with a reason and entered again; both stay in the list", async () => {
      if (!handlerReady) return;
      const hr = await seedPerson(ALL);
      const wrong = (
        await addPeriod(hr.token, "2098-02", { payDate: "2098-03-25" })
      ).body.data!.id as string;
      const key = nextKey();
      const voided = await voidPeriod(hr.token, wrong, undefined, key);

      expect(voided.status).toBe(200);
      expect(voided.body.data).toMatchObject({
        id: wrong,
        status: "voided",
        voidReasonCode: "typed_wrong_dates",
        lockedAt: null
      });
      expect(voided.body.data!.voidedAt).toEqual(expect.any(String));
      expect((await voidPeriod(hr.token, wrong, undefined, key)).body).toEqual(
        voided.body
      );
      expect((await addPeriod(hr.token, "2098-02")).status).toBe(201);
      expect(
        ((await periods(hr.token)).body.data!.periods as { status: string }[])
          .map((row) => row.status)
          .sort()
      ).toEqual(["open", "voided"]);

      const events = await audits("hr_payroll.period.voided");

      expect(events).toHaveLength(1);
      expect(events[0]!.severity).toBe("warning");
      expect(events[0]!.attributes).toEqual({
        periodKey: "2098-02",
        reasonCode: "typed_wrong_dates"
      });
    });

    test("each refusal has its own answer", async () => {
      if (!handlerReady) return;
      const hr = await seedPerson(ALL);
      const boss = await seedPerson(ALL);
      const id = (await addPeriod(hr.token, "2098-02")).body.data!.id as string;

      for (const body of [
        null,
        {},
        { reasonCode: "Wrong pay date" },
        { reasonCode: "typo", note: "x" }
      ]) {
        const answer = await voidPeriod(hr.token, id, body);

        expect([answer.status, answer.body.error?.code]).toEqual([
          400,
          "VALIDATION_ERROR"
        ]);
      }

      expect(
        (await voidPeriod(hr.token, crypto.randomUUID())).body.error?.code
      ).toBe("RESOURCE_NOT_FOUND");
      expect((await voidPeriod(hr.token, "nope")).status).toBe(400);
      await lockPeriod(id, boss.userId);
      const locked = await voidPeriod(hr.token, id);

      expect([locked.status, locked.body.error?.code]).toEqual([
        409,
        "PERIOD_INVALID_STATE"
      ]);
      expect(await audits("hr_payroll.period.voided")).toHaveLength(0);
    });

    test("pages through periods that share a first day", async () => {
      if (!handlerReady) return;
      const hr = await seedPerson(ALL);

      await admin().begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`
          INSERT INTO awcms_hr_payroll_periods
            (tenant_id, period_key, starts_on, ends_on, pay_date, status,
             created_by, voided_at, voided_by, void_reason_code)
          SELECT ${tenantId}, '2098-02', '2098-02-01', '2098-02-28',
                 '2098-02-28', 'voided', ${hr.userId}, now(), ${hr.userId},
                 'typo'
          FROM generate_series(1, 60)`;
      });
      await addPeriod(hr.token, "2098-01");
      await addPeriod(hr.token, "2098-03");
      const page = (await periods(hr.token)).body.data!;
      const next = (
        await periods(hr.token, { cursor: page.nextCursor as string })
      ).body.data!;
      const seen = [page, next].flatMap(
        (part) => part.periods as { id: string; periodKey: string }[]
      );

      expect((page.periods as unknown[]).length).toBe(50);
      expect(next.nextCursor).toBeNull();
      expect(new Set(seen.map((row) => row.id)).size).toBe(62);
      expect(seen).toHaveLength(62);
      expect([seen[0]!.periodKey, seen[61]!.periodKey]).toEqual([
        "2098-03",
        "2098-01"
      ]);
    });
  });

  describe("runs and their lines", () => {
    test("a run shows its state and totals, its lines the pay; both are private and audited", async () => {
      if (!handlerReady) return;
      const follower = await seedPerson(["hr_payroll.runs.read"]);
      const auditor = await seedPerson(["hr_payroll.run_lines.read"]);
      const employmentId = await seedEmployment();
      const { runId, lineId, actor } = await seedRun(employmentId);
      const run = (await oneRun(follower.token, runId)).body.data!;

      expect(run).toMatchObject({
        id: runId,
        runNo: 1,
        kind: "regular",
        currencyCode: "XTS",
        status: "calculated",
        sodMode: "strict",
        calculationRevision: 1,
        lineCount: 1,
        employeeCount: 1,
        totals: {
          gross: AMOUNT,
          deductions: "0.0000",
          withholding: "0.0000",
          employerContributions: "0.0000",
          recoveries: "0.0000",
          claims: "0.0000",
          net: AMOUNT
        },
        calculatedBy: actor,
        approvedAt: null
      });
      expect(JSON.stringify(run)).not.toContain(employmentId);
      expect((await runLines(follower.token, runId)).status).toBe(403);
      expect((await oneRun(auditor.token, runId)).status).toBe(403);

      const page = (await runLines(auditor.token, runId)).body.data!;

      expect(page.nextCursor).toBeNull();
      expect(page.lines).toEqual([
        {
          id: lineId,
          employmentId,
          elementKind: "earning",
          elementCode: "base_pay",
          amount: AMOUNT,
          basis: "fixed",
          workedMinutes: null,
          units: null,
          deductionTypeId: null,
          evidenceRef: null,
          compensationId: null,
          reversesLineId: null,
          recoversLineId: null,
          recoveryRemaining: null,
          createdAt: expect.any(String),
          createdBy: actor
        }
      ]);

      const [runRead] = await audits("sensitive_read.payroll_run");
      const [lineRead] = await audits("sensitive_read.run_lines");

      expect(runRead!.text).toContain(runId);
      expect(lineRead!.text).toContain(lineId);

      for (const event of [runRead!, lineRead!]) {
        expect(event.text).not.toContain("98765");
        expect(event.text).not.toContain("Quillfeather");
      }
    });

    test("a draft has no totals, an unknown run is 404, a bad filter is 400", async () => {
      if (!handlerReady) return;
      const hr = await seedPerson(ALL);
      const periodId = await seedPeriod();
      const actor = (await seedPerson([])).userId;
      await admin().begin(async (tx) => {
        await tx`SELECT set_config('awcms.hr_payroll.actor_user_id', ${actor}, true)`;
        await tx`
          INSERT INTO awcms_hr_payroll_runs (tenant_id, period_id, kind, currency_code)
          VALUES (${tenantId}, ${periodId}, 'off_cycle', 'XTS')`;
      });
      await seedRun();
      const page = (await runs(hr.token, `periodId=${periodId}`)).body.data!;

      expect(page.runs).toHaveLength(1);
      expect((page.runs as Record<string, unknown>[])[0]).toMatchObject({
        periodId,
        kind: "off_cycle",
        status: "draft",
        sodMode: null,
        calculationRevision: 0,
        totals: null,
        lineCount: null
      });
      expect((await runs(hr.token)).body.data!.runs).toHaveLength(2);
      expect((await oneRun(hr.token, crypto.randomUUID())).status).toBe(404);
      expect((await runLines(hr.token, crypto.randomUUID())).status).toBe(404);

      for (const answer of [
        await runs(hr.token, "periodId=nope"),
        await runs(hr.token, "cursor=nope"),
        await oneRun(hr.token, "nope"),
        await runLines(hr.token, "nope"),
        await runLines(hr.token, crypto.randomUUID(), "cursor=nope")
      ]) {
        expect([answer.status, answer.body.error?.code]).toEqual([
          400,
          "VALIDATION_ERROR"
        ]);
      }
    });

    test("runs and lines are paged without a gap or a repeat", async () => {
      if (!handlerReady) return;
      const hr = await seedPerson(ALL);
      const { runId, actor } = await seedRun();
      const employmentId = await seedEmployment();
      await admin().begin(async (tx) => {
        await tx`SELECT set_config('awcms.hr_payroll.actor_user_id', ${actor}, true)`;
        await tx`
          INSERT INTO awcms_hr_payroll_run_lines
            (tenant_id, run_id, employment_id, element_kind, element_code, amount, basis)
          SELECT ${tenantId}, ${runId}, ${employmentId}, 'earning', 'piece', n, 'fixed'
          FROM generate_series(1, 104) n`;
        await tx`
          INSERT INTO awcms_hr_payroll_runs (tenant_id, period_id, kind, currency_code)
          SELECT tenant_id, period_id, 'off_cycle', 'XTS'
          FROM awcms_hr_payroll_runs, generate_series(1, 54) WHERE id = ${runId}`;
      });
      const all = async (
        load: (query?: string) => Promise<Answer>,
        list: string
      ) => {
        const first = (await load()).body.data!;
        const second = (
          await load(`cursor=${encodeURIComponent(String(first.nextCursor))}`)
        ).body.data!;

        expect(second.nextCursor).toBeNull();

        return [first, second].map((part) =>
          (part[list] as { id: string }[]).map((row) => row.id)
        );
      };
      const lines = await all(
        (query) => runLines(hr.token, runId, query),
        "lines"
      );
      const pages = await all((query) => runs(hr.token, query), "runs");

      expect(lines.map((part) => part.length)).toEqual([100, 5]);
      expect(new Set(lines.flat()).size).toBe(105);
      expect(pages.map((part) => part.length)).toEqual([50, 5]);
      expect(new Set(pages.flat()).size).toBe(55);
    });

    test("a caller confined to one office reads no pay, and learns nothing about what exists", async () => {
      if (!handlerReady) return;
      const hr = await seedPerson(ALL);
      const confined = await seedPerson(ALL);
      const { runId } = await seedRun();
      const version = (await propose(hr.token, await seedEmployment())).body
        .data!.id as string;
      const reads = (token: string) => [
        () => runs(token),
        () => oneRun(token, runId),
        () => oneRun(token, crypto.randomUUID()),
        () => runLines(token, runId),
        () => runLines(token, crypto.randomUUID()),
        () => list(token),
        () => readOne(token, version),
        () => readOne(token, crypto.randomUUID())
      ];

      expect((await runLines(confined.token, runId)).status).toBe(200);
      await confineToOffice(confined.userId);
      const recorded = async () =>
        (
          (await admin()`
            SELECT count(*)::int AS n FROM awcms_audit_events
            WHERE action LIKE 'sensitive_read.%'`) as { n: number }[]
        )[0]!.n;
      const before = await recorded();

      for (const read of reads(confined.token)) {
        const answer = await read();

        expect([answer.status, answer.body.error?.code]).toEqual([
          403,
          "SCOPE_CONFINED"
        ]);
        expect(answer.body.data).toBeUndefined();
      }

      expect(await recorded()).toBe(before);
      expect((await runLines(hr.token, runId)).status).toBe(200);
      const denied = (await admin()`
        SELECT DISTINCT matched_policy FROM awcms_abac_decision_logs
        WHERE tenant_id = ${tenantId} AND tenant_user_id = ${confined.userId}
          AND decision = 'deny'`) as unknown[];
      expect(denied).toEqual([{ matched_policy: "business_scope_unresolved" }]);
    });

    test("when the read cannot be recorded, nothing is returned", async () => {
      if (!handlerReady) return;
      const reader = await seedPerson(ALL);
      const { runId } = await seedRun();
      await admin()`
        ALTER TABLE awcms_audit_events ADD CONSTRAINT hr_payroll_test_probe
        CHECK (action NOT LIKE 'sensitive_read.%') NOT VALID`;

      try {
        for (const run of [
          () => runs(reader.token),
          () => oneRun(reader.token, runId),
          () => runLines(reader.token, runId)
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
    });

    test("a line that was removed is not among the lines", async () => {
      if (!handlerReady) return;
      const hr = await seedPerson(ALL);
      const { runId, lineId, actor } = await seedRun();
      await admin().begin(async (tx) => {
        await tx`SELECT set_config('awcms.hr_payroll.actor_user_id', ${actor}, true)`;
        await tx`
          UPDATE awcms_hr_payroll_run_lines SET removed_at = now()
          WHERE id = ${lineId}`;
      });

      expect((await runLines(hr.token, runId)).body.data!.lines).toEqual([]);
    });

    test("a period that a run refers to is not voided, not even when the run is cancelled", async () => {
      if (!handlerReady) return;
      const hr = await seedPerson(ALL);
      const periodId = await seedPeriod();
      const { runId, actor } = await seedRun(undefined, periodId);
      const refused = async () => {
        const answer = await voidPeriod(hr.token, periodId);

        expect([answer.status, answer.body.error?.code]).toEqual([
          409,
          "PERIOD_HAS_RUNS"
        ]);
      };

      await refused();
      await admin().begin(async (tx) => {
        await tx`SELECT set_config('awcms.hr_payroll.actor_user_id', ${actor}, true)`;
        await tx`
          UPDATE awcms_hr_payroll_runs
          SET status = 'cancelled', cancel_reason_code = 'typo'
          WHERE id = ${runId}`;
      });
      await refused();
    });
  });

  describe("deduction types", () => {
    test("one person drafts, another publishes; a new version waits for the old one to be withdrawn", async () => {
      if (!handlerReady) return;
      const hr = await seedPerson(ALL);
      const boss = await seedPerson(ALL);
      const key = nextKey();
      const first = await draftType(hr.token, {}, key);

      expect(first.status).toBe(201);
      expect(first.body.data).toMatchObject({
        code: "staff_loan",
        version: 1,
        legalGround: "Invented Act, article 1",
        evidenceScope: "line",
        evidenceRef: null,
        status: "draft",
        createdBy: hr.userId,
        publishedAt: null
      });
      expect((await draftType(hr.token, {}, key)).body).toEqual(first.body);
      const id = first.body.data!.id as string;
      const second = (
        await draftType(hr.token, {
          evidenceScope: "type",
          evidenceRef: "doc:agreement-7"
        })
      ).body.data!;

      expect(second).toMatchObject({
        version: 2,
        evidenceRef: "doc:agreement-7"
      });
      expect((await publishType(boss.token, id)).body.data).toMatchObject({
        status: "published",
        publishedBy: boss.userId
      });
      const early = await publishType(boss.token, second.id as string);

      expect([early.status, early.body.error?.code]).toEqual([
        409,
        "DEDUCTION_TYPE_ALREADY_PUBLISHED"
      ]);
      expect((await retireType(boss.token, id)).body.data).toMatchObject({
        status: "retired",
        retiredBy: boss.userId
      });
      expect((await publishType(boss.token, second.id as string)).status).toBe(
        200
      );
      expect(
        (
          (await types(hr.token)).body.data!.deductionTypes as {
            version: number;
            status: string;
          }[]
        ).map((row) => [row.version, row.status])
      ).toEqual([
        [2, "published"],
        [1, "retired"]
      ]);

      const events = [
        ...(await audits("hr_payroll.deduction_type.drafted")),
        ...(await audits("hr_payroll.deduction_type.published")),
        ...(await audits("hr_payroll.deduction_type.retired"))
      ];

      expect(
        events.map((event) => [event.severity, event.attributes.version])
      ).toEqual([
        ["info", 1],
        ["info", 2],
        ["warning", 1],
        ["warning", 2],
        ["warning", 1]
      ]);

      for (const event of events) {
        expect(Object.keys(event.attributes).sort()).toEqual([
          "code",
          "version"
        ]);
      }
    });

    test("each refusal has its own answer", async () => {
      if (!handlerReady) return;
      const hr = await seedPerson(ALL);
      const again = await seedPerson(ALL, { profileId: hr.profileId });
      const boss = await seedPerson(ALL);
      const id = (await draftType(hr.token)).body.data!.id as string;

      for (const token of [hr.token, again.token]) {
        const own = await publishType(token, id);

        expect([own.status, own.body.error?.code]).toEqual([
          403,
          "PUBLISH_OWN_DRAFT_FORBIDDEN"
        ]);
      }

      expect((await retireType(hr.token, id)).status).toBe(200);

      for (const decide of [publishType, retireType]) {
        const closed = await decide(boss.token, id);

        expect([closed.status, closed.body.error?.code]).toEqual([
          409,
          "DEDUCTION_TYPE_INVALID_STATE"
        ]);
        expect((await decide(boss.token, crypto.randomUUID())).status).toBe(
          404
        );
        expect((await decide(boss.token, "nope")).status).toBe(400);
        expect((await decide(boss.token, id, null)).body.error?.code).toBe(
          "IDEMPOTENCY_REQUIRED"
        );
      }

      for (const extra of [
        { code: "Staff Loan" },
        { legalGround: "x" },
        { evidenceScope: "type" },
        { evidenceRef: "doc:1" },
        { status: "published" }
      ]) {
        expect((await draftType(hr.token, extra)).body.error?.code).toBe(
          "VALIDATION_ERROR"
        );
      }

      expect((await types(hr.token, "cursor=nope")).status).toBe(400);
    });

    test("publishing needs an enrolled factor", async () => {
      if (!handlerReady) return;
      const plain = await seedPerson(ALL, {
        enrolled: false,
        steppedUp: false
      });
      const id = await seedDraftType();

      for (const answer of [
        await publishType(plain.token, id),
        await retireType(plain.token, id)
      ]) {
        expect([answer.status, answer.body.error?.code]).toEqual([
          403,
          "MFA_ENROLMENT_REQUIRED"
        ]);
      }
    });
  });

  describe("pay rules", () => {
    const code = (answer: Answer) => [answer.status, answer.body.error?.code];

    test("one person drafts and edits, another publishes; no audit row holds a term", async () => {
      if (!handlerReady) return;
      const hr = await seedPerson(ALL);
      const boss = await seedPerson(ALL);
      const key = nextKey();
      const set = await createRuleSet(hr.token, {}, key);

      expect(set.status).toBe(201);
      expect(set.body.data).toMatchObject({
        code: "sample-levy",
        selectionBasis: "work_period",
        createdBy: hr.userId
      });
      expect((await createRuleSet(hr.token, {}, key)).body).toEqual(set.body);
      const setId = set.body.data!.id as string;
      const drafted = await draftRule(hr.token, setId);

      expect(drafted.status).toBe(201);
      expect(drafted.body.data).toMatchObject({
        ruleSetId: setId,
        version: 1,
        revision: 1,
        calculationKind: "percent",
        parameters: {
          rate: "0.5",
          baseFloor: null,
          baseCap: null,
          resultFloor: null,
          resultCap: null
        },
        baseRounding: null,
        resultRounding: { mode: "down", unit: "0.01" },
        effectiveFrom: FUTURE,
        effectiveTo: null,
        transitionNote: null,
        citation: "Invented clause 1",
        status: "draft",
        contentDigest: null,
        createdBy: hr.userId,
        publishedBy: null
      });
      const rule = { setId, versionId: drafted.body.data!.id as string };
      const edited = await editRule(hr.token, rule, {
        parameters: { rate: "0.123457", baseCap: "87654.5" },
        citation: "Invented clause CANARYCITE",
        transitionNote: "Invented note CANARYNOTE"
      });

      expect(edited.status).toBe(200);
      expect(edited.body.data).toMatchObject({
        revision: 2,
        parameters: { rate: "0.123457", baseCap: "87654.5" }
      });
      expect((await readRule(boss.token, rule)).body.data).toEqual(
        edited.body.data!
      );

      const publishKey = nextKey();
      const published = await publishRule(
        boss.token,
        rule,
        { revision: 2 },
        publishKey
      );

      expect(published.status).toBe(200);
      expect(published.body.data).toMatchObject({
        status: "published",
        revision: 2,
        publishedBy: boss.userId
      });
      expect(published.body.data!.contentDigest).toMatch(/^[0-9a-f]{64}$/);
      expect(
        (await publishRule(boss.token, rule, { revision: 2 }, publishKey)).body
      ).toEqual(published.body);
      expect(
        code(await publishRule(boss.token, rule, { revision: 1 }, publishKey))
      ).toEqual([409, "IDEMPOTENCY_CONFLICT"]);

      const listed = (await ruleVersions(hr.token, setId)).body.data!
        .versions as Record<string, unknown>[];

      expect(listed).toHaveLength(1);
      expect(listed[0]).toMatchObject({ version: 1, status: "published" });
      expect(Object.keys(listed[0]!)).not.toContain("parameters");
      expect((await ruleSets(hr.token)).body.data!.ruleSets).toEqual([
        set.body.data!
      ]);

      const events = [
        ...(await audits("hr_payroll.pay_rule_set.created")),
        ...(await audits("hr_payroll.pay_rule_version.drafted")),
        ...(await audits("hr_payroll.pay_rule_version.edited")),
        ...(await audits("hr_payroll.pay_rule_version.published"))
      ];

      // One per act: a replay writes none.
      expect(events.map((event) => [event.severity, event.attributes])).toEqual(
        [
          ["info", { code: "sample-levy" }],
          ["info", { code: "sample-levy", version: 1, revision: 1 }],
          ["info", { code: "sample-levy", version: 1, revision: 2 }],
          [
            "warning",
            {
              code: "sample-levy",
              version: 1,
              revision: 2,
              affectedRuns: 0,
              correctByReversal: 0
            }
          ]
        ]
      );
      expect(events.map((event) => event.text).join("\n")).not.toMatch(
        /CANARY|0\.123457/
      );
    });

    test("a back-dated version is published with one decision per finalized run it affects", async () => {
      if (!handlerReady) return;
      const boss = await seedPerson(ALL);
      const before = await seedFinalizedRun("2098-12");
      const first = await seedFinalizedRun("2099-01");
      const second = await seedFinalizedRun("2099-02");
      const rule = await seedRule();
      const entry = (
        run: { runId: string; periodId: string },
        key: string
      ) => ({
        runId: run.runId,
        periodId: run.periodId,
        periodKey: key,
        status: "finalized"
      });
      const expected = [entry(first, "2099-01"), entry(second, "2099-02")];
      const decide = (runId: string, decision = "no_correction") => ({
        runId,
        decision,
        reason: "Invented reason CANARYREASON"
      });

      expect((await affectedRuns(boss.token, rule)).body.data).toEqual({
        versionId: rule.versionId,
        status: "draft",
        revision: 1,
        affectedRuns: expected,
        affectedRunCount: 2,
        decisions: []
      });

      for (const decisions of [
        [],
        [decide(first.runId)],
        [decide(first.runId), decide(second.runId), decide(before.runId)],
        [decide(first.runId), decide(crypto.randomUUID())]
      ]) {
        const refused = await publishRule(boss.token, rule, { decisions });

        expect(code(refused)).toEqual([409, "PAY_RULE_RUN_DECISIONS_MISMATCH"]);
        expect(refused.body.error!.details).toEqual({
          affectedRuns: expected,
          affectedRunCount: 2
        });
        expect(JSON.stringify(refused.body)).not.toMatch(
          /98765\.4321|Quillfeather/
        );
      }
      expect(await rowCounts()).toMatchObject({
        rules: 0,
        publications: 0,
        decisions: 0
      });

      const decisions = [
        decide(second.runId, "correct_by_reversal"),
        decide(first.runId)
      ];

      expect((await publishRule(boss.token, rule, { decisions })).status).toBe(
        200
      );
      const after = (await affectedRuns(boss.token, rule)).body.data!;

      expect(after).toMatchObject({
        status: "published",
        affectedRuns: [],
        affectedRunCount: 2,
        decisions: [
          {
            ...expected[0]!,
            decision: "no_correction",
            reason: "Invented reason CANARYREASON",
            decidedBy: boss.userId
          },
          { ...expected[1]!, decision: "correct_by_reversal" }
        ]
      });

      const [event] = await audits("hr_payroll.pay_rule_version.published");

      expect(event!.attributes).toMatchObject({
        affectedRuns: 2,
        correctByReversal: 1
      });
      expect(event!.text).not.toContain("CANARYREASON");
    });

    test("two people publish at the same time: one does, the other is told", async () => {
      if (!handlerReady) return;
      const one = await seedPerson(ALL);
      const two = await seedPerson(ALL);
      const rule = await seedRule();
      const answers = await Promise.all([
        publishRule(one.token, rule),
        publishRule(two.token, rule)
      ]);

      expect(
        answers.map(code).sort((a, b) => Number(a[0]) - Number(b[0]))
      ).toEqual([
        [200, undefined],
        [409, "PAY_RULE_VERSION_PUBLISHED"]
      ]);
      expect(await rowCounts()).toMatchObject({ publications: 1 });
    });

    test("each refusal has its own answer", async () => {
      if (!handlerReady) return;
      const hr = await seedPerson(ALL);
      const again = await seedPerson(ALL, { profileId: hr.profileId });
      const boss = await seedPerson(ALL);
      const rule = await seedRule({ author: hr.userId });
      const other = await seedRule();

      expect((await createRuleSet(hr.token)).status).toBe(201);
      expect(code(await createRuleSet(boss.token))).toEqual([
        409,
        "PAY_RULE_SET_CODE_TAKEN"
      ]);
      expect(code(await editRule(boss.token, rule))).toEqual([
        403,
        "EDIT_FOREIGN_DRAFT_FORBIDDEN"
      ]);
      for (const token of [hr.token, again.token]) {
        expect(code(await publishRule(token, rule))).toEqual([
          403,
          "PUBLISH_OWN_DRAFT_FORBIDDEN"
        ]);
      }

      expect((await editRule(hr.token, rule)).status).toBe(200);
      for (const stale of [
        await editRule(hr.token, rule),
        await publishRule(boss.token, rule)
      ]) {
        expect(code(stale)).toEqual([409, "PAY_RULE_REVISION_STALE"]);
        expect(stale.body.error!.details).toEqual({ revision: 2 });
      }

      expect(
        (await publishRule(boss.token, rule, { revision: 2 })).status
      ).toBe(200);
      for (const closed of [
        await editRule(hr.token, rule, { revision: 2 }),
        await publishRule(boss.token, rule, { revision: 2 })
      ]) {
        expect(code(closed)).toEqual([409, "PAY_RULE_VERSION_PUBLISHED"]);
      }

      // A version is found under its own set only.
      const crossed = { setId: rule.setId, versionId: other.versionId };
      const unknown = { ...rule, setId: crypto.randomUUID() };

      for (const wrong of [crossed, unknown]) {
        for (const answer of [
          await readRule(boss.token, wrong),
          await editRule(boss.token, wrong),
          await affectedRuns(boss.token, wrong),
          await publishRule(boss.token, wrong)
        ]) {
          expect(code(answer)).toEqual([404, "RESOURCE_NOT_FOUND"]);
        }
      }
      for (const answer of [
        await ruleVersions(boss.token, unknown.setId),
        await draftRule(boss.token, unknown.setId)
      ]) {
        expect(code(answer)).toEqual([404, "RESOURCE_NOT_FOUND"]);
      }

      for (const answer of [
        await createRuleSet(hr.token, { selectionBasis: "pay_date" }),
        await createRuleSet(hr.token, { createdBy: hr.userId }),
        await draftRule(hr.token, rule.setId, { parameters: { rate: 0.5 } }),
        await draftRule(hr.token, rule.setId, { parameters: {} }),
        await draftRule(hr.token, rule.setId, { status: "published" }),
        await publishRule(boss.token, other, { decisions: null }),
        await publishRule(boss.token, other, { publishedBy: boss.userId }),
        await readRule(boss.token, { ...other, versionId: "nope" }),
        await readRule(boss.token, { ...other, setId: "nope" }),
        await ruleSets(boss.token, "cursor=nope"),
        await ruleVersions(boss.token, rule.setId, "cursor=nope")
      ]) {
        expect(code(answer)).toEqual([400, "VALIDATION_ERROR"]);
      }
      for (const answer of [
        await createRuleSet(hr.token, {}, null),
        await draftRule(hr.token, rule.setId, {}, null),
        await editRule(hr.token, rule, {}, null),
        await publishRule(boss.token, other, {}, null)
      ]) {
        expect(code(answer)).toEqual([400, "IDEMPOTENCY_REQUIRED"]);
      }

      // Terms the engine cannot read were not written by this API.
      expect(
        code(await publishRule(boss.token, await seedRule({ parameters: {} })))
      ).toEqual([409, "PAY_RULE_TERMS_INVALID"]);
    });

    test("the limits of sets and versions have an answer", async () => {
      if (!handlerReady) return;
      const hr = await seedPerson(ALL);
      const { setId } = await seedRule();

      await admin().begin(async (tx) => {
        await tx`SELECT set_config('awcms.hr_payroll.actor_user_id', ${hr.userId}, true)`;
        await tx`
          INSERT INTO awcms_hr_pay_rule_sets (tenant_id, code, selection_basis)
          SELECT ${tenantId}::uuid, 'filler-' || n, 'due_date'
          FROM generate_series(1, 199) AS n`;
        await tx`
          INSERT INTO awcms_hr_pay_rule_versions
            (tenant_id, rule_set_id, calculation_kind, parameters,
             result_rounding_mode, result_rounding_unit, effective_from, citation)
          SELECT ${tenantId}::uuid, ${setId}::uuid, 'percent',
                 ${{ rate: "0.5" }}::jsonb, 'down', 1, ${FUTURE}::date,
                 'Invented clause 1'
          FROM generate_series(1, 499)`;
      });

      for (const answer of [
        await createRuleSet(hr.token),
        await draftRule(hr.token, setId)
      ]) {
        expect(code(answer)).toEqual([409, "PAY_RULE_LIMIT_REACHED"]);
      }

      // The pages leave no set out and repeat none.
      const seen: string[] = [];
      let cursor: string | null = null;

      do {
        const page: Record<string, unknown> = (
          await ruleSets(
            hr.token,
            cursor ? `cursor=${encodeURIComponent(cursor)}` : undefined
          )
        ).body.data!;

        seen.push(...(page.ruleSets as { id: string }[]).map((row) => row.id));
        cursor = page.nextCursor as string | null;
      } while (cursor && seen.length <= 200);

      expect([seen.length, new Set(seen).size]).toEqual([200, 200]);
    });

    test("publishing needs an enrolled factor and a fresh step-up", async () => {
      if (!handlerReady) return;
      const plain = await seedPerson(ALL, {
        enrolled: false,
        steppedUp: false
      });
      const stale = await seedPerson(ALL, { steppedUp: false });
      const fresh = await seedPerson(ALL);
      const rule = await seedRule();

      expect(code(await publishRule(plain.token, rule))).toEqual([
        403,
        "MFA_ENROLMENT_REQUIRED"
      ]);
      expect(code(await publishRule(stale.token, rule))).toEqual([
        403,
        "STEP_UP_REQUIRED"
      ]);
      // The refusals published nothing: a draft is what the next one finds.
      expect((await publishRule(fresh.token, rule)).status).toBe(200);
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
  });
});
