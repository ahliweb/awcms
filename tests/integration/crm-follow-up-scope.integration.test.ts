/**
 * Business-scope confinement of CRM follow-up, through the REAL route handlers
 * and screen loaders against a real PostgreSQL (Issue #1813, ADR-0183).
 *
 * A task and a stop signal belong to the pipeline of their lead (stamped by the
 * database, `sql/750`); a rule belongs to the pipeline filter of its current
 * revision. This file proves:
 *
 *   * the stamp: the trigger derives it from the lead for EVERY insert path, a
 *     supplied value that is not the lead's is refused, it is set once for every
 *     role (the table owner included), and the migration's backfill stamps rows
 *     of every source and every state while leaving a row whose lead is gone NULL;
 *   * a CONFINED caller lists only the tasks and rules of the pipelines it
 *     covers (descendant yes, ancestor never, not-yet-started covers nothing,
 *     a tenant-wide pipeline and an unknown pipeline never), with the keyset
 *     page over the filtered set;
 *   * every id-addressed route answers ONE `404` for another scope's task, a
 *     tenant-wide task, a task of unknown pipeline and an id that does not
 *     exist: same status, body and headers (never `403`), also for the stop
 *     signals of a lead, which also writes NOTHING for an uncovered lead;
 *   * a replay of an `Idempotency-Key` that once succeeded answers `404` after
 *     the caller lost the scope;
 *   * a confined author writes only pipeline rules over covered pipelines;
 *   * the screens ask the same port, so they are never more generous.
 *
 * Gated on `DATABASE_URL` (harness section Gating).
 */
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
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
import {
  buildDefinition,
  emptyValues,
  simulateBody
} from "../../src/lib/ui/crm-follow-up-rule-form";
import { MAX_COVERED_PIPELINES } from "../../src/modules/crm-leads/application/lead-scope";
import { loadAdminScreen } from "../../src/lib/auth/admin-screen";
import type { SsrContext } from "../../src/lib/auth/ssr-session";
import { hashSessionToken } from "../../src/lib/auth/session-token";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { createCrmLeadScopePort } from "../../src/modules/crm-leads/application/crm-lead-scope-port-adapter";
import { grantRolePolicy } from "../../src/modules/identity-access/application/access-policy-writer";
import { createRule } from "../../src/modules/crm-follow-up/application/rule-directory";
import {
  loadRules,
  loadTaskDetail,
  loadWorklist,
  type FollowUpCan,
  type FollowUpGuard
} from "../../src/modules/crm-follow-up/application/screen-loaders";
import {
  createTasksForTrigger,
  recordStopSignal
} from "../../src/modules/crm-follow-up/application/task-engine";
import { recordContactStop } from "../../src/modules/crm-follow-up/application/contact-stop";
import type { RuleDefinition } from "../../src/modules/crm-follow-up/domain/rule-definition";
import { officeScopeHierarchyPortAdapter } from "../../src/modules/tenant-admin/application/office-scope-hierarchy-port-adapter";
import { buildFollowUpScopeImpactReport } from "../../scripts/lib/crm-follow-up-scope-impact";
import { POST as authLogin } from "../../src/pages/api/v1/auth/login";
import { POST as setupInitialize } from "../../src/pages/api/v1/setup/initialize";
import { PATCH as patchLeadSettings } from "../../src/pages/api/v1/crm-leads/settings";
import { POST as createPipeline } from "../../src/pages/api/v1/crm-leads/pipelines/index";
import { POST as createLead } from "../../src/pages/api/v1/crm-leads/leads/index";
import { GET as listTasksRoute } from "../../src/pages/api/v1/crm-follow-up/tasks/index";
import { GET as getTaskRoute } from "../../src/pages/api/v1/crm-follow-up/tasks/[id]/index";
import { POST as completeRoute } from "../../src/pages/api/v1/crm-follow-up/tasks/[id]/complete";
import { POST as cancelRoute } from "../../src/pages/api/v1/crm-follow-up/tasks/[id]/cancel";
import {
  GET as getStopsRoute,
  POST as postStopRoute
} from "../../src/pages/api/v1/crm-follow-up/leads/[leadId]/stop-signals";
import {
  GET as listRulesRoute,
  POST as createRuleRoute
} from "../../src/pages/api/v1/crm-follow-up/rules/index";
import { GET as getRuleRoute } from "../../src/pages/api/v1/crm-follow-up/rules/[id]/index";
import { POST as archiveRuleRoute } from "../../src/pages/api/v1/crm-follow-up/rules/[id]/archive";
import { POST as publishRuleRoute } from "../../src/pages/api/v1/crm-follow-up/rules/[id]/revisions";
import { GET as eligibleStaffRoute } from "../../src/pages/api/v1/crm-follow-up/rules/eligible-staff";
import {
  GET as getSettingsRoute,
  PATCH as patchSettingsRoute
} from "../../src/pages/api/v1/crm-follow-up/settings";
import { GET as pipelineOptionsRoute } from "../../src/pages/api/v1/crm-follow-up/rules/pipeline-options";
import { POST as simulateRoute } from "../../src/pages/api/v1/crm-follow-up/rules/simulate";

setDefaultTimeout(120_000);

const OWNER_PASSWORD = randomBytes(12).toString("hex") + "-Aa1!";
const FU = "/api/v1/crm-follow-up";
const KEYS = [
  "crm_follow_up.tasks.read",
  "crm_follow_up.tasks.update",
  "crm_follow_up.rules.read",
  "crm_follow_up.rules.configure",
  "crm_follow_up.stop_signals.create"
];

const G = (
  activityCode: string,
  action: FollowUpGuard["action"]
): FollowUpGuard => ({
  moduleKey: "crm_follow_up",
  activityCode,
  action
});
const SCREEN = {
  readTasks: G("tasks", "read"),
  updateTasks: G("tasks", "update"),
  readRules: G("rules", "read"),
  configureRules: G("rules", "configure"),
  createStop: G("stop_signals", "create")
};

type Envelope<T = any> = {
  success: boolean;
  data?: T;
  error?: { code: string; message: string; details?: any };
};
type Caller = { token: string; tenantUserId: string };

const ALWAYS = {
  timeZone: "UTC",
  workingDays: [1, 2, 3, 4, 5, 6, 7],
  workStartMinute: 0,
  workEndMinute: 1440,
  holidays: [] as string[]
};

function definition(
  pipelineId: string | null,
  over: Partial<RuleDefinition> = {}
): RuleDefinition {
  return {
    trigger: {
      kind: "lead_created",
      pipelineId,
      stageCategory: null,
      stageKey: null
    },
    taskTitle: "Call the new lead",
    dueAfterMinutes: 43200,
    escalation: null,
    assignee: { mode: "lead_owner", tenantUserId: null },
    notify: { onAssign: false, onDue: false },
    maxOpenPerLead: 5,
    calendar: ALWAYS,
    ...over
  };
}

/** A rule's HTTP wire definition for a filter, built by the screen's own form helper. */
const wire = (pipelineId: string | null) =>
  buildDefinition({
    ...emptyValues(),
    taskTitle: "Call the new lead",
    pipelineId: pipelineId ?? ""
  });

const PIPELINE_DEFINITION = {
  initialStageKey: "new",
  stages: [
    { key: "new", name: "New", category: "new" },
    { key: "won", name: "Won", category: "converted" }
  ],
  transitions: [{ from: "new", to: "won" }]
};

type World = {
  tenantId: string;
  owner: Caller;
  office: { region: string; a: string; b: string; c: string };
  pipe: { a: string; b: string; region: string; wide: string };
  /** One lead per pipeline, and one that is gone. */
  lead: { a: string; a2: string; b: string; region: string; wide: string };
  task: {
    a: string;
    a2: string;
    b: string;
    region: string;
    wide: string;
    unknown: string;
  };
  rule: { any: string; a: string; b: string; region: string };
  wide: Caller;
  confA: Caller;
  confB: Caller;
  confRegion: Caller;
  confFuture: Caller;
  grantOnlyA: Caller;
  confC: Caller;
};

let world: World;
/** Throwaway leads whose stop signals the stamp tests write. */
const stopLeads: { a: string; region: string } = { a: "", region: "" };
let activeTenant = "";
let counter = 0;
let keyCounter = 0;
let savedEnv: Record<string, string | undefined> = {};
const admin = () => getHandlerAdminSql();
const nextKey = () => `fu-scope-${(keyCounter += 1)}-${crypto.randomUUID()}`;

function call<T = any>(
  handler: Parameters<typeof invoke>[0],
  options: {
    method?: string;
    path: string;
    body?: unknown;
    params?: Record<string, string>;
    token: string;
    idempotencyKey?: string | null;
    query?: string;
  }
) {
  const mutating = (options.method ?? "GET") !== "GET";
  const key =
    options.idempotencyKey === undefined && mutating
      ? nextKey()
      : options.idempotencyKey;
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "x-awcms-tenant-id": activeTenant,
    authorization: `Bearer ${options.token}`
  };

  if (key) headers["idempotency-key"] = key;

  return invoke<Envelope<T>>(handler, {
    method: options.method,
    path: options.query ? `${options.path}?${options.query}` : options.path,
    headers,
    body: options.body,
    params: options.params,
    locals: { correlationId: "corr-fu-scope-1813" }
  });
}

/** Status, body and every non-volatile header: what a caller can compare across refusals. */
function shape(res: { status: number; body: unknown; response: Response }) {
  const headers: [string, string][] = [];

  res.response.headers.forEach((value, name) => {
    if (
      !/date|request-id|correlation|server-timing|etag|set-cookie/i.test(name)
    )
      headers.push([name, value]);
  });
  headers.sort(([a], [b]) => a.localeCompare(b));

  return { status: res.status, body: res.body, headers };
}

const inTenant = <T>(
  tenant: string,
  fn: (tx: Bun.TransactionSQL) => Promise<T>
) => withTenantOrThrow(getHandlerDatabaseClient(), tenant, fn);

async function seedCaller(
  tenantId: string,
  ownerTenantUserId: string,
  label: string,
  spec: {
    keys?: readonly string[];
    scopedGrant?: { officeId: string };
    assignments?: { officeId: string; startsInFuture?: boolean }[];
  }
): Promise<Caller> {
  counter += 1;
  const sql = admin();
  const tag = `${label}-${counter}`;
  const profile = (await sql`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${tenantId}, 'person', ${`User ${tag}`}) RETURNING id
  `) as { id: string }[];
  const identity = (await sql`
    INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${tenantId}, ${profile[0]!.id}, ${`${tag}@example.com`}, 'x') RETURNING id
  `) as { id: string }[];
  const tenantUser = (await sql`
    INSERT INTO awcms_tenant_users (tenant_id, identity_id)
    VALUES (${tenantId}, ${identity[0]!.id}) RETURNING id
  `) as { id: string }[];
  const tenantUserId = tenantUser[0]!.id;
  const token = `fu-${tag}-${Math.random().toString(36).slice(2)}`;

  await sql`
    INSERT INTO awcms_sessions
      (tenant_id, identity_id, token_hash, expires_at, assurance_level, last_authenticated_at)
    VALUES (${tenantId}, ${identity[0]!.id}, ${hashSessionToken(token)},
            now() + interval '8 hours', 'aal1', now())
  `;

  async function roleWith(keys: readonly string[], suffix: string) {
    const role = (await sql`
      INSERT INTO awcms_roles (tenant_id, role_code, role_name)
      VALUES (${tenantId}, ${`role-${tag}-${suffix}`}, ${`Role ${tag} ${suffix}`}) RETURNING id
    `) as { id: string }[];

    for (const key of keys) {
      const [moduleKey, activityCode, action] = key.split(".");
      const permission = (await sql`
        SELECT id FROM awcms_permissions
        WHERE module_key = ${moduleKey!} AND activity_code = ${activityCode!}
          AND action = ${action!}
      `) as { id: string }[];

      await sql`
        INSERT INTO awcms_role_permissions (tenant_id, role_id, permission_id)
        VALUES (${tenantId}, ${role[0]!.id}, ${permission[0]!.id})
      `;
    }

    return role[0]!.id;
  }

  if (spec.keys && spec.keys.length > 0) {
    const roleId = await roleWith(spec.keys, "wide");

    await inTenant(tenantId, (tx) =>
      grantRolePolicy(tx, tenantId, {
        tenantUserId,
        roleId,
        grantedByTenantUserId: null,
        reason: "follow-up scope fixture"
      })
    );
  }

  if (spec.scopedGrant) {
    const roleId = await roleWith(KEYS, "scoped");

    await sql`
      INSERT INTO awcms_access_policies
        (tenant_id, subject_type, tenant_user_id, role_id, scope_type, scope_id)
      VALUES (${tenantId}, 'tenant_user', ${tenantUserId}, ${roleId},
              'office', ${spec.scopedGrant.officeId})
    `;
  }

  for (const assignment of spec.assignments ?? []) {
    await sql`
      INSERT INTO awcms_business_scope_assignments
        (tenant_id, tenant_user_id, scope_type, scope_id,
         granted_by_tenant_user_id, effective_from)
      VALUES (${tenantId}, ${tenantUserId}, 'office', ${assignment.officeId},
              ${ownerTenantUserId},
              ${
                assignment.startsInFuture
                  ? sql`now() + interval '2 days'`
                  : sql`now() - interval '1 minute'`
              })
    `;
  }

  return { token, tenantUserId };
}

async function newLead(
  owner: Caller,
  pipelineId: string,
  name: string
): Promise<string> {
  const res = await call(createLead, {
    method: "POST",
    path: "/api/v1/crm-leads/leads",
    body: {
      pipelineId,
      displayName: name,
      contactPoints: [],
      source: { kind: "manual" }
    },
    token: owner.token
  });

  expect([200, 201]).toContain(res.status);

  return res.body.data.id;
}

/** A task created as the consumer would: the stamp is the database's, not the caller's. */
async function newTask(
  tenant: string,
  owner: string,
  leadId: string,
  kind: "lead_created" = "lead_created"
): Promise<string> {
  const outcome = await inTenant(tenant, (tx) =>
    createTasksForTrigger(
      tx,
      tenant,
      {
        kind,
        leadId,
        pipelineId: null,
        stageCategory: null,
        stageKey: null,
        ownerTenantUserId: owner,
        occurredAt: new Date()
      },
      crypto.randomUUID(),
      new Date()
    )
  );

  expect(outcome.created.length).toBeGreaterThan(0);

  return outcome.created[0]!;
}

async function buildWorld(): Promise<World> {
  const identifier = "fu-scope-owner@example.com";
  const setup = await invoke<{ data: { tenantId: string } }>(setupInitialize, {
    method: "POST",
    path: "/api/v1/setup/initialize",
    headers: { "content-type": "application/json" },
    body: {
      tenantName: "Follow Scope Co",
      tenantCode: "fu-scope",
      officeCode: "hq",
      officeName: "HQ",
      ownerLoginIdentifier: identifier,
      ownerPassword: OWNER_PASSWORD,
      ownerDisplayName: "Owner"
    }
  });

  expect(setup.status).toBe(200);

  const tenantId = setup.body.data.tenantId;

  activeTenant = tenantId;

  const login = await invoke<{ data: { token: string } }>(authLogin, {
    method: "POST",
    path: "/api/v1/auth/login",
    headers: {
      "content-type": "application/json",
      "x-awcms-tenant-id": tenantId
    },
    body: { loginIdentifier: identifier, password: OWNER_PASSWORD },
    cookies: createCookieJar()
  });

  expect(login.status).toBe(200);

  const sql = admin();
  const ownerRow = (await sql`
    SELECT id FROM awcms_tenant_users WHERE tenant_id = ${tenantId} LIMIT 1
  `) as { id: string }[];
  const owner: Caller = {
    token: login.body.data.token,
    tenantUserId: ownerRow[0]!.id
  };

  // region -> (a, b); c stands alone.
  const region = (await sql`
    INSERT INTO awcms_offices (tenant_id, office_code, office_name)
    VALUES (${tenantId}, 'region', 'Region') RETURNING id
  `) as { id: string }[];
  const officeIds: Record<string, string> = { region: region[0]!.id };

  for (const [code, parent] of [
    ["branch-a", region[0]!.id],
    ["branch-b", region[0]!.id],
    ["branch-c", null]
  ] as const) {
    const row = (await sql`
      INSERT INTO awcms_offices (tenant_id, office_code, office_name, parent_office_id)
      VALUES (${tenantId}, ${code}, ${code}, ${parent}) RETURNING id
    `) as { id: string }[];

    officeIds[code] = row[0]!.id;
  }

  const office = {
    region: officeIds.region!,
    a: officeIds["branch-a"]!,
    b: officeIds["branch-b"]!,
    c: officeIds["branch-c"]!
  };

  expect(
    (
      await call(patchLeadSettings, {
        method: "PATCH",
        path: "/api/v1/crm-leads/settings",
        body: { enabled: true },
        token: owner.token
      })
    ).status
  ).toBe(200);
  await sql`
    INSERT INTO awcms_crm_follow_up_settings (tenant_id, enabled)
    VALUES (${tenantId}, true)
    ON CONFLICT (tenant_id) DO UPDATE SET enabled = true
  `;

  async function pipeline(
    code: string,
    scope: { type: string; id: string } | null
  ): Promise<string> {
    const res = await call(createPipeline, {
      method: "POST",
      path: "/api/v1/crm-leads/pipelines",
      body: {
        code,
        name: `Pipeline ${code}`,
        timeZone: "Asia/Jakarta",
        ...(scope ? { scope } : {}),
        definition: PIPELINE_DEFINITION
      },
      token: owner.token
    });

    expect(res.status).toBe(201);

    return res.body.data.id;
  }

  const pipe = {
    a: await pipeline("pipe-a", { type: "office", id: office.a }),
    b: await pipeline("pipe-b", { type: "office", id: office.b }),
    region: await pipeline("pipe-region", {
      type: "office",
      id: office.region
    }),
    wide: await pipeline("pipe-wide", null)
  };
  const lead = {
    a: await newLead(owner, pipe.a, "Lead A"),
    a2: await newLead(owner, pipe.a, "Lead A2"),
    b: await newLead(owner, pipe.b, "Lead B"),
    region: await newLead(owner, pipe.region, "Lead Region"),
    wide: await newLead(owner, pipe.wide, "Lead Wide")
  };

  // One rule that matches every trigger, so each lead gets one task.

  const rule = {
    any: await newRule(tenantId, owner.tenantUserId, "any", definition(null)),
    a: await newRule(
      tenantId,
      owner.tenantUserId,
      "rule-a",
      definition(pipe.a)
    ),
    b: await newRule(
      tenantId,
      owner.tenantUserId,
      "rule-b",
      definition(pipe.b)
    ),
    region: await newRule(
      tenantId,
      owner.tenantUserId,
      "rule-region",
      definition(pipe.region)
    )
  };

  const task = {
    a: await newTask(tenantId, owner.tenantUserId, lead.a),
    a2: await newTask(tenantId, owner.tenantUserId, lead.a2),
    b: await newTask(tenantId, owner.tenantUserId, lead.b),
    region: await newTask(tenantId, owner.tenantUserId, lead.region),
    wide: await newTask(tenantId, owner.tenantUserId, lead.wide),
    // A lead that no longer exists: the pipeline is unknown (NULL stamp).
    unknown: await newTask(tenantId, owner.tenantUserId, crypto.randomUUID())
  };
  const mk = (
    label: string,
    spec: Parameters<typeof seedCaller>[3]
  ): Promise<Caller> => seedCaller(tenantId, owner.tenantUserId, label, spec);

  return {
    tenantId,
    owner,
    office,
    pipe,
    lead,
    task,
    rule,
    wide: await mk("wide", { keys: KEYS }),
    confA: await mk("conf-a", {
      keys: KEYS,
      assignments: [{ officeId: office.a }]
    }),
    confB: await mk("conf-b", {
      keys: KEYS,
      assignments: [{ officeId: office.b }]
    }),
    confC: await mk("conf-c", {
      keys: KEYS,
      assignments: [{ officeId: office.c }]
    }),
    confRegion: await mk("conf-region", {
      keys: KEYS,
      assignments: [{ officeId: office.region }]
    }),
    confFuture: await mk("conf-future", {
      keys: KEYS,
      assignments: [{ officeId: office.a, startsInFuture: true }]
    }),
    grantOnlyA: await mk("grant-a", { scopedGrant: { officeId: office.a } })
  };
}

async function newRule(
  tenant: string,
  actor: string,
  code: string,
  def: RuleDefinition
): Promise<string> {
  const result = await inTenant(tenant, (tx) =>
    createRule(tx, tenant, actor, {
      code,
      name: `Rule ${code}`,
      definition: def
    })
  );

  expect(result.outcome).toBe("created");

  return result.outcome === "created" ? result.rule.id : "";
}

const idsOf = (res: { body: Envelope }) =>
  (res.body.data.items as { id: string }[]).map((item) => item.id).sort();

const sorted = (...ids: string[]) => [...ids].sort();

async function screen<T>(
  caller: Caller,
  entry: FollowUpGuard,
  run: (input: {
    context: Parameters<typeof loadWorklist>[0]["context"];
    can: FollowUpCan;
  }) => Promise<T>
): Promise<T | "denied" | "error"> {
  const tokenHash = hashSessionToken(caller.token);
  const outcome = await loadAdminScreen({
    ssr: { tenantId: world.tenantId, tokenHash } as unknown as SsrContext,
    sql: getHandlerDatabaseClient(),
    workClass: "interactive",
    authorize: entry,
    load: ({ tx, auth, can }) =>
      run({
        context: {
          tx,
          tenantId: world.tenantId,
          auth,
          now: new Date(),
          scope: createCrmLeadScopePort({
            tx,
            tenantId: world.tenantId,
            tokenHash,
            auth,
            now: new Date(),
            request: new Request("https://budget.example/admin/crm-follow-up"),
            clientAddress: "127.0.0.1"
          })
        },
        can
      }),
    onError: () => {}
  });

  return outcome.state === "allowed" ? outcome.data : outcome.state;
}

const suite = integrationEnabled ? describe : describe.skip;
let handlerReady = false;

suite("crm_follow_up business-scope confinement (#1813, ADR-0183)", () => {
  beforeAll(async () => {
    for (const name of [
      "CRM_FOLLOW_UP_ENABLED",
      "CRM_LEADS_ENABLED",
      "CRM_LEADS_ENCRYPTION_KEYS",
      "CRM_LEADS_HASH_KEYS",
      "CRM_LEADS_SCOPE_ENFORCED"
    ]) {
      savedEnv[name] = process.env[name];
    }

    process.env.CRM_FOLLOW_UP_ENABLED = "true";
    process.env.CRM_LEADS_ENABLED = "true";
    process.env.CRM_LEADS_ENCRYPTION_KEYS = `k1:${Buffer.from(
      Array.from({ length: 32 }, (_, i) => (i * 7 + 3) % 251)
    ).toString("base64")}`;
    process.env.CRM_LEADS_HASH_KEYS = `h1:${Buffer.from(
      Array.from({ length: 32 }, (_, i) => (i * 13 + 17) % 251)
    ).toString("base64")}`;
    delete process.env.CRM_LEADS_SCOPE_ENFORCED;
    handlerReady = await ensureHandlerDatabaseReady();
    expect(handlerReady, "the handler database must be available").toBe(true);
    await resetHandlerDatabase();
    world = await buildWorld();
  });

  afterAll(async () => {
    for (const [name, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }

    await teardownHandlerDatabase();
  });

  describe("the pipeline stamp (sql/750)", () => {
    test("the database stamps the lead's pipeline on every insert path; an unknown lead stays NULL", async () => {
      const stamped = (await admin()`
        SELECT id, pipeline_id FROM awcms_crm_follow_up_tasks
        WHERE tenant_id = ${world.tenantId}
      `) as { id: string; pipeline_id: string | null }[];
      const byId = new Map(stamped.map((row) => [row.id, row.pipeline_id]));

      expect(byId.get(world.task.a)).toBe(world.pipe.a);
      expect(byId.get(world.task.b)).toBe(world.pipe.b);
      expect(byId.get(world.task.region)).toBe(world.pipe.region);
      expect(byId.get(world.task.wide)).toBe(world.pipe.wide);
      expect(byId.get(world.task.unknown)).toBeNull();

      // A stop signal: the staff path and the lead-event path, both as the
      // worker/app roles would write them (on throwaway leads, so the shared
      // fixture's tasks stay open).
      const stopA = await newLead(world.owner, world.pipe.a, "Stop A");
      const stopRegion = await newLead(
        world.owner,
        world.pipe.region,
        "Stop Region"
      );
      const staff = await inTenant(world.tenantId, (tx) =>
        recordStopSignal(tx, world.tenantId, {
          leadId: stopA,
          kind: "manual",
          source: "staff",
          sourceEventId: null,
          recordedBy: world.owner.tenantUserId,
          occurredAt: new Date()
        })
      );
      const event = await inTenant(world.tenantId, (tx) =>
        recordStopSignal(tx, world.tenantId, {
          leadId: stopRegion,
          kind: "lost",
          source: "lead_event",
          sourceEventId: crypto.randomUUID(),
          recordedBy: null,
          occurredAt: new Date()
        })
      );
      stopLeads.a = stopA;
      stopLeads.region = stopRegion;
      const rows = (await admin()`
        SELECT id, pipeline_id FROM awcms_crm_follow_up_stop_signals
        WHERE id IN (${staff.signalId!}, ${event.signalId!})
      `) as { id: string; pipeline_id: string }[];

      expect(rows.find((r) => r.id === staff.signalId)?.pipeline_id).toBe(
        world.pipe.a
      );
      expect(rows.find((r) => r.id === event.signalId)?.pipeline_id).toBe(
        world.pipe.region
      );
    });

    test("a writer cannot forge the stamp, and nobody can change it once set (app, worker and the owner)", async () => {
      const forged = crypto.randomUUID();

      for (const role of ["awcms_app", "awcms_worker"]) {
        // Forged on INSERT: refused (23514).
        await expect(
          admin().begin(async (tx) => {
            await tx.unsafe(`SET LOCAL ROLE "${role}"`);
            await tx`SELECT set_config('app.current_tenant_id', ${world.tenantId}, true)`;
            await tx`
              INSERT INTO awcms_crm_follow_up_stop_signals
                (tenant_id, lead_id, kind, source, source_event_id, occurred_at, pipeline_id)
              VALUES (${world.tenantId}, ${world.lead.b}, 'converted', 'lead_event',
                      ${crypto.randomUUID()}, now(), ${forged})
            `;
          })
        ).rejects.toMatchObject({ errno: "23514" });
      }

      // Re-pointing a stamped task: refused for the app role, the worker role
      // and the table OWNER (a trigger binds the owner, a REVOKE would not).
      for (const role of ["awcms_app", "awcms_worker", null]) {
        await expect(
          admin().begin(async (tx) => {
            if (role) await tx.unsafe(`SET LOCAL ROLE "${role}"`);
            await tx`SELECT set_config('app.current_tenant_id', ${world.tenantId}, true)`;
            await tx`
              UPDATE awcms_crm_follow_up_tasks SET pipeline_id = ${world.pipe.b}
              WHERE id = ${world.task.a}
            `;
          })
        ).rejects.toMatchObject({ errno: "23514" });
        // Clearing it too.
        await expect(
          admin().begin(async (tx) => {
            if (role) await tx.unsafe(`SET LOCAL ROLE "${role}"`);
            await tx`SELECT set_config('app.current_tenant_id', ${world.tenantId}, true)`;
            await tx`
              UPDATE awcms_crm_follow_up_tasks SET pipeline_id = NULL
              WHERE id = ${world.task.a}
            `;
          })
        ).rejects.toMatchObject({ errno: "23514" });
      }

      // The stop signal stays append-only: no DELETE, and no UPDATE of anything
      // but a NULL stamp.
      await expect(
        admin()`DELETE FROM awcms_crm_follow_up_stop_signals WHERE tenant_id = ${world.tenantId}`
      ).rejects.toMatchObject({ errno: "23514" });
      await expect(
        admin()`UPDATE awcms_crm_follow_up_stop_signals SET kind = 'manual' WHERE tenant_id = ${world.tenantId}`
      ).rejects.toMatchObject({ errno: "23514" });
      await expect(
        admin()`UPDATE awcms_crm_follow_up_stop_signals SET pipeline_id = ${world.pipe.b} WHERE tenant_id = ${world.tenantId} AND lead_id = ${stopLeads.a}`
      ).rejects.toMatchObject({ errno: "23514" });
    });

    test("NULL -> the lead's own pipeline is the only change allowed (a later re-stamp), and the same value is a no-op", async () => {
      // A task of a lead of pipeline A whose stamp was lost (the stamp trigger
      // is off for the fixture only), as an unstamped row is.
      const leadId = await newLead(world.owner, world.pipe.wide, "Restamp");
      const taskId = await newTask(
        world.tenantId,
        world.owner.tenantUserId,
        leadId
      );

      await admin().begin(async (tx) => {
        await tx.unsafe("SET LOCAL session_replication_role = replica");
        await tx`UPDATE awcms_crm_follow_up_tasks SET pipeline_id = NULL WHERE id = ${taskId}`;
      });

      await expect(
        admin().begin(async (tx) => {
          await tx`SELECT set_config('app.current_tenant_id', ${world.tenantId}, true)`;
          await tx`UPDATE awcms_crm_follow_up_tasks SET pipeline_id = ${world.pipe.b} WHERE id = ${taskId}`;
        })
      ).rejects.toMatchObject({ errno: "23514" });

      await admin().begin(async (tx) => {
        await tx.unsafe(`SET LOCAL ROLE "awcms_app"`);
        await tx`SELECT set_config('app.current_tenant_id', ${world.tenantId}, true)`;
        await tx`UPDATE awcms_crm_follow_up_tasks SET pipeline_id = ${world.pipe.wide}, version = version + 1 WHERE id = ${taskId}`;
        // The same value again is a no-op for the stamp (the task's own guard
        // still wants its version bumped, as for every change).
        await tx`UPDATE awcms_crm_follow_up_tasks SET pipeline_id = ${world.pipe.wide}, version = version + 1 WHERE id = ${taskId}`;
      });

      expect(
        (
          (await admin()`SELECT pipeline_id FROM awcms_crm_follow_up_tasks WHERE id = ${taskId}`) as {
            pipeline_id: string;
          }[]
        )[0]!.pipeline_id
      ).toBe(world.pipe.wide);
    });

    test("the migration's backfill stamps tasks and stop signals of every source and state, and leaves a row whose lead is gone NULL", async () => {
      const sql = readFileSync(
        new URL(
          "../../sql/750_awcms_crm_follow_up_pipeline_scope.sql",
          import.meta.url
        ),
        "utf8"
      );
      const start = sql.indexOf("-- Backfill ---");
      const end = sql.indexOf("-- The closed set of reasons");

      expect(start).toBeGreaterThan(0);
      expect(end).toBeGreaterThan(start);

      const backfill = sql.slice(start, end);

      // No `source`/`status` predicate: every source (today's two and any a
      // later migration adds, such as ADR-0187's `inbound_event`) and every
      // state, closed tasks included, is stamped.
      expect(backfill).not.toMatch(/\bsource\s*(=|IN)/i);
      expect(backfill).not.toMatch(/\bstatus\s*(=|IN)/i);

      // Seed unstamped rows: replica mode suspends the stamp trigger for the
      // fixture only; the backfill then runs for real.
      const closed = world.task.region;
      const eventSignal = await admin().begin(async (tx) => {
        await tx.unsafe("SET LOCAL session_replication_role = replica");
        await tx`
          UPDATE awcms_crm_follow_up_tasks SET pipeline_id = NULL
          WHERE id IN (${world.task.a}, ${world.task.b}, ${closed})
        `;
        await tx`
          UPDATE awcms_crm_follow_up_tasks
          SET status = 'cancelled', cancel_reason = 'manual_cancel',
              closed_at = now(), closed_by = ${world.owner.tenantUserId}, version = version + 1
          WHERE id = ${closed}
        `;
        await tx`
          UPDATE awcms_crm_follow_up_stop_signals SET pipeline_id = NULL
          WHERE tenant_id = ${world.tenantId}
        `;
        const gone = (await tx`
          INSERT INTO awcms_crm_follow_up_stop_signals
            (tenant_id, lead_id, kind, source, source_event_id, occurred_at)
          VALUES (${world.tenantId}, ${crypto.randomUUID()}, 'merged', 'lead_event',
                  ${crypto.randomUUID()}, now())
          RETURNING id
        `) as { id: string }[];

        return gone[0]!.id;
      });

      await admin().unsafe(backfill);

      const tasks = (await admin()`
        SELECT id, pipeline_id, status FROM awcms_crm_follow_up_tasks
        WHERE id IN (${world.task.a}, ${world.task.b}, ${closed}, ${world.task.unknown})
      `) as { id: string; pipeline_id: string | null; status: string }[];
      const taskPipeline = new Map(tasks.map((t) => [t.id, t.pipeline_id]));

      expect(taskPipeline.get(world.task.a)).toBe(world.pipe.a);
      expect(taskPipeline.get(world.task.b)).toBe(world.pipe.b);
      expect(taskPipeline.get(closed)).toBe(world.pipe.region);
      expect(tasks.find((t) => t.id === closed)?.status).toBe("cancelled");
      expect(taskPipeline.get(world.task.unknown)).toBeNull();

      const signals = (await admin()`
        SELECT lead_id, source, pipeline_id FROM awcms_crm_follow_up_stop_signals
        WHERE tenant_id = ${world.tenantId}
      `) as { lead_id: string; source: string; pipeline_id: string | null }[];

      expect(
        signals.find((s) => s.source === "staff" && s.lead_id === stopLeads.a)
          ?.pipeline_id
      ).toBe(world.pipe.a);
      expect(
        signals.find(
          (s) => s.source === "lead_event" && s.lead_id === stopLeads.region
        )?.pipeline_id
      ).toBe(world.pipe.region);
      // The row whose lead is gone stays NULL (confined-invisible).
      expect(
        (
          (await admin()`SELECT pipeline_id FROM awcms_crm_follow_up_stop_signals WHERE id = ${eventSignal}`) as {
            pipeline_id: string | null;
          }[]
        )[0]!.pipeline_id
      ).toBeNull();

      // FORCE RLS was restored on every table the backfill lifted it on.
      const forced = (await admin()`
        SELECT relname FROM pg_class
        WHERE relname IN ('awcms_crm_leads','awcms_crm_follow_up_tasks','awcms_crm_follow_up_stop_signals')
          AND relforcerowsecurity
      `) as { relname: string }[];

      expect(forced).toHaveLength(3);
    });
  });

  describe("task lists", () => {
    test("every caller sees exactly what it covers: descendant yes, ancestor never, not-yet-started nothing, a tenant-wide or unknown pipeline never", async () => {
      const wide = await call(listTasksRoute, {
        path: `${FU}/tasks`,
        token: world.wide.token,
        query: "limit=100"
      });

      // A tenant-wide caller sees every task, the NULL-pipeline one included.
      expect(idsOf(wide)).toEqual(
        sorted(
          ...(
            (await admin()`SELECT id FROM awcms_crm_follow_up_tasks WHERE tenant_id = ${world.tenantId}`) as {
              id: string;
            }[]
          ).map((row) => row.id)
        )
      );
      expect(idsOf(wide)).toContain(world.task.unknown);

      const query = "limit=100";
      const as = async (caller: Caller) =>
        idsOf(
          await call(listTasksRoute, {
            path: `${FU}/tasks`,
            token: caller.token,
            query
          })
        );

      expect(await as(world.confA)).toEqual(
        sorted(world.task.a, world.task.a2)
      );
      expect(await as(world.confB)).toEqual(sorted(world.task.b));
      // The region holder covers the region's own pipeline AND the offices under it.
      expect(await as(world.confRegion)).toEqual(
        sorted(world.task.a, world.task.a2, world.task.b, world.task.region)
      );
      // An office that no pipeline uses covers nothing; a not-yet-started
      // assignment covers nothing.
      expect(await as(world.confC)).toEqual([]);
      expect(await as(world.confFuture)).toEqual([]);
      // The key held only through a scoped grant is not tenant-wide.
      expect(await as(world.grantOnlyA)).toEqual(
        sorted(world.task.a, world.task.a2)
      );
    });

    test("the keyset page and its cursor stay over the filtered set, and a covered caller's 'assignee=me' and 'overdue' views are filtered too", async () => {
      const first = await call(listTasksRoute, {
        path: `${FU}/tasks`,
        token: world.confRegion.token,
        query: "limit=2"
      });

      expect(first.body.data.items).toHaveLength(2);
      expect(first.body.data.nextCursor).not.toBeNull();

      const second = await call(listTasksRoute, {
        path: `${FU}/tasks`,
        token: world.confRegion.token,
        query: `limit=2&cursor=${encodeURIComponent(first.body.data.nextCursor)}`
      });
      const seen = [...idsOf(first), ...idsOf(second)];

      expect(seen).toHaveLength(4);
      expect(new Set(seen).size).toBe(4);
      expect(second.body.data.nextCursor).toBeNull();

      const mine = await call(listTasksRoute, {
        path: `${FU}/tasks`,
        token: world.confA.token,
        query: `assignee=${world.owner.tenantUserId}&overdue=false`
      });

      // The owner is the assignee of every task; the confined caller still sees only its own scope.
      expect(idsOf(mine)).toEqual(sorted(world.task.a, world.task.a2));
    });

    test("the worklist screen holds exactly what the endpoint returns, for a confined and for a tenant-wide viewer", async () => {
      const titles = (data: unknown) =>
        (data as { tasks: { id: string }[] }).tasks.map((t) => t.id).sort();
      const run = (caller: Caller) =>
        screen(caller, SCREEN.readTasks, ({ context, can }) =>
          loadWorklist({
            context,
            filters: {},
            readGuard: SCREEN.readTasks,
            rulesReadGuard: SCREEN.readRules,
            can
          })
        );

      expect(titles(await run(world.confA))).toEqual(
        sorted(world.task.a, world.task.a2)
      );
      expect(titles(await run(world.confFuture))).toEqual([]);
      expect(titles(await run(world.wide))).toContain(world.task.unknown);
      expect(titles(await run(world.wide)).length).toBeGreaterThan(
        titles(await run(world.confA)).length
      );
    });
  });

  describe("id-addressed task routes: one uniform 404", () => {
    const attempts = (taskId: string, token: string) => [
      call(getTaskRoute, {
        path: `${FU}/tasks/${taskId}`,
        params: { id: taskId },
        token
      }),
      call(completeRoute, {
        method: "POST",
        path: `${FU}/tasks/${taskId}/complete`,
        params: { id: taskId },
        body: { expectedVersion: 1, outcome: "reached" },
        token
      }),
      call(cancelRoute, {
        method: "POST",
        path: `${FU}/tasks/${taskId}/cancel`,
        params: { id: taskId },
        body: { expectedVersion: 1 },
        token
      })
    ];

    test("another scope's task, a tenant-wide task, an unknown-pipeline task and a missing id answer alike (never 403), and nothing is written", async () => {
      const missing = crypto.randomUUID();
      const reference = await Promise.all(attempts(missing, world.confA.token));

      for (const res of reference) expect(res.status).toBe(404);

      for (const taskId of [
        world.task.b,
        world.task.wide,
        world.task.unknown
      ]) {
        const got = await Promise.all(attempts(taskId, world.confA.token));

        got.forEach((res, i) => {
          expect(shape(res)).toEqual(shape(reference[i]!));
        });
      }

      // A stale version is not an existence signal either: the same 404.
      const stale = await call(completeRoute, {
        method: "POST",
        path: `${FU}/tasks/${world.task.b}/complete`,
        params: { id: world.task.b },
        body: { expectedVersion: 99, outcome: "reached" },
        token: world.confA.token
      });

      expect(shape(stale)).toEqual(shape(reference[1]!));

      const untouched = (await admin()`
        SELECT status, version FROM awcms_crm_follow_up_tasks
        WHERE id IN (${world.task.b}, ${world.task.wide}, ${world.task.unknown})
      `) as { status: string; version: number }[];

      expect(
        untouched.every((t) => t.status === "open" && t.version === 1)
      ).toBe(true);
    });

    test("a confined caller reads and closes a task of its own scope; a tenant-wide caller reaches everything, a NULL-pipeline task included", async () => {
      const own = await call(getTaskRoute, {
        path: `${FU}/tasks/${world.task.a2}`,
        params: { id: world.task.a2 },
        token: world.confA.token
      });

      expect(own.status).toBe(200);
      expect(own.body.data.task.id).toBe(world.task.a2);

      expect(
        (
          await call(getTaskRoute, {
            path: `${FU}/tasks/${world.task.unknown}`,
            params: { id: world.task.unknown },
            token: world.wide.token
          })
        ).status
      ).toBe(200);

      // The region holder reaches a child office's task (descendant).
      expect(
        (
          await call(getTaskRoute, {
            path: `${FU}/tasks/${world.task.b}`,
            params: { id: world.task.b },
            token: world.confRegion.token
          })
        ).status
      ).toBe(200);
      // The child-office holder does NOT reach the region's own task (ancestor).
      expect(
        (
          await call(getTaskRoute, {
            path: `${FU}/tasks/${world.task.region}`,
            params: { id: world.task.region },
            token: world.confA.token
          })
        ).status
      ).toBe(404);
    });

    test("the task detail screen answers found:false exactly like an unknown id", async () => {
      const detail = (caller: Caller, taskId: string) =>
        screen(caller, SCREEN.readTasks, ({ context, can }) =>
          loadTaskDetail({
            context,
            taskId,
            readGuard: SCREEN.readTasks,
            updateGuard: SCREEN.updateTasks,
            stopGuard: SCREEN.createStop,
            createGuard: { ...SCREEN.updateTasks, action: "create" },
            can
          })
        );
      const missing = await detail(world.confA, crypto.randomUUID());

      expect(missing).toEqual({ enabled: true, found: false });
      expect(await detail(world.confA, world.task.b)).toEqual(missing);
      expect(await detail(world.confA, world.task.wide)).toEqual(missing);
      expect(await detail(world.confA, world.task.unknown)).toEqual(missing);
      expect(await detail(world.confA, world.task.a)).toMatchObject({
        found: true
      });
    });
  });

  describe("stop signals", () => {
    const get = (token: string, leadId: string) =>
      call(getStopsRoute, {
        path: `${FU}/leads/${leadId}/stop-signals`,
        params: { leadId },
        token
      });
    const post = (token: string, leadId: string, key?: string) =>
      call(postStopRoute, {
        method: "POST",
        path: `${FU}/leads/${leadId}/stop-signals`,
        params: { leadId },
        body: { kind: "manual" },
        token,
        ...(key ? { idempotencyKey: key } : {})
      });

    test("GET: a lead of another scope, of a tenant-wide pipeline and a missing lead are the same 404; a covered lead without a signal is 200 []", async () => {
      // A lead of scope B that HAS a stop signal (written by the system).
      const signalled = await newLead(world.owner, world.pipe.b, "Signalled B");

      await inTenant(world.tenantId, (tx) =>
        recordStopSignal(tx, world.tenantId, {
          leadId: signalled,
          kind: "lost",
          source: "lead_event",
          sourceEventId: crypto.randomUUID(),
          recordedBy: null,
          occurredAt: new Date()
        })
      );

      const missing = await get(world.confA.token, crypto.randomUUID());

      expect(missing.status).toBe(404);
      expect(shape(await get(world.confA.token, signalled))).toEqual(
        shape(missing)
      );
      expect(shape(await get(world.confA.token, world.lead.wide))).toEqual(
        shape(missing)
      );

      // A covered lead with no signal: 200 and an empty list.
      const covered = await get(world.confB.token, signalled);

      expect(covered.status).toBe(200);
      expect(covered.body.data.items.map((s: any) => s.kind)).toEqual(["lost"]);

      const quiet = await get(world.confA.token, world.lead.a);

      expect(quiet.status).toBe(200);
      expect(quiet.body.data.items).toEqual([]);

      // A tenant-wide caller keeps the original contract: an unknown id is 200 [].
      const unknownForWide = await get(world.wide.token, crypto.randomUUID());

      expect(unknownForWide.status).toBe(200);
      expect(unknownForWide.body.data.items).toEqual([]);
    });

    test("an `inbound_event` stop written by the contact-stop consumer path is stamped with the lead's pipeline BY THE DATABASE, and a caller confined to the other brand never sees it (ADR-0187 section 6)", async () => {
      const lead = await newLead(world.owner, world.pipe.b, "Replied B");
      const source = crypto.randomUUID();

      // The consumer's own write path; the port is given the lead directly so
      // the test is about the stamp, not the link lookup.
      const result = await inTenant(world.tenantId, (tx) =>
        recordContactStop(
          tx,
          world.tenantId,
          {
            channelAccountId: crypto.randomUUID(),
            contactRef: "contact:scope-stamp",
            kind: "reply_received",
            sourceEventId: source,
            sourceSequence: "7",
            occurredAt: new Date()
          },
          { leadPort: { listLeadIdsLinkedToContact: async () => [lead] } }
        )
      );

      expect(result).toMatchObject({ leads: 1, stopped: 1 });

      const row = (await admin()`
        SELECT pipeline_id, source FROM awcms_crm_follow_up_stop_signals
        WHERE tenant_id = ${world.tenantId} AND lead_id = ${lead}
      `) as { pipeline_id: string | null; source: string }[];

      expect(row).toHaveLength(1);
      expect(row[0]).toMatchObject({
        source: "inbound_event",
        pipeline_id: world.pipe.b
      });

      // The other brand sees the uniform 404; the lead's own brand sees the stop.
      const missing = await get(world.confA.token, crypto.randomUUID());

      expect(shape(await get(world.confA.token, lead))).toEqual(shape(missing));

      const own = await get(world.confB.token, lead);

      expect(own.status).toBe(200);
      expect(own.body.data.items.map((s: any) => s.kind)).toEqual([
        "reply_received"
      ]);
    });

    test("POST: an uncovered lead is the same 404 as a missing one and writes NOTHING (the other brand's tasks stay open)", async () => {
      const before = (await admin()`
        SELECT count(*)::int AS n FROM awcms_crm_follow_up_stop_signals
        WHERE tenant_id = ${world.tenantId}
      `) as { n: number }[];
      const missing = await post(world.confA.token, crypto.randomUUID());

      expect(missing.status).toBe(404);

      for (const leadId of [world.lead.b, world.lead.wide]) {
        const res = await post(world.confA.token, leadId);

        expect(shape(res)).toEqual(shape(missing));
      }

      const after = (await admin()`
        SELECT count(*)::int AS n FROM awcms_crm_follow_up_stop_signals
        WHERE tenant_id = ${world.tenantId}
      `) as { n: number }[];
      const open = (await admin()`
        SELECT status FROM awcms_crm_follow_up_tasks
        WHERE id IN (${world.task.b}, ${world.task.wide})
      `) as { status: string }[];

      expect(after[0]!.n).toBe(before[0]!.n);
      expect(open.every((t) => t.status === "open")).toBe(true);
    });

    test("POST: a covered lead is stopped (201); a replay after the caller lost the scope answers 404, never the stored 201", async () => {
      // A person who holds office A through an assignment we then end.
      const temp = await seedCaller(
        world.tenantId,
        world.owner.tenantUserId,
        "temp-a",
        { keys: KEYS, assignments: [{ officeId: world.office.a }] }
      );
      const key = nextKey();
      const first = await post(temp.token, world.lead.a, key);

      expect(first.status).toBe(201);

      // Replay with the scope intact: the stored response.
      expect((await post(temp.token, world.lead.a, key)).status).toBe(201);

      // The person is still confined, but to another office now.
      await admin()`
        UPDATE awcms_business_scope_assignments
        SET scope_id = ${world.office.c}
        WHERE tenant_user_id = ${temp.tenantUserId}
      `;

      const replay = await post(temp.token, world.lead.a, key);

      expect(replay.status).toBe(404);
      expect(shape(replay)).toEqual(
        shape(await post(temp.token, crypto.randomUUID(), key))
      );
    });
  });

  describe("rules", () => {
    test("a confined caller lists, reads and sees the history of only the rules of covered pipelines; a tenant-wide rule is never theirs", async () => {
      const list = await call(listRulesRoute, {
        path: `${FU}/rules`,
        token: world.confA.token
      });

      expect(idsOf(list)).toEqual([world.rule.a]);

      const region = await call(listRulesRoute, {
        path: `${FU}/rules`,
        token: world.confRegion.token
      });

      expect(idsOf(region)).toEqual(
        sorted(world.rule.a, world.rule.b, world.rule.region)
      );

      const wide = await call(listRulesRoute, {
        path: `${FU}/rules`,
        token: world.wide.token
      });

      expect(idsOf(wide)).toHaveLength(4);

      const missing = await call(getRuleRoute, {
        path: `${FU}/rules/${crypto.randomUUID()}`,
        params: { id: crypto.randomUUID() },
        token: world.confA.token
      });

      expect(missing.status).toBe(404);

      for (const ruleId of [world.rule.any, world.rule.b]) {
        const res = await call(getRuleRoute, {
          path: `${FU}/rules/${ruleId}`,
          params: { id: ruleId },
          token: world.confA.token
        });

        expect(shape(res)).toEqual(shape(missing));
      }

      const own = await call(getRuleRoute, {
        path: `${FU}/rules/${world.rule.a}`,
        params: { id: world.rule.a },
        token: world.confA.token
      });

      expect(own.status).toBe(200);
    });

    test("the revision history shows a confined caller only revisions whose filter it covers", async () => {
      // The owner (tenant-wide) widens rule A to a tenant-wide revision 2.
      const widen = await call(publishRuleRoute, {
        method: "POST",
        path: `${FU}/rules/${world.rule.a}/revisions`,
        params: { id: world.rule.a },
        body: { expectedVersion: 1, definition: wire(null) },
        token: world.wide.token
      });

      expect(widen.status).toBe(201);

      // Now the rule is tenant-wide: a confined caller no longer reaches it ...
      const hidden = await call(getRuleRoute, {
        path: `${FU}/rules/${world.rule.a}`,
        params: { id: world.rule.a },
        token: world.confA.token
      });

      expect(hidden.status).toBe(404);

      // ... and the owner puts it back on A: revision 3, history has 1, 3.
      const back = await call(publishRuleRoute, {
        method: "POST",
        path: `${FU}/rules/${world.rule.a}/revisions`,
        params: { id: world.rule.a },
        body: { expectedVersion: 2, definition: wire(world.pipe.a) },
        token: world.wide.token
      });

      expect(back.status).toBe(201);

      // ... then onto ANOTHER brand's pipeline (revision 4) and back to A (5).
      for (const [version, pipeline] of [
        [3, world.pipe.b],
        [4, world.pipe.a]
      ] as const) {
        expect(
          (
            await call(publishRuleRoute, {
              method: "POST",
              path: `${FU}/rules/${world.rule.a}/revisions`,
              params: { id: world.rule.a },
              body: { expectedVersion: version, definition: wire(pipeline) },
              token: world.wide.token
            })
          ).status
        ).toBe(201);
      }

      const visible = await call(getRuleRoute, {
        path: `${FU}/rules/${world.rule.a}`,
        params: { id: world.rule.a },
        token: world.confA.token
      });

      expect(visible.status).toBe(200);
      expect(
        visible.body.data.revisions.map((r: any) => r.revisionNumber).sort()
      ).toEqual([1, 3, 5]);
      expect(
        (
          await call(getRuleRoute, {
            path: `${FU}/rules/${world.rule.a}`,
            params: { id: world.rule.a },
            token: world.wide.token
          })
        ).body.data.revisions
      ).toHaveLength(5);
    });

    test("authoring: a confined caller writes only a pipeline rule over a covered pipeline; the refusal is the same 422 for an uncovered, an unknown and an absent pipeline", async () => {
      const create = (token: string, code: string, pipelineId: string | null) =>
        call(createRuleRoute, {
          method: "POST",
          path: `${FU}/rules`,
          body: { code, name: code, definition: wire(pipelineId) },
          token
        });
      const unknown = await create(
        world.confA.token,
        "conf-unknown",
        crypto.randomUUID()
      );

      expect(unknown.status).toBe(422);
      expect(unknown.body.error?.code).toBe("PIPELINE_NOT_FOUND");

      for (const pipelineId of [world.pipe.b, world.pipe.wide, null]) {
        const res = await create(world.confA.token, "conf-x", pipelineId);

        expect(shape(res)).toEqual(shape(unknown));
      }

      expect(
        (await create(world.confA.token, "conf-own", world.pipe.a)).status
      ).toBe(201);
      // A tenant-wide caller still authors a tenant-wide rule.
      expect((await create(world.wide.token, "wide-any", null)).status).toBe(
        201
      );

      // Another brand's rule: publishing and archiving are the uniform 404.
      const missing = await call(archiveRuleRoute, {
        method: "POST",
        path: `${FU}/rules/${crypto.randomUUID()}/archive`,
        params: { id: crypto.randomUUID() },
        body: { expectedVersion: 1 },
        token: world.confA.token
      });

      expect(missing.status).toBe(404);

      for (const ruleId of [world.rule.b, world.rule.any]) {
        const archive = await call(archiveRuleRoute, {
          method: "POST",
          path: `${FU}/rules/${ruleId}/archive`,
          params: { id: ruleId },
          body: { expectedVersion: 1 },
          token: world.confA.token
        });
        const publish = await call(publishRuleRoute, {
          method: "POST",
          path: `${FU}/rules/${ruleId}/revisions`,
          params: { id: ruleId },
          body: { expectedVersion: 1, definition: wire(world.pipe.a) },
          token: world.confA.token
        });

        expect(shape(archive)).toEqual(shape(missing));
        expect(shape(publish)).toEqual(shape(missing));
      }

      // Taking a covered rule over to another brand's pipeline is the 422.
      const own = await call(listRulesRoute, {
        path: `${FU}/rules`,
        token: world.confA.token
      });
      const ownRule = (own.body.data.items as any[]).find(
        (r) => r.code === "conf-own"
      );
      const move = await call(publishRuleRoute, {
        method: "POST",
        path: `${FU}/rules/${ownRule.id}/revisions`,
        params: { id: ownRule.id },
        body: {
          expectedVersion: ownRule.version,
          definition: wire(world.pipe.b)
        },
        token: world.confA.token
      });

      expect(shape(move)).toEqual(shape(unknown));
    });

    test("pipeline-options offers a confined caller only covered pipelines; simulate refuses another scope's lead and pipeline", async () => {
      const options = async (caller: Caller) =>
        (
          (
            await call(pipelineOptionsRoute, {
              path: `${FU}/rules/pipeline-options`,
              token: caller.token
            })
          ).body.data.items as { id: string }[]
        )
          .map((o) => o.id)
          .sort();

      expect(await options(world.confA)).toEqual([world.pipe.a]);
      expect(await options(world.confRegion)).toEqual(
        sorted(world.pipe.a, world.pipe.b, world.pipe.region)
      );
      expect(await options(world.wide)).toHaveLength(4);

      const simulate = (
        token: string,
        pipelineId: string | null,
        leadId: string | null
      ) =>
        call(simulateRoute, {
          method: "POST",
          path: `${FU}/rules/simulate`,
          body: simulateBody(
            {
              ...emptyValues(),
              taskTitle: "Call the new lead",
              pipelineId: pipelineId ?? ""
            },
            {
              occurredAt: new Date().toISOString(),
              pipelineId: pipelineId ?? "",
              stageCategory: "",
              stageKey: "",
              ownerTenantUserId: world.owner.tenantUserId,
              leadId: leadId ?? ""
            }
          ),
          token
        });

      expect(
        (await simulate(world.confA.token, world.pipe.a, world.lead.a)).status
      ).toBe(200);
      expect(
        (await simulate(world.confA.token, world.pipe.a, world.lead.b)).status
      ).toBe(404);
      expect(
        (await simulate(world.confA.token, world.pipe.b, null)).status
      ).toBe(422);
    });

    test("the rules screen lists and opens only what the viewer covers; an uncovered rule is selectedNotFound like an unknown id", async () => {
      const run = (caller: Caller, selectedRuleId: string | null) =>
        screen(caller, SCREEN.readRules, ({ context, can }) =>
          loadRules({
            context,
            selectedRuleId,
            readGuard: SCREEN.readRules,
            configureGuard: SCREEN.configureRules,
            can
          })
        ) as Promise<any>;
      const missing = await run(world.confA, crypto.randomUUID());

      expect(missing.selectedNotFound).toBe(true);
      expect((await run(world.confA, world.rule.b)).selectedNotFound).toBe(
        true
      );
      expect((await run(world.confA, world.rule.any)).selectedNotFound).toBe(
        true
      );
      expect((await run(world.confA, world.rule.a)).selected).not.toBeNull();
      expect(
        (await run(world.confA, null)).rules.map((r: any) => r.id)
      ).toContain(world.rule.a);
      expect(
        (await run(world.confA, null)).rules.map((r: any) => r.id)
      ).not.toContain(world.rule.b);
    });
  });

  describe("audit follow-ups of #1876", () => {
    test("MEDIUM-1: the tenant-wide settings are written only by a tenant-wide caller (a confined holder of rules.configure is 403 and the row does not change)", async () => {
      const read = async () =>
        (
          (await admin()`SELECT enabled, max_notices_per_recipient_hour AS cap FROM awcms_crm_follow_up_settings WHERE tenant_id = ${world.tenantId}`) as {
            enabled: boolean;
            cap: number;
          }[]
        )[0]!;
      const before = await read();
      const key = nextKey();
      const denied = await call(patchSettingsRoute, {
        method: "PATCH",
        path: `${FU}/settings`,
        body: { enabled: false },
        token: world.confA.token,
        idempotencyKey: key
      });

      expect(denied.status).toBe(403);
      expect(denied.body.error?.code).toBe("ACCESS_DENIED");
      expect(await read()).toEqual(before);

      // Every confined shape is refused, not only an assignment holder.
      for (const caller of [world.confFuture, world.grantOnlyA]) {
        const res = await call(patchSettingsRoute, {
          method: "PATCH",
          path: `${FU}/settings`,
          body: { enabled: false },
          token: caller.token
        });

        expect(res.status).toBe(403);
      }

      expect(await read()).toEqual(before);

      // A tenant-wide caller is unchanged, and a confined caller still READS the
      // switch (it is one boolean and a cap the screens already show).
      expect(
        (
          await call(patchSettingsRoute, {
            method: "PATCH",
            path: `${FU}/settings`,
            body: { maxNoticesPerRecipientHour: 21 },
            token: world.wide.token
          })
        ).status
      ).toBe(200);
      expect((await read()).cap).toBe(21);
      expect(
        (
          await call(getSettingsRoute, {
            path: `${FU}/settings`,
            token: world.confA.token
          })
        ).status
      ).toBe(200);
      await admin()`UPDATE awcms_crm_follow_up_settings SET max_notices_per_recipient_hour = ${before.cap} WHERE tenant_id = ${world.tenantId}`;
    });

    test("MEDIUM-2: eligible-staff accepts pipelineId; a confined caller naming an uncovered pipeline gets 200 [], a covered one only the people eligible for that brand", async () => {
      const staff = async (caller: Caller, query: string) =>
        await call(eligibleStaffRoute, {
          path: `${FU}/rules/eligible-staff`,
          token: caller.token,
          query
        });
      const ids = (res: { body: Envelope }) =>
        (res.body.data.items as { tenantUserId: string }[]).map(
          (i) => i.tenantUserId
        );
      const own = await staff(world.confA, `pipelineId=${world.pipe.a}`);

      expect(own.status).toBe(200);
      expect(ids(own)).toContain(world.confA.tenantUserId);
      expect(ids(own)).toContain(world.wide.tenantUserId);
      expect(ids(own)).not.toContain(world.confB.tenantUserId);

      const other = await staff(world.confA, `pipelineId=${world.pipe.b}`);

      expect(other.status).toBe(200);
      expect(ids(other)).toEqual([]);
      expect(
        ids(await staff(world.confA, `pipelineId=${crypto.randomUUID()}`))
      ).toEqual([]);
      expect((await staff(world.confA, "pipelineId=not-a-uuid")).status).toBe(
        400
      );
      // Unknown parameters are still refused.
      expect((await staff(world.confA, "whatever=1")).status).toBe(400);
      // Without a pipeline the picker is the tenant-wide one, as before.
      expect(ids(await staff(world.wide, "limit=50"))).toContain(
        world.wide.tenantUserId
      );
    });

    test("MEDIUM-2: a confined author naming a person who could not own the pipeline's work gets the 422 of an unknown person, on create and on publish", async () => {
      const withAssignee = (pipelineId: string, user: string) =>
        buildDefinition({
          ...emptyValues(),
          taskTitle: "Call",
          pipelineId,
          assigneeMode: "fixed_user",
          assigneeUser: user
        });
      const create = (code: string, pipelineId: string, user: string) =>
        call(createRuleRoute, {
          method: "POST",
          path: `${FU}/rules`,
          body: {
            code,
            name: code,
            definition: withAssignee(pipelineId, user)
          },
          token: world.confA.token
        });
      const unknown = await create(
        "elig-unknown",
        world.pipe.a,
        crypto.randomUUID()
      );

      expect(unknown.status).toBe(422);
      expect(unknown.body.error?.code).toBe("USER_NOT_FOUND");

      // confB holds no coverage of A: ineligible, answered like an unknown id.
      const ineligible = await create(
        "elig-no",
        world.pipe.a,
        world.confB.tenantUserId
      );

      expect(shape(ineligible)).toEqual(shape(unknown));
      expect(
        (
          (await admin()`SELECT 1 FROM awcms_crm_follow_up_rules WHERE tenant_id = ${world.tenantId} AND code = 'elig-no'`) as unknown[]
        ).length
      ).toBe(0);

      // An eligible colleague (also confined to A) is accepted.
      const fine = await create(
        "elig-yes",
        world.pipe.a,
        world.confA.tenantUserId
      );

      expect(fine.status).toBe(201);

      const publish = await call(publishRuleRoute, {
        method: "POST",
        path: `${FU}/rules/${fine.body.data.id}/revisions`,
        params: { id: fine.body.data.id },
        body: {
          expectedVersion: fine.body.data.version,
          definition: withAssignee(world.pipe.a, world.confB.tenantUserId)
        },
        token: world.confA.token
      });

      expect(shape(publish)).toEqual(shape(unknown));
    });

    test("LOW-5: the revision history is judged revision by revision, not by the capped covered set (a revision on a pipeline beyond the cap is still shown)", async () => {
      // An office and a viewer of their OWN. More than MAX_COVERED_PIPELINES
      // pipelines under one office make a list's covered set a TRUNCATION (the
      // lowest ids, which are random UUIDs), so no other test's caller may sit
      // under it: this used to put 27 pipelines under office A and made every
      // later answer of `confA` depend on where `pipe.a`'s random id fell (the
      // flaky rollback-switch test of #1813).
      const capOffice = (await admin()`
        INSERT INTO awcms_offices (tenant_id, office_code, office_name)
        VALUES (${world.tenantId}, 'branch-cap', 'branch-cap') RETURNING id
      `) as { id: string }[];
      const capViewer = await seedCaller(
        world.tenantId,
        world.owner.tenantUserId,
        "conf-cap",
        { keys: KEYS, assignments: [{ officeId: capOffice[0]!.id }] }
      );
      const created: string[] = [];

      for (let n = 0; n < MAX_COVERED_PIPELINES + 2; n += 1) {
        const res = await call(createPipeline, {
          method: "POST",
          path: "/api/v1/crm-leads/pipelines",
          body: {
            code: `cap-${n}`,
            name: `Cap ${n}`,
            timeZone: "Asia/Jakarta",
            scope: { type: "office", id: capOffice[0]!.id },
            definition: PIPELINE_DEFINITION
          },
          token: world.owner.token
        });

        expect(res.status).toBe(201);
        created.push(res.body.data.id);
      }

      // The viewer covers all of them, but a list sees only the first 25 by id:
      // the highest id is beyond the cap.
      const sortedIds = [...created].sort();
      const beyond = sortedIds.at(-1)!;
      const inside = sortedIds[0]!;
      const rule = await newRule(
        world.tenantId,
        world.owner.tenantUserId,
        "history-beyond-cap",
        definition(beyond)
      );
      const publish = await call(publishRuleRoute, {
        method: "POST",
        path: `${FU}/rules/${rule}/revisions`,
        params: { id: rule },
        body: { expectedVersion: 1, definition: wire(inside) },
        token: world.wide.token
      });

      expect(publish.status).toBe(201);

      const seen = await call(getRuleRoute, {
        path: `${FU}/rules/${rule}`,
        params: { id: rule },
        token: capViewer.token
      });

      expect(seen.status).toBe(200);
      expect(
        seen.body.data.revisions.map((r: any) => r.revisionNumber).sort()
      ).toEqual([1, 2]);
    });

    test("I-1: the stamp trigger resolves the lead only under the writer's own tenant context; another tenant's or no context leaves it NULL", async () => {
      const stamp = async (context: string | null) => {
        const res = await admin().begin(async (tx) => {
          if (context !== null) {
            await tx`SELECT set_config('app.current_tenant_id', ${context}, true)`;
          }

          return (await tx`
            INSERT INTO awcms_crm_follow_up_stop_signals
              (tenant_id, lead_id, kind, source, source_event_id, occurred_at)
            VALUES (${world.tenantId}, ${world.lead.a}, 'converted', 'lead_event',
                    ${crypto.randomUUID()}, now())
            RETURNING pipeline_id
          `) as { pipeline_id: string | null }[];
        });

        return res[0]!.pipeline_id;
      };

      expect(await stamp(world.tenantId)).toBe(world.pipe.a);
      expect(await stamp(crypto.randomUUID())).toBeNull();
      expect(await stamp(null)).toBeNull();
    });
  });

  describe("the impact report (dry run, ADR-0183 section 7)", () => {
    test("counts what each caller would stop seeing, and says nothing about anyone", async () => {
      const report = await inTenant(world.tenantId, (tx) =>
        buildFollowUpScopeImpactReport(
          tx,
          world.tenantId,
          new Date(),
          officeScopeHierarchyPortAdapter
        )
      );

      // Earlier tests close some tasks, so the expectations are read from the
      // database, not hard-coded: the report must agree with a direct count.
      const direct = (await admin()`
        SELECT
          count(*) FILTER (WHERE t.status IN ('open', 'escalated'))::int AS open_total,
          count(*) FILTER (
            WHERE t.status IN ('open', 'escalated')
              AND (t.pipeline_id IS NULL OR p.id IS NULL))::int AS open_unresolved,
          count(*) FILTER (
            WHERE t.status IN ('open', 'escalated') AND p.id IS NOT NULL
              AND p.scope_type IS NULL)::int AS open_wide
        FROM awcms_crm_follow_up_tasks t
        LEFT JOIN awcms_crm_pipelines p
          ON p.tenant_id = t.tenant_id AND p.id = t.pipeline_id
        WHERE t.tenant_id = ${world.tenantId}
      `) as {
        open_total: number;
        open_unresolved: number;
        open_wide: number;
      }[];

      expect(report.openTasks.total).toBe(direct[0]!.open_total);
      expect(report.openTasks.unresolvedRows).toBe(direct[0]!.open_unresolved);
      expect(report.openTasks.tenantWidePipelines).toBe(direct[0]!.open_wide);
      expect(report.openTasks.total).toBe(
        report.openTasks.tenantWidePipelines +
          report.openTasks.scopedPipelines +
          report.openTasks.unresolvedRows
      );
      expect(report.openTasks.scopedPipelines).toBeGreaterThanOrEqual(1);
      // The rule with no pipeline filter acts on every brand: tenant-wide staff only.
      expect(report.activeRules.unresolvedRows).toBeGreaterThanOrEqual(1);
      expect(report.activeRules.scopedPipelines).toBeGreaterThanOrEqual(3);
      // confA, confB, confC, confRegion, confFuture and grantOnlyA are not
      // tenant-wide; `wide` and the owner are.
      expect(report.affectedCallers).toBeGreaterThanOrEqual(5);
      // Every one loses at least what no confined caller can see.
      expect(report.callersLosingSight).toBe(report.affectedCallers);
      expect(report.maxTasksLostByOneCaller).toBeGreaterThanOrEqual(
        direct[0]!.open_unresolved + direct[0]!.open_wide
      );
      expect(report.maxRulesLostByOneCaller).toBeGreaterThanOrEqual(1);
      expect(report.callersNotExamined).toBe(0);

      // Counts only: no person, no task, rule or lead.
      const text = JSON.stringify(report);

      for (const id of [
        world.confA.tenantUserId,
        world.wide.tenantUserId,
        world.owner.tenantUserId,
        world.task.a,
        world.rule.a,
        world.lead.a
      ]) {
        expect(text).not.toContain(id);
      }
    });

    test("it is read-only: no row of the follow-up tables changes while it runs", async () => {
      const count = async () =>
        (
          (await admin()`
            SELECT (SELECT count(*) FROM awcms_crm_follow_up_tasks)
                 + (SELECT count(*) FROM awcms_crm_follow_up_rules)
                 + (SELECT count(*) FROM awcms_crm_follow_up_stop_signals) AS n
          `) as { n: string }[]
        )[0]!.n;
      const before = await count();

      await inTenant(world.tenantId, (tx) =>
        buildFollowUpScopeImpactReport(
          tx,
          world.tenantId,
          new Date(),
          officeScopeHierarchyPortAdapter
        )
      );

      expect(await count()).toBe(before);
    });
  });

  describe("the rollback switch", () => {
    test("CRM_LEADS_SCOPE_ENFORCED=false makes every caller tenant-wide (the shared switch, fail-open) and nothing else changes", async () => {
      process.env.CRM_LEADS_SCOPE_ENFORCED = "false";

      try {
        const res = await call(listTasksRoute, {
          path: `${FU}/tasks`,
          token: world.confA.token,
          query: "limit=100"
        });

        expect(idsOf(res)).toContain(world.task.unknown);
        expect(idsOf(res)).toContain(world.task.b);
      } finally {
        delete process.env.CRM_LEADS_SCOPE_ENFORCED;
      }

      const again = await call(listTasksRoute, {
        path: `${FU}/tasks`,
        token: world.confA.token,
        query: "limit=100"
      });

      expect(idsOf(again)).toEqual(sorted(world.task.a, world.task.a2));
    });
  });
});
