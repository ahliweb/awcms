/**
 * Commission follows the office of the caller, driven through the REAL route
 * handlers against a real PostgreSQL.
 *
 * A caller limited to an office (an own business-scope assignment, or the
 * permission held only through a grant for that office) reads and changes the
 * commission of employments that belong to that office TODAY, or to an office
 * below it, and nothing else. What belongs to no office (a rule, the intake
 * switch) they read and do not change. A caller without a limit is unchanged.
 *
 * Every person, office and amount is invented. Gated on `DATABASE_URL` (harness
 * section Gating).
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
import {
  generateSessionToken,
  hashSessionToken
} from "../../src/lib/auth/session-token";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { changeTerms } from "../../src/modules/hr-workforce/application/hr-workforce-directory";
import { grantRolePolicy } from "../../src/modules/identity-access/application/access-policy-writer";
import { POST as setupInitialize } from "../../src/pages/api/v1/setup/initialize";
import { POST as exportSubject } from "../../src/pages/api/v1/data-lifecycle/subject-requests/export";
import {
  GET as listAccruals,
  POST as postAccrual
} from "../../src/pages/api/v1/hr-commission/accruals/index";
import { GET as getAccrual } from "../../src/pages/api/v1/hr-commission/accruals/[id]";
import { POST as approveAccrual } from "../../src/pages/api/v1/hr-commission/accruals/[id]/approve";
import { POST as releaseAccrual } from "../../src/pages/api/v1/hr-commission/accruals/[id]/release";
import { POST as payAccrual } from "../../src/pages/api/v1/hr-commission/accruals/[id]/pay";
import { POST as voidAccrual } from "../../src/pages/api/v1/hr-commission/accruals/[id]/void";
import { GET as listExceptions } from "../../src/pages/api/v1/hr-commission/intake/exceptions";
import {
  GET as getSetting,
  PUT as putSetting
} from "../../src/pages/api/v1/hr-commission/intake/settings";
import {
  GET as listRules,
  POST as createRule
} from "../../src/pages/api/v1/hr-commission/rules/index";
import {
  GET as getRule,
  PUT as putRule
} from "../../src/pages/api/v1/hr-commission/rules/[id]";
import { POST as decideHold } from "../../src/pages/api/v1/hr-commission/restriction-holds/[id]/decide";
import { GET as listHolds } from "../../src/pages/api/v1/hr-commission/restriction-holds/index";
import { POST as publishRule } from "../../src/pages/api/v1/hr-commission/rules/[id]/publish";
import { POST as retireRule } from "../../src/pages/api/v1/hr-commission/rules/[id]/retire";

const ROUTES = join(import.meta.dir, "../../src/pages/api/v1/hr-commission");
const BASE = "/api/v1/hr-commission";
const ABSENT = "11111111-1111-4111-8111-111111111111";
const CONFINED_REASON =
  "payroll_boundary: the caller is confined to a business scope";

/**
 * What every exported handler does with a caller limited to an office. A route
 * added later fails the first test until somebody has decided this for it.
 */
const TREATMENT: Record<string, "filtered" | "refused" | "own" | "no office"> =
  {
    "GET accruals/index.ts": "filtered",
    "POST accruals/index.ts": "filtered",
    "GET accruals/[id].ts": "filtered",
    "POST accruals/[id]/approve.ts": "filtered",
    "POST accruals/[id]/release.ts": "filtered",
    "POST accruals/[id]/pay.ts": "filtered",
    "POST accruals/[id]/void.ts": "filtered",
    "GET intake/exceptions.ts": "filtered",
    "GET intake/settings.ts": "no office",
    "PUT intake/settings.ts": "refused",
    "GET my-accruals/index.ts": "own",
    "GET my-accruals/[id].ts": "own",
    "GET restriction-holds/index.ts": "filtered",
    "POST restriction-holds/[id]/decide.ts": "filtered",
    "GET rules/index.ts": "no office",
    "POST rules/index.ts": "refused",
    "GET rules/[id].ts": "no office",
    "PUT rules/[id].ts": "refused",
    "POST rules/[id]/publish.ts": "refused",
    "POST rules/[id]/retire.ts": "refused"
  };
/** What the source of a handler of each kind has to name. */
const SAFEGUARD: Record<"filtered" | "refused", RegExp> = {
  filtered: /coveredOfficeIds\(|refuseUnless(Accrual|Employment)Covered\(/,
  refused: /refuseUnlessTenantWide\(/
};

type Handler = Parameters<typeof invoke>[0];
type Envelope<T = Record<string, unknown>> = {
  success: boolean;
  data?: T;
  error?: { code: string; message: string };
};
type Caller = { token: string; tenantUserId: string };
type Page = {
  accruals: { id: string; employmentId: string }[];
  nextCursor: string | null;
};

let handlerReady = false;
let tenantId = "";
let ownerId = "";
let counter = 0;
let office: Record<"region" | "a" | "b" | "c" | "closed", string>;

const admin = () => getHandlerAdminSql();
const firstId = async (rows: Promise<unknown>) =>
  ((await rows) as { id: string }[])[0]!.id;
const nextKey = () => `office-${(counter += 1)}-${crypto.randomUUID()}`;

async function bootstrap(): Promise<void> {
  const setup = await invoke<{ data: { tenantId: string } }>(setupInitialize, {
    method: "POST",
    path: "/api/v1/setup/initialize",
    headers: { "content-type": "application/json" },
    body: {
      tenantName: "Invented Office Co",
      tenantCode: "invented-office",
      officeCode: "hq",
      officeName: "HQ",
      ownerLoginIdentifier: "office-owner@example.com",
      ownerPassword: `${randomBytes(12).toString("hex")}-Aa1!`,
      ownerDisplayName: "Owner"
    }
  });

  expect(setup.status).toBe(200);
  tenantId = setup.body.data.tenantId;
  ownerId = await firstId(
    admin()`SELECT id FROM awcms_tenant_users WHERE tenant_id = ${tenantId} LIMIT 1`
  );
  const region = await seedOffice("region", null);

  office = {
    region,
    a: await seedOffice("a", region),
    b: await seedOffice("b", region),
    c: await seedOffice("c", null),
    closed: await seedOffice("closed", null)
  };
}

function seedOffice(code: string, parent: string | null): Promise<string> {
  return firstId(admin()`
    INSERT INTO awcms_offices (tenant_id, office_code, office_name, parent_office_id)
    VALUES (${tenantId}, ${code}, ${`Office ${code}`}, ${parent}) RETURNING id`);
}

async function assign(
  tenantUserId: string,
  officeId: string,
  period: "now" | "future" | "ended" = "now"
): Promise<void> {
  const sql = admin();
  const from =
    period === "future"
      ? sql`now() + interval '2 days'`
      : sql`now() - interval '3 days'`;
  const to = period === "ended" ? sql`now() - interval '1 day'` : sql`NULL`;

  await sql`
    INSERT INTO awcms_business_scope_assignments
      (tenant_id, tenant_user_id, scope_type, scope_id,
       granted_by_tenant_user_id, effective_from, effective_to)
    VALUES (${tenantId}, ${tenantUserId}, 'office', ${officeId}, ${ownerId},
            ${from}, ${to})`;
}

async function seedLogin(label: string) {
  const sql = admin();
  const tag = `${label}-${(counter += 1)}`;
  const profileId = await firstId(sql`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${tenantId}, 'person', ${`User ${tag}`}) RETURNING id`);
  const identityId = await firstId(sql`
    INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${tenantId}, ${profileId}, ${`${tag}@example.com`}, 'x') RETURNING id`);
  const tenantUserId = await firstId(sql`
    INSERT INTO awcms_tenant_users (tenant_id, identity_id)
    VALUES (${tenantId}, ${identityId}) RETURNING id`);

  return { profileId, identityId, tenantUserId, tag };
}

/** Every commission permission and the export; tenant-wide, or for one office only. */
async function seedCaller(
  label: string,
  limit: { assigned?: string; grantedFor?: string } = {}
): Promise<Caller> {
  const sql = admin();
  const login = await seedLogin(label);
  const token = generateSessionToken();

  await sql`
    INSERT INTO awcms_sessions (tenant_id, identity_id, token_hash, expires_at)
    VALUES (${tenantId}, ${login.identityId}, ${hashSessionToken(token)},
            now() + interval '8 hours')`;

  for (const module of ["hr_commission", "data_lifecycle"]) {
    const roleId = await firstId(sql`
      INSERT INTO awcms_roles (tenant_id, role_code, role_name)
      VALUES (${tenantId}, ${`${module}-${login.tag}`}, ${`${module} ${login.tag}`})
      RETURNING id`);

    await sql`
      INSERT INTO awcms_role_permissions (tenant_id, role_id, permission_id)
      SELECT ${tenantId}, ${roleId}, id FROM awcms_permissions
      WHERE module_key = ${module}`;

    if (module === "hr_commission" && limit.grantedFor) {
      await sql`
        INSERT INTO awcms_access_policies
          (tenant_id, subject_type, tenant_user_id, role_id, scope_type, scope_id)
        VALUES (${tenantId}, 'tenant_user', ${login.tenantUserId}, ${roleId},
                'office', ${limit.grantedFor})`;
    } else {
      await withTenantOrThrow(getHandlerDatabaseClient(), tenantId, (tx) =>
        grantRolePolicy(tx, tenantId, {
          tenantUserId: login.tenantUserId,
          roleId,
          grantedByTenantUserId: null,
          reason: "office fixture"
        })
      );
    }
  }

  if (limit.assigned) await assign(login.tenantUserId, limit.assigned);

  return { token, tenantUserId: login.tenantUserId };
}

/** `[office, first day, end day or null]`, oldest first; days are relative to today. */
type Term = [string | null, number, number | null];

async function seedEmployment(
  terms: readonly Term[],
  options: { profileId?: string; terminated?: boolean } = {}
): Promise<{ id: string; tenantUserId: string }> {
  const login = await seedLogin("employee");
  let id = "";

  // Fixtures for a READ: the guards of a terms history are not under test here.
  await admin().begin(async (tx) => {
    await tx`SET LOCAL session_replication_role = replica`;
    id = await firstId(tx`
      INSERT INTO awcms_hr_employments
        (tenant_id, profile_id, employee_no, hired_on, tenant_user_id, terminated_on)
      VALUES (${tenantId}, ${options.profileId ?? login.profileId}, ${login.tag},
              '2024-01-01', ${options.profileId ? null : login.tenantUserId},
              ${options.terminated ? tx`current_date - 5` : tx`NULL`})
      RETURNING id`);

    for (const [officeId, from, to] of terms) {
      await tx`
        INSERT INTO awcms_hr_employment_terms
          (tenant_id, employment_id, office_id, employment_type, status,
           effective_from, effective_to)
        VALUES (${tenantId}, ${id}, ${officeId}, 'permanent',
                ${options.terminated && to === null ? "terminated" : "active"},
                current_date + ${from}::int, current_date + ${to}::int)`;
    }
  });

  return { id, tenantUserId: login.tenantUserId };
}

async function seedAccrual(
  employmentId: string,
  options: { count?: number; status?: "pending" | "approved" | "payable" } = {}
): Promise<string> {
  const status = options.status ?? "pending";
  const approved = status === "pending" ? null : ownerId;
  const released = status === "payable" ? ownerId : null;
  let id = "";

  await admin().begin(async (tx) => {
    await tx`SET LOCAL session_replication_role = replica`;
    id = await firstId(tx`
      INSERT INTO awcms_hr_commission_accruals
        (tenant_id, employment_id, rule_id, rule_key, rule_version, source_type,
         source_ref, calculation, base_amount, rate, amount, currency_code,
         occurred_at, occurred_on, request_digest, status,
         approved_at, approved_by, released_at, released_by)
      SELECT ${tenantId}, ${employmentId}, gen_random_uuid(), 'upsell', 1,
             'sale_line', ${`S-${(counter += 1)}`} || '-' || n, 'percent', 100, 2.5,
             2.5, 'XTS', '2026-07-01T01:00:00Z', '2026-07-01', ${"a".repeat(64)},
             ${status}, ${approved ? tx`now()` : tx`NULL`}, ${approved},
             ${released ? tx`now()` : tx`NULL`}, ${released}
      FROM generate_series(1, ${options.count ?? 1}::int) AS n
      RETURNING id`);

    // Its history, which the next transition has to continue.
    const steps = ["pending", "approved", "payable"];
    for (const [index, step] of steps
      .slice(0, steps.indexOf(status) + 1)
      .entries()) {
      await tx`
        INSERT INTO awcms_hr_commission_transitions
          (tenant_id, accrual_id, from_status, to_status)
        SELECT ${tenantId}, a.id, ${steps[index - 1] ?? null}, ${step}
        FROM awcms_hr_commission_accruals a
        WHERE a.tenant_id = ${tenantId} AND a.employment_id = ${employmentId}
        ON CONFLICT DO NOTHING`;
    }
  });

  return id;
}

async function seedIntent(
  employmentId: string,
  status: "pending" | "refused",
  ageMinutes = 1
): Promise<void> {
  await admin().begin(async (tx) => {
    await tx`SET LOCAL session_replication_role = replica`;
    await tx`
      INSERT INTO awcms_hr_commission_intents
        (tenant_id, kind, source_type, source_ref, employment_id, rule_key,
         base_amount, currency_code, occurred_at, occurred_on, request_digest,
         status, outcome_code, created_at, updated_at)
      VALUES (${tenantId}, 'accrue', 'sale_line', ${`I-${(counter += 1)}`},
              ${employmentId}, 'upsell', 100, 'XTS', '2026-07-01T01:00:00Z',
              '2026-07-01', ${"b".repeat(64)}, ${status},
              ${status === "refused" ? "period_closed" : null},
              now() - ${ageMinutes}::int * interval '1 minute',
              now() - ${ageMinutes}::int * interval '1 minute')`;
  });
}

function call<T = Record<string, unknown>>(
  handler: Handler,
  caller: Caller,
  path: string,
  options: {
    method?: string;
    id?: string;
    body?: unknown;
    key?: string;
  } = {}
) {
  const method = options.method ?? "GET";

  return invoke<Envelope<T>>(handler, {
    method,
    path: path.startsWith("/") ? path : `${BASE}/${path}`,
    params: options.id ? { id: options.id } : undefined,
    headers: {
      "content-type": "application/json",
      "x-awcms-tenant-id": tenantId,
      authorization: `Bearer ${caller.token}`,
      ...(method === "GET"
        ? {}
        : { "idempotency-key": options.key ?? nextKey() })
    },
    body: options.body,
    locals: { correlationId: "corr-office" }
  });
}

async function listed(caller: Caller, query = ""): Promise<string[]> {
  const page = await call<Page>(listAccruals, caller, `accruals${query}`);

  expect(page.status).toBe(200);

  return page.body.data!.accruals.map((row) => row.employmentId).sort();
}

const read = (caller: Caller, id: string) =>
  call(getAccrual, caller, `accruals/${id}`, { id });

const TRANSITIONS = [
  ["approve", approveAccrual, "pending", {}],
  ["release", releaseAccrual, "approved", {}],
  ["pay", payAccrual, "payable", { paymentReference: "BATCH-1" }],
  ["void", voidAccrual, "pending", { reasonCode: "sale_void" }]
] as const;

const accrueBody = (employmentId: string) => ({
  employmentId,
  ruleKey: "upsell",
  source: { type: "sale_line", ref: "ORD-1", line: "1" },
  baseAmount: "1000.10",
  currencyCode: "XTS",
  occurredAt: "2026-03-10T10:00:00Z",
  occurredOn: "2026-03-10"
});

const RULE = {
  ruleKey: "upsell",
  name: "Upsell",
  sourceType: "sale_line",
  calculation: "percent",
  rate: "2.5",
  currencyCode: "XTS",
  roundingMode: "half_up",
  roundingScale: 2,
  effectiveFrom: "2026-01-01"
};

/** A draft by `author`, published by the owner's stand-in `publisher`. */
async function publishedRule(author: Caller, publisher: Caller) {
  const draft = await call<{ id: string; contentDigest: string }>(
    createRule,
    author,
    "rules",
    { method: "POST", body: RULE }
  );
  expect(draft.status).toBe(201);
  const { id, contentDigest } = draft.body.data!;
  const published = await call(publishRule, publisher, `rules/${id}/publish`, {
    method: "POST",
    id,
    body: { expectedContentDigest: contentDigest, backdatedReason: "fixture" }
  });
  expect(published.status).toBe(200);

  return id;
}

type Denial = { activity_code: string; action: string; matched_policy: string };

async function denials(caller: Caller): Promise<Denial[]> {
  return (await admin()`
    SELECT DISTINCT activity_code, action, matched_policy
    FROM awcms_abac_decision_logs
    WHERE tenant_id = ${tenantId} AND tenant_user_id = ${caller.tenantUserId}
      AND decision = 'deny' ORDER BY 1, 2`) as Denial[];
}

const suite = integrationEnabled ? describe : describe.skip;

suite("commission follows the office of the caller", () => {
  beforeAll(async () => {
    handlerReady = await ensureHandlerDatabaseReady();
  });

  afterAll(async () => {
    await teardownHandlerDatabase();
  });

  beforeEach(async () => {
    if (!handlerReady) return;
    await resetHandlerDatabase();
    await bootstrap();
  });

  test("every handler of the module has a decided treatment, and names its safeguard", async () => {
    const found: string[] = [];

    for await (const file of new Bun.Glob("**/*.ts").scan(ROUTES)) {
      const source = await Bun.file(join(ROUTES, file)).text();
      const parts = source.split(/^export const (?=[A-Z]+ = )/m).slice(1);

      for (const part of parts) {
        const key = `${/^[A-Z]+/.exec(part)![0]} ${file}`;
        const kind = TREATMENT[key];

        found.push(key);

        if (kind === "filtered" || kind === "refused") {
          expect([key, SAFEGUARD[kind].test(part)]).toEqual([key, true]);
        }
      }
    }

    expect(found.sort()).toEqual(Object.keys(TREATMENT).sort());
  });

  test("the list shows the offices of the caller and the ones below, by the office of TODAY", async () => {
    if (!handlerReady) return;
    const accrualOf = new Map<string, string>();
    const at = async (
      terms: readonly Term[],
      options?: { terminated: boolean }
    ) => {
      const { id } = await seedEmployment(terms, options);

      accrualOf.set(id, await seedAccrual(id));

      return id;
    };
    const inA = await at([[office.a, -300, null]]);
    const inB = await at([[office.b, -300, null]]);
    const inC = await at([[office.c, -300, null]]);
    const inRegion = await at([[office.region, -300, null]]);
    const movedToA = await at([
      [office.c, -300, -10],
      [office.a, -10, null]
    ]);
    const movedToAToday = await at([
      [office.c, -300, 0],
      [office.a, 0, null]
    ]);
    // The open row is the one that starts next week: the person is still in A.
    const leavesANextWeek = await at([
      [office.a, -300, 7],
      [office.c, 7, null]
    ]);
    const startsNextWeek = await at([[office.a, 7, null]]);
    const leftFromA = await at(
      [
        [office.c, -300, -5],
        [office.a, -5, null]
      ],
      { terminated: true }
    );
    const nowhere = await at([
      [office.a, -300, -10],
      [null, -10, null]
    ]);
    const noTerms = await at([]);
    const all = [
      inA,
      inB,
      inC,
      inRegion,
      movedToA,
      movedToAToday,
      leavesANextWeek,
      startsNextWeek,
      leftFromA,
      nowhere,
      noTerms
    ].sort();
    const ofA = [
      inA,
      movedToA,
      movedToAToday,
      leavesANextWeek,
      leftFromA
    ].sort();

    const two = await seedCaller("two", { assigned: office.b });
    await assign(two.tenantUserId, office.c);

    for (const [caller, expected] of [
      [await seedCaller("full"), all],
      [await seedCaller("assigned", { assigned: office.a }), ofA],
      [await seedCaller("granted", { grantedFor: office.a }), ofA],
      [
        await seedCaller("above", { assigned: office.region }),
        [...ofA, inB, inRegion].sort()
      ],
      [
        await seedCaller("above", { grantedFor: office.region }),
        [...ofA, inB, inRegion].sort()
      ],
      [two, [inB, inC].sort()]
    ] as const) {
      expect(await listed(caller)).toEqual([...expected]);

      // One by one the chokepoint gives the same answer as the list.
      for (const [employmentId, id] of accrualOf) {
        expect([employmentId, (await read(caller, id)).status]).toEqual([
          employmentId,
          expected.includes(employmentId) ? 200 : 404
        ]);
      }
    }
  });

  test("an assignment that starts later limits already, one that ended no longer does, a closed office covers nothing", async () => {
    if (!handlerReady) return;
    const { id: inA } = await seedEmployment([[office.a, -300, null]]);
    const { id: inClosed } = await seedEmployment([
      [office.closed, -300, null]
    ]);
    await seedAccrual(inA);
    const closedAccrual = await seedAccrual(inClosed);
    const future = await seedCaller("future");
    const ended = await seedCaller("ended");
    const closed = await seedCaller("closed", { assigned: office.closed });

    await assign(future.tenantUserId, office.a, "future");
    await assign(ended.tenantUserId, office.a, "ended");
    expect(await listed(future)).toEqual([]);
    expect(await listed(ended)).toEqual([inA, inClosed].sort());
    expect(await listed(closed)).toEqual([inClosed]);
    expect((await read(closed, closedAccrual)).status).toBe(200);

    await admin()`
      UPDATE awcms_offices SET status = 'inactive' WHERE id = ${office.closed}`;
    expect(await listed(closed)).toEqual([]);
    expect((await read(closed, closedAccrual)).status).toBe(404);
    // A list that is empty because nothing is covered is a refusal in the log.
    expect(await denials(future)).toEqual([
      {
        activity_code: "accruals",
        action: "read",
        matched_policy: "business_scope_unresolved"
      }
    ]);
  });

  test("a grant for an office covers only the permissions of that grant", async () => {
    if (!handlerReady) return;
    const { id: inA } = await seedEmployment([[office.a, -300, null]]);
    const { id: inB } = await seedEmployment([[office.b, -300, null]]);
    await seedAccrual(inA);
    await seedAccrual(inB);
    const caller = await seedCaller("mixed", { grantedFor: office.a });
    // Another role, for office B, that does not carry this permission.
    const roleId = await firstId(admin()`
      INSERT INTO awcms_roles (tenant_id, role_code, role_name)
      VALUES (${tenantId}, 'other', 'Other') RETURNING id`);
    await admin()`
      INSERT INTO awcms_role_permissions (tenant_id, role_id, permission_id)
      SELECT ${tenantId}, ${roleId}, id FROM awcms_permissions
      WHERE module_key = 'hr_commission' AND activity_code = 'rules'`;
    await admin()`
      INSERT INTO awcms_access_policies
        (tenant_id, subject_type, tenant_user_id, role_id, scope_type, scope_id)
      VALUES (${tenantId}, 'tenant_user', ${caller.tenantUserId}, ${roleId},
              'office', ${office.b})`;

    expect(await listed(caller)).toEqual([inA]);
  });

  test("the filters and the pages of the list tell nothing about another office", async () => {
    if (!handlerReady) return;
    const { id: inA } = await seedEmployment([[office.a, -300, null]]);
    const { id: inC } = await seedEmployment([[office.c, -300, null]]);
    const caller = await seedCaller("pages", { assigned: office.a });

    // 60 + 60 of the own office around 150 of another: two full reads apart.
    await seedAccrual(inA, { count: 60 });
    await seedAccrual(inC, { count: 150 });
    await seedAccrual(inA, { count: 60 });

    const first = await call<Page>(listAccruals, caller, "accruals");
    const { accruals, nextCursor } = first.body.data!;
    expect(accruals).toHaveLength(100);
    expect(nextCursor).not.toBeNull();
    const second = await call<Page>(
      listAccruals,
      caller,
      `accruals?cursor=${encodeURIComponent(nextCursor!)}`
    );
    expect(second.body.data!.accruals).toHaveLength(20);
    expect(second.body.data!.nextCursor).toBeNull();
    const seen = [...accruals, ...second.body.data!.accruals];
    expect(new Set(seen.map((row) => row.id)).size).toBe(120);
    expect(new Set(seen.map((row) => row.employmentId))).toEqual(
      new Set([inA])
    );

    // Named directly, another office is an empty page, like an unknown person.
    for (const id of [inC, ABSENT]) {
      const page = await call<Page>(
        listAccruals,
        caller,
        `accruals?employmentId=${id}`
      );
      expect([page.status, page.body.data]).toEqual([
        200,
        { accruals: [], nextCursor: null }
      ]);
    }

    // The read audit names what was shown and nothing else.
    const audited = (await admin()`
      SELECT attributes::text AS attributes FROM awcms_audit_events
      WHERE tenant_id = ${tenantId}
        AND action = 'sensitive_read.commission_accrual'`) as {
      attributes: string;
    }[];
    const foreign = (await admin()`
      SELECT id FROM awcms_hr_commission_accruals
      WHERE employment_id = ${inC}`) as { id: string }[];
    expect(audited.length).toBeGreaterThan(0);
    for (const { id } of foreign) {
      expect(audited.some((row) => row.attributes.includes(id))).toBe(false);
    }
  });

  test("more offices than any fixed number are all listed", async () => {
    if (!handlerReady) return;
    const caller = await seedCaller("many");
    const expected: string[] = [];

    for (let n = 0; n < 40; n += 1) {
      const id = await seedOffice(`many-${n}`, null);
      const employment = await seedEmployment([[id, -300, null]]);

      await assign(caller.tenantUserId, id);
      await seedAccrual(employment.id);
      expected.push(employment.id);
    }

    expect(await listed(caller)).toEqual(expected.sort());
  });

  test("waiting steps of a restriction are listed and decided for the own office only", async () => {
    if (!handlerReady) return;
    const own = await seedEmployment([[office.a, -300, null]]);
    const other = await seedEmployment([[office.c, -300, null]]);
    const holdOf = (employmentId: string) =>
      firstId(admin()`
        INSERT INTO awcms_hr_commission_restriction_holds
          (tenant_id, restriction_id, step, employment_id, source_type,
           source_ref)
        VALUES (${tenantId}, gen_random_uuid(), 'post', ${employmentId},
                'sale_line', 'H-1')
        RETURNING id`);
    const ownHold = await holdOf(own.id);
    const otherHold = await holdOf(other.id);
    const caller = await seedCaller("limited", { assigned: office.a });
    const page = await call<{ holds: { id: string }[] }>(
      listHolds,
      caller,
      "restriction-holds"
    );

    expect(page.body.data!.holds.map((hold) => hold.id)).toEqual([ownHold]);

    const decide = (id: string) =>
      call(decideHold, caller, `restriction-holds/${id}/decide`, {
        method: "POST",
        id,
        body: {
          decision: "proceed",
          legalGround: "law_forbids",
          reason: "Checked against the duty to pay."
        }
      });
    const hidden = await decide(otherHold);

    expect([hidden.status, hidden.body.error?.code]).toEqual([
      404,
      "RESOURCE_NOT_FOUND"
    ]);
    // Past the office rule: here no restriction is in force any more.
    expect((await decide(ownHold)).body.error?.code).toBe(
      "RESTRICTION_HOLD_CLOSED"
    );
  });

  test("one accrual of another office, of no office, and one that does not exist are the same 404", async () => {
    if (!handlerReady) return;
    const own = await seedAccrual(
      (await seedEmployment([[office.a, -300, null]])).id
    );
    const other = await seedAccrual(
      (await seedEmployment([[office.c, -300, null]])).id
    );
    const above = await seedAccrual(
      (await seedEmployment([[office.region, -300, null]])).id
    );
    const none = await seedAccrual(
      (await seedEmployment([[null, -300, null]])).id
    );
    const full = await seedCaller("full");

    for (const id of [own, other, above, none]) {
      expect((await read(full, id)).status).toBe(200);
    }

    for (const limit of [{ assigned: office.a }, { grantedFor: office.a }]) {
      const caller = await seedCaller("limited", limit);
      expect((await read(caller, own)).status).toBe(200);
      const missing = await read(caller, ABSENT);
      expect([missing.status, missing.body.error?.code]).toEqual([
        404,
        "RESOURCE_NOT_FOUND"
      ]);

      for (const id of [other, above, none]) {
        const answer = await read(caller, id);
        expect([answer.status, answer.body]).toEqual([404, missing.body]);
      }

      expect(await denials(caller)).toEqual([
        {
          activity_code: "accruals",
          action: "read",
          matched_policy: "business_scope_unresolved"
        }
      ]);
    }
  });

  for (const [name, handler, status, body] of TRANSITIONS) {
    test(`${name}: the own office only, and a repeated key is refused once the office is gone`, async () => {
      if (!handlerReady) return;
      const employee = await seedEmployment([[office.a, -300, null]]);
      const own = await seedAccrual(employee.id, { status });
      const other = await seedAccrual(
        (await seedEmployment([[office.c, -300, null]])).id,
        { status }
      );
      const none = await seedAccrual(
        (await seedEmployment([[null, -300, null]])).id,
        { status }
      );
      const caller = await seedCaller(name, { assigned: office.a });
      const act = (id: string, key?: string) =>
        call(handler, caller, `accruals/${id}/${name}`, {
          method: "POST",
          id,
          body,
          key
        });
      const missing = await act(ABSENT);
      expect(missing.status).toBe(404);

      for (const id of [other, none]) {
        const answer = await act(id);
        expect([answer.status, answer.body]).toEqual([404, missing.body]);
      }

      const untouched = (await admin()`
        SELECT DISTINCT status FROM awcms_hr_commission_accruals
        WHERE id IN (${other}, ${none})`) as unknown[];
      expect(untouched).toEqual([{ status }]);

      const key = nextKey();
      expect((await act(own, key)).status).toBe(200);
      expect((await act(own, key)).status).toBe(200);

      // The employee moves away: the stored success is no longer handed out.
      await admin().begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`
          UPDATE awcms_hr_employment_terms SET office_id = ${office.c}
          WHERE employment_id = ${employee.id}`;
      });
      const replay = await act(own, key);
      expect([replay.status, replay.body]).toEqual([404, missing.body]);
    });
  }

  test("a new accrual: an employee of another office is an employee who does not exist, also on a repeated key", async () => {
    if (!handlerReady) return;
    const author = await seedCaller("author");
    await publishedRule(author, await seedCaller("publisher"));
    const mine = await seedEmployment([[office.a, -300, null]]);
    const { id: other } = await seedEmployment([[office.c, -300, null]]);
    const { id: none } = await seedEmployment([[null, -300, null]]);
    const caller = await seedCaller("accrue", { assigned: office.a });
    const accrue = (who: Caller, employmentId: string, key?: string) =>
      call(postAccrual, who, "accruals", {
        method: "POST",
        body: accrueBody(employmentId),
        key
      });
    // The source exists already for the other office: not a word about it.
    expect((await accrue(author, other)).status).toBe(201);
    const missing = await accrue(caller, ABSENT);
    expect([missing.status, missing.body.error?.code]).toEqual([
      404,
      "EMPLOYMENT_NOT_FOUND"
    ]);

    for (const id of [other, none]) {
      const answer = await accrue(caller, id);
      expect([answer.status, answer.body]).toEqual([404, missing.body]);
    }

    const key = nextKey();
    expect((await accrue(caller, mine.id, key)).status).toBe(201);
    expect((await accrue(caller, mine.id, key)).status).toBe(201);
    await admin()`
      UPDATE awcms_business_scope_assignments SET scope_id = ${office.b}
      WHERE tenant_user_id = ${caller.tenantUserId}`;
    const replay = await accrue(caller, mine.id, key);
    expect([replay.status, replay.body]).toEqual([404, missing.body]);
  });

  test("a transfer and an approval at the same time: the approval waits and answers by the new office", async () => {
    if (!handlerReady) return;
    const employee = await seedEmployment([[office.a, -300, null]]);
    const accrual = await seedAccrual(employee.id);
    const caller = await seedCaller("race", { assigned: office.a });
    let pending: ReturnType<typeof call> | undefined;

    await withTenantOrThrow(
      getHandlerDatabaseClient(),
      tenantId,
      async (tx) => {
        const [{ today }] = (await tx`
        SELECT current_date::text AS today`) as [{ today: string }];
        const moved = await changeTerms(
          tx,
          tenantId,
          employee.id,
          { actorTenantUserId: ownerId, correlationId: "corr-office" },
          {
            effectiveFrom: today,
            terms: {
              officeId: office.c,
              managerEmploymentId: null,
              jobTitle: null,
              employmentType: "permanent",
              status: "active"
            }
          }
        );
        expect(moved.outcome).toBe("ok");
        pending = call(approveAccrual, caller, `accruals/${accrual}/approve`, {
          method: "POST",
          id: accrual,
          body: {}
        });

        // Until the approval really waits for this transaction.
        for (let n = 0; ; n += 1) {
          const waiting = (await admin()`
          SELECT 1 FROM pg_stat_activity
          WHERE wait_event_type = 'Lock' AND datname = current_database()`) as unknown[];
          if (waiting.length > 0) break;
          if (n > 200) throw new Error("the approval did not wait");
          await Bun.sleep(25);
        }
      }
    );

    expect((await pending!).status).toBe(404);
    const rows = (await admin()`
      SELECT status FROM awcms_hr_commission_accruals WHERE id = ${accrual}`) as unknown[];
    expect(rows).toEqual([{ status: "pending" }]);
  });

  test("the intake queue: rows, counts and the oldest age are of the own office", async () => {
    if (!handlerReady) return;
    const { id: inA } = await seedEmployment([[office.a, -300, null]]);
    const { id: inC } = await seedEmployment([[office.c, -300, null]]);
    await seedIntent(inA, "refused");
    await seedIntent(inA, "pending", 2);
    for (let n = 0; n < 3; n += 1) await seedIntent(inC, "refused");
    await seedIntent(inC, "pending", 600);

    type Queue = {
      exceptions: unknown[];
      summary: {
        counts: Record<string, number>;
        oldestLiveAgeSeconds: number | null;
      };
    };
    const queue = async (caller: Caller) =>
      (await call<Queue>(listExceptions, caller, "intake/exceptions")).body
        .data!;
    const full = await queue(await seedCaller("full"));
    expect(full.exceptions).toHaveLength(4);
    expect(full.summary.counts).toMatchObject({ refused: 4, pending: 2 });
    expect(full.summary.oldestLiveAgeSeconds!).toBeGreaterThan(30_000);

    for (const limit of [{ assigned: office.a }, { grantedFor: office.a }]) {
      const own = await queue(await seedCaller("limited", limit));
      expect(own.exceptions).toHaveLength(1);
      expect(own.summary.counts).toEqual({
        pending: 1,
        posting: 0,
        posted: 0,
        refused: 1,
        failed: 0
      });
      expect(own.summary.oldestLiveAgeSeconds!).toBeLessThan(600);
    }

    const nothing = await queue(await seedCaller("b", { assigned: office.b }));
    expect(nothing.exceptions).toEqual([]);
    expect(nothing.summary).toMatchObject({
      counts: { pending: 0, posting: 0, posted: 0, refused: 0, failed: 0 },
      oldestLiveAgeSeconds: null
    });
  });

  test("what belongs to no office is read by a limited caller and not changed, also on a repeated key", async () => {
    if (!handlerReady) return;
    const author = await seedCaller("author");
    const ruleId = await publishedRule(author, await seedCaller("publisher"));
    const digest = { expectedContentDigest: "0".repeat(64) };
    const { ruleKey: _key, ...terms } = RULE;
    const writes: [Handler, string, Parameters<typeof call>[3]][] = [
      [createRule, "rules", { method: "POST", body: RULE }],
      [
        putRule,
        `rules/${ruleId}`,
        { method: "PUT", id: ruleId, body: { ...terms, ...digest } }
      ],
      [
        publishRule,
        `rules/${ruleId}/publish`,
        { method: "POST", id: ruleId, body: digest }
      ],
      [
        retireRule,
        `rules/${ruleId}/retire`,
        { method: "POST", id: ruleId, body: {} }
      ],
      [
        putSetting,
        "intake/settings",
        { method: "PUT", body: { commissionIntakeEnabled: false } }
      ]
    ];

    for (const limit of [{ assigned: office.a }, { grantedFor: office.a }]) {
      const caller = await seedCaller("limited", limit);

      for (const [handler, path, options] of [
        [listRules, "rules", {}],
        [getRule, `rules/${ruleId}`, { id: ruleId }],
        [getSetting, "intake/settings", {}]
      ] as const) {
        expect((await call(handler, caller, path, options)).status).toBe(200);
      }

      for (const [handler, path, options] of writes) {
        const answer = await call(handler, caller, path, options);
        expect([path, answer.status, answer.body.error?.code]).toEqual([
          path,
          403,
          "SCOPE_CONFINED"
        ]);
      }

      expect(
        (await denials(caller)).map(
          (row) => `${row.activity_code}.${row.action}`
        )
      ).toEqual([
        "intake.configure",
        "rules.create",
        "rules.publish",
        "rules.retire",
        "rules.update"
      ]);
    }

    // The same request as a member without a limit is stored; the limit that
    // comes later also closes the stored answer.
    const member = await seedCaller("member");
    const key = nextKey();
    const create = () =>
      call(createRule, member, "rules", { method: "POST", body: RULE, key });
    expect((await create()).status).toBe(201);
    expect((await create()).status).toBe(201);
    await assign(member.tenantUserId, office.a);
    expect((await create()).body.error?.code).toBe("SCOPE_CONFINED");
    const rules = (await admin()`
      SELECT count(*)::int AS n FROM awcms_hr_commission_rules
      WHERE tenant_id = ${tenantId}`) as { n: number }[];
    expect(rules[0]!.n).toBe(2);
  });

  test("the subject export hands the commission out only when every employment of the person is covered", async () => {
    if (!handlerReady) return;
    const subject = await seedLogin("subject");
    const { id: first } = await seedEmployment([[office.a, -300, null]], {
      profileId: subject.profileId,
      terminated: true
    });
    await seedAccrual(first);
    const full = await seedCaller("full");
    const limited = [
      await seedCaller("assigned", { assigned: office.a }),
      await seedCaller("granted", { grantedFor: office.a })
    ];
    type Export = {
      tables: { tableName: string; rows: unknown[] }[];
      withheld: { key: string; reason: string }[];
    };
    const run = async (caller: Caller, key: string) => {
      const answer = await call<Export>(
        exportSubject,
        caller,
        "/api/v1/data-lifecycle/subject-requests/export",
        {
          method: "POST",
          key,
          body: { tenantUserId: subject.tenantUserId, reason: "access request" }
        }
      );
      expect(answer.status).toBe(200);

      return {
        rows: answer.body.data!.tables.find(
          (table) => table.tableName === "awcms_hr_commission_accruals"
        )?.rows.length,
        reason: answer.body.data!.withheld.find(
          (entry) => entry.key === "hr_commission.accruals"
        )?.reason
      };
    };
    const keys = limited.map(() => nextKey());

    for (const [index, caller] of limited.entries()) {
      for (const _repeated of [false, true]) {
        expect(await run(caller, keys[index]!)).toEqual({
          rows: 1,
          reason: undefined
        });
      }
    }

    // A second employment elsewhere, without any commission yet: now all of it
    // is withheld, from a repeated request as well. Nothing is cut in half.
    await seedEmployment([[office.c, -3, null]], {
      profileId: subject.profileId
    });
    for (const [index, caller] of limited.entries()) {
      for (const key of [keys[index]!, nextKey()]) {
        expect(await run(caller, key)).toEqual({
          rows: undefined,
          reason: CONFINED_REASON
        });
      }
    }
    expect(await run(full, nextKey())).toEqual({ rows: 1, reason: undefined });
  });

  test("the export of a person without an employment is withheld from a limited caller", async () => {
    if (!handlerReady) return;
    const subject = await seedLogin("subject");
    const caller = await seedCaller("limited", { assigned: office.a });
    const answer = await call<{ withheld: { key: string; reason: string }[] }>(
      exportSubject,
      caller,
      "/api/v1/data-lifecycle/subject-requests/export",
      {
        method: "POST",
        body: { tenantUserId: subject.tenantUserId, reason: "access request" }
      }
    );

    expect(answer.body.data!.withheld).toContainEqual({
      key: "hr_commission.accruals",
      reason: CONFINED_REASON
    });
  });
});
