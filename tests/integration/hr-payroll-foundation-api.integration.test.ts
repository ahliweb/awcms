/**
 * `/api/v1/hr-payroll/*` through the real route handlers against a real
 * PostgreSQL (Issue #957, Issue #960, ADR-0132, ADR-0136).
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
 *     refusal;
 *   * the steps of a run (Issue #960): who may take which in each mode, the binding to
 *     one calculation, the reversal, the lock of a period, and what is left when two
 *     requests meet;
 *   * a pay rule version is drafted by one person and published by another, who
 *     names the revision and decides on every affected run that is finalized by then
 *     (Issue #958);
 *   * payout accounts (Issue #959): an account number leaves through the reveal
 *     only, with a step-up, a limit and an audit row; adding answers the same for a
 *     new and a known account; a key rotation keeps every account readable; and a
 *     canary number is in no table, log line, refusal or stored reply.
 *
 * The calculation of a regular run is proved in
 * `hr-payroll-run-calculation.integration.test.ts`. Here a calculated run is written by the
 * fixtures below, through the same triggers and as another person. Payslips (#961)
 * are here for the guards of their routes only; what they hold and who sees them is
 * in `hr-payroll-payslips.integration.test.ts`.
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
import { recordCalculation } from "./hr-payroll-run-fixtures";
import { checkPayoutAccountKeyIds } from "../../scripts/security-readiness";
import { randomRing } from "./identifier-rings";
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
import { computeRequestHash } from "../../src/modules/_shared/idempotency";
import * as addendumGate from "../../src/modules/_shared/payroll-dpia-addendum-gate";
import { COMPENSATION_RECEIPT_KEYS } from "../../src/modules/hr-payroll/application/hr-payroll-compensation-receipt";
import { RUN_RECEIPT_KEYS } from "../../src/modules/hr-payroll/application/hr-payroll-run-receipt";
import { hrPayrollModule } from "../../src/modules/hr-payroll/module";
import { grantRolePolicy } from "../../src/modules/identity-access/application/access-policy-writer";
import { issueMachineCredential } from "../../src/modules/identity-access/application/machine-credential-directory";
import {
  PAYOUT_APPROVAL_MISMATCH_LIMIT,
  PAYOUT_REVEAL_LIMIT,
  PAYOUT_REVEAL_WINDOW_SECONDS,
  lockRevealAgainstApprovals
} from "../../src/modules/hr-payroll/application/hr-payroll-payout-reveal-limit";
import {
  payoutAccountFingerprint,
  protectAccountNumber
} from "../../src/modules/hr-payroll/domain/hr-payroll-payout-account";
import { resolvePayoutAccountRings } from "../../src/lib/security/payout-account-rings";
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
import { POST as lockPeriodRoute } from "../../src/pages/api/v1/hr-payroll/periods/[id]/lock";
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
import {
  GET as readSettingsRoute,
  PUT as putSettingsRoute
} from "../../src/pages/api/v1/hr-payroll/pay-calculation-settings";
import { POST as confirmRetirementRoute } from "../../src/pages/api/v1/hr-payroll/pay-rule-sets/[id]/retirement/confirm";
import { POST as proposeRetirementRoute } from "../../src/pages/api/v1/hr-payroll/pay-rule-sets/[id]/retirement/index";
import { POST as withdrawRetirementRoute } from "../../src/pages/api/v1/hr-payroll/pay-rule-sets/[id]/retirement/withdraw";
import { POST as publishRuleRoute } from "../../src/pages/api/v1/hr-payroll/pay-rule-sets/[id]/versions/[versionId]/publish";
import {
  GET as listRuleSets,
  POST as createRuleSetRoute
} from "../../src/pages/api/v1/hr-payroll/pay-rule-sets/index";
import { GET as readRun } from "../../src/pages/api/v1/hr-payroll/runs/[id]";
import { POST as approveRunRoute } from "../../src/pages/api/v1/hr-payroll/runs/[id]/approve";
import { POST as cancelRunRoute } from "../../src/pages/api/v1/hr-payroll/runs/[id]/cancel";
import { GET as readRunEvents } from "../../src/pages/api/v1/hr-payroll/runs/[id]/events";
import { POST as finalizeRunRoute } from "../../src/pages/api/v1/hr-payroll/runs/[id]/finalize";
import { GET as readRunLines } from "../../src/pages/api/v1/hr-payroll/runs/[id]/lines";
import { recordAuditEvent } from "../../src/modules/logging/application/audit-log";
import { POST as approveAccountRoute } from "../../src/pages/api/v1/hr-payroll/payout-accounts/[id]/approve";
import { POST as retireAccountRoute } from "../../src/pages/api/v1/hr-payroll/payout-accounts/[id]/retire";
import { POST as revealAccountRoute } from "../../src/pages/api/v1/hr-payroll/payout-accounts/[id]/reveal";
import {
  GET as listAccountsRoute,
  POST as addAccountRoute
} from "../../src/pages/api/v1/hr-payroll/payout-accounts/index";
import { POST as rekeyAccountsRoute } from "../../src/pages/api/v1/hr-payroll/payout-accounts/rekey";
import { POST as payRunRoute } from "../../src/pages/api/v1/hr-payroll/runs/[id]/pay";
import { POST as reverseRunRoute } from "../../src/pages/api/v1/hr-payroll/runs/[id]/reversal";
import { GET as calculationRoute } from "../../src/pages/api/v1/hr-payroll/runs/[id]/calculation";
import { POST as calculateRunRoute } from "../../src/pages/api/v1/hr-payroll/runs/[id]/calculate";
import {
  GET as listRuns,
  POST as createRunRoute
} from "../../src/pages/api/v1/hr-payroll/runs/index";
import { POST as acknowledgePayslipRoute } from "../../src/pages/api/v1/hr-payroll/payslips/[id]/acknowledge";
import { GET as payslipsRoute } from "../../src/pages/api/v1/hr-payroll/payslips/index";
import { GET as payslipRoute } from "../../src/pages/api/v1/hr-payroll/payslips/[id]";
import { GET as exportPayslipsRoute } from "../../src/pages/api/v1/hr-payroll/payslips/export";
import { POST as payslipNoteRoute } from "../../src/pages/api/v1/hr-payroll/payslips/[id]/notes";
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
/** The canary account number, twelve digits, and the holder on it. */
const ACCOUNT = "573918264037";
const ACCOUNT_DIGITS = ACCOUNT.slice(0, 9);
const HOLDER = "Zebedee Marlinspike";
const FUTURE = "2099-01-01";

const CATALOG = (hrPayrollModule.permissions ?? []).map(
  (permission) => `hr_payroll.${permission.activityCode}.${permission.action}`
);

/**
 * `first`, and every other permission that no separation-of-duties rule forbids beside
 * them. A person who holds both sides of a rule is refused before the handler, so nobody
 * in these tests can hold the whole catalog.
 */
function holdable(...first: string[]): string[] {
  const held = new Set(first);

  for (const key of CATALOG) {
    const clash = (hrPayrollModule.sodRules ?? []).some(
      ({ conflictingPermissionKeys: pair }) =>
        pair.includes(key) &&
        pair.some((other) => other !== key && held.has(other))
    );

    if (!clash) held.add(key);
  }

  return [...held];
}

/** Everything except approving, finalizing and paying a run. */
const ALL = holdable(
  "hr_payroll.compensation.approve",
  "hr_payroll.sod_policy.configure"
);
const RUN_APPROVER = holdable(
  "hr_payroll.runs.approve",
  "hr_payroll.runs.finalise"
);
const RUN_PAYER = holdable("hr_payroll.runs.pay");

const ADDENDUM_ENV: Record<string, string> = {
  HR_PAYROLL_DPIA_ADDENDUM_REF: "invented-test-deployment",
  HR_PAYROLL_DPIA_ADDENDUM_APPROVED_ON: "2026-01-02",
  HR_PAYROLL_DPIA_ADDENDUM_SHA256: "a".repeat(64),
  HR_PAYROLL_DPIA_ADOPTED_VERSION: addendumGate.PAYROLL_DPIA_VERSION
};
const PAYOUT_RING_NAMES = [
  "HR_PAYOUT_ENCRYPTION_KEYS",
  "HR_PAYOUT_HASH_KEYS"
] as const;

/** Fresh random keys; nothing reads a key that is written down anywhere. */
function setPayoutRings(): void {
  process.env.HR_PAYOUT_ENCRYPTION_KEYS = randomRing(["e1"]);
  process.env.HR_PAYOUT_HASH_KEYS = randomRing(["h1"]);
}

type Envelope = {
  success: boolean;
  data?: Record<string, unknown>;
  error?: { code: string; message: string; details?: unknown };
};
type Person = { token: string; userId: string; profileId: string };
type Answer = { status: number; body: Envelope };

let tenantId = "";
let counter = 0;
let endedPeriods = 0;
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

/** Three people who between them hold the whole catalog. */
async function seedCrew(
  options: Parameters<typeof seedPerson>[1] = {}
): Promise<{ people: Person[]; holderOf: (permission: string) => Person }> {
  const sets = [ALL, RUN_APPROVER, RUN_PAYER];
  const people: Person[] = [];

  for (const set of sets) people.push(await seedPerson(set, options));

  return {
    people,
    holderOf: (permission) =>
      people[sets.findIndex((set) => set.includes(permission))]!
  };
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
              (${`${month}-01`}::date + interval '1 month - 1 day')::date,
              ${`${month}-28`}::date)
      RETURNING id`) as { id: string }[];

    return rows[0]!.id;
  });
}

/** A period that ended long ago, each one before the one seeded last. */
async function seedEndedPeriod(): Promise<string> {
  const actor = await seedPerson([]);
  const month = `${1800 - (endedPeriods += 1)}-01`;

  return await asPayrollActor(actor.userId, async (tx) => {
    const rows = (await tx`
      INSERT INTO awcms_hr_payroll_periods
        (tenant_id, period_key, starts_on, ends_on, pay_date)
      VALUES (${tenantId}, ${month}, ${`${month}-01`}::date,
              (${`${month}-01`}::date + interval '1 month - 1 day')::date,
              ${`${month}-28`}::date)
      RETURNING id`) as { id: string }[];

    return rows[0]!.id;
  });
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

/** Takes a seeded run further, every step by somebody else. */
async function advanceRun(
  runId: string,
  to: "approved" | "finalized" | "paid",
  actors: Partial<Record<"approved" | "finalized" | "paid", string>> = {}
): Promise<void> {
  for (const [status, column] of [
    ["approved", "approved_revision = calculation_revision,"],
    ["finalized", "finalized_revision = calculation_revision,"],
    ["paid", ""]
  ] as const) {
    const actor = actors[status] ?? (await seedPerson([])).userId;

    await asPayrollActor(actor, async (tx) => {
      await tx.unsafe(
        `UPDATE awcms_hr_payroll_runs SET ${column} status = '${status}'
         WHERE id = '${runId}'`
      );
    });

    if (status === to) return;
  }
}

async function seedRunAt(
  to: "approved" | "finalized" | "paid"
): Promise<string> {
  const { runId } = await seedRun();
  await advanceRun(runId, to);

  return runId;
}

/** A calculated run that pays `employmentId`, prepared by somebody else. */
async function seedRun(
  employmentId?: string,
  periodId?: string,
  amount = AMOUNT,
  preparer?: string
): Promise<{ runId: string; lineId: string; actor: string }> {
  const payee = employmentId ?? (await seedEmployment());
  const period = periodId ?? (await seedPeriod());
  const actor = preparer ?? (await seedPerson([])).userId;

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
    await recordCalculation(tx, runId);

    return { runId, lineId: lines[0]!.id, actor };
  });
}

/** A reversal of a finalized run, asked for by somebody else. */
async function seedDraftReversal(): Promise<string> {
  const runId = await seedRunAt("finalized");
  const periodId = await seedPeriod();
  const actor = (await seedPerson([])).userId;

  return await admin().begin(async (tx) => {
    await tx`SELECT set_config('awcms.hr_payroll.actor_user_id', ${actor}, true)`;
    const rows = (await tx`
      INSERT INTO awcms_hr_payroll_runs
        (tenant_id, period_id, kind, currency_code, reverses_run_id)
      VALUES (${tenantId}, ${periodId}, 'reversal', 'XTS', ${runId})
      RETURNING id`) as { id: string }[];

    return rows[0]!.id;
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
      INSERT INTO awcms_hr_pay_rule_sets
        (tenant_id, code, selection_basis, element_kind, element_code,
         counts_in_gross, counts_in_taxable)
      VALUES (${tenantId}, ${`seeded-${(counter += 1)}`}, 'work_period',
              'earning', 'sample-seeded', true, true)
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

type SeededAccount = { id: string; employmentId: string; proposer: string };

/** A proposal by somebody else, written past the switch and the routes. */
async function seedAccount(
  accountNumber = "10000000001",
  employment?: string
): Promise<SeededAccount> {
  const proposer = (await seedPerson([])).userId;
  const employmentId = employment ?? (await seedEmployment());
  const resolved = resolvePayoutAccountRings();

  if (!resolved.ok) throw new Error(resolved.reason);

  const id = crypto.randomUUID();
  const row = protectAccountNumber(
    accountNumber,
    { tenantId, rowId: id, scheme: "bank" },
    resolved.rings
  );

  await admin().begin(async (tx) => {
    await tx`SELECT set_config('awcms.hr_payroll.actor_user_id', ${proposer}, true)`;
    await tx`
      INSERT INTO awcms_hr_payout_accounts
        (id, tenant_id, employment_id, payout_scheme, bank_code, holder_name,
         account_ciphertext, account_hash, hash_key_id, account_mask)
      VALUES (${id}, ${tenantId}, ${employmentId}, 'bank', 'SEEDED', 'Seeded Holder',
              ${row.account_ciphertext}, ${row.account_hash}, ${row.hash_key_id},
              ${row.account_mask})`;
  });

  seededNumbers.set(id, accountNumber);

  return { id, employmentId, proposer };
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

/** A real credential of a service account with as many permissions as one may hold. */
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
const runEvents = (token: string | null, id: string, query?: string) =>
  call(readRunEvents, "GET", `runs/${id}/events`, token, { id, query });
const newRun = (
  token: string | null,
  periodId: string,
  extra: Record<string, unknown> = {},
  key?: string | null
) =>
  call(createRunRoute, "POST", "runs", token, {
    key,
    body: { periodId, kind: "regular", currencyCode: "XTS", ...extra }
  });
const runStep =
  (name: string, handler: Parameters<typeof invoke>[0]) =>
  (
    token: string | null,
    id: string,
    body: unknown = { calculationRevision: 1 },
    key?: string | null
  ) =>
    call(handler, "POST", `runs/${id}/${name}`, token, { id, key, body });
const approveRun = runStep("approve", approveRunRoute);
const finalizeRun = runStep("finalize", finalizeRunRoute);
const calculateRun = (
  token: string | null,
  id: string,
  key?: string | null,
  body?: unknown
) =>
  call(calculateRunRoute, "POST", `runs/${id}/calculate`, token, {
    id,
    key,
    body
  });
const payRun = runStep("pay", payRunRoute);
const runCalculation = (token: string | null, id: string) =>
  call(calculationRoute, "GET", `runs/${id}/calculation`, token, { id });
const cancelRun = (
  token: string | null,
  id: string,
  body: unknown = { reasonCode: "wrong_input" },
  key?: string | null
) =>
  call(cancelRunRoute, "POST", `runs/${id}/cancel`, token, { id, key, body });
const askReversal = (
  token: string | null,
  id: string,
  periodId: string,
  key?: string | null
) =>
  call(reverseRunRoute, "POST", `runs/${id}/reversal`, token, {
    id,
    key,
    body: { periodId, reasonCode: "wrong_hours" }
  });
const closePeriod = (token: string | null, id: string, key?: string | null) =>
  call(lockPeriodRoute, "POST", `periods/${id}/lock`, token, { id, key });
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
    body: {
      code: "sample-levy",
      selectionBasis: "work_period",
      elementKind: "earning",
      elementCode: "sample-allowance",
      countsInGross: true,
      countsInTaxable: true,
      ...extra
    }
  });
/** A proposed retirement of a new set, by somebody else. */
async function seedRetirement(): Promise<{
  setId: string;
  retirementId: string;
}> {
  const { setId } = await seedRule();
  const actor = (await seedPerson([])).userId;

  return await admin().begin(async (tx) => {
    await tx`SELECT set_config('awcms.hr_payroll.actor_user_id', ${actor}, true)`;
    const rows = (await tx`
      INSERT INTO awcms_hr_pay_rule_set_retirements
        (tenant_id, rule_set_id, retired_from, reason_code)
      VALUES (${tenantId}, ${setId}, ${FUTURE}::date, 'seeded')
      RETURNING id`) as { id: string }[];

    return { setId, retirementId: rows[0]!.id };
  });
}
const proposeSetRetirement = (
  token: string | null,
  id: string,
  key?: string | null
) =>
  call(
    proposeRetirementRoute,
    "POST",
    `pay-rule-sets/${id}/retirement`,
    token,
    { id, key, body: { retiredFrom: FUTURE, reasonCode: "replaced" } }
  );
const decideSetRetirement = (
  step: "confirm" | "withdraw",
  token: string | null,
  seeded: { setId: string; retirementId: string },
  key?: string | null
) =>
  call(
    step === "confirm" ? confirmRetirementRoute : withdrawRetirementRoute,
    "POST",
    `pay-rule-sets/${seeded.setId}/retirement/${step}`,
    token,
    { id: seeded.setId, key, body: { retirementId: seeded.retirementId } }
  );
const calculationSettings = (token: string | null) =>
  call(readSettingsRoute, "GET", "pay-calculation-settings", token);
const SETTINGS = {
  basePayCountsInGross: true,
  basePayCountsInTaxable: false,
  prorationRoundingUnit: "0.01"
};
const putCalculationSettings = (token: string | null, key?: string | null) =>
  call(putSettingsRoute, "PUT", "pay-calculation-settings", token, {
    key,
    body: SETTINGS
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

const addAccount = (
  token: string | null,
  employmentId: string,
  extra: Record<string, unknown> = {},
  key?: string | null
) =>
  call(addAccountRoute, "POST", "payout-accounts", token, {
    key,
    body: {
      employmentId,
      payoutScheme: "bank",
      bankCode: "014",
      holderName: HOLDER,
      accountNumber: ACCOUNT,
      ...extra
    }
  });
const accounts = (token: string | null, query: Record<string, string> = {}) =>
  call(listAccountsRoute, "GET", "payout-accounts", token, {
    query: new URLSearchParams(query).toString()
  });
/** What `seedAccount` put in each row it made, for the retype at the approval. */
const seededNumbers = new Map<string, string>();
/** Approves as somebody who read the warning about a shared account, unless told otherwise. */
const approveAccount = (
  token: string | null,
  id: string,
  body: Record<string, unknown> = {},
  key?: string | null
) =>
  call(approveAccountRoute, "POST", `payout-accounts/${id}/approve`, token, {
    id,
    key,
    body: {
      accountNumber: seededNumbers.get(id) ?? ACCOUNT,
      acknowledgeSharedAccount: true,
      ...body
    }
  });
const retireAccount = (
  token: string | null,
  id: string,
  key?: string | null,
  body: unknown = { reasonCode: "account_closed" }
) =>
  call(retireAccountRoute, "POST", `payout-accounts/${id}/retire`, token, {
    id,
    key,
    body
  });
const revealAccount = (
  token: string | null,
  id: string,
  body: unknown = { reasonCode: "transfer_check" }
) =>
  call(revealAccountRoute, "POST", `payout-accounts/${id}/reveal`, token, {
    id,
    key: null,
    body
  });
const rekeyAccounts = (token: string | null, after?: string) =>
  call(rekeyAccountsRoute, "POST", "payout-accounts/rekey", token, {
    key: null,
    body: after ? { after } : {}
  });
const accountRows = (answer: Answer) =>
  answer.body.data!.payoutAccounts as Record<string, unknown>[];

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
    route: "periods/[id]/lock POST",
    permission: "hr_payroll.periods.lock",
    success: 200,
    run: async (token) => closePeriod(token, await seedEndedPeriod())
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
  // Issue #961. An id nobody holds: what is proved here is who reaches the handler.
  // `?mine=true` and the employee's own payslip are in the payslip test.
  {
    route: "payslips/index GET",
    permission: "hr_payroll.payslips.read",
    success: 404,
    run: (token) =>
      call(payslipsRoute, "GET", "payslips", token, {
        query: `runId=${crypto.randomUUID()}`
      })
  },
  {
    route: "payslips/[id] GET",
    permission: "hr_payroll.payslips.read",
    success: 404,
    run: (token) => {
      const id = crypto.randomUUID();

      return call(payslipRoute, "GET", `payslips/${id}`, token, { id });
    }
  },
  {
    route: "payslips/[id]/acknowledge POST",
    permission: "hr_payroll.payslip_acknowledgements.create",
    success: 404,
    run: (token) => {
      const id = crypto.randomUUID();

      return call(
        acknowledgePayslipRoute,
        "POST",
        `payslips/${id}/acknowledge`,
        token,
        { id }
      );
    }
  },
  {
    route: "payslips/export GET",
    permission: "hr_payroll.payslips.export",
    success: 404,
    run: (token) =>
      call(exportPayslipsRoute, "GET", "payslips/export", token, {
        query: `runId=${crypto.randomUUID()}`
      })
  },
  {
    route: "payslips/[id]/notes POST",
    permission: "hr_payroll.payslip_notes.create",
    success: 404,
    run: (token) => {
      const id = crypto.randomUUID();

      return call(payslipNoteRoute, "POST", `payslips/${id}/notes`, token, {
        id,
        body: { note: "Invented correction." }
      });
    }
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
    route: "runs/[id]/calculation GET",
    permission: "hr_payroll.run_lines.read",
    success: 200,
    run: async (token) => runCalculation(token, (await seedRun()).runId)
  },
  {
    route: "runs/[id]/events GET",
    permission: "hr_payroll.runs.read",
    success: 200,
    run: async (token) => runEvents(token, (await seedRun()).runId)
  },
  {
    route: "runs/index POST",
    permission: "hr_payroll.runs.create",
    success: 201,
    run: async (token) => newRun(token, await seedPeriod())
  },
  {
    route: "runs/[id]/cancel POST",
    permission: "hr_payroll.runs.cancel",
    success: 200,
    run: async (token) => cancelRun(token, (await seedRun()).runId)
  },
  {
    route: "runs/[id]/approve POST",
    permission: "hr_payroll.runs.approve",
    success: 200,
    run: async (token) => approveRun(token, (await seedRun()).runId)
  },
  {
    route: "runs/[id]/finalize POST",
    permission: "hr_payroll.runs.finalise",
    success: 200,
    run: async (token) => finalizeRun(token, await seedRunAt("approved"))
  },
  {
    route: "runs/[id]/calculate POST",
    permission: "hr_payroll.runs.calculate",
    success: 200,
    run: async (token) => calculateRun(token, await seedDraftReversal())
  },
  {
    route: "runs/[id]/pay POST",
    permission: "hr_payroll.runs.pay",
    success: 200,
    run: async (token) => payRun(token, await seedRunAt("finalized"))
  },
  {
    route: "runs/[id]/reversal POST",
    permission: "hr_payroll.runs.reverse",
    success: 201,
    run: async (token) =>
      askReversal(token, await seedRunAt("finalized"), await seedPeriod())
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
  },
  {
    route: "pay-calculation-settings GET",
    permission: "hr_payroll.rules.read",
    success: 200,
    run: (token) => calculationSettings(token)
  },
  {
    route: "pay-calculation-settings PUT",
    permission: "hr_payroll.rules.publish",
    success: 200,
    run: (token) => putCalculationSettings(token)
  },
  {
    route: "pay-rule-sets/[id]/retirement/index POST",
    permission: "hr_payroll.rules.retire",
    success: 201,
    run: async (token) => proposeSetRetirement(token, (await seedRule()).setId)
  },
  {
    route: "pay-rule-sets/[id]/retirement/confirm POST",
    permission: "hr_payroll.rules.retire",
    success: 200,
    run: async (token) =>
      decideSetRetirement("confirm", token, await seedRetirement())
  },
  {
    route: "pay-rule-sets/[id]/retirement/withdraw POST",
    permission: "hr_payroll.rules.retire",
    success: 200,
    run: async (token) =>
      decideSetRetirement("withdraw", token, await seedRetirement())
  },
  {
    route: "payout-accounts/index GET",
    permission: "hr_payroll.payout_accounts.read",
    success: 200,
    run: (token) => accounts(token)
  },
  {
    route: "payout-accounts/index POST",
    permission: "hr_payroll.payout_accounts.update",
    success: 202,
    run: async (token) => addAccount(token, await seedEmployment())
  },
  {
    route: "payout-accounts/rekey POST",
    permission: "hr_payroll.payout_accounts.update",
    success: 200,
    run: (token) => rekeyAccounts(token)
  },
  {
    route: "payout-accounts/[id]/approve POST",
    permission: "hr_payroll.payout_accounts.approve",
    success: 200,
    run: async (token) => approveAccount(token, (await seedAccount()).id)
  },
  {
    route: "payout-accounts/[id]/retire POST",
    permission: "hr_payroll.payout_accounts.update",
    success: 200,
    run: async (token) => retireAccount(token, (await seedAccount()).id)
  },
  {
    route: "payout-accounts/[id]/reveal POST",
    permission: "hr_payroll.payout_accounts.reveal",
    success: 200,
    run: async (token) => revealAccount(token, (await seedAccount()).id)
  }
];

async function rowCounts(): Promise<unknown> {
  return (
    (await admin()`
      SELECT (SELECT count(*)::int FROM awcms_hr_compensation) AS versions,
             (SELECT count(*)::int FROM awcms_hr_compensation
              WHERE status <> 'proposed') AS decided,
             (SELECT count(*)::int FROM awcms_hr_payroll_periods
              WHERE period_key BETWEEN '1800' AND '2200'
                 OR status <> 'open') AS periods,
             (SELECT count(*)::int FROM awcms_audit_events
              WHERE action LIKE 'hr_payroll.run.%') AS run_steps,
             (SELECT count(*)::int FROM awcms_hr_payroll_settings) AS settings,
             (SELECT count(*)::int FROM awcms_hr_payroll_deduction_types
              WHERE code NOT LIKE 'seeded%' OR status <> 'draft') AS types,
             (SELECT count(*)::int FROM awcms_hr_payout_accounts
              WHERE bank_code <> 'SEEDED' OR status <> 'proposed') AS accounts,
             (SELECT count(*)::int FROM awcms_hr_pay_rule_sets
              WHERE code NOT LIKE 'seeded%') AS rule_sets,
             (SELECT count(*)::int FROM awcms_hr_pay_rule_versions
              WHERE version > 1 OR revision > 1 OR status <> 'draft') AS rules,
             (SELECT count(*)::int FROM awcms_hr_pay_rule_set_retirements
              WHERE status <> 'proposed' OR reason_code <> 'seeded')
               AS retirements,
             (SELECT count(*)::int FROM awcms_hr_pay_calculation_settings)
               AS calculation_settings,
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
      [
        ...Object.keys(ADDENDUM_ENV),
        ...PAYOUT_RING_NAMES,
        "AUTH_MFA_ENABLED"
      ].map((name) => [name, process.env[name]])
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
    setPayoutRings();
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
    const crew = await seedCrew();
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
      const answer = await entry.run(
        crew.holderOf(entry.permission).token,
        proposal
      );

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
    const assigned = await seedCrew();
    const scoped = await seedCrew();

    for (const { userId } of assigned.people) await confineToOffice(userId);
    for (const { userId } of scoped.people) await scopeGrantsToOffice(userId);

    const proposal = (await propose(maker.token, await seedEmployment())).body
      .data!.id as string;
    const before = await rowCounts();

    // An employee's own payslip is theirs in every office (Issue #961). The two
    // reads are confined on the branch that reads another person's.
    const confinable = SURFACE.filter(
      (entry) => entry.route !== "payslips/[id]/acknowledge POST"
    );

    for (const caller of [assigned, scoped]) {
      for (const entry of confinable) {
        const answer = await entry.run(
          caller.holderOf(entry.permission).token,
          proposal
        );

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
    const support = await seedCrew({ delegated: true });

    for (const { userId } of support.people) {
      await seedLiveSupportGrant(admin(), tenantId, {
        support: userId,
        approver: hr.userId
      });
    }

    const proposal = (await propose(hr.token, await seedEmployment())).body
      .data!.id as string;
    const before = await rowCounts();

    for (const entry of SURFACE) {
      const answer = await entry.run(
        support.holderOf(entry.permission).token,
        proposal
      );

      expect([entry.route, answer.status, answer.body.error?.code]).toEqual([
        entry.route,
        403,
        "SUPPORT_SESSION_FORBIDDEN"
      ]);
      expect(answer.body.data).toBeUndefined();
    }

    expect(await rowCounts()).toEqual(before);

    for (const { userId } of support.people) {
      const logged = (await admin()`
        SELECT DISTINCT decision, matched_policy FROM awcms_abac_decision_logs
        WHERE tenant_id = ${tenantId} AND tenant_user_id = ${userId}
      `) as unknown[];
      expect(logged).toEqual([
        { decision: "deny", matched_policy: "delegated_payroll_forbidden" }
      ]);
    }
  });

  test("a machine credential with as many permissions as one may hold gets nothing, from any handler", async () => {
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
      await setPolicy(plain.token, "strict"),
      await approveAccount(plain.token, (await seedAccount()).id),
      await revealAccount(plain.token, (await seedAccount()).id),
      await call(exportPayslipsRoute, "GET", "payslips/export", plain.token, {
        query: `runId=${crypto.randomUUID()}`
      })
    ]) {
      expect(answer.status).toBe(403);
      expect(answer.body.error?.code).toBe("MFA_ENROLMENT_REQUIRED");
    }
  });

  test("approving pay and publishing or retiring a deduction type need a fresh step-up; rejecting pay does not", async () => {
    if (!handlerReady) return;
    const hr = await seedPerson(ALL);
    const stale = await seedPerson(ALL, { steppedUp: false });
    const fresh = await seedPerson(ALL);
    const newProposal = async () =>
      (await propose(hr.token, await seedEmployment())).body.data!.id as string;
    const proposal = await newProposal();
    const typeId = await seedDraftType();

    for (const answer of [
      await approve(stale.token, proposal),
      await publishType(stale.token, typeId),
      await retireType(stale.token, typeId)
    ]) {
      expect([answer.status, answer.body.error?.code]).toEqual([
        403,
        "STEP_UP_REQUIRED"
      ]);
    }

    // The refusals decided nothing: both are still open for the next person.
    expect((await approve(fresh.token, proposal)).status).toBe(200);
    expect((await publishType(fresh.token, typeId)).status).toBe(200);
    expect((await reject(stale.token, await newProposal())).status).toBe(200);
    expect((await retireType(fresh.token, typeId)).status).toBe(200);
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
      const accountId = (await seedAccount(ACCOUNT)).id;

      expect(
        (await addAccount(hr.token, first, { accountNumber: ACCOUNT })).status
      ).toBe(202);
      const setId = (await createRuleSet(hr.token)).body.data!.id as string;
      const rule = {
        setId,
        versionId: (await draftRule(hr.token, setId)).body.data!.id as string
      };

      for (const answer of [
        await approveAccount(boss.token, accountId),
        await retireAccount(boss.token, accountId),
        await editRule(hr.token, rule),
        await publishRule(boss.token, rule, { revision: 2 }),
        await putCalculationSettings(boss.token),
        await decideSetRetirement("withdraw", hr.token, await seedRetirement()),
        await approve(boss.token, id),
        await reject(boss.token, otherId),
        await publishType(boss.token, typeId),
        await retireType(boss.token, typeId),
        await voidPeriod(hr.token, periodId),
        await closePeriod(hr.token, await seedEndedPeriod()),
        await setPolicy(hr.token, "relaxed")
      ]) {
        expect(answer.status).toBe(200);
      }

      const retiring = await proposeSetRetirement(hr.token, setId);

      expect(retiring.status).toBe(201);
      expect(
        (
          await decideSetRetirement("confirm", boss.token, {
            setId,
            retirementId: retiring.body.data!.id as string
          })
        ).status
      ).toBe(200);

      const approver = await seedPerson(RUN_APPROVER);
      const payer = await seedPerson(RUN_PAYER);
      const { runId } = await seedRun(first, undefined, CANARY);
      const draft = await newRun(hr.token, await seedPeriod());

      expect(draft.status).toBe(201);

      for (const [status, answer] of [
        [200, await cancelRun(hr.token, draft.body.data!.id as string)],
        [200, await approveRun(approver.token, runId)],
        [200, await finalizeRun(approver.token, runId)],
        [409, await payRun(payer.token, runId, { calculationRevision: 2 })]
      ] as const) {
        expect(answer.status).toBe(status);
      }

      const reversal = await askReversal(hr.token, runId, await seedPeriod());

      expect(reversal.status).toBe(201);

      const calculator = await seedPerson(["hr_payroll.runs.calculate"]);

      expect(
        (await calculateRun(calculator.token, reversal.body.data!.id as string))
          .status
      ).toBe(200);

      const paid = (await seedRun(second, undefined, CANARY)).runId;
      await advanceRun(paid, "finalized");
      expect((await payRun(payer.token, paid)).status).toBe(200);

      // Issue #961: the note on the payslip that payment released.
      const [slip] = (await admin()`
        SELECT id FROM awcms_hr_payslips WHERE run_id = ${paid}
      `) as { id: string }[];
      const noted = await call(
        payslipNoteRoute,
        "POST",
        `payslips/${slip!.id}/notes`,
        hr.token,
        {
          id: slip!.id,
          body: { note: "Invented Quillfeather correction of an allowance." }
        }
      );

      expect(noted.status).toBe(201);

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
        expect(row.text).not.toContain(ACCOUNT_DIGITS);
        expect(row.text).not.toContain(HOLDER);
        // The two flags that name the gross base are booleans, not figures.
        expect(
          keysOf(row.response_body).filter(
            (key) =>
              /amount|account|salary|gross|totals|^net/i.test(key) &&
              !["countsInGross", "basePayCountsInGross"].includes(key)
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

        if (row.request_scope.startsWith("hr_payroll_run_")) {
          const { data } = row.response_body as { data: object };

          expect(["masked", "warnings", ...RUN_RECEIPT_KEYS]).toEqual(
            expect.arrayContaining(Object.keys(data))
          );
        }
      }
    });

    test("a canary salary stays in the pay tables: no other table, log line or refusal holds it", async () => {
      if (!handlerReady) return;
      const priorLevel = process.env.LOG_LEVEL;
      const { lines, restore } = captureConsole();
      const refusals: Answer[] = [];
      const steps: Answer[] = [];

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
        const approver = await seedPerson(RUN_APPROVER);
        const payer = await seedPerson(RUN_PAYER);
        const later = { calculationRevision: 2 };

        refusals.push(
          await approveRun(approver.token, runId, later),
          await finalizeRun(approver.token, runId)
        );
        steps.push(await approveRun(approver.token, runId));
        steps.push(await finalizeRun(approver.token, runId));
        refusals.push(await payRun(payer.token, runId, later));
        steps.push(await payRun(payer.token, runId));
        refusals.push(await cancelRun(hr.token, runId));
        steps.push(await runEvents(hr.token, runId));
        const reversal = await askReversal(hr.token, runId, await seedPeriod());
        const reversalId = reversal.body.data!.id as string;
        const calculator = await seedPerson(["hr_payroll.runs.calculate"]);

        steps.push(
          reversal,
          await cancelRun(
            hr.token,
            (await seedRun(undefined, undefined, CANARY)).runId
          ),
          // The run was paid, so this writes a claim over the canary amount.
          await calculateRun(calculator.token, reversalId)
        );
        refusals.push(await calculateRun(calculator.token, reversalId));

        await list(hr.token);
        await readOne(hr.token, id);
        await runs(hr.token);
        await oneRun(hr.token, runId);
        await runLines(hr.token, runId);
        // Issue #961: the export reads every payslip of the run, and records it.
        expect(
          (
            await call(
              exportPayslipsRoute,
              "GET",
              "payslips/export",
              hr.token,
              { query: `runId=${runId}` }
            )
          ).status
        ).toBe(200);
      } finally {
        restore();
        if (priorLevel === undefined) delete process.env.LOG_LEVEL;
        else process.env.LOG_LEVEL = priorLevel;
      }

      expect(refusals.map((answer) => answer.status)).toEqual([
        409, 409, 400, 400, 403, 403, 409, 409, 409, 409, 409, 409, 409
      ]);
      expect(steps.map((answer) => answer.status)).toEqual([
        200, 200, 200, 200, 201, 200, 200
      ]);
      expect(JSON.stringify([refusals, steps])).not.toContain(CANARY_DIGITS);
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
        "awcms_hr_payroll_runs",
        // Issue #961: the totals the database derived from the lines.
        "awcms_hr_payslips"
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
        () => runEvents(token, runId),
        () => runEvents(token, crypto.randomUUID()),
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

  describe("the steps of a run (Issue #960)", () => {
    const refusalOf = (answer: Answer) => [
      answer.status,
      answer.body.error?.code
    ];
    const idOf = (answer: Answer) => answer.body.data!.id as string;
    const stateOf = async (id: string) =>
      (
        (await admin()`
          SELECT status FROM awcms_hr_payroll_runs WHERE id = ${id}`) as {
          status: string;
        }[]
      )[0]!.status;

    test("a regular run is refused in a period that is not one month, which stays voidable", async () => {
      if (!handlerReady) return;
      const hr = await seedPerson(ALL);
      // 1 to 28 March is not a month.
      const period = (await addPeriod(hr.token, "2097-03")).body.data!
        .id as string;

      expect(refusalOf(await newRun(hr.token, period))).toEqual([
        409,
        "RUN_PERIOD_NOT_ONE_MONTH"
      ]);
      expect((await voidPeriod(hr.token, period)).status).toBe(200);
    });

    test("a draft is created in an open period, with a warning when an off-cycle run is beside it", async () => {
      if (!handlerReady) return;
      const hr = await seedPerson(ALL);
      const periodId = await seedPeriod();
      const first = await newRun(hr.token, periodId);

      expect(first.status).toBe(201);
      expect(first.body.data).toEqual({
        masked: true,
        warnings: [],
        id: idOf(first),
        periodId,
        runNo: 1,
        kind: "regular",
        currencyCode: "XTS",
        status: "draft",
        sodMode: null,
        calculationRevision: 0,
        reversesRunId: null,
        createdAt: first.body.data!.createdAt,
        approvedAt: null,
        finalizedAt: null,
        paidAt: null,
        cancelledAt: null
      });
      expect((await newRun(hr.token, periodId)).body.data!.warnings).toEqual(
        []
      );

      const extra = await newRun(hr.token, periodId, { kind: "off_cycle" });

      expect(extra.body.data!.warnings).toEqual(["OTHER_RUN_IN_PERIOD"]);
      expect((await newRun(hr.token, periodId)).body.data!.warnings).toEqual([
        "OTHER_RUN_IN_PERIOD"
      ]);
      expect((await cancelRun(hr.token, idOf(extra))).status).toBe(200);
      expect((await newRun(hr.token, periodId)).body.data!.warnings).toEqual(
        []
      );

      const created = await audits("hr_payroll.run.created");

      expect(created).toHaveLength(5);
      expect(created[0]!.severity).toBe("info");
      expect(created[0]!.attributes).toEqual({
        periodId,
        kind: "regular",
        calculationRevision: 0,
        sodMode: null
      });
    });

    test("a draft is refused outside an open period, and for input that is not on the list", async () => {
      if (!handlerReady) return;
      const hr = await seedPerson(ALL);
      const boss = await seedPerson(ALL);
      const locked = await seedPeriod();
      const voided = await seedPeriod();

      await lockPeriod(locked, boss.userId);
      expect((await voidPeriod(hr.token, voided)).status).toBe(200);

      expect(refusalOf(await newRun(hr.token, crypto.randomUUID()))).toEqual([
        404,
        "PERIOD_NOT_FOUND"
      ]);

      for (const periodId of [locked, voided]) {
        expect(refusalOf(await newRun(hr.token, periodId))).toEqual([
          409,
          "PERIOD_NOT_OPEN"
        ]);
      }

      const open = await seedPeriod();

      for (const wrong of [
        { kind: "reversal" },
        { currencyCode: "xts" },
        { periodId: "not-a-uuid" },
        { status: "approved" },
        { correctsRunId: crypto.randomUUID() }
      ]) {
        expect(refusalOf(await newRun(hr.token, open, wrong))).toEqual([
          400,
          "VALIDATION_ERROR"
        ]);
      }

      expect(await rowCounts()).toMatchObject({ run_steps: 0 });
    });

    test("approve, finalize and pay: one calculation, one order, receipts without a figure, an event for each", async () => {
      if (!handlerReady) return;
      const hr = await seedPerson(ALL);
      const approver = await seedPerson(["hr_payroll.runs.approve"]);
      const finalizer = await seedPerson(["hr_payroll.runs.finalise"]);
      const payer = await seedPerson(["hr_payroll.runs.pay"]);
      const receipt = createContractValidator(
        await loadBundledContract(),
        "/components/schemas/HrPayrollRunReceipt"
      );
      const { runId, actor } = await seedRun();
      const steps = [
        ["approved", approveRun, approver],
        ["finalized", finalizeRun, finalizer],
        ["paid", payRun, payer]
      ] as const;

      expect(refusalOf(await finalizeRun(finalizer.token, runId))).toEqual([
        409,
        "RUN_INVALID_STATE"
      ]);

      for (const [status, step, person] of steps) {
        expect(
          refusalOf(await step(person.token, runId, { calculationRevision: 2 }))
        ).toEqual([409, "RUN_REVISION_STALE"]);
        expect(refusalOf(await step(person.token, runId, {}))).toEqual([
          400,
          "VALIDATION_ERROR"
        ]);

        const key = nextKey();
        const answer = await step(person.token, runId, undefined, key);

        expect(answer.status).toBe(200);
        expect(answer.body.data!.status).toBe(status);
        expect(answer.body.data!.sodMode).toBe("strict");
        expect(receipt(answer.body.data)).toEqual({ valid: true, errors: "" });

        // A replay says the same and takes no second step.
        expect((await step(person.token, runId, undefined, key)).body).toEqual(
          answer.body
        );
        expect(
          refusalOf(
            await step(person.token, runId, { calculationRevision: 2 }, key)
          )
        ).toEqual([409, "IDEMPOTENCY_CONFLICT"]);
        expect(refusalOf(await step(person.token, runId))).toEqual([
          409,
          "RUN_INVALID_STATE"
        ]);

        const recorded = await audits(`hr_payroll.run.${status}`);

        expect(recorded).toHaveLength(1);
        expect(recorded[0]!.severity).toBe("warning");
        expect(Object.keys(recorded[0]!.attributes).sort()).toEqual([
          "calculationRevision",
          "kind",
          "periodId",
          "sodMode",
          ...(status === "approved" ? ["totalsDigest"] : [])
        ]);
        expect(recorded[0]!.text).not.toContain(AMOUNT);
      }

      // The schema is closed, so the check above means something.
      expect(
        receipt({
          ...(await cancelRun(hr.token, (await seedRun()).runId)).body.data,
          netTotal: AMOUNT
        }).valid
      ).toBe(false);

      const listed = await runEvents(hr.token, runId);

      expect(listed.status).toBe(200);
      expect(listed.body.data!.nextCursor).toBeNull();
      expect(
        (listed.body.data!.events as Record<string, unknown>[]).map((event) => [
          event.seq,
          event.fromStatus,
          event.toStatus,
          event.calculationRevision,
          event.actedBy
        ])
      ).toEqual([
        [1, null, "draft", 0, actor],
        [2, "draft", "calculated", 1, actor],
        [3, "calculated", "approved", 1, approver.userId],
        [4, "approved", "finalized", 1, finalizer.userId],
        [5, "finalized", "paid", 1, payer.userId]
      ]);
      expect(JSON.stringify(listed.body)).not.toContain(AMOUNT);
      expect(await audits("sensitive_read.payroll_run")).toHaveLength(1);
      expect(refusalOf(await runEvents(hr.token, crypto.randomUUID()))).toEqual(
        [404, "RESOURCE_NOT_FOUND"]
      );
      expect(
        refusalOf(await runEvents(hr.token, runId, "cursor=nonsense"))[0]
      ).toBe(400);
    });

    test("strict: who prepared, approved or finalized a run does not go on with it, also under another login", async () => {
      if (!handlerReady) return;
      const approve = ["hr_payroll.runs.approve"];
      const finish = ["hr_payroll.runs.finalise", "hr_payroll.runs.pay"];
      const preparer = await seedPerson(approve);
      const preparerAgain = await seedPerson(finish, {
        profileId: preparer.profileId
      });
      const approver = await seedPerson(approve);
      const approverAgain = await seedPerson(finish, {
        profileId: approver.profileId
      });
      const finisher = await seedPerson(finish);
      const { runId } = await seedRun(
        undefined,
        undefined,
        AMOUNT,
        preparer.userId
      );
      const draft = async (answer: Promise<Answer>) => refusalOf(await answer);

      expect(await draft(approveRun(preparer.token, runId))).toEqual([
        403,
        "RUN_PREPARER_FORBIDDEN"
      ]);
      expect((await approveRun(approver.token, runId)).status).toBe(200);
      expect(await draft(finalizeRun(preparerAgain.token, runId))).toEqual([
        403,
        "RUN_PREPARER_FORBIDDEN"
      ]);
      expect((await finalizeRun(finisher.token, runId)).status).toBe(200);
      expect(await draft(payRun(preparerAgain.token, runId))).toEqual([
        403,
        "RUN_PREPARER_FORBIDDEN"
      ]);
      expect(await draft(payRun(approverAgain.token, runId))).toEqual([
        403,
        "RUN_APPROVER_FORBIDDEN"
      ]);
      expect(await draft(payRun(finisher.token, runId))).toEqual([
        403,
        "RUN_FINALIZER_FORBIDDEN"
      ]);
      expect(await stateOf(runId)).toBe("finalized");
      expect(await audits("hr_payroll.run.paid")).toHaveLength(0);
    });

    test("relaxed: the preparer may finalize and pay, but nobody approves their own work or pays what they approved", async () => {
      if (!handlerReady) return;
      const hr = await seedPerson(ALL);
      const preparer = await seedPerson(["hr_payroll.runs.approve"]);
      const preparerAgain = await seedPerson(
        ["hr_payroll.runs.finalise", "hr_payroll.runs.pay"],
        { profileId: preparer.profileId }
      );
      const approver = await seedPerson(["hr_payroll.runs.approve"]);
      const approverAgain = await seedPerson(["hr_payroll.runs.pay"], {
        profileId: approver.profileId
      });

      expect((await setPolicy(hr.token, "relaxed")).status).toBe(200);

      const { runId } = await seedRun(
        undefined,
        undefined,
        AMOUNT,
        preparer.userId
      );

      // The run keeps the mode it was calculated in.
      expect((await setPolicy(hr.token, "strict")).status).toBe(200);
      expect(refusalOf(await approveRun(preparer.token, runId))).toEqual([
        403,
        "RUN_PREPARER_FORBIDDEN"
      ]);

      const approved = await approveRun(approver.token, runId);

      expect(approved.body.data!.sodMode).toBe("relaxed");
      expect((await finalizeRun(preparerAgain.token, runId)).status).toBe(200);
      expect(refusalOf(await payRun(approverAgain.token, runId))).toEqual([
        403,
        "RUN_APPROVER_FORBIDDEN"
      ]);
      expect((await payRun(preparerAgain.token, runId)).status).toBe(200);
    });

    test("a person the run pays takes no step of it except cancelling", async () => {
      if (!handlerReady) return;
      const employee = await seedPerson(RUN_APPROVER);
      const asPayer = await seedPerson(RUN_PAYER, {
        profileId: employee.profileId
      });
      const asHr = await seedPerson(ALL, { profileId: employee.profileId });
      const employmentId = await seedEmployment({
        profileId: employee.profileId
      });
      const { runId } = await seedRun(employmentId);
      const own = [403, "OWN_PAY_FORBIDDEN"];

      expect(refusalOf(await approveRun(employee.token, runId))).toEqual(own);
      await advanceRun(runId, "approved");
      expect(refusalOf(await finalizeRun(employee.token, runId))).toEqual(own);

      const other = (await seedRun(employmentId)).runId;

      await advanceRun(other, "finalized");
      expect(refusalOf(await payRun(asPayer.token, other))).toEqual(own);
      expect(
        refusalOf(await askReversal(asHr.token, other, await seedPeriod()))
      ).toEqual(own);
      expect((await cancelRun(asHr.token, runId)).status).toBe(200);
    });

    test("a person who holds both sides of a rule is refused before the run is read", async () => {
      if (!handlerReady) return;
      const both = await seedPerson([
        "hr_payroll.runs.approve",
        "hr_payroll.runs.pay"
      ]);
      const unknown = crypto.randomUUID();

      for (const step of [approveRun, payRun]) {
        expect(refusalOf(await step(both.token, unknown))).toEqual([
          403,
          "SOD_CONFLICT"
        ]);
      }
    });

    test("approve, finalize, pay and reverse need an enrolled factor and a recent step-up", async () => {
      if (!handlerReady) return;
      const reached = {
        approve: (await seedRun()).runId,
        finalize: await seedRunAt("approved"),
        pay: await seedRunAt("finalized")
      };
      const periodId = await seedPeriod();

      for (const [permission, step] of [
        [
          "hr_payroll.runs.approve",
          (token: string) => approveRun(token, reached.approve)
        ],
        [
          "hr_payroll.runs.finalise",
          (token: string) => finalizeRun(token, reached.finalize)
        ],
        ["hr_payroll.runs.pay", (token: string) => payRun(token, reached.pay)],
        [
          "hr_payroll.runs.reverse",
          (token: string) => askReversal(token, reached.pay, periodId)
        ]
      ] as const) {
        const plain = await seedPerson([permission], {
          enrolled: false,
          steppedUp: false
        });
        const stale = await seedPerson([permission], { steppedUp: false });

        expect(refusalOf(await step(plain.token))).toEqual([
          403,
          "MFA_ENROLMENT_REQUIRED"
        ]);
        expect(refusalOf(await step(stale.token))).toEqual([
          403,
          "STEP_UP_REQUIRED"
        ]);
      }

      expect(await rowCounts()).toMatchObject({ run_steps: 0 });
    });

    test("a lock needs a recent step-up from a person with a factor, and records it when there is none", async () => {
      if (!handlerReady) return;
      const stale = await seedPerson(["hr_payroll.periods.lock"], {
        steppedUp: false
      });
      const plain = await seedPerson(["hr_payroll.periods.lock"], {
        enrolled: false,
        steppedUp: false
      });
      const periodId = await seedEndedPeriod();

      expect(refusalOf(await closePeriod(stale.token, periodId))).toEqual([
        403,
        "STEP_UP_REQUIRED"
      ]);
      expect((await closePeriod(plain.token, periodId)).status).toBe(200);
      expect(
        (await audits("hr_payroll.period.locked")).map(
          (event) => event.attributes.stepUp
        )
      ).toEqual(["not_enrolled"]);
    });

    test("a line written after the calculation blocks the approval", async () => {
      if (!handlerReady) return;
      const approver = await seedPerson(["hr_payroll.runs.approve"]);
      const { runId, actor } = await seedRun();
      const employmentId = await seedEmployment();

      await asPayrollActor(actor, async (tx) => {
        await tx`
          INSERT INTO awcms_hr_payroll_run_lines
            (tenant_id, run_id, employment_id, element_kind, element_code, amount,
             basis)
          VALUES (${tenantId}, ${runId}, ${employmentId}, 'earning', 'bonus', 1,
                  'fixed')`;
      });

      expect(refusalOf(await approveRun(approver.token, runId))).toEqual([
        409,
        "RUN_CHANGED_AFTER_CALCULATION"
      ]);
      expect(await stateOf(runId)).toBe("calculated");
    });

    test("a deduction type that was withdrawn since blocks the approval", async () => {
      if (!handlerReady) return;
      const hr = await seedPerson(ALL);
      const boss = await seedPerson(ALL);
      const approver = await seedPerson(["hr_payroll.runs.approve"]);
      const typeId = idOf(await draftType(hr.token));

      expect((await publishType(boss.token, typeId)).status).toBe(200);

      const { runId, actor } = await seedRun();

      await asPayrollActor(actor, async (tx) => {
        await tx`
          INSERT INTO awcms_hr_payroll_run_lines
            (tenant_id, run_id, employment_id, element_kind, element_code, amount,
             basis, deduction_type_id, evidence_ref)
          SELECT tenant_id, run_id, employment_id, 'deduction', 'staff_loan', 1,
                 'fixed', ${typeId}::uuid, 'doc:invented-7'
          FROM awcms_hr_payroll_run_lines WHERE run_id = ${runId}`;
        await tx`
          UPDATE awcms_hr_payroll_runs SET status = 'calculated'
          WHERE id = ${runId}`;
      });
      expect((await retireType(boss.token, typeId)).status).toBe(200);
      expect(
        refusalOf(
          await approveRun(approver.token, runId, { calculationRevision: 2 })
        )
      ).toEqual([409, "DEDUCTION_TYPE_WITHDRAWN"]);
    });

    test("a run is cancelled until it is finalized, with a reason, and only once", async () => {
      if (!handlerReady) return;
      const hr = await seedPerson(ALL);
      const { runId } = await seedRun();
      const approved = await seedRunAt("approved");
      const finalized = await seedRunAt("finalized");

      for (const body of [{}, { reasonCode: "Free text" }]) {
        expect(refusalOf(await cancelRun(hr.token, runId, body))).toEqual([
          400,
          "VALIDATION_ERROR"
        ]);
      }

      for (const id of [runId, approved]) {
        const answer = await cancelRun(hr.token, id);

        expect(answer.status).toBe(200);
        expect(answer.body.data!.status).toBe("cancelled");
      }

      for (const id of [runId, finalized]) {
        expect(refusalOf(await cancelRun(hr.token, id))).toEqual([
          409,
          "RUN_INVALID_STATE"
        ]);
      }

      expect(refusalOf(await cancelRun(hr.token, crypto.randomUUID()))).toEqual(
        [404, "RESOURCE_NOT_FOUND"]
      );

      const events = (await runEvents(hr.token, runId)).body.data!
        .events as Record<string, unknown>[];

      expect(events.at(-1)).toMatchObject({
        fromStatus: "calculated",
        toStatus: "cancelled",
        reasonCode: "wrong_input",
        actedBy: hr.userId
      });

      const recorded = await audits("hr_payroll.run.cancelled");

      expect(recorded).toHaveLength(2);
      expect(recorded[0]!.severity).toBe("warning");
      expect(recorded[0]!.attributes.reasonCode).toBe("wrong_input");
    });

    test("a reversal is asked for by one person, approved by another, and undoes the run when it is finalized", async () => {
      if (!handlerReady) return;
      const asker = await seedPerson([
        "hr_payroll.runs.reverse",
        "hr_payroll.runs.approve",
        "hr_payroll.runs.finalise"
      ]);
      const hr = await seedPerson(ALL);
      const approver = await seedPerson(["hr_payroll.runs.approve"]);
      const originalPayer = await seedPerson(["hr_payroll.runs.pay"]);
      const payerAgain = await seedPerson(
        ["hr_payroll.runs.reverse", "hr_payroll.runs.approve"],
        { profileId: originalPayer.profileId }
      );
      const before = await seedPeriod();
      const { runId } = await seedRun();

      await advanceRun(runId, "paid", { paid: originalPayer.userId });

      const periodId = await seedPeriod();
      const locked = await seedPeriod();

      await lockPeriod(locked, hr.userId);

      for (const [person, target, status, code] of [
        [payerAgain, periodId, 403, "ORIGINAL_PAYER_FORBIDDEN"],
        [asker, before, 409, "PERIOD_BEFORE_ORIGINAL"],
        [asker, locked, 409, "PERIOD_NOT_OPEN"],
        [asker, crypto.randomUUID(), 404, "PERIOD_NOT_FOUND"]
      ] as const) {
        expect(
          refusalOf(await askReversal(person.token, runId, target))
        ).toEqual([status, code]);
      }

      const asked = await askReversal(asker.token, runId, periodId);
      const reversalId = idOf(asked);

      expect(asked.status).toBe(201);
      expect(asked.body.data).toMatchObject({
        kind: "reversal",
        status: "draft",
        currencyCode: "XTS",
        reversesRunId: runId,
        periodId
      });
      expect(await stateOf(runId)).toBe("paid");
      expect(refusalOf(await askReversal(hr.token, runId, periodId))).toEqual([
        409,
        "RUN_REVERSAL_OPEN"
      ]);

      expect(refusalOf(await approveRun(approver.token, reversalId))).toEqual([
        409,
        "RUN_INVALID_STATE"
      ]);

      const calculator = await seedPerson(["hr_payroll.runs.calculate"]);
      const calculated = await calculateRun(calculator.token, reversalId);

      expect(calculated.status).toBe(200);
      expect(calculated.body.data).toMatchObject({
        status: "calculated",
        calculationRevision: 1
      });
      expect(JSON.stringify(calculated.body)).not.toContain("98765");
      expect(
        refusalOf(await calculateRun(calculator.token, reversalId))
      ).toEqual([409, "RUN_INVALID_STATE"]);

      expect(refusalOf(await approveRun(asker.token, reversalId))).toEqual([
        403,
        "REVERSAL_REQUESTER_FORBIDDEN"
      ]);
      expect(refusalOf(await approveRun(payerAgain.token, reversalId))).toEqual(
        [403, "ORIGINAL_PAYER_FORBIDDEN"]
      );
      expect((await approveRun(approver.token, reversalId)).status).toBe(200);
      expect(await stateOf(runId)).toBe("paid");

      const finalized = await finalizeRun(asker.token, reversalId);

      expect(finalized.status).toBe(200);
      expect(finalized.body.data!.status).toBe("finalized");
      expect(JSON.stringify(finalized.body)).not.toContain("98765");
      expect(await stateOf(runId)).toBe("reversed");

      // The reversal gives the totals back and claims what was paid.
      const totals = (await admin()`
        SELECT sum(l.amount) FILTER (WHERE l.element_kind = 'earning') = 0 AS earnings_restored,
               -sum(l.amount) FILTER (WHERE l.element_kind = 'recovery')
                 = sum(l.amount) FILTER (WHERE l.run_id = ${runId}) AS claim_is_what_was_paid
        FROM awcms_hr_payroll_run_lines l
        WHERE l.run_id IN (${runId}, ${reversalId})`) as Record<
        string,
        unknown
      >[];

      expect(totals[0]).toEqual({
        earnings_restored: true,
        claim_is_what_was_paid: true
      });

      // It ends there: it is not paid, and a reversal is not reversed.
      const payer = await seedPerson(["hr_payroll.runs.pay"]);

      for (const answer of [
        await payRun(payer.token, reversalId),
        await askReversal(asker.token, reversalId, periodId),
        await askReversal(asker.token, runId, periodId)
      ]) {
        expect(refusalOf(answer)).toEqual([409, "RUN_INVALID_STATE"]);
      }

      const [requested] = await audits("hr_payroll.run.reversal_requested");
      const [reversed] = await audits("hr_payroll.run.reversed");

      expect(requested!.severity).toBe("critical");
      expect(requested!.attributes).toMatchObject({
        reversesRunId: runId,
        reasonCode: "wrong_hours"
      });
      expect(reversed!.severity).toBe("critical");
      expect(reversed!.attributes).toMatchObject({ reversalRunId: reversalId });
      expect(reversed!.text).toContain(runId);

      const events = (await runEvents(hr.token, runId)).body.data!
        .events as Record<string, unknown>[];

      expect(events.at(-1)).toMatchObject({
        fromStatus: "paid",
        toStatus: "reversed",
        actedBy: asker.userId
      });
    });

    test("a payout account that changed after the approval stops finalize and pay, and a reversal is the way out (PS-12)", async () => {
      if (!handlerReady) return;
      const hr = await seedPerson(ALL);
      const approver = await seedPerson(RUN_APPROVER);
      const payer = await seedPerson(RUN_PAYER);
      const putInForce = async (employmentId: string, number: string) => {
        const { id } = await seedAccount(number, employmentId);
        expect((await approveAccount(hr.token, id)).status).toBe(200);

        return id;
      };

      // In force before the approval: nothing changed, the run is paid.
      const steady = await seedEmployment();
      await putInForce(steady, "20000000001");
      const unchanged = (await seedRun(steady)).runId;

      for (const answer of [
        await approveRun(approver.token, unchanged),
        await finalizeRun(approver.token, unchanged),
        await payRun(payer.token, unchanged)
      ]) {
        expect(answer.status).toBe(200);
      }

      // Put in force after the approval: finalize is refused, cancel stays open.
      const approvedOnly = await seedEmployment();
      const first = (await seedRun(approvedOnly)).runId;

      expect((await approveRun(approver.token, first)).status).toBe(200);
      await putInForce(approvedOnly, ACCOUNT);

      const refused = await finalizeRun(approver.token, first);

      expect(refusalOf(refused)).toEqual([409, "RUN_PAYOUT_ACCOUNT_CHANGED"]);
      expect(JSON.stringify(refused.body)).not.toContain(ACCOUNT_DIGITS);
      expect(JSON.stringify(refused.body)).not.toContain(approvedOnly);
      expect(await stateOf(first)).toBe("approved");
      expect((await cancelRun(hr.token, first)).status).toBe(200);

      // Retired after finalize: pay is refused, and the reversal goes through.
      const finalizedOnly = await seedEmployment();
      const account = await putInForce(finalizedOnly, "20000000002");
      const second = (await seedRun(finalizedOnly)).runId;

      await advanceRun(second, "finalized");
      expect((await retireAccount(hr.token, account)).status).toBe(200);

      const unpaid = await payRun(payer.token, second);

      expect(refusalOf(unpaid)).toEqual([409, "RUN_PAYOUT_ACCOUNT_CHANGED"]);
      expect(JSON.stringify(unpaid.body)).not.toContain(finalizedOnly);
      expect(await stateOf(second)).toBe("finalized");

      const recorded = await audits("hr_payroll.run.payout_account_changed");

      expect(recorded.map((row) => row.attributes.step)).toEqual([
        "finalized",
        "paid"
      ]);
      for (const row of recorded) {
        expect(row.severity).toBe("critical");
        for (const secret of [
          ACCOUNT_DIGITS,
          "20000000002",
          HOLDER,
          account,
          approvedOnly,
          finalizedOnly
        ]) {
          expect(row.text).not.toContain(secret);
        }
      }

      const asker = await seedPerson(["hr_payroll.runs.reverse"]);
      const calculator = await seedPerson(["hr_payroll.runs.calculate"]);
      const reversalId = idOf(
        await askReversal(asker.token, second, await seedPeriod())
      );

      for (const answer of [
        await calculateRun(calculator.token, reversalId),
        await approveRun(approver.token, reversalId),
        await finalizeRun(approver.token, reversalId)
      ]) {
        expect(answer.status).toBe(200);
      }
      expect(await stateOf(second)).toBe("reversed");
    });

    test("a reversal is not calculated by who asked for it or whom it takes money from", async () => {
      if (!handlerReady) return;
      const asker = await seedPerson([
        "hr_payroll.runs.reverse",
        "hr_payroll.runs.calculate"
      ]);
      const payee = await seedPerson(["hr_payroll.runs.calculate"]);
      const { runId } = await seedRun(
        await seedEmployment({ profileId: payee.profileId })
      );

      await advanceRun(runId, "finalized");

      const reversalId = idOf(
        await askReversal(asker.token, runId, await seedPeriod())
      );

      expect(refusalOf(await calculateRun(asker.token, reversalId))).toEqual([
        403,
        "REVERSAL_REQUESTER_FORBIDDEN"
      ]);
      expect(refusalOf(await calculateRun(payee.token, reversalId))).toEqual([
        403,
        "OWN_PAY_FORBIDDEN"
      ]);
      expect(await stateOf(reversalId)).toBe("draft");

      // Never paid, so there is nothing to claim.
      const other = await seedPerson(["hr_payroll.runs.calculate"]);

      expect((await calculateRun(other.token, reversalId)).status).toBe(200);
      expect(
        await admin()`
          SELECT element_kind FROM awcms_hr_payroll_run_lines
          WHERE run_id = ${reversalId}`
      ).toEqual([{ element_kind: "earning" }]);
    });

    test("a calculation takes no field from the caller", async () => {
      if (!handlerReady) return;
      const calculator = await seedPerson(["hr_payroll.runs.calculate"]);
      const reversalId = await seedDraftReversal();

      expect(
        refusalOf(
          await calculateRun(calculator.token, reversalId, undefined, {
            amount: "1"
          })
        )
      ).toEqual([400, "VALIDATION_ERROR"]);
      expect(await stateOf(reversalId)).toBe("draft");
    });

    test("a reversal of several employees negates every kind of line and claims what each received", async () => {
      if (!handlerReady) return;
      const asker = await seedPerson(["hr_payroll.runs.reverse"]);
      const calculator = await seedPerson(["hr_payroll.runs.calculate"]);
      const [first, second, unpaid] = [
        await seedEmployment(),
        await seedEmployment(),
        await seedEmployment()
      ];
      const typeId = await seedDraftType();
      const publisher = (await seedPerson([])).userId;
      const preparer = (await seedPerson([])).userId;
      const periodId = await seedPeriod();

      await asPayrollActor(publisher, async (tx) => {
        await tx`
          UPDATE awcms_hr_payroll_deduction_types SET status = 'published'
          WHERE id = ${typeId}`;
      });

      const runId = await asPayrollActor(preparer, async (tx) => {
        const runs = (await tx`
          INSERT INTO awcms_hr_payroll_runs
            (tenant_id, period_id, kind, currency_code)
          VALUES (${tenantId}, ${periodId}, 'regular', 'XTS')
          RETURNING id`) as { id: string }[];
        const id = runs[0]!.id;

        for (const [employmentId, kind, amount] of [
          [first, "earning", "1000"],
          [first, "withholding", "100"],
          [first, "deduction", "200"],
          [second, "earning", "500"],
          [second, "employer_contribution", "50"],
          [unpaid, "earning", "300"],
          [unpaid, "withholding", "300"]
        ] as const) {
          const isDeduction = kind === "deduction";

          await tx`
            INSERT INTO awcms_hr_payroll_run_lines
              (tenant_id, run_id, employment_id, element_kind, element_code,
               amount, basis, deduction_type_id, evidence_ref)
            VALUES (${tenantId}, ${id}, ${employmentId}, ${kind}, ${kind},
                    ${amount}::numeric, 'fixed',
                    ${isDeduction ? typeId : null},
                    ${isDeduction ? "doc:invented-1" : null})`;
        }

        await tx`
          UPDATE awcms_hr_payroll_runs SET status = 'calculated'
          WHERE id = ${id}`;
        await recordCalculation(tx, id);

        return id;
      });

      await advanceRun(runId, "paid");

      const reversalId = idOf(
        await askReversal(asker.token, runId, await seedPeriod())
      );

      expect((await calculateRun(calculator.token, reversalId)).status).toBe(
        200
      );

      // Every line of the original comes back negated, once.
      const negated = (await admin()`
        SELECT count(*)::int AS lines,
               bool_and(n.amount = -o.amount AND n.element_kind = o.element_kind
                        AND n.employment_id = o.employment_id) AS exact
        FROM awcms_hr_payroll_run_lines o
        JOIN awcms_hr_payroll_run_lines n
          ON n.reverses_line_id = o.id AND n.run_id = ${reversalId}
        WHERE o.run_id = ${runId}`) as Record<string, unknown>[];

      expect(negated[0]).toEqual({ lines: 7, exact: true });

      const claims = (await admin()`
        SELECT employment_id, amount::text AS amount
        FROM awcms_hr_payroll_run_lines
        WHERE run_id = ${reversalId} AND reverses_line_id IS NULL`) as {
        employment_id: string;
        amount: string;
      }[];

      // Nobody is asked for money they never received.
      expect(
        Object.fromEntries(
          claims.map((claim) => [claim.employment_id, claim.amount])
        )
      ).toEqual({ [first]: "-700.0000", [second]: "-500.0000" });
    });

    test("of two calculations at once one writes the lines and the other is refused", async () => {
      if (!handlerReady) return;
      const one = await seedPerson(["hr_payroll.runs.calculate"]);
      const other = await seedPerson(["hr_payroll.runs.calculate"]);
      const reversalId = await seedDraftReversal();

      const answers = await Promise.all([
        calculateRun(one.token, reversalId),
        calculateRun(other.token, reversalId)
      ]);

      expect(answers.map((answer) => answer.status).sort()).toEqual([200, 409]);
      expect(
        await admin()`
          SELECT count(*)::int AS lines FROM awcms_hr_payroll_run_lines
          WHERE run_id = ${reversalId}`
      ).toEqual([{ lines: 1 }]);
    });

    test("an open reversal blocks the payment until it is cancelled", async () => {
      if (!handlerReady) return;
      const hr = await seedPerson(ALL);
      const payer = await seedPerson(["hr_payroll.runs.pay"]);
      const runId = await seedRunAt("finalized");
      const asked = await askReversal(hr.token, runId, await seedPeriod());

      expect(asked.status).toBe(201);
      expect(refusalOf(await payRun(payer.token, runId))).toEqual([
        409,
        "RUN_REVERSAL_OPEN"
      ]);
      expect((await cancelRun(hr.token, idOf(asked))).status).toBe(200);
      expect((await payRun(payer.token, runId)).status).toBe(200);
    });

    test("neither a person the original pays nor its payer cancels the reversal", async () => {
      if (!handlerReady) return;
      const employee = await seedPerson([]);
      const payee = await seedPerson(["hr_payroll.runs.cancel"], {
        profileId: employee.profileId
      });
      const originalPayer = await seedPerson([
        "hr_payroll.runs.pay",
        "hr_payroll.runs.cancel"
      ]);
      const hr = await seedPerson(ALL);
      const { runId } = await seedRun(
        await seedEmployment({ profileId: employee.profileId })
      );

      await advanceRun(runId, "paid", { paid: originalPayer.userId });

      const reversalId = idOf(
        await askReversal(hr.token, runId, await seedPeriod())
      );

      expect(refusalOf(await cancelRun(payee.token, reversalId))).toEqual([
        403,
        "OWN_PAY_FORBIDDEN"
      ]);
      expect(
        refusalOf(await cancelRun(originalPayer.token, reversalId))
      ).toEqual([403, "ORIGINAL_PAYER_FORBIDDEN"]);
      expect(await stateOf(reversalId)).toBe("draft");
      expect(await audits("hr_payroll.run.cancelled")).toHaveLength(0);

      expect((await cancelRun(hr.token, reversalId)).status).toBe(200);

      const [canceled] = await audits("hr_payroll.run.cancelled");

      expect(canceled!.severity).toBe("critical");
      expect(canceled!.attributes).toMatchObject({ kind: "reversal" });
    });

    test("who canceled a reversal of a run does not record its payment, also under another login", async () => {
      if (!handlerReady) return;
      const hr = await seedPerson(ALL);
      const canceler = await seedPerson([
        "hr_payroll.runs.cancel",
        "hr_payroll.runs.pay"
      ]);
      const sameHuman = await seedPerson(["hr_payroll.runs.pay"], {
        profileId: canceler.profileId
      });
      const payer = await seedPerson(["hr_payroll.runs.pay"]);
      const runId = await seedRunAt("finalized");
      const reversalId = idOf(
        await askReversal(hr.token, runId, await seedPeriod())
      );
      const refused = [403, "REVERSAL_CANCELER_FORBIDDEN"];

      expect((await cancelRun(canceler.token, reversalId)).status).toBe(200);
      expect(refusalOf(await payRun(canceler.token, runId))).toEqual(refused);
      expect(refusalOf(await payRun(sameHuman.token, runId))).toEqual(refused);
      expect(await stateOf(runId)).toBe("finalized");
      expect((await payRun(payer.token, runId)).status).toBe(200);
    });

    test("a period is locked for good when it is over, the earlier ones are closed and no run is open", async () => {
      if (!handlerReady) return;
      const hr = await seedPerson(ALL);
      const approver = await seedPerson(RUN_APPROVER);
      const approverAgain = await seedPerson(ALL, {
        profileId: approver.profileId
      });
      const february = idOf(await addPeriod(hr.token, "2025-02"));
      const march = idOf(await addPeriod(hr.token, "2025-03"));

      expect(
        refusalOf(await closePeriod(hr.token, await seedPeriod()))
      ).toEqual([409, "PERIOD_NOT_ENDED"]);
      expect(refusalOf(await closePeriod(hr.token, march))).toEqual([
        409,
        "EARLIER_PERIOD_OPEN"
      ]);
      expect(
        refusalOf(await closePeriod(hr.token, crypto.randomUUID()))
      ).toEqual([404, "RESOURCE_NOT_FOUND"]);

      const { runId } = await seedRun(undefined, february);
      const open = [409, "PERIOD_HAS_OPEN_RUNS"];

      expect(refusalOf(await closePeriod(hr.token, february))).toEqual(open);
      expect((await approveRun(approver.token, runId)).status).toBe(200);
      expect((await finalizeRun(approver.token, runId)).status).toBe(200);
      // Finalized and not paid yet: still open for this purpose.
      expect(refusalOf(await closePeriod(hr.token, february))).toEqual(open);
      expect(
        (await payRun((await seedPerson(["hr_payroll.runs.pay"])).token, runId))
          .status
      ).toBe(200);
      expect(
        refusalOf(await closePeriod(approverAgain.token, february))
      ).toEqual([403, "PERIOD_LOCK_FORBIDDEN"]);

      const locked = await closePeriod(hr.token, february);

      expect(locked.status).toBe(200);
      expect(locked.body.data).toMatchObject({
        id: february,
        status: "locked",
        voidedAt: null
      });
      expect(locked.body.data!.lockedAt).toBeString();
      expect(refusalOf(await closePeriod(hr.token, february))).toEqual([
        409,
        "PERIOD_INVALID_STATE"
      ]);
      expect(refusalOf(await newRun(hr.token, february))).toEqual([
        409,
        "PERIOD_NOT_OPEN"
      ]);
      expect((await closePeriod(hr.token, march)).status).toBe(200);

      const recorded = await audits("hr_payroll.period.locked");

      expect(recorded.map((event) => event.attributes)).toEqual([
        { periodKey: "2025-02", stepUp: "satisfied" },
        { periodKey: "2025-03", stepUp: "satisfied" }
      ]);
      expect(recorded[0]!.severity).toBe("critical");
    });

    test("the person who took a step in a run may lock its period in relaxed mode only when the run was relaxed too", async () => {
      if (!handlerReady) return;
      const hr = await seedPerson(ALL);
      const person = await seedPerson(ALL);
      const february = idOf(await addPeriod(hr.token, "2025-02"));
      const march = idOf(await addPeriod(hr.token, "2025-03"));
      const paidRun = async (periodId: string) => {
        const { runId } = await seedRun(
          undefined,
          periodId,
          AMOUNT,
          person.userId
        );
        await advanceRun(runId, "paid");
      };

      await paidRun(march);
      expect((await setPolicy(hr.token, "relaxed")).status).toBe(200);
      await paidRun(february);
      expect((await closePeriod(person.token, february)).status).toBe(200);
      // This run was calculated in strict mode.
      expect(refusalOf(await closePeriod(person.token, march))).toEqual([
        403,
        "PERIOD_LOCK_FORBIDDEN"
      ]);
      expect((await closePeriod(hr.token, march)).status).toBe(200);
    });

    test("two people take the same step at once: one succeeds, the other is told the state", async () => {
      if (!handlerReady) return;
      const twoWith = async (permission: string) => [
        await seedPerson([permission]),
        await seedPerson([permission])
      ];

      // Each run is seeded just before its step: an employee added later changes the
      // inputs of a run calculated earlier.
      for (const [status, permission, step, seed] of [
        [
          "approved",
          "hr_payroll.runs.approve",
          approveRun,
          async () => (await seedRun()).runId
        ],
        [
          "finalized",
          "hr_payroll.runs.finalise",
          finalizeRun,
          () => seedRunAt("approved")
        ],
        ["paid", "hr_payroll.runs.pay", payRun, () => seedRunAt("finalized")]
      ] as const) {
        const id = await seed();
        const answers = await Promise.all(
          (await twoWith(permission)).map((person) => step(person.token, id))
        );

        expect(answers.map((answer) => answer.status).sort()).toEqual([
          200, 409
        ]);
        expect(
          answers.find((answer) => answer.status === 409)!.body.error?.code
        ).toBe("RUN_INVALID_STATE");
        expect(await stateOf(id)).toBe(status);
        expect(await audits(`hr_payroll.run.${status}`)).toHaveLength(1);
      }
    });

    test("a cancellation against an approval, and a lock against a new run, leave one consistent state", async () => {
      if (!handlerReady) return;
      const hr = await seedPerson(ALL);
      const other = await seedPerson(ALL);
      const approver = await seedPerson(["hr_payroll.runs.approve"]);
      const { runId } = await seedRun();
      const [cancelled, approved] = await Promise.all([
        cancelRun(hr.token, runId),
        approveRun(approver.token, runId)
      ]);

      // An approved run can be cancelled too, so the cancellation wins either way.
      expect(cancelled.status).toBe(200);
      expect([200, 409]).toContain(approved.status);
      expect(await stateOf(runId)).toBe("cancelled");

      const periodId = await seedEndedPeriod();
      const [locked, created] = await Promise.all([
        closePeriod(hr.token, periodId),
        newRun(other.token, periodId)
      ]);
      const outcome = [locked, created].map(
        (answer) => answer.body.error?.code ?? "done"
      );

      expect([
        ["done", "PERIOD_NOT_OPEN"],
        ["PERIOD_HAS_OPEN_RUNS", "done"]
      ]).toContainEqual(outcome);
    });

    test("every step needs a key, and a replay stays masked whatever the stored row holds", async () => {
      if (!handlerReady) return;
      const hr = await seedPerson(ALL);
      const approver = await seedPerson(RUN_APPROVER);
      const payer = await seedPerson(RUN_PAYER);
      const id = crypto.randomUUID();
      const revision = { calculationRevision: 1 };

      for (const answer of [
        await newRun(hr.token, id, {}, null),
        await cancelRun(hr.token, id, undefined, null),
        await calculateRun(
          (await seedPerson(["hr_payroll.runs.calculate"])).token,
          id,
          null
        ),
        await approveRun(approver.token, id, revision, null),
        await finalizeRun(approver.token, id, revision, null),
        await payRun(payer.token, id, revision, null),
        await askReversal(hr.token, id, id, null),
        await closePeriod(hr.token, id, null)
      ]) {
        expect(refusalOf(answer)).toEqual([400, "IDEMPOTENCY_REQUIRED"]);
      }

      const { runId } = await seedRun();
      const key = nextKey();
      const first = await approveRun(approver.token, runId, revision, key);

      expect(first.status).toBe(200);
      await admin()`
        UPDATE awcms_idempotency_keys
        SET response_body = jsonb_set(response_body::jsonb, '{data,netTotal}',
                                      to_jsonb(${AMOUNT}::text))
        WHERE tenant_id = ${tenantId} AND idempotency_key = ${key}`;
      expect(
        (await approveRun(approver.token, runId, revision, key)).body
      ).toEqual(first.body);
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
        elementKind: "earning",
        elementCode: "sample-allowance",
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
          [
            "info",
            {
              code: "sample-levy",
              elementKind: "earning",
              elementCode: "sample-allowance"
            }
          ],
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
        await createRuleSet(hr.token, { elementKind: "recovery" }),
        await createRuleSet(hr.token, { countsInGross: null }),
        await createRuleSet(hr.token, { elementCode: "Sample allowance" }),
        await createRuleSet(hr.token, { elementCode: "base_pay" }),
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
        await publishRule(boss.token, other, {}, null),
        await putCalculationSettings(boss.token, null),
        await proposeSetRetirement(hr.token, rule.setId, null),
        await decideSetRetirement(
          "confirm",
          boss.token,
          { setId: rule.setId, retirementId: rule.versionId },
          null
        ),
        await decideSetRetirement(
          "withdraw",
          boss.token,
          { setId: rule.setId, retirementId: rule.versionId },
          null
        )
      ]) {
        expect(code(answer)).toEqual([400, "IDEMPOTENCY_REQUIRED"]);
      }

      // Terms the engine cannot read were not written by this API.
      expect(
        code(await publishRule(boss.token, await seedRule({ parameters: {} })))
      ).toEqual([409, "PAY_RULE_TERMS_INVALID"]);
    });

    test("a set from before sets declared an element answers null", async () => {
      if (!handlerReady) return;
      const hr = await seedPerson(ALL);
      const check = "awcms_hr_pay_rule_sets_element_check";
      const [{ definition }] = (await admin()`
        SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint
        WHERE conname = ${check}
      `) as [{ definition: string }];

      await admin().unsafe(
        `ALTER TABLE awcms_hr_pay_rule_sets DROP CONSTRAINT ${check}`
      );
      try {
        await admin().begin(async (tx) => {
          await tx`SELECT set_config('awcms.hr_payroll.actor_user_id', ${hr.userId}, true)`;
          await tx`
            INSERT INTO awcms_hr_pay_rule_sets (tenant_id, code, selection_basis)
            VALUES (${tenantId}, 'sample-legacy', 'due_date')`;
        });
      } finally {
        // The definition ends in NOT VALID, so the row above may stay.
        await admin().unsafe(
          `ALTER TABLE awcms_hr_pay_rule_sets ADD CONSTRAINT ${check} ${definition}`
        );
      }

      expect((await ruleSets(hr.token)).body.data!.ruleSets).toMatchObject([
        { code: "sample-legacy", elementKind: null, elementCode: null }
      ]);
    });

    test("the limits of sets and versions have an answer", async () => {
      if (!handlerReady) return;
      const hr = await seedPerson(ALL);
      const { setId } = await seedRule();

      await admin().begin(async (tx) => {
        await tx`SELECT set_config('awcms.hr_payroll.actor_user_id', ${hr.userId}, true)`;
        await tx`
          INSERT INTO awcms_hr_pay_rule_sets
            (tenant_id, code, selection_basis, element_kind, element_code,
             counts_in_gross, counts_in_taxable)
          SELECT ${tenantId}::uuid, 'filler-' || n, 'due_date', 'earning',
                 'sample-filler', true, true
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

    test("a set is retired by a proposal that another person confirms", async () => {
      if (!handlerReady) return;
      const hr = await seedPerson(ALL);
      const boss = await seedPerson(ALL);
      const { setId } = await seedRule();
      const key = nextKey();
      const proposed = await proposeSetRetirement(hr.token, setId, key);

      expect(proposed.status).toBe(201);
      expect(proposed.body.data).toMatchObject({
        retiredFrom: FUTURE,
        status: "proposed",
        requestedBy: hr.userId,
        confirmedBy: null
      });
      expect((await proposeSetRetirement(hr.token, setId, key)).body).toEqual(
        proposed.body
      );
      expect(code(await proposeSetRetirement(boss.token, setId))).toEqual([
        409,
        "PAY_RULE_SET_RETIREMENT_EXISTS"
      ]);

      const seeded = {
        setId,
        retirementId: proposed.body.data!.id as string
      };

      expect(
        code(await decideSetRetirement("confirm", hr.token, seeded))
      ).toEqual([403, "RETIRE_OWN_PROPOSAL_FORBIDDEN"]);
      const again = await seedPerson(ALL, { profileId: hr.profileId });

      expect(
        code(await decideSetRetirement("confirm", again.token, seeded))
      ).toEqual([403, "RETIRE_OWN_PROPOSAL_FORBIDDEN"]);
      expect(
        (await decideSetRetirement("confirm", boss.token, seeded)).body.data
      ).toMatchObject({ status: "confirmed", confirmedBy: boss.userId });
      expect(
        code(await decideSetRetirement("withdraw", hr.token, seeded))
      ).toEqual([409, "PAY_RULE_SET_RETIREMENT_INVALID_STATE"]);
      expect((await ruleSets(hr.token)).body.data!.ruleSets).toMatchObject([
        { retirement: { status: "confirmed", retiredFrom: FUTURE } }
      ]);
      expect(
        await audits("hr_payroll.pay_rule_set.retirement_confirmed")
      ).toHaveLength(1);
      expect(code(await draftRule(hr.token, setId))).toEqual([
        409,
        "PAY_RULE_SET_RETIRED"
      ]);

      // A proposal of one set is not found under another.
      const other = await seedRetirement();

      expect(
        code(
          await decideSetRetirement("confirm", boss.token, {
            setId,
            retirementId: other.retirementId
          })
        )
      ).toEqual([404, "RESOURCE_NOT_FOUND"]);
    });

    test("a deduction set takes a usable type, and a percent rule needs a base", async () => {
      if (!handlerReady) return;
      const hr = await seedPerson(ALL);
      const boss = await seedPerson(ALL);
      const noFlags = { countsInGross: null, countsInTaxable: null };

      expect(
        code(
          await createRuleSet(hr.token, {
            ...noFlags,
            elementKind: "deduction",
            elementCode: "no_such_type"
          })
        )
      ).toEqual([409, "PAY_RULE_DEDUCTION_TYPE_UNUSABLE"]);

      // A published type serves when its evidence is on the type, not on a line.
      for (const [typeCode, evidenceScope, status] of [
        ["per_type", "type", 201],
        ["per_line", "line", 409]
      ] as const) {
        const type = await draftType(hr.token, {
          code: typeCode,
          evidenceScope,
          ...(evidenceScope === "type" ? { evidenceRef: "doc-1" } : {})
        });

        expect(
          (await publishType(boss.token, type.body.data!.id as string)).status
        ).toBe(200);
        expect(
          (
            await createRuleSet(hr.token, {
              ...noFlags,
              code: `sample-${typeCode}`,
              elementKind: "deduction",
              elementCode: typeCode
            })
          ).status
        ).toBe(status);
      }
      const set = await createRuleSet(hr.token, {
        ...noFlags,
        code: "sample-share",
        elementKind: "withholding"
      });

      expect(
        code(await draftRule(hr.token, set.body.data!.id as string))
      ).toEqual([409, "PAY_RULE_BASE_REQUIRED"]);
    });

    test("the calculation settings are stated, audited once and null before", async () => {
      if (!handlerReady) return;
      const hr = await seedPerson(ALL);
      const stale = await seedPerson(ALL, { steppedUp: false });

      expect((await calculationSettings(hr.token)).body.data).toMatchObject({
        basePayCountsInGross: null,
        prorationRoundingUnit: null
      });
      expect(code(await putCalculationSettings(stale.token))).toEqual([
        403,
        "STEP_UP_REQUIRED"
      ]);
      expect((await putCalculationSettings(hr.token)).body.data).toMatchObject({
        changed: true,
        ...SETTINGS
      });
      expect((await putCalculationSettings(hr.token)).body.data).toMatchObject({
        changed: false
      });
      const events = await audits("hr_payroll.calculation_settings.configured");

      expect(events).toHaveLength(1);
      expect(events[0]!.attributes).toMatchObject({
        prorationRoundingUnitBefore: null,
        prorationRoundingUnitAfter: SETTINGS.prorationRoundingUnit
      });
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

  describe("payout accounts (Issue #959)", () => {
    const stored = async () =>
      (await admin()`
        SELECT id, employment_id, status, account_ciphertext, account_hash,
               hash_key_id, account_mask, retired_reason_code
        FROM awcms_hr_payout_accounts WHERE tenant_id = ${tenantId}
        ORDER BY proposed_at, id
      `) as Record<string, string | null>[];
    const of = async (employmentId: string) =>
      (await stored()).filter((row) => row.employment_id === employmentId);

    test("one person adds, another approves; the number is masked everywhere but in the reveal", async () => {
      if (!handlerReady) return;
      const hr = await seedPerson(ALL);
      const boss = await seedPerson(ALL);
      const employmentId = await seedEmployment();
      const added = await addAccount(hr.token, employmentId);

      expect(added.status).toBe(202);
      expect(added.body.data).toEqual({ masked: true, received: true });

      const listed = await accounts(hr.token, { employmentId });
      const [row] = accountRows(listed);
      const id = row!.id as string;

      expect(row).toMatchObject({
        employmentId,
        payoutScheme: "bank",
        bankCode: "014",
        holderName: HOLDER,
        accountMask: `****${ACCOUNT.slice(-4)}`,
        status: "proposed",
        proposedBy: hr.userId
      });
      expect((await approveAccount(hr.token, id)).body.error?.code).toBe(
        "APPROVE_OWN_PROPOSAL_FORBIDDEN"
      );

      const approved = await approveAccount(boss.token, id);

      expect(approved.status).toBe(200);
      expect(Object.keys(approved.body.data!).sort()).toEqual([
        "approvedAt",
        "id",
        "masked",
        "proposedAt",
        "retiredAt",
        "status"
      ]);

      const revealed = await revealAccount(boss.token, id);

      expect(revealed.status).toBe(200);
      expect(revealed.body.data).toEqual({
        id,
        payoutScheme: "bank",
        bankCode: "014",
        accountNumber: ACCOUNT
      });
      expect(
        JSON.stringify([
          listed.body,
          approved.body,
          (await accounts(hr.token)).body
        ])
      ).not.toContain(ACCOUNT_DIGITS);
    });

    test("nobody adds, approves or retires their own account, also with a second login; they may reveal it", async () => {
      if (!handlerReady) return;
      const payee = await seedPerson(ALL);
      const second = await seedPerson(ALL, { profileId: payee.profileId });
      const employmentId = await seedEmployment({ profileId: payee.profileId });
      const { id } = await seedAccount(ACCOUNT, employmentId);

      for (const login of [payee, second]) {
        for (const answer of [
          await addAccount(login.token, employmentId),
          await approveAccount(login.token, id),
          await retireAccount(login.token, id)
        ]) {
          expect(answer.status).toBe(403);
          expect(answer.body.error?.code).toBe("OWN_PAYOUT_ACCOUNT_FORBIDDEN");
        }
      }

      expect((await of(employmentId)).map((row) => row.status)).toEqual([
        "proposed"
      ]);
      expect((await revealAccount(payee.token, id)).status).toBe(200);
      expect(await audits("hr_payroll.payout_account.revealed")).toHaveLength(
        1
      );
    });

    test("adding answers the same for a new account, a known one and one of another employment; only the audit row knows", async () => {
      if (!handlerReady) return;
      const hr = await seedPerson(ALL);
      const boss = await seedPerson(ALL);
      const first = await seedEmployment();
      const second = await seedEmployment();
      const answers = [
        await addAccount(hr.token, first),
        // The same account with other grouping, waiting.
        await addAccount(hr.token, first, {
          accountNumber: `${ACCOUNT.slice(0, 4)}-${ACCOUNT.slice(4)}`
        }),
        await addAccount(hr.token, second)
      ];

      await approveAccount(boss.token, (await of(first))[0]!.id!);
      // The same account, in force, with another holder: retired first, not changed.
      answers.push(
        await addAccount(hr.token, first, { holderName: "Somebody Else" })
      );

      for (const answer of answers) {
        expect({ status: answer.status, body: answer.body }).toEqual({
          status: 202,
          body: {
            success: true,
            data: { masked: true, received: true },
            meta: {}
          } as never
        });
      }

      expect((await of(first)).map((row) => row.status)).toEqual(["approved"]);
      expect(await of(second)).toHaveLength(1);
      expect(
        (await audits("hr_payroll.payout_account.added")).map((row) => [
          row.severity,
          row.attributes.alreadyOnEmployment,
          row.attributes.onAnotherEmployment
        ])
      ).toEqual([
        ["warning", false, false],
        ["warning", true, false],
        ["warning", false, true],
        ["warning", true, true]
      ]);
    });

    test("a second proposal takes the place of the first, and approving one retires the account in force", async () => {
      if (!handlerReady) return;
      const hr = await seedPerson(ALL);
      const boss = await seedPerson(ALL);
      const employmentId = await seedEmployment();
      const latest = async () => (await of(employmentId)).at(-1)!.id!;

      await addAccount(hr.token, employmentId);
      // The same number with the bank corrected.
      await addAccount(hr.token, employmentId, { bankCode: "008" });
      expect((await approveAccount(boss.token, await latest())).status).toBe(
        200
      );
      await addAccount(hr.token, employmentId, {
        accountNumber: "20000000002"
      });
      expect(
        (
          await approveAccount(boss.token, await latest(), {
            accountNumber: "20000000002"
          })
        ).status
      ).toBe(200);

      expect(
        (await of(employmentId)).map((row) => [
          row.status,
          row.retired_reason_code
        ])
      ).toEqual([
        ["retired", "replaced"],
        ["retired", "replaced"],
        ["approved", null]
      ]);

      // A retired account can come back.
      await addAccount(hr.token, employmentId, { bankCode: "008" });
      expect((await of(employmentId)).at(-1)!.status).toBe("proposed");
    });

    test("each refusal has its own code, and retiring keeps the row", async () => {
      if (!handlerReady) return;
      const hr = await seedPerson(ALL);
      const boss = await seedPerson(ALL);
      const { id, employmentId } = await seedAccount();
      const nowhere = crypto.randomUUID();
      const deleted = await seedEmployment();
      await admin()`UPDATE awcms_hr_employments SET deleted_at = now() WHERE id = ${deleted}`;

      expect((await retireAccount(hr.token, id)).body.data!.status).toBe(
        "retired"
      );
      expect((await of(employmentId))[0]!.retired_reason_code).toBe(
        "account_closed"
      );

      const refusals: [Answer, number, string][] = [
        [
          await approveAccount(boss.token, id),
          409,
          "PAYOUT_ACCOUNT_INVALID_STATE"
        ],
        [
          await retireAccount(boss.token, id),
          409,
          "PAYOUT_ACCOUNT_INVALID_STATE"
        ],
        [await approveAccount(boss.token, nowhere), 404, "RESOURCE_NOT_FOUND"],
        [await retireAccount(boss.token, nowhere), 404, "RESOURCE_NOT_FOUND"],
        [await revealAccount(boss.token, nowhere), 404, "RESOURCE_NOT_FOUND"],
        [await addAccount(hr.token, nowhere), 404, "EMPLOYMENT_NOT_FOUND"],
        [await addAccount(hr.token, deleted), 409, "EMPLOYMENT_NOT_ELIGIBLE"],
        [
          await addAccount(hr.token, employmentId, {}, null),
          400,
          "IDEMPOTENCY_REQUIRED"
        ],
        [
          await addAccount(hr.token, employmentId, { status: "approved" }),
          400,
          "VALIDATION_ERROR"
        ],
        [
          await addAccount(hr.token, employmentId, {
            accountNumber: Number(ACCOUNT)
          }),
          400,
          "VALIDATION_ERROR"
        ],
        [
          await retireAccount(hr.token, id, undefined, {
            reasonCode: "Free text"
          }),
          400,
          "VALIDATION_ERROR"
        ],
        [await revealAccount(hr.token, id, {}), 400, "VALIDATION_ERROR"],
        [await revealAccount(hr.token, "x"), 400, "VALIDATION_ERROR"],
        [await accounts(hr.token, { status: "open" }), 400, "VALIDATION_ERROR"],
        [
          await accounts(hr.token, { employmentId: "x" }),
          400,
          "VALIDATION_ERROR"
        ],
        [await accounts(hr.token, { cursor: "x" }), 400, "VALIDATION_ERROR"]
      ];

      for (const [answer, status, code] of refusals) {
        expect([answer.status, answer.body.error?.code]).toEqual([
          status,
          code
        ]);
      }
      expect(JSON.stringify(refusals)).not.toContain(ACCOUNT_DIGITS);
      expect(await audits("hr_payroll.payout_account.revealed")).toHaveLength(
        0
      );
    });

    test("a replayed add writes nothing more, and the same key with another account is a conflict", async () => {
      if (!handlerReady) return;
      const hr = await seedPerson(ALL);
      const employmentId = await seedEmployment();
      const key = nextKey();

      await addAccount(hr.token, employmentId, {}, key);
      const replay = await addAccount(hr.token, employmentId, {}, key);
      const other = await addAccount(
        hr.token,
        employmentId,
        { accountNumber: "20000000002" },
        key
      );

      expect(replay.status).toBe(202);
      expect(other.body.error?.code).toBe("IDEMPOTENCY_CONFLICT");
      expect(await of(employmentId)).toHaveLength(1);
      expect(await audits("hr_payroll.payout_account.added")).toHaveLength(1);
    });

    test("the stored request hash is over the keyed hash of the number, not over the number", async () => {
      if (!handlerReady) return;
      const hr = await seedPerson(ALL);
      const employmentId = await seedEmployment();
      const key = nextKey();
      const resolved = resolvePayoutAccountRings();

      if (!resolved.ok) throw new Error(resolved.reason);

      await addAccount(hr.token, employmentId, {}, key);

      const rows = (await admin()`
        SELECT request_hash FROM awcms_idempotency_keys
        WHERE tenant_id = ${tenantId} AND idempotency_key = ${key}
      `) as { request_hash: string }[];
      const input = {
        employmentId,
        payoutScheme: "bank" as const,
        bankCode: "014",
        holderName: HOLDER,
        accountNumber: ACCOUNT
      };
      const fingerprint = payoutAccountFingerprint(
        input,
        tenantId,
        resolved.rings
      );
      const hashOf = (request: unknown) =>
        computeRequestHash({ actor: hr.userId, request });

      // The first line proves that the other two compare like with like.
      expect(rows).toEqual([{ request_hash: hashOf(fingerprint) }]);
      expect(rows[0]!.request_hash).not.toBe(
        hashOf({ ...fingerprint, account: ACCOUNT })
      );
      expect(rows[0]!.request_hash).not.toBe(hashOf(input));
    });

    test("adding the account in force again retires an open proposal for another one", async () => {
      if (!handlerReady) return;
      const hr = await seedPerson(ALL);
      const boss = await seedPerson(ALL);
      const employmentId = await seedEmployment();

      await addAccount(hr.token, employmentId);
      const inForce = (await of(employmentId))[0]!.id!;
      await approveAccount(boss.token, inForce);
      await addAccount(hr.token, employmentId, {
        accountNumber: "20000000002"
      });
      const proposal = (await of(employmentId)).at(-1)!.id!;
      const again = await addAccount(hr.token, employmentId);

      expect(again.status).toBe(202);
      expect(again.body.data).toEqual({ masked: true, received: true });
      expect(
        (await of(employmentId)).map((row) => [
          row.id,
          row.status,
          row.retired_reason_code
        ])
      ).toEqual([
        [inForce, "approved", null],
        [proposal, "retired", "replaced"]
      ]);

      const [retired, ...more] = await audits(
        "hr_payroll.payout_account.retired"
      );

      expect(more).toEqual([]);
      expect(retired!.text).toContain(proposal);
      expect(retired!.attributes).toEqual({
        employmentId,
        reasonCode: "replaced",
        wasInForce: false
      });
    });

    test("a proposal is not approved when the employment was linked to its proposer later", async () => {
      if (!handlerReady) return;
      const boss = await seedPerson(ALL);
      const { id, employmentId, proposer } = await seedAccount();

      await admin()`
        UPDATE awcms_hr_employments SET last_tenant_user_id = ${proposer}
        WHERE id = ${employmentId}`;

      const refused = await approveAccount(boss.token, id);

      expect([refused.status, refused.body.error?.code]).toEqual([
        403,
        "OWN_PAYOUT_ACCOUNT_FORBIDDEN"
      ]);
      expect((await of(employmentId))[0]!.status).toBe("proposed");
      // The way out: withdraw it, and somebody else adds it again.
      expect((await retireAccount(boss.token, id)).status).toBe(200);
    });

    test("the approver types the number again; wrong ones are limited and no record has a number", async () => {
      if (!handlerReady) return;
      const boss = await seedPerson(ALL);
      const { id, employmentId } = await seedAccount(ACCOUNT);
      const wrong = "573918260000";

      for (let index = 0; index < PAYOUT_APPROVAL_MISMATCH_LIMIT; index += 1) {
        const refused = await approveAccount(boss.token, id, {
          accountNumber: wrong
        });

        expect([refused.status, refused.body.error?.code]).toEqual([
          409,
          "PAYOUT_ACCOUNT_NUMBER_MISMATCH"
        ]);
        expect(JSON.stringify(refused.body)).not.toContain(ACCOUNT_DIGITS);
      }

      // Over the limit the right number is not compared either.
      for (let index = 0; index < 2; index += 1) {
        const limited = await approveAccount(boss.token, id);

        expect([limited.status, limited.body.error?.code]).toEqual([
          429,
          "RATE_LIMITED"
        ]);
      }
      expect((await of(employmentId))[0]!.status).toBe("proposed");

      const mismatches = await audits(
        "hr_payroll.payout_account.approve_mismatch"
      );
      const refusals = await audits(
        "hr_payroll.payout_account.approve_refused"
      );

      expect(mismatches).toHaveLength(PAYOUT_APPROVAL_MISMATCH_LIMIT);
      expect(refusals).toHaveLength(1);

      // Another login is not affected.
      const other = await seedPerson(ALL);

      expect((await approveAccount(other.token, id)).status).toBe(200);

      const records = JSON.stringify([
        await admin()`SELECT * FROM awcms_audit_events WHERE tenant_id = ${tenantId}`,
        await admin()`SELECT response_body FROM awcms_idempotency_keys WHERE tenant_id = ${tenantId}`
      ]);

      expect(records).not.toContain(ACCOUNT);
      expect(records).not.toContain(wrong);
    });

    test("an account of two employees is allowed after the approver acknowledges it", async () => {
      if (!handlerReady) return;
      const boss = await seedPerson(ALL);
      const person = await seedPerson(ALL);
      const mine = await seedEmployment({
        profileId: person.profileId,
        terminatedOn: "2025-06-30"
      });
      const again = await seedEmployment({ profileId: person.profileId });
      const first = await seedAccount(ACCOUNT, mine);
      const rehire = await seedAccount(ACCOUNT, again);
      const unsaid = { acknowledgeSharedAccount: false };

      // Two employments of ONE person are not two employees.
      expect((await approveAccount(boss.token, first.id, unsaid)).status).toBe(
        200
      );
      expect((await approveAccount(boss.token, rehire.id, unsaid)).status).toBe(
        200
      );

      const stranger = await seedAccount(ACCOUNT);
      const warned = await approveAccount(boss.token, stranger.id, unsaid);

      expect([warned.status, warned.body.error?.code]).toEqual([
        409,
        "PAYOUT_ACCOUNT_SHARED_UNCONFIRMED"
      ]);
      expect(JSON.stringify(warned.body)).not.toContain(mine);
      expect((await of(stranger.employmentId))[0]!.status).toBe("proposed");
      expect((await approveAccount(boss.token, stranger.id)).status).toBe(200);
      expect(
        (await audits("hr_payroll.payout_account.approved")).map(
          (row) => row.attributes.onAnotherEmployee
        )
      ).toEqual([false, false, true]);

      // The refusal left a row, and the approval says the warning was given.
      const [unconfirmed, ...more] = await audits(
        "hr_payroll.payout_account.approve_shared_unconfirmed"
      );

      expect(more).toEqual([]);
      expect(unconfirmed!.attributes).toEqual({
        employmentId: stranger.employmentId
      });
      expect(
        (await audits("hr_payroll.payout_account.approved")).map(
          (row) => row.attributes.sharedWarningGiven
        )
      ).toEqual([false, false, true]);
    });

    test("who has revealed the number, under any login, does not approve it, also on a new row", async () => {
      if (!handlerReady) return;
      const boss = await seedPerson(ALL);
      const second = await seedPerson(ALL, { profileId: boss.profileId });
      const other = await seedPerson(ALL);
      const { id, employmentId } = await seedAccount(ACCOUNT);

      expect((await revealAccount(boss.token, id)).status).toBe(200);

      // The same number added again is another row.
      expect(
        (await addAccount(other.token, employmentId, { bankCode: "008" }))
          .status
      ).toBe(202);
      const again = (await of(employmentId)).at(-1)!.id!;

      expect(again).not.toBe(id);

      const third = await seedPerson(ALL);

      for (const login of [boss, second]) {
        const refused = await approveAccount(login.token, again);

        expect([refused.status, refused.body.error?.code]).toEqual([
          403,
          "PAYOUT_ACCOUNT_REVEALED_BY_APPROVER"
        ]);
        expect(JSON.stringify(refused.body)).not.toContain(ACCOUNT_DIGITS);
      }

      // A wrong number on the new row is only a mismatch.
      expect(
        (
          await approveAccount(boss.token, again, {
            accountNumber: "573918260000"
          })
        ).body.error?.code
      ).toBe("PAYOUT_ACCOUNT_NUMBER_MISMATCH");

      expect((await approveAccount(third.token, again)).status).toBe(200);
      expect(
        await audits("hr_payroll.payout_account.approve_after_reveal")
      ).toHaveLength(2);
    });

    test("the revealed proposal is refused whatever number is typed", async () => {
      if (!handlerReady) return;
      const boss = await seedPerson(ALL);
      const { id } = await seedAccount(ACCOUNT);

      expect((await revealAccount(boss.token, id)).status).toBe(200);

      for (const accountNumber of [ACCOUNT, "573918260000"]) {
        expect(
          (await approveAccount(boss.token, id, { accountNumber })).body.error
            ?.code
        ).toBe("PAYOUT_ACCOUNT_REVEALED_BY_APPROVER");
      }
      expect(
        await audits("hr_payroll.payout_account.approve_mismatch")
      ).toHaveLength(0);
    });

    test("an approval waits for a reveal that has not committed, and then counts it", async () => {
      if (!handlerReady) return;
      const boss = await seedPerson(ALL);
      const { id } = await seedAccount(ACCOUNT);
      let approving: Promise<Answer> | undefined;

      await admin().begin(async (tx) => {
        await lockRevealAgainstApprovals(tx, tenantId);
        await recordAuditEvent(tx, {
          tenantId,
          actorTenantUserId: boss.userId,
          moduleKey: "hr_payroll",
          action: "hr_payroll.payout_account.revealed",
          resourceType: "payout_account",
          resourceId: id,
          severity: "warning",
          message: "A reveal that is still running."
        });
        approving = approveAccount(boss.token, id);
        // Long enough for the approval to reach the lock and stop there.
        await Bun.sleep(500);
      });

      expect((await approving!).body.error?.code).toBe(
        "PAYOUT_ACCOUNT_REVEALED_BY_APPROVER"
      );
    });

    test("an account the proposer or the approver is paid to is not approved for another employee", async () => {
      if (!handlerReady) return;
      const hr = await seedPerson(ALL);
      const boss = await seedPerson(ALL);
      const third = await seedPerson(ALL);
      const stranger = await seedPerson(ALL);
      const refusedFor = async (token: string, id: string) => {
        const answer = await approveAccount(token, id);

        expect([answer.status, answer.body.error?.code]).toEqual([
          403,
          "PAYOUT_ACCOUNT_NOT_INDEPENDENT"
        ]);
        expect(JSON.stringify(answer.body)).not.toContain(ACCOUNT_DIGITS);
      };

      // The approver is paid to it, and approves under a second login.
      const bossSecond = await seedPerson(ALL, { profileId: boss.profileId });
      await seedAccount(
        ACCOUNT,
        await seedEmployment({ profileId: boss.profileId })
      );
      const target = await seedAccount(ACCOUNT);

      await refusedFor(boss.token, target.id);
      await refusedFor(bossSecond.token, target.id);
      // Somebody else may, after the shared account warning.
      expect((await approveAccount(third.token, target.id)).status).toBe(200);

      // The proposer is paid to it: nobody approves their proposal.
      await seedAccount(
        ACCOUNT,
        await seedEmployment({ profileId: hr.profileId })
      );
      const employmentId = await seedEmployment();

      await addAccount(hr.token, employmentId);
      const proposal = (await of(employmentId))[0]!.id!;

      await refusedFor(third.token, proposal);
      await refusedFor(stranger.token, proposal);
      expect((await of(employmentId))[0]!.status).toBe("proposed");

      // The way out: another person adds it.
      expect((await retireAccount(third.token, proposal)).status).toBe(200);
      await addAccount(stranger.token, employmentId);
      expect(
        (
          await approveAccount(
            third.token,
            (await of(employmentId)).at(-1)!.id!
          )
        ).status
      ).toBe(200);

      expect(
        (await audits("hr_payroll.payout_account.approve_not_independent")).map(
          (row) => [row.attributes.proposerHasIt, row.attributes.approverHasIt]
        )
      ).toEqual([
        [false, true],
        [false, true],
        [true, false],
        [true, false]
      ]);
    });

    test("a former account of the approver refuses the approval, a withdrawn proposal does not", async () => {
      if (!handlerReady) return;
      const boss = await seedPerson(ALL);
      const hr = await seedPerson(ALL);
      const mine = await seedEmployment({ profileId: boss.profileId });
      const withdrawn = await seedAccount(ACCOUNT, mine);

      expect((await retireAccount(hr.token, withdrawn.id)).status).toBe(200);
      expect(
        (await approveAccount(boss.token, (await seedAccount(ACCOUNT)).id))
          .status
      ).toBe(200);

      const former = await seedAccount(ACCOUNT, mine);

      expect((await approveAccount(hr.token, former.id)).status).toBe(200);
      expect((await retireAccount(hr.token, former.id)).status).toBe(200);
      expect(
        (await approveAccount(boss.token, (await seedAccount(ACCOUNT)).id)).body
          .error?.code
      ).toBe("PAYOUT_ACCOUNT_NOT_INDEPENDENT");
    });

    test("wrong numbers sent at once are counted one by one", async () => {
      if (!handlerReady) return;
      const boss = await seedPerson(ALL);
      const { id } = await seedAccount(ACCOUNT);
      const statuses = (
        await Promise.all(
          Array.from({ length: PAYOUT_APPROVAL_MISMATCH_LIMIT + 2 }, () =>
            approveAccount(boss.token, id, { accountNumber: "573918260000" })
          )
        )
      ).map((answer) => answer.status);

      expect(statuses.sort()).toEqual([
        ...Array.from({ length: PAYOUT_APPROVAL_MISMATCH_LIMIT }, () => 409),
        429,
        429
      ]);
      expect(
        await audits("hr_payroll.payout_account.approve_mismatch")
      ).toHaveLength(PAYOUT_APPROVAL_MISMATCH_LIMIT);
    });

    test("the list is paged without a gap and is private", async () => {
      if (!handlerReady) return;
      const hr = await seedPerson(ALL);
      const { proposer, employmentId } = await seedAccount();
      await admin().begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`
          INSERT INTO awcms_hr_payout_accounts
            (id, tenant_id, employment_id, payout_scheme, bank_code, holder_name,
             account_ciphertext, account_hash, hash_key_id, account_mask, status,
             proposed_at, proposed_by, retired_at, retired_by, retired_reason_code)
          SELECT gen_random_uuid(), tenant_id, employment_id, payout_scheme,
                 bank_code, holder_name, account_ciphertext, account_hash,
                 hash_key_id, account_mask, 'retired', now(), ${proposer}, now(),
                 ${proposer}, 'seeded'
          FROM awcms_hr_payout_accounts, generate_series(1, 60)
          WHERE employment_id = ${employmentId}`;
      });
      const first = await accounts(hr.token);
      const second = await accounts(hr.token, {
        cursor: first.body.data!.nextCursor as string
      });
      const ids = [...accountRows(first), ...accountRows(second)].map(
        (row) => row.id
      );

      expect(accountRows(first)).toHaveLength(50);
      expect(new Set(ids).size).toBe(61);
      expect(second.body.data!.nextCursor).toBeNull();
      expect(
        accountRows(await accounts(hr.token, { status: "proposed" }))
      ).toHaveLength(1);
    });

    describe("the reveal", () => {
      test("needs a fresh step-up, says who and which account in the audit row, and never the number", async () => {
        if (!handlerReady) return;
        const stale = await seedPerson(ALL, { steppedUp: false });
        const boss = await seedPerson(ALL);
        const { id, employmentId } = await seedAccount(ACCOUNT);
        const refused = await revealAccount(stale.token, id);

        expect(refused.status).toBe(403);
        expect(refused.body.error?.code).toBe("STEP_UP_REQUIRED");
        // Approving asks for the same.
        expect((await approveAccount(stale.token, id)).body.error?.code).toBe(
          "STEP_UP_REQUIRED"
        );
        expect((await of(employmentId))[0]!.status).toBe("proposed");
        // The same answer for an id that does not exist.
        expect(
          (await revealAccount(stale.token, crypto.randomUUID())).body.error
            ?.code
        ).toBe("STEP_UP_REQUIRED");
        expect(await audits("hr_payroll.payout_account.revealed")).toHaveLength(
          0
        );
        expect((await revealAccount(boss.token, id)).status).toBe(200);

        const [row, ...more] = await audits(
          "hr_payroll.payout_account.revealed"
        );
        const [secret] = await of(employmentId);

        expect(more).toEqual([]);
        expect(row!.severity).toBe("warning");
        expect(row!.attributes).toEqual({
          employmentId,
          reasonCode: "transfer_check",
          stepUp: "verified"
        });
        expect(row!.text).toContain(boss.userId);
        expect(row!.text).toContain(id);
        for (const hidden of [
          ACCOUNT_DIGITS,
          secret!.account_mask!,
          secret!.account_hash!,
          secret!.account_ciphertext!
        ]) {
          expect(row!.text).not.toContain(hidden);
        }
      });

      test("when the audit row cannot be written, nothing is returned", async () => {
        if (!handlerReady) return;
        const boss = await seedPerson(ALL);
        const { id } = await seedAccount(ACCOUNT);

        await admin()`
          ALTER TABLE awcms_audit_events ADD CONSTRAINT hr_payroll_test_probe
          CHECK (action <> 'hr_payroll.payout_account.revealed') NOT VALID`;

        try {
          const answer = await revealAccount(boss.token, id).catch(() => null);

          if (answer) {
            expect(answer.status).toBeGreaterThanOrEqual(500);
            expect(JSON.stringify(answer.body)).not.toContain(ACCOUNT_DIGITS);
          }
        } finally {
          await admin()`
            ALTER TABLE awcms_audit_events DROP CONSTRAINT hr_payroll_test_probe`;
        }
      });

      test(`one login gets ${PAYOUT_REVEAL_LIMIT} per window, the next is 429 and audited once, and another login is not affected`, async () => {
        if (!handlerReady) return;
        const boss = await seedPerson(ALL);
        const other = await seedPerson(ALL);
        const { id } = await seedAccount(ACCOUNT);
        const statuses: number[] = [];

        for (let index = 0; index < PAYOUT_REVEAL_LIMIT; index += 1) {
          statuses.push((await revealAccount(boss.token, id)).status);
        }

        expect(statuses).toEqual(Array(PAYOUT_REVEAL_LIMIT).fill(200));

        for (const target of [id, crypto.randomUUID()]) {
          const over = await revealAccount(boss.token, target);

          expect(over.status).toBe(429);
          expect(over.body.error?.code).toBe("RATE_LIMITED");
          expect(over.body.data).toBeUndefined();
        }

        const refusals = await audits(
          "hr_payroll.payout_account.reveal_refused"
        );

        expect(refusals).toHaveLength(1);
        expect(refusals[0]!.severity).toBe("warning");
        expect((await revealAccount(other.token, id)).status).toBe(200);

        // The window rolls: one row grows older than it, and one reveal is free.
        await admin().begin(async (tx) => {
          await tx`SET LOCAL session_replication_role = replica`;
          await tx`
            UPDATE awcms_audit_events
            SET created_at = created_at - make_interval(secs => ${PAYOUT_REVEAL_WINDOW_SECONDS})
            WHERE id = (SELECT id FROM awcms_audit_events
                        WHERE tenant_id = ${tenantId}
                          AND action = 'hr_payroll.payout_account.revealed'
                          AND actor_tenant_user_id = ${boss.userId}
                        ORDER BY created_at LIMIT 1)`;
        });
        expect((await revealAccount(boss.token, id)).status).toBe(200);
        expect((await revealAccount(boss.token, id)).status).toBe(429);
      });

      test("simultaneous reveals of one login do not pass the limit together", async () => {
        if (!handlerReady) return;
        const boss = await seedPerson(ALL);
        const { id } = await seedAccount(ACCOUNT);

        for (let index = 0; index < PAYOUT_REVEAL_LIMIT - 1; index += 1) {
          await revealAccount(boss.token, id);
        }

        const statuses = (
          await Promise.all([
            revealAccount(boss.token, id),
            revealAccount(boss.token, id),
            revealAccount(boss.token, id)
          ])
        ).map((answer) => answer.status);

        expect(statuses.sort()).toEqual([200, 429, 429]);
      });

      test("a value that cannot be opened is one uniform 500, audited with the reason, and counts", async () => {
        if (!handlerReady) return;
        const boss = await seedPerson(ALL);
        const one = await seedAccount(ACCOUNT);
        const two = await seedAccount("20000000002");
        // The ciphertext of one row in another, as a session with raw SQL could do.
        await admin().begin(async (tx) => {
          await tx`SET LOCAL session_replication_role = replica`;
          await tx`
            UPDATE awcms_hr_payout_accounts a
            SET account_ciphertext = b.account_ciphertext
            FROM awcms_hr_payout_accounts b
            WHERE a.id = ${one.id} AND b.id = ${two.id}`;
        });
        const moved = await revealAccount(boss.token, one.id);

        setPayoutRings();
        const lostKey = await revealAccount(boss.token, two.id);

        expect(moved.status).toBe(500);
        expect(moved.body).toEqual(lostKey.body);
        expect(moved.body.error?.code).toBe("DECRYPTION_FAILED");

        const failures = await audits(
          "hr_payroll.payout_account.reveal_failed"
        );

        expect(failures).toHaveLength(2);
        for (const failure of failures) {
          expect(failure.severity).toBe("warning");
          expect(typeof failure.attributes.failure).toBe("string");
          expect(failure.text).not.toContain(ACCOUNT_DIGITS);
        }
      });
    });

    test("without keys adding, revealing and re-keying are 503 and store nothing; the masked list works", async () => {
      if (!handlerReady) return;
      const hr = await seedPerson(ALL);
      const { id, employmentId } = await seedAccount(ACCOUNT);
      const other = await seedEmployment();

      for (const missing of PAYOUT_RING_NAMES) {
        setPayoutRings();
        delete process.env[missing];

        for (const answer of [
          await addAccount(hr.token, other),
          await revealAccount(hr.token, id),
          await rekeyAccounts(hr.token)
        ]) {
          expect(answer.status).toBe(503);
          expect(answer.body.error?.code).toBe("PAYOUT_ENCRYPTION_UNAVAILABLE");
        }
      }

      expect(await of(other)).toEqual([]);
      expect(
        accountRows(await accounts(hr.token, { employmentId }))[0]!.accountMask
      ).toBe(`****${ACCOUNT.slice(-4)}`);
    });

    test("a key rotation moves every row, retired ones too, and afterwards the old keys are not needed", async () => {
      if (!handlerReady) return;
      const hr = await seedPerson(ALL);
      const boss = await seedPerson(ALL);
      const kept = await seedAccount(ACCOUNT);
      const gone = await seedAccount("20000000002");
      await approveAccount(boss.token, kept.id);
      await retireAccount(hr.token, gone.id);

      const newEncryption = randomRing(["e2"]);
      const newHash = randomRing(["h2"]);
      process.env.HR_PAYOUT_ENCRYPTION_KEYS = `${newEncryption},${process.env.HR_PAYOUT_ENCRYPTION_KEYS}`;
      process.env.HR_PAYOUT_HASH_KEYS = `${newHash},${process.env.HR_PAYOUT_HASH_KEYS}`;

      // Before the rotation: still readable, and still found as a duplicate.
      expect((await revealAccount(hr.token, kept.id)).status).toBe(200);
      await addAccount(hr.token, kept.employmentId);
      expect(await of(kept.employmentId)).toHaveLength(1);

      // What an operator sees before an old key leaves a ring.
      const readiness = async () =>
        (
          await Promise.all([
            checkPayoutAccountKeyIds("ciphertext"),
            checkPayoutAccountKeyIds("hash")
          ])
        ).map((result) => [result.status, result.evidence]);

      expect(await readiness()).toEqual([
        ["fail", expect.stringContaining("e1=2")],
        ["fail", expect.stringContaining("h1=2")]
      ]);

      const moved = await rekeyAccounts(hr.token);

      expect(moved.body.data).toEqual({
        rekeyed: 2,
        unreadable: 0,
        duplicate: 0,
        remaining: 0,
        next: null
      });
      expect((await rekeyAccounts(hr.token)).body.data!.rekeyed).toBe(0);
      expect(await readiness()).toEqual([
        ["pass", expect.stringMatching(/e2=2.*retained backup/)],
        ["pass", expect.stringMatching(/h2=2.*retained backup/)]
      ]);

      process.env.HR_PAYOUT_ENCRYPTION_KEYS = newEncryption;
      process.env.HR_PAYOUT_HASH_KEYS = newHash;

      for (const row of await stored()) {
        expect(row.account_ciphertext).toStartWith("v2:e2:");
        expect(row.hash_key_id).toBe("h2");
      }
      expect((await revealAccount(hr.token, kept.id)).body.data).toMatchObject({
        accountNumber: ACCOUNT
      });
      expect((await revealAccount(hr.token, gone.id)).body.data).toMatchObject({
        accountNumber: "20000000002"
      });
      await addAccount(hr.token, kept.employmentId);
      expect(await of(kept.employmentId)).toHaveLength(1);

      const [audit] = await audits("hr_payroll.payout_account.rekeyed");

      expect(audit!.attributes).toEqual({
        rekeyed: 2,
        unreadable: 0,
        duplicate: 0,
        remaining: 0
      });
    });

    test("a row that cannot be opened is counted, left as it is, and does not stop the others", async () => {
      if (!handlerReady) return;
      const hr = await seedPerson(ALL);
      const lost = await seedAccount("30000000003");
      setPayoutRings();
      const good = await seedAccount(ACCOUNT);
      process.env.HR_PAYOUT_ENCRYPTION_KEYS = `${randomRing(["e2"])},${process.env.HR_PAYOUT_ENCRYPTION_KEYS}`;

      const before = (await of(lost.employmentId))[0]!.account_ciphertext;
      const { data } = (await rekeyAccounts(hr.token)).body;

      expect(data).toMatchObject({ rekeyed: 1, unreadable: 1, remaining: 1 });
      expect((await of(lost.employmentId))[0]!.account_ciphertext).toBe(
        before!
      );
      expect((await revealAccount(hr.token, good.id)).status).toBe(200);
    });

    test("every answer matches the published contract", async () => {
      if (!handlerReady) return;
      const doc = await loadBundledContract();
      const schema = (name: string) =>
        createContractValidator(doc, `/components/schemas/${name}`);
      const hr = await seedPerson(ALL);
      const boss = await seedPerson(ALL);
      const { id } = await seedAccount(ACCOUNT);
      const checks: [string, unknown][] = [
        [
          "HrPayrollPayoutAccountAcknowledgement",
          (await addAccount(hr.token, await seedEmployment())).body.data
        ],
        ["HrPayrollPayoutAccount", accountRows(await accounts(hr.token))[0]],
        [
          "HrPayrollPayoutAccountReceipt",
          (await approveAccount(boss.token, id)).body.data
        ],
        [
          "HrPayrollPayoutAccountRevealed",
          (await revealAccount(boss.token, id)).body.data
        ],
        [
          "HrPayrollPayoutAccountRekeyResult",
          (await rekeyAccounts(hr.token)).body.data
        ],
        [
          "HrPayrollPayoutAccountReceipt",
          (await retireAccount(hr.token, id)).body.data
        ]
      ];

      for (const [name, data] of checks) {
        const validate = schema(name);

        expect([name, validate(data)]).toEqual([
          name,
          { valid: true, errors: "" }
        ]);
        if (name !== "HrPayrollPayoutAccountRevealed") {
          expect(
            validate({ ...(data as object), accountNumber: ACCOUNT }).valid
          ).toBe(false);
        }
      }
    });

    test("the canary number is in no table, log line, refusal or raw database error, and the holder in one table", async () => {
      if (!handlerReady) return;
      const priorLevel = process.env.LOG_LEVEL;
      const { lines, restore } = captureConsole();
      const quiet: Answer[] = [];
      let raised: unknown = null;

      process.env.LOG_LEVEL = "debug";

      try {
        log("info", "payout_canary_capture_probe");

        const hr = await seedPerson(ALL);
        const boss = await seedPerson(ALL);
        const payee = await seedPerson(ALL);
        const employmentId = await seedEmployment();
        const own = await seedEmployment({ profileId: payee.profileId });
        const key = nextKey();

        quiet.push(
          await addAccount(hr.token, employmentId, {}, key),
          await addAccount(hr.token, employmentId, { bankCode: "008" }, key),
          await addAccount(hr.token, employmentId),
          await addAccount(payee.token, own),
          await addAccount(hr.token, crypto.randomUUID()),
          await addAccount(hr.token, employmentId, { bankCode: ACCOUNT }),
          await addAccount(hr.token, employmentId, { holderName: ACCOUNT }),
          await addAccount(hr.token, employmentId, {
            accountNumber: `${ACCOUNT}!`
          })
        );
        const id = (await of(employmentId))[0]!.id!;

        quiet.push(
          await approveAccount(boss.token, id),
          await accounts(hr.token),
          await rekeyAccounts(hr.token)
        );
        expect((await revealAccount(boss.token, id)).status).toBe(200);
        // A row the database refuses for a reason the store does not know.
        await admin()`
          ALTER TABLE awcms_hr_payout_accounts ADD CONSTRAINT hr_payroll_test_probe
          CHECK (bank_code <> 'PROBE') NOT VALID`;
        try {
          const broken = await addAccount(hr.token, await seedEmployment(), {
            bankCode: "PROBE"
          }).catch((error: unknown) => {
            raised = error;
            return null;
          });

          expect(broken).toBeNull();
        } finally {
          await admin()`
            ALTER TABLE awcms_hr_payout_accounts DROP CONSTRAINT hr_payroll_test_probe`;
        }
        quiet.push(await retireAccount(hr.token, id));
      } finally {
        restore();
        if (priorLevel === undefined) delete process.env.LOG_LEVEL;
        else process.env.LOG_LEVEL = priorLevel;
      }

      // Before anything scrubs it: PostgreSQL prints the refused row in DETAIL, and
      // that row has the ciphertext, the hash and the mask only.
      const error = raised as Error & { detail?: string; constraint?: string };

      expect(error.constraint).toBe("hr_payroll_test_probe");
      expect(error.detail).toContain("PROBE");
      for (const text of [
        error.detail,
        error.stack,
        error.message,
        JSON.stringify(error, Object.getOwnPropertyNames(error))
      ]) {
        expect(text ?? "").not.toContain(ACCOUNT_DIGITS);
      }
      expect(JSON.stringify(quiet)).not.toContain(ACCOUNT_DIGITS);
      expect(lines.join("\n")).toContain("payout_canary_capture_probe");
      expect(lines.join("\n")).not.toContain(ACCOUNT_DIGITS);

      const holding = async (text: string) => {
        const tables = (await admin()`
          SELECT tablename FROM pg_tables WHERE schemaname = 'public'
          ORDER BY tablename
        `) as { tablename: string }[];
        const found: string[] = [];

        for (const { tablename } of tables) {
          const hit = (await admin().unsafe(
            `SELECT 1 FROM "${tablename}" AS r
             WHERE row_to_json(r)::text LIKE '%${text}%' LIMIT 1`
          )) as unknown[];

          if (hit.length > 0) found.push(tablename);
        }

        return found;
      };

      expect(await holding(ACCOUNT_DIGITS)).toEqual([]);
      expect(await holding(HOLDER)).toEqual(["awcms_hr_payout_accounts"]);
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
