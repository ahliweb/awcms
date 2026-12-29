/**
 * Requests to restrict the processing of one person's data (Issue #2403,
 * ADR-0203), through the routes as `awcms_app` against PostgreSQL (world 1 of
 * `harness.ts`): the steps, who may take them, the locks, and what the database
 * refuses whoever asks.
 *
 * What a restriction stops is tested with the module that asks:
 * `hr-geolocation-evidence` and `hr-geolocation-retention`.
 *
 * Gated on `DATABASE_URL`.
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

import {
  appRoleUrlForDatabase,
  createCookieJar,
  EPHEMERAL_DATABASE_NAME,
  getAdminSql,
  getRuntimeSql,
  integrationEnabled,
  invoke,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase
} from "./harness";
import { seedLiveSupportGrant } from "./support-grant-fixture";
import { checkProcessingRestrictionSteps } from "../../scripts/security-readiness";
import {
  generateSessionToken,
  hashSessionToken
} from "../../src/lib/auth/session-token";
import { closeDatabaseClients } from "../../src/lib/database/client";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { lockTenantRetentionShared } from "../../src/lib/database/tenant-retention-lock";
import { listModules } from "../../src/modules";
import {
  namesOfProfiles,
  personsOfTenantUsers,
  restrictedProfileIds
} from "../../src/modules/data-lifecycle/application/processing-restriction-marks";
import { processingRestrictionPortAdapter } from "../../src/modules/data-lifecycle/application/processing-restriction-port-adapter";
import {
  decideRestriction,
  recordRestriction,
  type RestrictionDetail,
  type RestrictionView
} from "../../src/modules/data-lifecycle/application/processing-restriction-service";
import {
  loadColumnTypes,
  readSubjectExport
} from "../../src/modules/data-lifecycle/application/subject-data-executor";
import { resolveSubject } from "../../src/modules/data-lifecycle/application/subject-request-service";
import { PROCESSING_COVERAGE } from "../../src/modules/data-lifecycle/domain/processing-coverage";
import { buildSubjectPlan } from "../../src/modules/data-lifecycle/domain/subject-data-plan";
import { collectSubjectDataDescriptors } from "../../src/modules/data-lifecycle/domain/subject-data-registry";
import { grantRolePolicy } from "../../src/modules/identity-access/application/access-policy-writer";
import { POST as decideRoute } from "../../src/pages/api/v1/data-lifecycle/processing-restrictions/[id]/decide";
import { POST as informedRoute } from "../../src/pages/api/v1/data-lifecycle/processing-restrictions/[id]/informed";
import { POST as liftRoute } from "../../src/pages/api/v1/data-lifecycle/processing-restrictions/[id]/lift";
import {
  GET as listRoute,
  POST as recordRoute
} from "../../src/pages/api/v1/data-lifecycle/processing-restrictions/index";

const TENANT = "a2403000-0000-4000-8000-00000000000a";
const OTHER_TENANT = "a2403000-0000-4000-8000-00000000000b";
const BASE = "/api/v1/data-lifecycle/processing-restrictions";
const NOTE = "Asked by letter, identity checked.";
const REASON = "The request is complete.";
const HOUR = 3_600_000;

type Action = "read" | "create" | "approve" | "release";
type User = { id: string; profileId: string; token: string };
type Answer = {
  data?: {
    restriction: RestrictionView;
    restrictions: RestrictionDetail[];
    coverage: unknown;
  };
  error?: { code: string; details?: { field: string }[] };
};

let officer: User;
let person: User;

async function seedUser(
  label: string,
  actions: readonly Action[],
  tenantId = TENANT
): Promise<User> {
  const admin = getAdminSql();
  const [profile] = (await admin`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${tenantId}, 'person', ${`Name of ${label}`}) RETURNING id
  `) as { id: string }[];
  const [identity] = (await admin`
    INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${tenantId}, ${profile!.id}, ${`${label}@example.test`}, 'hash')
    RETURNING id
  `) as { id: string }[];
  const [user] = (await admin`
    INSERT INTO awcms_tenant_users (tenant_id, identity_id)
    VALUES (${tenantId}, ${identity!.id}) RETURNING id
  `) as { id: string }[];
  const token = generateSessionToken();

  await admin`
    INSERT INTO awcms_sessions (tenant_id, identity_id, token_hash, expires_at)
    VALUES (${tenantId}, ${identity!.id}, ${hashSessionToken(token)}, now() + interval '1 hour')
  `;
  await grant(tenantId, user!.id, label, actions);

  return { id: user!.id, profileId: profile!.id, token };
}

async function grant(
  tenantId: string,
  tenantUserId: string,
  label: string,
  actions: readonly Action[]
): Promise<void> {
  if (actions.length === 0) return;

  const admin = getAdminSql();
  const [role] = (await admin`
    INSERT INTO awcms_roles (tenant_id, role_code, role_name)
    VALUES (${tenantId}, ${`role-${label}`}, ${`Role ${label}`}) RETURNING id
  `) as { id: string }[];
  await admin`
    INSERT INTO awcms_role_permissions (tenant_id, role_id, permission_id)
    SELECT ${tenantId}, ${role!.id}, id FROM awcms_permissions
    WHERE module_key = 'data_lifecycle' AND activity_code = 'processing_restriction'
      AND action = ANY(${admin.array([...actions], "text")})
  `;
  await withTenantOrThrow(getRuntimeSql(), tenantId, (tx) =>
    grantRolePolicy(tx, tenantId, {
      tenantUserId,
      roleId: role!.id,
      grantedByTenantUserId: null,
      reason: "restriction fixture"
    })
  );
}

let keys = 0;

function call(
  route: Parameters<typeof invoke>[0],
  user: User,
  path: string,
  body?: unknown,
  options: { id?: string; key?: string; tenantId?: string } = {}
) {
  keys += 1;

  return invoke<Answer>(route, {
    method: body === undefined ? "GET" : "POST",
    path,
    params: options.id ? { id: options.id } : {},
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${user.token}`,
      "x-awcms-tenant-id": options.tenantId ?? TENANT,
      ...(body !== undefined && {
        "idempotency-key": options.key ?? `restriction-${keys}`
      })
    },
    cookies: createCookieJar(),
    body
  });
}

const record = (user: User, profileId: string, key?: string) =>
  call(
    recordRoute,
    user,
    BASE,
    {
      profileId,
      receivedAt: new Date(Date.now() - HOUR).toISOString(),
      note: NOTE
    },
    { key }
  );
const decide = (user: User, id: string, body: object, key?: string) =>
  call(decideRoute, user, `${BASE}/${id}/decide`, body, { id, key });
const lift = (user: User, id: string) =>
  call(
    liftRoute,
    user,
    `${BASE}/${id}/lift`,
    { cause: "person_ended", reason: "Ended by letter." },
    { id }
  );
const informed = (user: User, id: string, at = new Date()) =>
  call(
    informedRoute,
    user,
    `${BASE}/${id}/informed`,
    { informedAt: at.toISOString() },
    { id }
  );
const list = (user: User, query = "") => call(listRoute, user, BASE + query);

const APPLY = { decision: "apply", reason: REASON };
const REFUSE = { decision: "refuse", reason: REASON, ground: "law_forbids" };
const CLOSE = { decision: "close", reason: REASON, cause: "withdrawn" };

async function requested(user: User, profileId: string): Promise<string> {
  const response = await record(user, profileId);

  expect(response.status).toBe(201);
  return response.body.data!.restriction.id;
}

async function applied(user: User, profileId: string): Promise<string> {
  const id = await requested(user, profileId);

  expect((await decide(user, id, APPLY)).status).toBe(200);
  return id;
}

const asTenant = <T>(
  fn: (tx: Bun.TransactionSQL) => Promise<T>,
  tenantId = TENANT
) =>
  withTenantOrThrow(getRuntimeSql(), tenantId, (tx) =>
    fn(tx as Bun.TransactionSQL)
  );

const restricted = (tx: Bun.SQL, profileId: string, tenantId = TENANT) =>
  processingRestrictionPortAdapter.restrictedProfiles(
    tx,
    tenantId,
    [profileId],
    "location_verdict"
  );

async function audits(id: string) {
  return (await getAdminSql()`
    SELECT action, severity, attributes, message FROM awcms_audit_events
    WHERE resource_id = ${id} ORDER BY created_at
  `) as {
    action: string;
    severity: string;
    attributes: Record<string, unknown>;
    message: string;
  }[];
}

/** Until a session of this database waits for an advisory lock. */
async function lockWaiter(): Promise<void> {
  for (let attempt = 0; attempt < 250; attempt += 1) {
    const [row] = (await getAdminSql()`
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

const previous = {
  DATABASE_URL: process.env.DATABASE_URL,
  SETUP_DATABASE_URL: process.env.SETUP_DATABASE_URL
};

describe.skipIf(!integrationEnabled)("restriction of processing", () => {
  beforeAll(async () => {
    await setupIntegrationDatabase();
    // The routes run as the runtime role too, not as the handler superuser.
    await closeDatabaseClients();
    process.env.DATABASE_URL = appRoleUrlForDatabase(EPHEMERAL_DATABASE_NAME);
    process.env.SETUP_DATABASE_URL = process.env.DATABASE_URL;
  }, 120_000);

  afterAll(async () => {
    await closeDatabaseClients();
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await teardownIntegrationDatabase();
  });

  afterEach(() => {
    for (const open of gates.splice(0)) open();
  });

  beforeEach(async () => {
    await resetDatabase();
    await getAdminSql()`
      INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
      VALUES (${TENANT}, 'restrict-a', 'Restrict A'),
             (${OTHER_TENANT}, 'restrict-b', 'Restrict B')
    `;
    officer = await seedUser("officer", [
      "read",
      "create",
      "approve",
      "release"
    ]);
    person = await seedUser("person", []);
  });

  test("a request restricts nothing until it is applied, and nothing after it is lifted", async () => {
    const id = await requested(officer, person.profileId);
    expect(
      (await asTenant((tx) => restricted(tx, person.profileId))).size
    ).toBe(0);

    const answer = await decide(officer, id, {
      ...APPLY,
      continues: [{ processing: "payroll_run", ground: "law_forbids" }]
    });
    expect(answer.status).toBe(200);
    expect(answer.body.data!.restriction).toMatchObject({
      id,
      profileId: person.profileId,
      status: "applied",
      continues: [{ processing: "payroll_run", ground: "law_forbids" }],
      decidedBy: officer.id,
      overdue: false,
      late: false
    });
    // Whoever applies it reads what still has to be stopped by hand.
    expect(answer.body.data!.coverage).toEqual(
      JSON.parse(JSON.stringify(PROCESSING_COVERAGE))
    );
    expect([
      ...(await asTenant((tx) => restricted(tx, person.profileId)))
    ]).toEqual([[person.profileId, id]]);

    expect((await informed(officer, id)).status).toBe(200);
    expect((await lift(officer, id)).status).toBe(200);
    expect(
      (await asTenant((tx) => restricted(tx, person.profileId))).size
    ).toBe(0);

    // A new request is a new row; the old one stays.
    await requested(officer, person.profileId);
    const rows = (await list(officer, `?profileId=${person.profileId}`)).body
      .data!.restrictions;
    expect(rows.map((row) => row.status)).toEqual(["requested", "lifted"]);
    expect(rows[1]).toMatchObject({
      note: NOTE,
      decisionReason: REASON,
      liftReason: "Ended by letter."
    });
  });

  test("processing that goes on is not restricted, for that kind only", async () => {
    const id = await requested(officer, person.profileId);
    await decide(officer, id, {
      ...APPLY,
      continues: [{ processing: "location_verdict", ground: "not_requested" }]
    });

    expect(
      (await asTenant((tx) => restricted(tx, person.profileId))).size
    ).toBe(0);
  });

  test("the audit trail names every step and no free text", async () => {
    const id = await applied(officer, person.profileId);
    await informed(officer, id);
    await lift(officer, id);
    const other = await requested(officer, person.profileId);
    await decide(officer, other, REFUSE);

    const rows = [...(await audits(id)), ...(await audits(other))];
    expect(rows.map((row) => [row.action, row.severity])).toEqual([
      ["processing_restriction.requested", "warning"],
      ["processing_restriction.applied", "warning"],
      ["processing_restriction.informed", "info"],
      ["processing_restriction.lifted", "critical"],
      ["processing_restriction.requested", "warning"],
      ["processing_restriction.refused", "critical"]
    ]);
    const text = JSON.stringify(rows);
    for (const free of [NOTE, REASON, "Ended by letter."]) {
      expect(text).not.toContain(free);
    }

    const stored = (await getAdminSql()`
      SELECT response_body::text AS body FROM awcms_idempotency_keys
    `) as { body: string }[];
    expect(stored.length).toBeGreaterThan(0);
    expect(stored.map((row) => row.body).join()).not.toContain(NOTE);
  });

  test("the marks of the screens show an applied restriction only, to its own tenant", async () => {
    const marks = (context = TENANT, tenantId = context) =>
      asTenant(
        async (tx) => ({
          profiles: [
            ...(await restrictedProfileIds(tx, tenantId, [person.profileId]))
          ],
          user: (await personsOfTenantUsers(tx, tenantId, [person.id])).get(
            person.id
          ),
          name: (await namesOfProfiles(tx, tenantId, [person.profileId])).get(
            person.profileId
          )
        }),
        context
      );
    const unmarked = {
      profiles: [],
      user: { profileId: person.profileId, restricted: false }
    };

    const id = await requested(officer, person.profileId);
    expect(await marks()).toMatchObject(unmarked);

    expect((await decide(officer, id, APPLY)).status).toBe(200);
    expect(await marks()).toEqual({
      profiles: [person.profileId],
      user: { profileId: person.profileId, restricted: true },
      name: "Name of person"
    });

    // Another tenant, whether it names itself or this tenant.
    for (const tenantId of [OTHER_TENANT, TENANT]) {
      expect(await marks(OTHER_TENANT, tenantId)).toEqual({
        profiles: [],
        user: undefined,
        name: undefined
      });
    }

    expect((await lift(officer, id)).status).toBe(200);
    expect(await marks()).toMatchObject(unmarked);
  });

  test("reading the list is recorded without its free text", async () => {
    const id = await applied(officer, person.profileId);
    expect((await list(officer)).status).toBe(200);

    const reads = (await audits(id)).filter(
      (row) => row.action === "sensitive_read.processing_restriction"
    );
    expect(reads).toHaveLength(1);
    expect(reads[0]!.attributes).toMatchObject({
      permission: "data_lifecycle.processing_restriction.read"
    });
    const text = JSON.stringify(reads);
    for (const free of [NOTE, REASON]) expect(text).not.toContain(free);
  });

  test("each step needs its own permission", async () => {
    const id = await requested(officer, person.profileId);
    const only = {
      read: await seedUser("reader", ["read"]),
      create: await seedUser("creator", ["create"]),
      approve: await seedUser("approver", ["approve"]),
      release: await seedUser("releaser", ["release"])
    };
    const free = await seedUser("free", []);
    const denied = async (users: User[], act: (user: User) => unknown) => {
      for (const user of users) {
        expect(((await act(user)) as { status: number }).status).toBe(403);
      }
    };

    await denied([only.create, only.approve, only.release], (user) =>
      list(user)
    );
    await denied([only.read, only.approve, only.release], (user) =>
      record(user, free.profileId)
    );
    await denied([only.read, only.create, only.release], (user) =>
      decide(user, id, APPLY)
    );
    expect((await decide(only.approve, id, APPLY)).status).toBe(200);
    await denied([only.read, only.create, only.release], (user) =>
      informed(user, id)
    );
    await denied([only.read, only.create, only.approve], (user) =>
      lift(user, id)
    );
    expect((await lift(only.release, id)).status).toBe(200);
  });

  test("a support session can record, and can neither decide, tell nor lift", async () => {
    const id = await requested(officer, person.profileId);
    const approver = await seedUser("approver", []);

    await getAdminSql()`
      UPDATE awcms_tenant_users SET principal_kind = 'delegated'
      WHERE id = ${officer.id}
    `;
    await seedLiveSupportGrant(getAdminSql(), TENANT, {
      support: officer.id,
      approver: approver.id
    });
    for (const answer of [
      await decide(officer, id, APPLY),
      await informed(officer, id),
      await lift(officer, id)
    ]) {
      expect(answer.status).toBe(403);
      expect(answer.body.error!.code).toBe("SUPPORT_SESSION_FORBIDDEN");
    }
    expect((await record(officer, approver.profileId)).status).toBe(201);

    const [row] = (await getAdminSql()`
      SELECT status FROM awcms_processing_restrictions WHERE id = ${id}
    `) as { status: string }[];
    expect(row!.status).toBe("requested");
  });

  describe("one's own request", () => {
    test("may be applied, and is left to another account for the rest", async () => {
      const self = await requested(officer, officer.profileId);
      await seedUser("colleague", ["approve", "release"]);

      for (const decision of [REFUSE, CLOSE]) {
        const refused = await decide(officer, self, decision);
        expect(refused.status).toBe(403);
        expect(refused.body.error!.code).toBe("OWN_RESTRICTION");
      }
      expect((await decide(officer, self, APPLY)).status).toBe(200);
      expect((await lift(officer, self)).body.error!.code).toBe(
        "OWN_RESTRICTION"
      );

      const applying = (await audits(self)).at(-1)!;
      expect(applying.action).toBe("processing_restriction.applied");
      expect(applying.attributes).toMatchObject({ ownRequest: true });
    });

    test("may be lifted by the only active account that can, and the audit says so", async () => {
      const colleague = await seedUser("colleague", ["approve", "release"]);
      const self = await applied(officer, officer.profileId);
      expect((await lift(officer, self)).status).toBe(403);

      await getAdminSql()`
        UPDATE awcms_tenant_users SET status = 'inactive' WHERE id = ${colleague.id}
      `;
      expect((await lift(officer, self)).status).toBe(200);
      expect((await audits(self)).at(-1)).toMatchObject({
        action: "processing_restriction.lifted",
        severity: "critical",
        attributes: { ownRequest: true }
      });
    });

    test("a second account of the same person, a support session, and another tenant do not count as somebody else", async () => {
      const twin = await seedUser("twin", ["release"]);
      const support = await seedUser("support", ["release"]);
      await seedUser("stranger", ["release"], OTHER_TENANT);
      await getAdminSql()`
        UPDATE awcms_identities SET profile_id = ${officer.profileId}
        WHERE id = (SELECT identity_id FROM awcms_tenant_users WHERE id = ${twin.id})
      `;
      await getAdminSql()`
        UPDATE awcms_tenant_users SET principal_kind = 'delegated'
        WHERE id = ${support.id}
      `;
      const self = await applied(officer, officer.profileId);

      expect((await lift(officer, self)).status).toBe(200);
    });
  });

  test("each step only from the state before it", async () => {
    const id = await requested(officer, person.profileId);
    const code = async (answer: ReturnType<typeof call>) =>
      (await answer).body.error?.code;

    expect(await code(record(officer, person.profileId))).toBe(
      "RESTRICTION_ALREADY_OPEN"
    );
    expect(await code(lift(officer, id))).toBe("RESTRICTION_STEP_NOT_ALLOWED");
    expect(await code(informed(officer, id))).toBe(
      "RESTRICTION_STEP_NOT_ALLOWED"
    );
    await decide(officer, id, REFUSE);
    expect(await code(decide(officer, id, APPLY))).toBe(
      "RESTRICTION_STEP_NOT_ALLOWED"
    );
    expect(await code(lift(officer, id))).toBe("RESTRICTION_STEP_NOT_ALLOWED");
    expect(await code(informed(officer, id, new Date(Date.now() - HOUR)))).toBe(
      "VALIDATION_ERROR"
    );
    expect((await informed(officer, id)).status).toBe(200);
    expect(await code(informed(officer, id))).toBe(
      "RESTRICTION_STEP_NOT_ALLOWED"
    );
    expect(await code(lift(officer, crypto.randomUUID()))).toBe(
      "RESOURCE_NOT_FOUND"
    );
    expect(await code(record(officer, crypto.randomUUID()))).toBe(
      "PROFILE_NOT_FOUND"
    );
  });

  test("a wrong body, id, query or a missing key is refused before anything is written", async () => {
    const id = await requested(officer, person.profileId);
    const status = async (answer: ReturnType<typeof call>) =>
      (await answer).status;

    expect(await status(decide(officer, id, { decision: "apply" }))).toBe(400);
    expect(await status(decide(officer, "nothing", APPLY))).toBe(400);
    expect(await status(lift(officer, "nothing"))).toBe(400);
    expect(await status(list(officer, "?status=open"))).toBe(400);
    expect(await status(list(officer, "?profileId=1"))).toBe(400);
    expect(await status(list(officer, "?name=x"))).toBe(400);
    expect(
      await status(
        call(decideRoute, officer, `${BASE}/${id}/decide`, APPLY, {
          id,
          key: ""
        })
      )
    ).toBe(400);
    expect((await audits(id)).length).toBe(1);
  });

  test("the same key answers the same, another body with it is a conflict", async () => {
    const first = await record(officer, person.profileId, "same-key");
    const again = await call(
      recordRoute,
      officer,
      BASE,
      {
        profileId: person.profileId,
        receivedAt: first.body.data!.restriction.receivedAt,
        note: NOTE
      },
      { key: "same-key" }
    );
    expect(again.status).toBe(201);
    expect(again.body.data).toEqual(first.body.data!);

    const conflict = await record(officer, officer.profileId, "same-key");
    expect(conflict.body.error!.code).toBe("IDEMPOTENCY_CONFLICT");

    const id = first.body.data!.restriction.id;
    const decided = await decide(officer, id, APPLY, "decide-key");
    const replay = await decide(officer, id, APPLY, "decide-key");
    expect(replay.status).toBe(200);
    expect(replay.body.data).toEqual(decided.body.data!);
    expect(
      (await audits(id)).filter(
        (row) => row.action === "processing_restriction.applied"
      )
    ).toHaveLength(1);
  });

  test("another tenant sees and changes nothing", async () => {
    const id = await applied(officer, person.profileId);
    const stranger = await seedUser(
      "stranger",
      ["read", "create", "approve", "release"],
      OTHER_TENANT
    );
    const theirs = { tenantId: OTHER_TENANT };

    expect(
      (await call(listRoute, stranger, BASE, undefined, theirs)).body.data!
        .restrictions
    ).toEqual([]);
    expect(
      (
        await call(
          liftRoute,
          stranger,
          `${BASE}/${id}/lift`,
          { cause: "person_ended", reason: REASON },
          { ...theirs, id }
        )
      ).status
    ).toBe(404);
    expect(
      (
        await call(
          recordRoute,
          stranger,
          BASE,
          {
            profileId: person.profileId,
            receivedAt: new Date().toISOString(),
            note: NOTE
          },
          theirs
        )
      ).status
    ).toBe(404);
    expect(
      (
        await asTenant(
          (tx) => restricted(tx, person.profileId, OTHER_TENANT),
          OTHER_TENANT
        )
      ).size
    ).toBe(0);
  });

  test("the list shows what is overdue first, then what waits, then the newest", async () => {
    const people = await Promise.all(
      ["done", "waits", "overdue", "untold"].map(
        async (label) => (await seedUser(label, [])).profileId
      )
    );
    const [done, waits, overdue, untold] = people as [
      string,
      string,
      string,
      string
    ];
    const ago = (hours: number) => new Date(Date.now() - hours * HOUR);
    await asTenant(async (tx) => {
      const actor = { tenantUserId: officer.id };
      const add = async (profileId: string, hours: number) => {
        const result = await recordRestriction(tx, TENANT, actor, {
          profileId,
          receivedAt: ago(hours),
          note: NOTE
        });
        if (!result.ok) throw new Error(result.refused);
        return result.restriction.id;
      };
      await add(waits, 10);
      await add(overdue, 80);
      await decideRestriction(tx, TENANT, actor, await add(done, 90), {
        decision: "close",
        reason: REASON,
        cause: "identity_not_verified"
      });
      await decideRestriction(tx, TENANT, actor, await add(untold, 1), {
        decision: "refuse",
        reason: REASON,
        ground: "safety_of_others"
      });
    });

    const rows = (await list(officer)).body.data!.restrictions;
    expect(rows.map((row) => row.profileId)).toEqual([
      overdue,
      waits,
      untold,
      done
    ]);
    expect(rows.map((row) => row.overdue)).toEqual([true, false, false, false]);
    // Closed after 90 hours: late for good, and nothing waits any more.
    expect(rows[3]!.late).toBe(true);
    expect(
      (await list(officer, "?status=refused")).body.data!.restrictions
    ).toHaveLength(1);
  });

  describe("the locks", () => {
    test("applying waits for work under way, and work that starts later sees the restriction", async () => {
      const id = await requested(officer, person.profileId);
      const asked = gate();
      const finish = gate();
      const work = asTenant(async (tx) => {
        const answer = await restricted(tx, person.profileId);
        asked.open();
        await finish.opened;
        return answer.size;
      });
      await asked.opened;

      let done = false;
      const applying = decide(officer, id, APPLY).then((answer) => {
        done = true;
        return answer;
      });
      await lockWaiter();
      expect(done).toBe(false);

      finish.open();
      expect(await work).toBe(0);
      expect((await applying).status).toBe(200);
      expect(
        (await asTenant((tx) => restricted(tx, person.profileId))).size
      ).toBe(1);
    });

    test("work that asks while somebody applies waits, and then sees it", async () => {
      const id = await requested(officer, person.profileId);
      const written = gate();
      const commit = gate();
      const applying = asTenant(async (tx) => {
        const result = await decideRestriction(
          tx,
          TENANT,
          { tenantUserId: officer.id },
          id,
          { decision: "apply", reason: REASON, continues: {} }
        );
        written.open();
        await commit.opened;
        return result.ok;
      });
      await written.opened;

      const asking = asTenant((tx) => restricted(tx, person.profileId));
      await lockWaiter();
      commit.open();

      expect(await applying).toBe(true);
      expect((await asking).size).toBe(1);
    });

    test("applying waits for a purge, and says so when it takes too long", async () => {
      const id = await requested(officer, person.profileId);
      const locked = gate();
      const finish = gate();
      const purge = asTenant(async (tx) => {
        await lockTenantRetentionShared(tx, TENANT);
        locked.open();
        await finish.opened;
      });
      await locked.opened;

      const result = await asTenant(async (tx) => {
        await tx`SET LOCAL statement_timeout = '300ms'`;
        const answer = await decideRestriction(
          tx,
          TENANT,
          { tenantUserId: officer.id },
          id,
          { decision: "apply", reason: REASON, continues: {} }
        );
        // The transaction still works after the refusal.
        await tx`SELECT 1`;
        return answer;
      });
      expect(result).toEqual({ ok: false, refused: "busy" });

      finish.open();
      await purge;
      expect((await decide(officer, id, APPLY)).status).toBe(200);
    });

    test("recording a request waits for a purge, and says so when it takes too long", async () => {
      const locked = gate();
      const finish = gate();
      const purge = asTenant(async (tx) => {
        await lockTenantRetentionShared(tx, TENANT);
        locked.open();
        await finish.opened;
      });
      await locked.opened;

      const add = (timeout: string) =>
        asTenant(async (tx) => {
          await tx.unsafe(`SET LOCAL statement_timeout = '${timeout}'`);
          const answer = await recordRestriction(
            tx,
            TENANT,
            { tenantUserId: officer.id },
            { profileId: person.profileId, receivedAt: new Date(), note: NOTE }
          );
          // The transaction still works after a refusal.
          await tx`SELECT 1`;
          return answer;
        });

      expect(await add("300ms")).toEqual({ ok: false, refused: "busy" });

      let done = false;
      const recording = add("10s").then((answer) => {
        done = true;
        return answer;
      });
      await lockWaiter();
      expect(done).toBe(false);

      finish.open();
      await purge;
      expect((await recording).ok).toBe(true);
    });

    test("the port refuses a tenant that is not the one of the transaction", async () => {
      await expect(
        asTenant((tx) =>
          processingRestrictionPortAdapter.restrictedProfiles(
            tx,
            OTHER_TENANT,
            [person.profileId],
            "location_verdict"
          )
        )
      ).rejects.toThrow("tenant of the transaction");
    });
  });

  describe("the database", () => {
    const attempt = (statement: (tx: Bun.SQL) => PromiseLike<unknown>) =>
      asTenant(async (tx) => {
        await statement(tx);
        return "done";
      }).catch((error: Error) => error.message);

    test("the application can neither delete a row nor rewrite what was asked", async () => {
      const id = await applied(officer, person.profileId);

      expect(
        await attempt(
          (tx) => tx`DELETE FROM awcms_processing_restrictions WHERE id = ${id}`
        )
      ).toContain("permission denied");
      // Neither by itself nor inside a real step.
      for (const step of [
        "",
        "informed_by = recorded_by, informed_at = now(),"
      ]) {
        for (const column of [
          "received_at = received_at - interval '1 day'",
          "created_at = created_at - interval '1 day'",
          "request_note = 'another note'",
          "recorded_by = gen_random_uuid()",
          "profile_id = gen_random_uuid()",
          "id = gen_random_uuid()"
        ]) {
          expect(
            await attempt((tx) =>
              tx.unsafe(
                `UPDATE awcms_processing_restrictions SET ${step} ${column} WHERE id = '${id}'`
              )
            )
          ).toContain("this step of a processing restriction is not allowed");
        }
      }
    });

    test("no step but the real ones, whoever writes it", async () => {
      const id = await applied(officer, person.profileId);
      const steps = [
        // Back to a request, or straight to another answer.
        `status = 'requested', decided_by = NULL, decided_at = NULL, decision_reason = NULL`,
        `status = 'refused', refusal_ground = 'law_forbids'`,
        `status = 'closed', close_cause = 'withdrawn'`,
        // The answer itself, without a step.
        `decision_reason = 'another reason'`,
        `continues = '{"location_verdict": "law_forbids"}'`,
        `decided_at = now()`,
        // A lift that also changes the answer.
        `status = 'lifted', lifted_by = decided_by, lifted_at = now(), lift_cause = 'ground_ended', lift_reason = 'long enough', continues = '{"a": "b"}'`
      ];

      for (const step of steps) {
        expect(
          await getAdminSql()
            .unsafe(
              `UPDATE awcms_processing_restrictions SET ${step} WHERE id = '${id}'`
            )
            .then(() => "done")
            .catch((error: Error) => error.message)
        ).toContain("not allowed");
      }

      expect((await informed(officer, id)).status).toBe(200);
      expect(
        await attempt(
          (tx) =>
            tx`UPDATE awcms_processing_restrictions SET informed_at = now() WHERE id = ${id}`
        )
      ).toContain("not allowed");
    });

    test("a row cannot start as applied", async () => {
      expect(
        await attempt(
          (tx) => tx`
            INSERT INTO awcms_processing_restrictions
              (tenant_id, profile_id, received_at, request_note, recorded_by,
               status, decided_by, decided_at, decision_reason)
            VALUES (${TENANT}, ${person.profileId}, now(), ${NOTE}, ${officer.id},
                    'applied', ${officer.id}, now(), ${REASON})
          `
        )
      ).toContain("starts as a request");
    });

    test("a profile with an open request cannot be merged away, and can afterwards", async () => {
      const id = await requested(officer, person.profileId);
      const merge = () =>
        attempt(
          (tx) => tx`
            UPDATE awcms_profiles SET merged_into_profile_id = ${officer.profileId}
            WHERE id = ${person.profileId}
          `
        );

      expect(await merge()).toContain("cannot be merged");
      await decide(officer, id, CLOSE);
      expect(await merge()).toBe("done");
      expect((await record(officer, person.profileId)).status).toBe(404);
    });

    test("security:readiness notices a disabled trigger and a wider grant", async () => {
      const admin = getAdminSql();
      expect((await checkProcessingRestrictionSteps()).status).toBe("pass");

      for (const [table, trigger] of [
        [
          "awcms_processing_restrictions",
          "awcms_processing_restrictions_step_guard"
        ],
        ["awcms_profiles", "awcms_profiles_restriction_merge_guard"]
      ]) {
        await admin.unsafe(`ALTER TABLE ${table} DISABLE TRIGGER ${trigger}`);
        try {
          expect((await checkProcessingRestrictionSteps()).status).toBe("fail");
        } finally {
          await admin.unsafe(`ALTER TABLE ${table} ENABLE TRIGGER ${trigger}`);
        }
      }

      expect((await checkProcessingRestrictionSteps()).status).toBe("pass");
    });
  });

  test("the export of a person contains their restriction with its reason", async () => {
    const id = await applied(officer, person.profileId);
    const exported = await asTenant(async (tx) => {
      const resolution = await resolveSubject(tx, TENANT, person.id);
      if (!resolution.resolved) throw new Error("subject did not resolve");
      const plan = buildSubjectPlan(
        collectSubjectDataDescriptors(listModules()),
        { ...resolution.subject, tenantId: TENANT }
      );
      const types = await loadColumnTypes(
        tx,
        plan.exportEntries.map((entry) => entry.tableName)
      );

      return readSubjectExport(tx, TENANT, plan, types);
    });
    const table = exported.find(
      (entry) => entry.key === "data_lifecycle.processing_restrictions"
    )!;

    expect(table.rows).toHaveLength(1);
    expect(table.rows[0]).toMatchObject({
      id,
      request_note: NOTE,
      decision_reason: REASON
    });
  });
});
