/**
 * Commission asks whether the processing of a person is restricted (Issue #2462,
 * ADR-0203), through the REAL route handlers against a real PostgreSQL — WORLD-2
 * of the harness. Synthetic data only.
 *
 * Posting, approving, releasing and paying wait; an approver decides one step
 * with a reason and a legal ground; a restriction applied while a step runs
 * either comes after it or is seen by it; and the step goes on by itself when
 * the restriction ends.
 *
 * Support sessions are in `hr-commission-support-session`.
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
import {
  generateSessionToken,
  hashSessionToken
} from "../../src/lib/auth/session-token";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { processingRestrictionPortAdapter } from "../../src/modules/data-lifecycle/application/processing-restriction-port-adapter";
import { decideRestriction } from "../../src/modules/data-lifecycle/application/processing-restriction-service";
import {
  countWaitingWithoutRule,
  describeHoldPeople,
  holdsWithoutRule,
  intakeQueueNearCap
} from "../../src/modules/hr-commission/application/hr-commission-restriction-screen";
import { transitionAccrual } from "../../src/modules/hr-commission/application/hr-commission-accrual-ledger";
import { createCommissionAccrualPort } from "../../src/modules/hr-commission/application/hr-commission-accrual-port-adapter";
import { createCommissionIntakePort } from "../../src/modules/hr-commission/application/hr-commission-intake-port-adapter";
import { runIntakePosterForTenant } from "../../src/modules/hr-commission/application/hr-commission-intake-poster";
import { grantRolePolicy } from "../../src/modules/identity-access/application/access-policy-writer";
import { POST as authLogin } from "../../src/pages/api/v1/auth/login";
import { POST as exportSubject } from "../../src/pages/api/v1/data-lifecycle/subject-requests/export";
import { POST as decideRestrictionRoute } from "../../src/pages/api/v1/data-lifecycle/processing-restrictions/[id]/decide";
import { POST as informedRoute } from "../../src/pages/api/v1/data-lifecycle/processing-restrictions/[id]/informed";
import { POST as liftRoute } from "../../src/pages/api/v1/data-lifecycle/processing-restrictions/[id]/lift";
import { POST as recordRoute } from "../../src/pages/api/v1/data-lifecycle/processing-restrictions/index";
import { POST as approveAccrual } from "../../src/pages/api/v1/hr-commission/accruals/[id]/approve";
import { POST as payAccrual } from "../../src/pages/api/v1/hr-commission/accruals/[id]/pay";
import { POST as releaseAccrual } from "../../src/pages/api/v1/hr-commission/accruals/[id]/release";
import { POST as voidAccrual } from "../../src/pages/api/v1/hr-commission/accruals/[id]/void";
import { POST as postAccrual } from "../../src/pages/api/v1/hr-commission/accruals/index";
import { PUT as putSetting } from "../../src/pages/api/v1/hr-commission/intake/settings";
import { POST as decideHoldRoute } from "../../src/pages/api/v1/hr-commission/restriction-holds/[id]/decide";
import { GET as listHoldsRoute } from "../../src/pages/api/v1/hr-commission/restriction-holds/index";
import { POST as publishRule } from "../../src/pages/api/v1/hr-commission/rules/[id]/publish";
import { POST as retireRule } from "../../src/pages/api/v1/hr-commission/rules/[id]/retire";
import { POST as createRule } from "../../src/pages/api/v1/hr-commission/rules/index";
import { POST as setupInitialize } from "../../src/pages/api/v1/setup/initialize";

const OWNER_PASSWORD = `${randomBytes(12).toString("hex")}-Aa1!`;
const HOLDS = "/api/v1/hr-commission/restriction-holds";
const RESTRICTIONS = "/api/v1/data-lifecycle/processing-restrictions";
const DECISION_REASON = "Checked against the duty to pay.";

type Login = { token: string; tenantUserId: string };
type Hold = {
  id: string;
  step: string;
  state: string;
  waitingReason: string;
  accrualId: string | null;
  decision: string | null;
};
type Envelope = {
  data?: {
    accrual?: { id: string; status: string };
    restriction?: { id: string };
    holds?: Hold[];
    contentDigest?: string;
    id?: string;
  };
  error?: {
    code: string;
    message: string;
    details?: { holdId: string; state: string }[];
  };
};
type Verb = "approve" | "release" | "pay" | "void";

const VERBS = {
  approve: approveAccrual,
  release: releaseAccrual,
  pay: payAccrual,
  void: voidAccrual
};

let tenantId = "";
let owner: Login;
let manager: Login;
let payer: Login;
let beneficiary: Login;
let employmentId = "";
let profileId = "";
let counter = 0;
let handlerReady = false;

const admin = () => getHandlerAdminSql();
const next = () => (counter += 1);

function call(
  route: Parameters<typeof invoke>[0],
  user: Login,
  path: string,
  options: { method?: string; body?: unknown; id?: string } = {}
) {
  const method = options.method ?? (options.body ? "POST" : "GET");

  return invoke<Envelope>(route, {
    method,
    path,
    params: options.id ? { id: options.id } : {},
    headers: {
      "content-type": "application/json",
      "x-awcms-tenant-id": tenantId,
      authorization: `Bearer ${user.token}`,
      ...(method === "GET"
        ? {}
        : { "idempotency-key": `restrict-${next()}-${crypto.randomUUID()}` })
    },
    cookies: createCookieJar(),
    body: options.body,
    locals: { correlationId: "corr-2462" }
  });
}

async function bootstrap(): Promise<Login> {
  const loginIdentifier = "restrict-owner@example.com";
  const setup = await invoke<{ data: { tenantId: string } }>(setupInitialize, {
    method: "POST",
    path: "/api/v1/setup/initialize",
    headers: { "content-type": "application/json" },
    body: {
      tenantName: "Invented Restriction Co",
      tenantCode: "invented-restriction",
      officeCode: "hq",
      officeName: "HQ",
      ownerLoginIdentifier: loginIdentifier,
      ownerPassword: OWNER_PASSWORD,
      ownerDisplayName: "Owner"
    }
  });

  expect(setup.status).toBe(200);
  tenantId = setup.body.data.tenantId;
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
  const found = (await admin()`
    SELECT id FROM awcms_tenant_users WHERE tenant_id = ${tenantId} LIMIT 1
  `) as { id: string }[];

  return { token: login.body.data.token, tenantUserId: found[0]!.id };
}

async function seedUser(label: string): Promise<Login> {
  const sql = admin();
  const tag = `${label}-${next()}`;
  const one = async (rows: Promise<unknown>) =>
    ((await rows) as { id: string }[])[0]!.id;
  const profile = await one(sql`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${tenantId}, 'person', ${`User ${tag}`}) RETURNING id`);
  const identity = await one(sql`
    INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${tenantId}, ${profile}, ${`${tag}@example.com`}, 'x') RETURNING id`);
  const tenantUserId = await one(sql`
    INSERT INTO awcms_tenant_users (tenant_id, identity_id)
    VALUES (${tenantId}, ${identity}) RETURNING id`);
  const token = generateSessionToken();
  const roleId = await one(sql`
    INSERT INTO awcms_roles (tenant_id, role_code, role_name)
    VALUES (${tenantId}, ${`role-${tag}`}, ${`Role ${tag}`}) RETURNING id`);

  await sql`
    INSERT INTO awcms_sessions (tenant_id, identity_id, token_hash, expires_at)
    VALUES (${tenantId}, ${identity}, ${hashSessionToken(token)},
            now() + interval '8 hours')`;
  await sql`
    INSERT INTO awcms_role_permissions (tenant_id, role_id, permission_id)
    SELECT ${tenantId}, ${roleId}, id FROM awcms_permissions
    WHERE module_key = 'hr_commission'`;
  await withTenantOrThrow(getHandlerDatabaseClient(), tenantId, (tx) =>
    grantRolePolicy(tx, tenantId, {
      tenantUserId,
      roleId,
      grantedByTenantUserId: null,
      reason: "restriction fixture"
    })
  );

  return { token, tenantUserId };
}

async function seedEmployment(
  tenantUserId: string
): Promise<{ employmentId: string; profileId: string }> {
  const sql = admin();
  const tag = next();
  const [profile] = (await sql`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${tenantId}, 'person', ${`Employee ${tag}`}) RETURNING id
  `) as { id: string }[];
  // The link guard (#979) is bypassed for the fixture insert.
  await sql`ALTER TABLE awcms_hr_employments DISABLE TRIGGER awcms_hr_employments_link_guard_insert`;

  try {
    const [employment] = (await sql`
      INSERT INTO awcms_hr_employments
        (tenant_id, profile_id, employee_no, hired_on, tenant_user_id)
      VALUES (${tenantId}, ${profile!.id}, ${`E-${tag}`}, '2026-01-01',
              ${tenantUserId})
      RETURNING id
    `) as { id: string }[];

    return { employmentId: employment!.id, profileId: profile!.id };
  } finally {
    await sql`ALTER TABLE awcms_hr_employments ENABLE TRIGGER awcms_hr_employments_link_guard_insert`;
  }
}

async function publishedRule(): Promise<void> {
  const created = await call(createRule, owner, "/api/v1/hr-commission/rules", {
    body: {
      ruleKey: "upsell",
      name: "Upsell",
      sourceType: "sale_line",
      calculation: "percent",
      rate: "2.5",
      currencyCode: "XTS",
      roundingMode: "half_up",
      roundingScale: 2,
      effectiveFrom: "2026-01-01"
    }
  });
  expect(created.status).toBe(201);
  const id = created.body.data!.id!;
  const published = await call(
    publishRule,
    manager,
    `/api/v1/hr-commission/rules/${id}/publish`,
    {
      id,
      body: {
        expectedContentDigest: created.body.data!.contentDigest,
        backdatedReason: "fixture"
      }
    }
  );
  expect(published.status).toBe(200);
}

const sale = (ref: string) => ({
  employmentId,
  ruleKey: "upsell",
  source: { type: "sale_line", ref },
  baseAmount: "1000.10",
  currencyCode: "XTS",
  occurredAt: "2026-03-10T10:00:00Z",
  occurredOn: "2026-03-10"
});

const accrue = (ref: string) =>
  call(postAccrual, owner, "/api/v1/hr-commission/accruals", {
    body: sale(ref)
  });

async function accrued(ref: string): Promise<string> {
  const response = await accrue(ref);

  expect(response.status).toBe(201);
  return response.body.data!.accrual!.id;
}

const act = (verb: Verb, id: string) =>
  call(
    VERBS[verb],
    verb === "pay" ? payer : manager,
    `/api/v1/hr-commission/accruals/${id}/${verb}`,
    { id, body: {} }
  );

const decideHold = (
  id: string,
  decision: "proceed" | "leave",
  user: Login = manager
) =>
  call(decideHoldRoute, user, `${HOLDS}/${id}/decide`, {
    id,
    body: { decision, legalGround: "law_forbids", reason: DECISION_REASON }
  });

async function holds(): Promise<Hold[]> {
  const response = await call(listHoldsRoute, manager, HOLDS);

  expect(response.status).toBe(200);
  return response.body.data!.holds!;
}

async function requestRestriction(): Promise<string> {
  const response = await call(recordRoute, owner, RESTRICTIONS, {
    body: {
      profileId,
      receivedAt: new Date(Date.now() - 3_600_000).toISOString(),
      note: "Asked by letter, identity checked."
    }
  });

  expect(response.status).toBe(201);
  return response.body.data!.restriction!.id;
}

async function applyRestriction(
  continues: { processing: string; ground: string }[] = []
): Promise<string> {
  const id = await requestRestriction();
  const response = await call(
    decideRestrictionRoute,
    owner,
    `${RESTRICTIONS}/${id}/decide`,
    {
      id,
      body: {
        decision: "apply",
        reason: "The request is complete.",
        continues
      }
    }
  );

  expect(response.status).toBe(200);
  return id;
}

async function liftRestriction(id: string): Promise<void> {
  const informed = await call(
    informedRoute,
    owner,
    `${RESTRICTIONS}/${id}/informed`,
    { id, body: { informedAt: new Date().toISOString() } }
  );
  expect(informed.status).toBe(200);
  const lifted = await call(liftRoute, owner, `${RESTRICTIONS}/${id}/lift`, {
    id,
    body: { cause: "person_ended", reason: "Ended by letter." }
  });
  expect(lifted.status).toBe(200);
}

async function status(accrualId: string): Promise<string> {
  const [row] = (await admin()`
    SELECT status FROM awcms_hr_commission_accruals WHERE id = ${accrualId}
  `) as { status: string }[];

  return row!.status;
}

type Intent = {
  status: string;
  waiting_reason: string | null;
  attempts: number;
};

const VERB_AUDIT: Record<Exclude<Verb, "void">, string> = {
  approve: "hr_commission.accrual.approved",
  release: "hr_commission.accrual.released",
  pay: "hr_commission.accrual.paid"
};

/** The hold named by the one audit row of `action`. */
async function holdOfAudit(action: string): Promise<unknown> {
  const rows = (await admin()`
    SELECT attributes->>'restrictionHoldId' AS hold_id FROM awcms_audit_events
    WHERE tenant_id = ${tenantId} AND action = ${action}
  `) as { hold_id: string | null }[];

  expect(rows).toHaveLength(1);
  return rows[0]!.hold_id;
}

async function intent(): Promise<Intent> {
  const [row] = (await admin()`
    SELECT status, waiting_reason, attempts::int AS attempts
    FROM awcms_hr_commission_intents WHERE tenant_id = ${tenantId}
  `) as Intent[];

  return row!;
}

const runPoster = () =>
  runIntakePosterForTenant(getHandlerDatabaseClient(), tenantId, {
    restrictions: processingRestrictionPortAdapter
  });

async function queueSale(ref: string): Promise<void> {
  const on = await call(
    putSetting,
    owner,
    "/api/v1/hr-commission/intake/settings",
    {
      method: "PUT",
      body: {
        commissionIntakeEnabled: true,
        intakeActorTenantUserId: owner.tenantUserId
      }
    }
  );
  expect(on.status).toBe(200);
  const at = new Date(Date.now() - 3_600_000);
  const queued = await withTenantOrThrow(
    getHandlerDatabaseClient(),
    tenantId,
    (tx) =>
      createCommissionIntakePort().submitAccrual(tx, tenantId, null, {
        ...sale(ref),
        occurredAt: at,
        occurredOn: at.toISOString().slice(0, 10)
      })
  );
  expect(queued.outcome).toBe("queued");
}

/** Until a session of this database waits for an advisory lock. */
async function lockWaiter(): Promise<void> {
  for (let attempt = 0; attempt < 250; attempt += 1) {
    const [row] = (await admin()`
      SELECT count(*)::int AS waiting FROM pg_locks
      WHERE locktype = 'advisory' AND NOT granted
    `) as { waiting: number }[];

    if (row!.waiting > 0) return;
    await Bun.sleep(20);
  }

  throw new Error("nothing waited for a lock");
}

const gates: (() => void)[] = [];

/** Opened after the test in any case, so a failure leaves no transaction open. */
function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  gates.push(open);

  return { open, opened };
}

const suite = integrationEnabled ? describe : describe.skip;

suite("commission and a restriction of processing (Issue #2462)", () => {
  beforeAll(async () => {
    handlerReady = await ensureHandlerDatabaseReady();
  });

  afterAll(async () => {
    await teardownHandlerDatabase();
  });

  afterEach(() => {
    for (const open of gates.splice(0)) open();
  });

  beforeEach(async () => {
    if (!handlerReady) return;
    await resetHandlerDatabase();
    owner = await bootstrap();
    manager = await seedUser("manager");
    payer = await seedUser("payer");
    beneficiary = await seedUser("beneficiary");
    ({ employmentId, profileId } = await seedEmployment(
      beneficiary.tenantUserId
    ));
    await publishedRule();
  });

  test("approve, release and pay wait with 409 until an approver decides that one step", async () => {
    if (!handlerReady) return;
    const id = await accrued("ORD-1");
    await applyRestriction();
    let before = "pending";

    for (const verb of ["approve", "release", "pay"] as const) {
      const refused = await act(verb, id);
      expect([refused.status, refused.body.error?.code]).toEqual([
        409,
        "PROCESSING_RESTRICTED"
      ]);
      expect(refused.body.error!.message).toContain("Processing restricted");
      expect(await status(id)).toBe(before);

      const holdId = refused.body.error!.details![0]!.holdId;
      expect(await holds()).toEqual([
        expect.objectContaining({
          id: holdId,
          step: verb,
          state: "waiting",
          waitingReason: "processing_restricted",
          accrualId: id
        })
      ]);
      expect((await decideHold(holdId, "proceed")).status).toBe(200);
      // A decision takes no step and is made once.
      expect(await status(id)).toBe(before);
      expect((await decideHold(holdId, "leave")).body.error?.code).toBe(
        "RESTRICTION_HOLD_DECIDED"
      );
      expect((await act(verb, id)).status).toBe(200);
      expect(await holds()).toEqual([]);
      expect(await holdOfAudit(VERB_AUDIT[verb])).toBe(holdId);
      before = await status(id);
    }

    expect(before).toBe("paid");
  });

  test("a step that is left stays left until the restriction ends, then goes on without a decision", async () => {
    if (!handlerReady) return;
    const id = await accrued("ORD-1");
    const restriction = await applyRestriction();
    const refused = await act("approve", id);
    const holdId = refused.body.error!.details![0]!.holdId;

    expect((await decideHold(holdId, "leave")).status).toBe(200);
    const left = await act("approve", id);
    expect(left.status).toBe(409);
    expect(left.body.error!.details).toEqual([{ holdId, state: "left" }]);

    await liftRestriction(restriction);
    expect((await holds())[0]!.state).toBe("restriction_ended");
    expect((await decideHold(holdId, "proceed")).status).toBe(409);
    expect((await act("approve", id)).status).toBe(200);
    expect(await holds()).toEqual([]);
  });

  test("posting waits: the caller gets 409 and no accrual, and can post after the restriction", async () => {
    if (!handlerReady) return;
    const restriction = await applyRestriction();
    const refused = await accrue("ORD-1");

    expect([refused.status, refused.body.error?.code]).toEqual([
      409,
      "PROCESSING_RESTRICTED"
    ]);
    expect((await holds()).map((hold) => hold.step)).toEqual(["post"]);
    const [ledger] = (await admin()`
      SELECT count(*)::int AS rows FROM awcms_hr_commission_accruals
    `) as { rows: number }[];
    expect(ledger!.rows).toBe(0);

    // The in-process port answers the same.
    const answer = await withTenantOrThrow(
      getHandlerDatabaseClient(),
      tenantId,
      (tx) =>
        createCommissionAccrualPort(processingRestrictionPortAdapter).accrue(
          tx,
          tenantId,
          owner.tenantUserId,
          {
            ...sale("ORD-1"),
            occurredAt: new Date("2026-03-10T10:00:00Z"),
            correlationId: "corr-2462"
          }
        )
    );
    expect(answer.outcome).toBe("processing_restricted");

    await liftRestriction(restriction);
    await accrued("ORD-1");
    expect(await holds()).toEqual([]);
  });

  test("a queued request is kept and marked waiting, and is posted after the restriction without a new intake", async () => {
    if (!handlerReady) return;
    const restriction = await applyRestriction();
    await queueSale("ORD-Q1");

    const run = await runPoster();
    expect([run.refused, run.failed]).toEqual([0, 0]);
    expect(await intent()).toEqual({
      status: "pending",
      waiting_reason: "processing_restricted",
      attempts: 0
    });

    await liftRestriction(restriction);
    // Stands for the deferral delay passing.
    await admin()`UPDATE awcms_hr_commission_intents SET next_attempt_at = now()`;
    expect((await runPoster()).posted).toBe(1);
    expect(await intent()).toMatchObject({
      status: "posted",
      waiting_reason: null
    });
    expect(await holds()).toEqual([]);
  });

  test("a queued request that an approver lets go on is posted in the next run", async () => {
    if (!handlerReady) return;
    await applyRestriction();
    await queueSale("ORD-Q2");
    await runPoster();
    const [hold] = await holds();

    expect(hold!.step).toBe("post");
    expect((await decideHold(hold!.id, "proceed")).status).toBe(200);
    expect((await runPoster()).posted).toBe(1);
    expect((await intent()).status).toBe("posted");
    expect(await holdOfAudit("hr_commission.accrual.accrued")).toBe(hold!.id);
  });

  test("retiring the rule of a waiting request warns, and the screen reads say which one", async () => {
    if (!handlerReady) return;
    await applyRestriction();
    await queueSale("ORD-Q5");
    await runPoster();
    const [hold] = await holds();
    const read = <T>(work: (tx: Bun.SQL) => Promise<T>) =>
      withTenantOrThrow(getHandlerDatabaseClient(), tenantId, work);

    expect(
      await read((tx) => countWaitingWithoutRule(tx, tenantId, null))
    ).toBe(0);
    const [rule] = (await admin()`
      SELECT id FROM awcms_hr_commission_rules WHERE tenant_id = ${tenantId}
    `) as { id: string }[];
    const retired = await call(
      retireRule,
      owner,
      `/api/v1/hr-commission/rules/${rule!.id}/retire`,
      { id: rule!.id, body: {} }
    );

    expect(retired.status).toBe(200);
    expect(retired.body.data).toMatchObject({ waitingRequestsWithoutRule: 1 });
    expect(
      await read((tx) => countWaitingWithoutRule(tx, tenantId, null))
    ).toBe(1);
    // No office covers nothing.
    expect(await read((tx) => countWaitingWithoutRule(tx, tenantId, []))).toBe(
      0
    );
    expect([
      ...(await read((tx) => holdsWithoutRule(tx, tenantId, null, [hold!.id])))
    ]).toEqual([hold!.id]);
    expect(
      (await read((tx) => holdsWithoutRule(tx, tenantId, [], [hold!.id]))).size
    ).toBe(0);

    // One live row, and it waits: under the real threshold, over a low one.
    expect(await read((tx) => intakeQueueNearCap(tx, tenantId))).toBeNull();
    expect(
      await read((tx) => intakeQueueNearCap(tx, tenantId, 1))
    ).toMatchObject({ live: 1, waiting: 1 });

    const person = (viewer: Login, offices: string[] | null) =>
      read(async (tx) =>
        (
          await describeHoldPeople(
            tx,
            tenantId,
            [employmentId],
            viewer.tenantUserId,
            offices
          )
        ).get(employmentId)
      );
    expect(await person(manager, null)).toMatchObject({
      own: false,
      decidable: true
    });
    expect(await person(beneficiary, null)).toMatchObject({ own: true });
    expect(await person(manager, [])).toMatchObject({ decidable: false });
  });

  test("a queued request cannot be born waiting", async () => {
    if (!handlerReady) return;
    // Switches the intake on, which the first insert guard asks for.
    await queueSale("ORD-Q3");

    await expect(
      admin().begin(async (tx) => {
        await tx`SELECT set_config('app.current_tenant_id', ${tenantId}, true)`;
        await tx`
          INSERT INTO awcms_hr_commission_intents
            (tenant_id, kind, source_type, source_ref, source_line,
             employment_id, rule_key, base_amount, currency_code, occurred_at,
             occurred_on, request_digest, waiting_reason)
          VALUES (${tenantId}, 'accrue', 'sale_line', 'ORD-Q4', '1',
                  ${employmentId}, 'upsell', 1, 'XTS', now(), current_date,
                  encode(sha256('ord-q4'::bytea), 'hex'),
                  'processing_restricted')
        `;
      })
    ).rejects.toThrow("born not waiting");
  });

  test("the subject export keeps the decision and the legal ground, and withholds the reason", async () => {
    if (!handlerReady) return;
    const id = await accrued("ORD-1");
    await applyRestriction();
    const refused = await act("approve", id);
    const holdId = refused.body.error!.details![0]!.holdId;
    await decideHold(holdId, "proceed");
    // The export finds the employment by the profile of the person asked for.
    await admin()`
      UPDATE awcms_identities SET profile_id = ${profileId}
      WHERE id = (SELECT identity_id FROM awcms_tenant_users
                  WHERE id = ${beneficiary.tenantUserId})`;

    const answer = await call(
      exportSubject,
      owner,
      "/api/v1/data-lifecycle/subject-requests/export",
      {
        body: {
          tenantUserId: beneficiary.tenantUserId,
          reason: "access request"
        }
      }
    );

    expect(answer.status).toBe(200);
    const data = answer.body.data as unknown as {
      tables: {
        tableName: string;
        redactedColumns: string[];
        rows: Record<string, unknown>[];
      }[];
    };
    const table = data.tables.find(
      (entry) => entry.tableName === "awcms_hr_commission_restriction_holds"
    )!;

    expect(table.redactedColumns).toContain("reason");
    expect(table.rows).toEqual([
      expect.objectContaining({
        id: holdId,
        decision: "proceed",
        legal_ground: "law_forbids"
      })
    ]);
    expect(table.rows[0]).not.toHaveProperty("reason");
    expect(JSON.stringify(answer.body)).not.toContain(DECISION_REASON);
  });

  test("nobody decides a step of their own commission, by the route or in the database", async () => {
    if (!handlerReady) return;
    const id = await accrued("ORD-1");
    await applyRestriction();
    const refused = await act("approve", id);
    const holdId = refused.body.error!.details![0]!.holdId;

    const own = await decideHold(holdId, "proceed", beneficiary);
    expect([own.status, own.body.error?.code]).toEqual([
      403,
      "DECIDE_OWN_COMMISSION_FORBIDDEN"
    ]);
    await expect(
      (async () =>
        await admin()`
          UPDATE awcms_hr_commission_restriction_holds
          SET decision = 'proceed', legal_ground = 'law_forbids',
              reason = ${DECISION_REASON},
              decided_by = ${beneficiary.tenantUserId}, decided_at = now()
          WHERE id = ${holdId}
        `)()
    ).rejects.toThrow("own commission");
    expect((await holds())[0]!.decision).toBeNull();
  });

  test("the audit row of a decision holds ids and the legal ground, no amount and no text", async () => {
    if (!handlerReady) return;
    const id = await accrued("ORD-1");
    await applyRestriction();
    const refused = await act("approve", id);
    const holdId = refused.body.error!.details![0]!.holdId;
    await decideHold(holdId, "proceed");

    const rows = (await admin()`
      SELECT attributes, message FROM awcms_audit_events
      WHERE tenant_id = ${tenantId}
        AND action = 'hr_commission.restriction_step.decided'
    `) as { attributes: unknown; message: string }[];

    expect(rows).toHaveLength(1);
    expect(rows[0]!.attributes).toEqual({
      employmentId,
      accrualId: id,
      step: "approve",
      decision: "proceed",
      legalGround: "law_forbids"
    });
    expect(rows[0]!.message).not.toContain(DECISION_REASON);
  });

  test("a void does not wait and leaves no step behind", async () => {
    if (!handlerReady) return;
    const id = await accrued("ORD-1");
    await applyRestriction();
    await act("approve", id);

    expect((await act("void", id)).status).toBe(200);
    expect(await holds()).toEqual([]);
  });

  test("nothing waits when the restriction names commission as continuing", async () => {
    if (!handlerReady) return;
    await applyRestriction([
      { processing: "commission", ground: "law_forbids" }
    ]);
    const id = await accrued("ORD-1");

    expect((await act("approve", id)).status).toBe(200);
    expect(await holds()).toEqual([]);
  });

  test("a restriction applied while a step runs waits for it, and the next step sees it", async () => {
    if (!handlerReady) return;
    const id = await accrued("ORD-1");
    const restriction = await requestRestriction();
    const stepped = gate();
    const finish = gate();
    const step = withTenantOrThrow(
      getHandlerDatabaseClient(),
      tenantId,
      async (tx) => {
        const result = await transitionAccrual(
          tx,
          tenantId,
          id,
          "approve",
          {
            actorTenantUserId: manager.tenantUserId,
            correlationId: "corr-2462"
          },
          processingRestrictionPortAdapter
        );
        stepped.open();
        await finish.opened;
        return result.outcome;
      }
    );
    await stepped.opened;

    let done = false;
    const applying = call(
      decideRestrictionRoute,
      owner,
      `${RESTRICTIONS}/${restriction}/decide`,
      {
        id: restriction,
        body: { decision: "apply", reason: "The request is complete." }
      }
    ).then((answer) => {
      done = true;
      return answer;
    });
    await lockWaiter();
    expect(done).toBe(false);

    finish.open();
    expect(await step).toBe("ok");
    expect((await applying).status).toBe(200);
    expect(await status(id)).toBe("approved");
    expect((await act("release", id)).status).toBe(409);
  });

  test("a step that starts while a restriction is applied waits for it, and then waits for a decision", async () => {
    if (!handlerReady) return;
    const id = await accrued("ORD-1");
    const restriction = await requestRestriction();
    const written = gate();
    const commit = gate();
    const applying = withTenantOrThrow(
      getHandlerDatabaseClient(),
      tenantId,
      async (tx) => {
        const result = await decideRestriction(
          tx as Bun.TransactionSQL,
          tenantId,
          { tenantUserId: owner.tenantUserId },
          restriction,
          { decision: "apply", reason: "Complete request.", continues: {} }
        );
        written.open();
        await commit.opened;
        return result.ok;
      }
    );
    await written.opened;

    const step = act("approve", id);
    await lockWaiter();
    commit.open();

    expect(await applying).toBe(true);
    expect((await step).status).toBe(409);
    expect(await status(id)).toBe("pending");
  });
});
