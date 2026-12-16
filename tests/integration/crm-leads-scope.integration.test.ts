/**
 * Business-scope confinement of CRM leads, through the REAL route handlers
 * against a real PostgreSQL, with REAL logins (Issue #1739, ADR-0181).
 *
 * A lead's scope is its pipeline's scope. This file proves, per caller kind
 * (a tenant-wide operator, one confined to an office, one holding a region, one
 * holding a CHILD office, one whose assignment has not started, one holding the
 * key only through a scoped grant):
 *
 *   * every id-addressed route answers ONE `404` for a lead outside the
 *     caller's scope, a lead of a tenant-wide pipeline and an id that does not
 *     exist: same status, same body, same headers (never `403`);
 *   * the decision log keeps the TRUE reason of that refusal, while the caller
 *     sees none of it;
 *   * a replay of an `Idempotency-Key` that once succeeded answers `404` after
 *     the caller lost the scope, and a replay of a refusal answers the same
 *     `404`;
 *   * lists (`GET /leads`, `lookup`, `candidates`, contact-link evidence) are
 *     filtered IN the page query by the covered pipelines: descendant coverage
 *     yes, ancestor never, a not-yet-started assignment covers nothing, the
 *     keyset page and its cursor stay over the filtered set;
 *   * intake names a pipeline whose scope must be covered, a duplicate source
 *     event of a lead the caller may not reach is a uniform `409` without an id;
 *   * merge needs both leads covered, assignment eligibility follows the lead's
 *     scope, the rollback switch OFF restores the old tenant-wide behaviour.
 *
 * Gated on `DATABASE_URL` (harness section Gating).
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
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
import { prepareErasureSession, withMfaFeature } from "./erasure-session";
import { loadAdminScreen } from "../../src/lib/auth/admin-screen";
import { hashPassword } from "../../src/lib/auth/password";
import { hashSessionToken } from "../../src/lib/auth/session-token";
import type { SsrContext } from "../../src/lib/auth/ssr-session";
import {
  loadDeletedLeads,
  loadLeadAnonymize,
  loadLeadConversion,
  loadLeadCreate,
  loadLeadEdit,
  loadLeadMerge
} from "../../src/modules/crm-leads/application/screen-write-loaders";
import {
  loadLeadDetail,
  loadLeadList,
  type CrmLeadsCan,
  type CrmLeadsScreenContext
} from "../../src/modules/crm-leads/application/screen-loaders";
import { CRM_LEADS_GUARDS } from "../../src/modules/crm-leads/domain/crm-leads-constants";
import {
  leadScopeActorFor,
  leadVisible,
  MAX_COVERED_PIPELINES,
  type LeadScopeActor
} from "../../src/modules/crm-leads/application/lead-scope";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { invalidatePolicyCache } from "../../src/modules/identity-access/application/policy-cache";
import { grantRolePolicy } from "../../src/modules/identity-access/application/access-policy-writer";
import { crmLeadsModule } from "../../src/modules/crm-leads/module";
import { buildScopeImpactReport } from "../../src/modules/crm-leads/application/scope-impact-report";
import { officeScopeHierarchyPortAdapter } from "../../src/modules/tenant-admin/application/office-scope-hierarchy-port-adapter";
import { POST as authLogin } from "../../src/pages/api/v1/auth/login";
import { POST as setupInitialize } from "../../src/pages/api/v1/setup/initialize";
import { PATCH as patchSettings } from "../../src/pages/api/v1/crm-leads/settings";
import { POST as createPipeline } from "../../src/pages/api/v1/crm-leads/pipelines/index";
import { POST as publishRevision } from "../../src/pages/api/v1/crm-leads/pipelines/[id]/revisions";
import {
  GET as listLeads,
  POST as createLead
} from "../../src/pages/api/v1/crm-leads/leads/index";
import { GET as stageCountsRoute } from "../../src/pages/api/v1/crm-leads/leads/stage-counts";
import { POST as lookupLeads } from "../../src/pages/api/v1/crm-leads/leads/lookup";
import { POST as mergeLeads } from "../../src/pages/api/v1/crm-leads/leads/merge";
import {
  DELETE as deleteLead,
  GET as getLead,
  PATCH as patchLead
} from "../../src/pages/api/v1/crm-leads/leads/[id]/index";
import { POST as restoreLead } from "../../src/pages/api/v1/crm-leads/leads/[id]/restore";
import { POST as anonymizeLead } from "../../src/pages/api/v1/crm-leads/leads/[id]/anonymize";
import { POST as addTouch } from "../../src/pages/api/v1/crm-leads/leads/[id]/touches";
import { POST as moveLead } from "../../src/pages/api/v1/crm-leads/leads/[id]/move";
import {
  GET as listNotes,
  POST as addNote
} from "../../src/pages/api/v1/crm-leads/leads/[id]/notes/index";
import { DELETE as eraseNote } from "../../src/pages/api/v1/crm-leads/leads/[id]/notes/[noteId]";
import {
  GET as listMilestones,
  POST as recordMilestone
} from "../../src/pages/api/v1/crm-leads/leads/[id]/milestones";
import { POST as createMilestoneType } from "../../src/pages/api/v1/crm-leads/milestone-types/index";
import {
  GET as listExtensions,
  PUT as setExtensions
} from "../../src/pages/api/v1/crm-leads/leads/[id]/extensions";
import { POST as createExtensionField } from "../../src/pages/api/v1/crm-leads/extension-fields/index";
import { POST as assignLead } from "../../src/pages/api/v1/crm-leads/leads/[id]/assign";
import { GET as eligibleOwners } from "../../src/pages/api/v1/crm-leads/leads/[id]/eligible-owners";
import { GET as getCandidates } from "../../src/pages/api/v1/crm-leads/leads/[id]/candidates";
import { POST as convertLead } from "../../src/pages/api/v1/crm-leads/leads/[id]/conversions";
import { POST as manualConvertLead } from "../../src/pages/api/v1/crm-leads/leads/[id]/manual-conversions";
import { POST as reverseConversion } from "../../src/pages/api/v1/crm-leads/conversions/[id]/reverse";
import { POST as revertMerge } from "../../src/pages/api/v1/crm-leads/merges/[id]/revert";
import {
  GET as listLinks,
  POST as recordLink
} from "../../src/pages/api/v1/crm-leads/contact-link-evidence/index";
import { GET as getLink } from "../../src/pages/api/v1/crm-leads/contact-link-evidence/[id]/index";
import { POST as revokeLink } from "../../src/pages/api/v1/crm-leads/contact-link-evidence/[id]/revoke";

const PASSWORD = randomBytes(12).toString("hex") + "-Aa1!";
const BASE = "/api/v1/crm-leads";
const RING_KEY = Buffer.from(
  Array.from({ length: 32 }, (_, i) => (i * 7 + 3) % 251)
).toString("base64");
const HASH_KEY = Buffer.from(
  Array.from({ length: 32 }, (_, i) => (i * 13 + 17) % 251)
).toString("base64");
const ALL_PERMISSIONS = (crmLeadsModule.permissions ?? []).map(
  (p) => `crm_leads.${p.activityCode}.${p.action}`
);
const SHARED_EMAIL = "shared.person@example.test";
/** One hash for every fixture person: the login still verifies it, it is just not recomputed per person. */
let passwordHash: Promise<string> | undefined;
const hashOnce = () => (passwordHash ??= hashPassword(PASSWORD));

type Envelope<T = any> = {
  success: boolean;
  data?: T;
  error?: { code: string; message: string; details?: any };
};

const DEFINITION = {
  initialStageKey: "new",
  stages: [
    { key: "new", name: "New", category: "new" },
    { key: "contacted", name: "Contacted", category: "working" },
    { key: "won", name: "Won", category: "converted" },
    { key: "lost", name: "Lost", category: "lost" }
  ],
  transitions: [
    { from: "new", to: "contacted" },
    { from: "contacted", to: "won" },
    { from: "new", to: "lost", guards: ["reason_required"] }
  ]
};

type Caller = { token: string; tenantUserId: string };
type World = {
  tenantId: string;
  owner: Caller;
  office: { region: string; a: string; b: string; c: string; d: string };
  /** `scratch` (scope C) and `hidden` (scope D) take every MUTATION of these tests, so the read-only expectations on a, b, region and wide stay exact. */
  pipe: {
    a: string;
    b: string;
    region: string;
    wide: string;
    scratch: string;
    hidden: string;
  };
  lead: {
    a: any;
    a2: any;
    b: any;
    b2: any;
    region: any;
    wide: any;
    deletedA: any;
    deletedB: any;
  };
  confC: Caller;
  wide: Caller;
  confA: Caller;
  confB: Caller;
  confRegion: Caller;
  confChild: Caller;
  confFuture: Caller;
  grantOnlyA: Caller;
};

let world: World;
/** The tenant `call` addresses; set before `world` exists, while it is being built. */
let activeTenant = "";
let keyCounter = 0;
let userCounter = 0;
const savedEnv: Record<string, string | undefined> = {};
const admin = () => getHandlerAdminSql();
const nextKey = () => `idem-${(keyCounter += 1)}-${crypto.randomUUID()}`;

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
    headers?: Record<string, string>;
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
    authorization: `Bearer ${options.token}`,
    ...(options.headers ?? {})
  };

  if (key) headers["idempotency-key"] = key;

  return invoke<Envelope<T>>(handler, {
    method: options.method,
    path: options.query ? `${options.path}?${options.query}` : options.path,
    headers,
    body: options.body,
    params: options.params,
    locals: { correlationId: "corr-scope-1739" }
  });
}

async function login(tenantId: string, identifier: string): Promise<string> {
  const res = await invoke<{ data: { token: string } }>(authLogin, {
    method: "POST",
    path: "/api/v1/auth/login",
    headers: {
      "content-type": "application/json",
      "x-awcms-tenant-id": tenantId
    },
    body: { loginIdentifier: identifier, password: PASSWORD },
    cookies: createCookieJar()
  });

  expect(res.status).toBe(200);

  return res.body.data.token;
}

type CallerSpec = {
  /** Keys held through a TENANT-WIDE grant. */
  tenantWideKeys?: readonly string[];
  /** Keys held through a grant confined to this office (a scoped grant). */
  scopedGrant?: { officeId: string; keys: readonly string[] };
  /** Business-scope assignments (office id, and when they start). */
  assignments?: { officeId: string; startsInFuture?: boolean }[];
};

/** A real person: a real password hash and a real login, so the session is what a browser would hold. */
async function seedCaller(
  tenantId: string,
  ownerTenantUserId: string,
  label: string,
  spec: CallerSpec
): Promise<Caller> {
  userCounter += 1;
  const sql = admin();
  const tag = `${label}-${userCounter}`;
  const identifier = `${tag}@example.com`;
  const profile = (await sql`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${tenantId}, 'person', ${`User ${tag}`}) RETURNING id
  `) as { id: string }[];
  const identity = (await sql`
    INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${tenantId}, ${profile[0]!.id}, ${identifier}, ${await hashOnce()}) RETURNING id
  `) as { id: string }[];
  const tenantUser = (await sql`
    INSERT INTO awcms_tenant_users (tenant_id, identity_id)
    VALUES (${tenantId}, ${identity[0]!.id}) RETURNING id
  `) as { id: string }[];
  const tenantUserId = tenantUser[0]!.id;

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

  if (spec.tenantWideKeys && spec.tenantWideKeys.length > 0) {
    const roleId = await roleWith(spec.tenantWideKeys, "wide");

    await withTenantOrThrow(getHandlerDatabaseClient(), tenantId, (tx) =>
      grantRolePolicy(tx, tenantId, {
        tenantUserId,
        roleId,
        grantedByTenantUserId: null,
        reason: "scope fixture"
      })
    );
  }

  if (spec.scopedGrant) {
    const roleId = await roleWith(spec.scopedGrant.keys, "scoped");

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

  return { token: await login(tenantId, identifier), tenantUserId };
}

async function enableTenant(token: string) {
  const res = await call(patchSettings, {
    method: "PATCH",
    path: `${BASE}/settings`,
    body: { enabled: true },
    token
  });

  expect(res.status).toBe(200);
}

async function pipeline(
  token: string,
  code: string,
  scope: { type: string; id: string } | null
): Promise<string> {
  const res = await call(createPipeline, {
    method: "POST",
    path: `${BASE}/pipelines`,
    body: {
      code,
      name: `Pipeline ${code}`,
      timeZone: "Asia/Jakarta",
      ...(scope ? { scope } : {}),
      definition: DEFINITION
    },
    token
  });

  expect(res.status).toBe(201);

  return res.body.data.id;
}

async function lead(
  token: string,
  pipelineId: string,
  name: string,
  email: string | null,
  source: Record<string, unknown> = { kind: "manual" }
): Promise<any> {
  const res = await call(createLead, {
    method: "POST",
    path: `${BASE}/leads`,
    body: {
      pipelineId,
      displayName: name,
      contactPoints: email ? [{ kind: "email", value: email }] : [],
      source
    },
    token
  });

  expect([200, 201]).toContain(res.status);

  return res.body.data;
}

/** What a caller can compare across refusals: status, body and every non-volatile header. */
function shape(res: { status: number; body: unknown; response: Response }) {
  const headers: [string, string][] = [];

  res.response.headers.forEach((value, name) => {
    if (
      !/date|request-id|correlation|server-timing|etag|set-cookie/i.test(name)
    ) {
      headers.push([name, value]);
    }
  });
  headers.sort(([a], [b]) => a.localeCompare(b));

  return { status: res.status, body: res.body, headers };
}

async function buildWorld(): Promise<World> {
  const ownerIdentifier = "crm-scope-owner@example.com";
  const setup = await invoke<{ data: { tenantId: string } }>(setupInitialize, {
    method: "POST",
    path: "/api/v1/setup/initialize",
    headers: { "content-type": "application/json" },
    body: {
      tenantName: "CRM Scope Co",
      tenantCode: "crm-scope",
      officeCode: "hq",
      officeName: "HQ",
      ownerLoginIdentifier: ownerIdentifier,
      ownerPassword: PASSWORD,
      ownerDisplayName: "Owner"
    }
  });

  expect(setup.status).toBe(200);

  const tenantId = setup.body.data.tenantId;

  activeTenant = tenantId;

  const ownerToken = await login(tenantId, ownerIdentifier);
  const ownerRow = (await admin()`
    SELECT tu.id FROM awcms_tenant_users tu
    JOIN awcms_identities i ON i.id = tu.identity_id
    WHERE tu.tenant_id = ${tenantId} AND i.login_identifier = ${ownerIdentifier}
  `) as { id: string }[];
  const owner: Caller = { token: ownerToken, tenantUserId: ownerRow[0]!.id };

  // region -> (a, b); c stands alone.
  const sql = admin();
  const region = (await sql`
    INSERT INTO awcms_offices (tenant_id, office_code, office_name)
    VALUES (${tenantId}, 'region', 'Region') RETURNING id
  `) as { id: string }[];
  const officeIds: Record<string, string> = { region: region[0]!.id };

  for (const [code, parent] of [
    ["branch-a", region[0]!.id],
    ["branch-b", region[0]!.id],
    ["branch-c", null],
    ["branch-d", null]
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
    c: officeIds["branch-c"]!,
    d: officeIds["branch-d"]!
  };

  await enableTenant(owner.token);

  const pipe = {
    a: await pipeline(owner.token, "pipe-a", { type: "office", id: office.a }),
    b: await pipeline(owner.token, "pipe-b", { type: "office", id: office.b }),
    region: await pipeline(owner.token, "pipe-region", {
      type: "office",
      id: office.region
    }),
    wide: await pipeline(owner.token, "pipe-wide", null),
    scratch: await pipeline(owner.token, "pipe-scratch", {
      type: "office",
      id: office.c
    }),
    hidden: await pipeline(owner.token, "pipe-hidden", {
      type: "office",
      id: office.d
    })
  };
  const leads = {
    a: await lead(owner.token, pipe.a, "Lead A", SHARED_EMAIL),
    a2: await lead(owner.token, pipe.a, "Lead A2", "a2@example.test"),
    b: await lead(owner.token, pipe.b, "Lead B", SHARED_EMAIL),
    b2: await lead(owner.token, pipe.b, "Lead B2", "b2@example.test"),
    region: await lead(owner.token, pipe.region, "Lead Region", null),
    wide: await lead(owner.token, pipe.wide, "Lead Wide", null),
    deletedA: await lead(owner.token, pipe.a, "Deleted A", null),
    deletedB: await lead(owner.token, pipe.b, "Deleted B", null)
  };

  for (const gone of [leads.deletedA, leads.deletedB]) {
    const res = await call(deleteLead, {
      method: "DELETE",
      path: `${BASE}/leads/${gone.id}`,
      params: { id: gone.id },
      headers: { "if-match": `"${gone.version}"` },
      token: owner.token
    });

    expect(res.status).toBe(200);
  }

  const mk = (label: string, spec: CallerSpec) =>
    seedCaller(tenantId, owner.tenantUserId, label, spec);

  return {
    tenantId,
    owner,
    office,
    pipe,
    lead: leads,
    wide: await mk("wide", { tenantWideKeys: ALL_PERMISSIONS }),
    confC: await mk("conf-c", {
      tenantWideKeys: ALL_PERMISSIONS,
      assignments: [{ officeId: office.c }]
    }),
    confA: await mk("conf-a", {
      tenantWideKeys: ALL_PERMISSIONS,
      assignments: [{ officeId: office.a }]
    }),
    confB: await mk("conf-b", {
      tenantWideKeys: ALL_PERMISSIONS,
      assignments: [{ officeId: office.b }]
    }),
    confRegion: await mk("conf-region", {
      tenantWideKeys: ALL_PERMISSIONS,
      assignments: [{ officeId: office.region }]
    }),
    // Holds branch A only: the REGION above it is an ANCESTOR, never covered.
    confChild: await mk("conf-child", {
      tenantWideKeys: ALL_PERMISSIONS,
      assignments: [{ officeId: office.a }]
    }),
    // Confined, and what confines them has not started: covers NOTHING.
    confFuture: await mk("conf-future", {
      tenantWideKeys: ALL_PERMISSIONS,
      assignments: [{ officeId: office.a, startsInFuture: true }]
    }),
    // No assignment at all, the keys come only from a grant confined to A.
    grantOnlyA: await mk("grant-a", {
      scopedGrant: { officeId: office.a, keys: ALL_PERMISSIONS }
    })
  };
}

/** One milestone type for the milestone routes to record against (made once, by the owner). */
let scopeMilestoneTypePromise: Promise<string> | undefined;
const scopeMilestoneType = () =>
  (scopeMilestoneTypePromise ??= (async () => {
    const res = await call(createMilestoneType, {
      method: "POST",
      path: `${BASE}/milestone-types`,
      body: { code: "scope-milestone", label: "Scope milestone" },
      token: world.owner.token
    });

    expect(res.status).toBe(201);

    return res.body.data.id as string;
  })());

/** One number extension field for the extension routes to set (declared once, by the owner). */
let scopeExtensionKeyPromise: Promise<string> | undefined;
const scopeExtensionKey = () =>
  (scopeExtensionKeyPromise ??= (async () => {
    const res = await call(createExtensionField, {
      method: "POST",
      path: `${BASE}/extension-fields`,
      body: {
        key: "scope_budget",
        label: "Scope budget",
        type: "number",
        pii: false
      },
      token: world.owner.token
    });

    expect(res.status).toBe(201);

    return res.body.data.key as string;
  })());

/** The id-addressed routes of a lead, each as one call for `(token, leadId)`. */
type IdRoute = {
  name: string;
  run: (token: string, id: string) => ReturnType<typeof call>;
};

const idRoutes = (): IdRoute[] => [
  {
    name: "GET lead",
    run: (token, id) =>
      call(getLead, {
        path: `${BASE}/leads/${id}`,
        params: { id },
        token
      })
  },
  {
    name: "PATCH lead",
    run: (token, id) =>
      call(patchLead, {
        method: "PATCH",
        path: `${BASE}/leads/${id}`,
        params: { id },
        body: { expectedVersion: 1, displayName: "Renamed" },
        token
      })
  },
  {
    name: "DELETE lead",
    run: (token, id) =>
      call(deleteLead, {
        method: "DELETE",
        path: `${BASE}/leads/${id}`,
        params: { id },
        headers: { "if-match": '"1"' },
        token
      })
  },
  {
    name: "restore",
    run: (token, id) =>
      call(restoreLead, {
        method: "POST",
        path: `${BASE}/leads/${id}/restore`,
        params: { id },
        body: { expectedVersion: 1 },
        token
      })
  },
  {
    name: "anonymize",
    run: (token, id) =>
      call(anonymizeLead, {
        method: "POST",
        path: `${BASE}/leads/${id}/anonymize`,
        params: { id },
        token
      })
  },
  {
    name: "touches",
    run: (token, id) =>
      call(addTouch, {
        method: "POST",
        path: `${BASE}/leads/${id}/touches`,
        params: { id },
        body: { source: { kind: "manual" } },
        token
      })
  },
  {
    name: "move",
    run: (token, id) =>
      call(moveLead, {
        method: "POST",
        path: `${BASE}/leads/${id}/move`,
        params: { id },
        body: { expectedVersion: 1, toStageKey: "contacted" },
        token
      })
  },
  {
    name: "assign",
    run: (token, id) =>
      call(assignLead, {
        method: "POST",
        path: `${BASE}/leads/${id}/assign`,
        params: { id },
        body: { expectedVersion: 1, ownerTenantUserId: null },
        token
      })
  },
  {
    name: "candidates",
    run: (token, id) =>
      call(getCandidates, {
        path: `${BASE}/leads/${id}/candidates`,
        params: { id },
        token
      })
  },
  {
    name: "eligible-owners",
    run: (token, id) =>
      call(eligibleOwners, {
        path: `${BASE}/leads/${id}/eligible-owners`,
        params: { id },
        token
      })
  },
  {
    name: "conversions",
    run: (token, id) =>
      call(convertLead, {
        method: "POST",
        path: `${BASE}/leads/${id}/conversions`,
        params: { id },
        body: {
          mode: "authority_confirmed",
          expectedVersion: 1,
          externalCustomerRef: "cust-1",
          evidenceRef: "evidence-1"
        },
        token
      })
  },
  {
    // Issue #1679: the typed extension values are two more id-addressed routes of a lead.
    name: "extensions GET",
    run: (token, id) =>
      call(listExtensions, {
        path: `${BASE}/leads/${id}/extensions`,
        params: { id },
        token
      })
  },
  {
    name: "extensions PUT",
    run: async (token, id) =>
      call(setExtensions, {
        method: "PUT",
        path: `${BASE}/leads/${id}/extensions`,
        params: { id },
        body: { values: { [await scopeExtensionKey()]: 1 } },
        token
      })
  },
  {
    // Issue #1680: the milestones are two more id-addressed routes of a lead.
    name: "milestones GET",
    run: (token, id) =>
      call(listMilestones, {
        path: `${BASE}/leads/${id}/milestones`,
        params: { id },
        token
      })
  },
  {
    name: "milestones POST",
    run: async (token, id) =>
      call(recordMilestone, {
        method: "POST",
        path: `${BASE}/leads/${id}/milestones`,
        params: { id },
        body: { milestoneTypeId: await scopeMilestoneType() },
        token
      })
  },
  {
    // Issue #1677: the staff notes are three more id-addressed routes of a lead.
    name: "notes GET",
    run: (token, id) =>
      call(listNotes, {
        path: `${BASE}/leads/${id}/notes`,
        params: { id },
        token
      })
  },
  {
    name: "notes POST",
    run: (token, id) =>
      call(addNote, {
        method: "POST",
        path: `${BASE}/leads/${id}/notes`,
        params: { id },
        body: { body: "a note" },
        token
      })
  },
  {
    name: "notes DELETE",
    // A real note to erase (the owner writes it where the lead exists), so the
    // only thing that can refuse the call is the lead's business scope.
    run: async (token, id) => {
      const made = await call(addNote, {
        method: "POST",
        path: `${BASE}/leads/${id}/notes`,
        params: { id },
        body: { body: "to erase" },
        token: world.owner.token
      });
      const noteId =
        made.status === 201 ? made.body.data.noteId : crypto.randomUUID();

      return call(eraseNote, {
        method: "DELETE",
        path: `${BASE}/leads/${id}/notes/${noteId}`,
        params: { id, noteId },
        token
      });
    }
  },
  {
    name: "manual-conversions",
    run: (token, id) =>
      call(manualConvertLead, {
        method: "POST",
        path: `${BASE}/leads/${id}/manual-conversions`,
        params: { id },
        body: {
          mode: "authority_unconfirmed",
          expectedVersion: 1,
          evidenceRef: "evidence-2",
          note: "a manual conversion"
        },
        token
      })
  }
];

const pageIds = (res: { body: Envelope }) =>
  (res.body.data.items as { id: string }[]).map((item) => item.id).sort();

/** A fresh lead in the scratch pipeline (scope C): what every MUTATING test acts on. */
const scratchLead = (name: string, source?: Record<string, unknown>) =>
  lead(world.owner.token, world.pipe.scratch, name, null, source);

const suite = integrationEnabled ? describe : describe.skip;
let handlerReady = false;

suite("crm_leads business-scope confinement (Issue #1739, ADR-0181)", () => {
  // ONE world for the whole file (building it costs seven logins): every test
  // that writes acts on leads of the scratch or hidden pipeline, which none of
  // the read-only expectations below cover.
  beforeAll(async () => {
    for (const name of [
      "CRM_LEADS_ENABLED",
      "CRM_LEADS_ENCRYPTION_KEYS",
      "CRM_LEADS_HASH_KEYS",
      "CRM_LEADS_SCOPE_ENFORCED"
    ]) {
      savedEnv[name] = process.env[name];
    }

    handlerReady = await ensureHandlerDatabaseReady();

    if (!handlerReady) return;

    process.env.CRM_LEADS_ENABLED = "true";
    process.env.CRM_LEADS_ENCRYPTION_KEYS = `k1:${RING_KEY}`;
    process.env.CRM_LEADS_HASH_KEYS = `h1:${HASH_KEY}`;
    delete process.env.CRM_LEADS_SCOPE_ENFORCED;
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

  beforeEach(() => {
    delete process.env.CRM_LEADS_SCOPE_ENFORCED;
  });

  describe("one refusal for every id-addressed route", () => {
    test("a lead of another scope, a lead of a tenant-wide pipeline and an unknown id are the SAME 404 on every route, and never 403", async () => {
      const unknown = crypto.randomUUID();

      for (const route of idRoutes()) {
        const other = shape(
          await route.run(world.confA.token, world.lead.b.id)
        );
        const wide = shape(
          await route.run(world.confA.token, world.lead.wide.id)
        );
        const missing = shape(await route.run(world.confA.token, unknown));

        expect(other.status, route.name).toBe(404);
        expect(other.status, route.name).not.toBe(403);
        // Byte for byte: status, body and every non-volatile header.
        expect(other, route.name).toEqual(missing);
        expect(wide, route.name).toEqual(missing);
      }
    });

    test("a caller is not refused on a lead of its own scope (every guard still decides on the merits)", async () => {
      for (const route of idRoutes()) {
        const own = await scratchLead(`Own ${route.name}`);
        const res = await route.run(world.confC.token, own.id);

        // Some of these 4xx on the merits (a conversion needs a converted
        // stage); none of them is the scope's 404.
        expect(
          res.status === 404 && res.body.error?.code === "RESOURCE_NOT_FOUND",
          route.name
        ).toBe(false);
      }
    });

    test("a tenant-wide operator reaches every lead, including a tenant-wide pipeline's", async () => {
      for (const id of [
        world.lead.a.id,
        world.lead.b.id,
        world.lead.region.id,
        world.lead.wide.id
      ]) {
        const res = await call(getLead, {
          path: `${BASE}/leads/${id}`,
          params: { id },
          token: world.wide.token
        });

        expect(res.status).toBe(200);
      }
    });

    test("coverage is exact or descendant: a region holder covers its offices, a CHILD office holder never covers the region", async () => {
      const get = (token: string, id: string) =>
        call(getLead, { path: `${BASE}/leads/${id}`, params: { id }, token });

      // Region covers the region, A and B ...
      for (const id of [
        world.lead.region.id,
        world.lead.a.id,
        world.lead.b.id
      ]) {
        expect((await get(world.confRegion.token, id)).status).toBe(200);
      }
      // ... but not a pipeline with no scope.
      expect(
        (await get(world.confRegion.token, world.lead.wide.id)).status
      ).toBe(404);
      // The child holds A, and the region ABOVE it is an ancestor: refused.
      expect((await get(world.confChild.token, world.lead.a.id)).status).toBe(
        200
      );
      expect(
        (await get(world.confChild.token, world.lead.region.id)).status
      ).toBe(404);
      expect((await get(world.confChild.token, world.lead.b.id)).status).toBe(
        404
      );
    });

    test("an assignment that has not started yet confines and covers nothing", async () => {
      const res = await call(getLead, {
        path: `${BASE}/leads/${world.lead.a.id}`,
        params: { id: world.lead.a.id },
        token: world.confFuture.token
      });

      expect(res.status).toBe(404);

      const list = await call(listLeads, {
        path: `${BASE}/leads`,
        token: world.confFuture.token
      });

      expect(list.status).toBe(200);
      expect(list.body.data.items).toEqual([]);
    });

    test("a caller holding the key only through a scoped grant is confined to that scope and never reaches a tenant-wide pipeline", async () => {
      const get = (id: string) =>
        call(getLead, {
          path: `${BASE}/leads/${id}`,
          params: { id },
          token: world.grantOnlyA.token
        });

      expect((await get(world.lead.a.id)).status).toBe(200);
      expect((await get(world.lead.b.id)).status).toBe(404);
      expect((await get(world.lead.wide.id)).status).toBe(404);

      const list = await call(listLeads, {
        path: `${BASE}/leads`,
        token: world.grantOnlyA.token
      });
      const ids = list.body.data.items.map((item: any) => item.id).sort();

      expect(ids).toEqual([world.lead.a.id, world.lead.a2.id].sort());
    });
  });

  describe("the decision log keeps the true reason", () => {
    test("a refused lead writes a deny row naming the business scope, and the caller's answer names nothing", async () => {
      await admin()`DELETE FROM awcms_abac_decision_logs WHERE tenant_id = ${world.tenantId}`;
      const res = await call(getLead, {
        path: `${BASE}/leads/${world.lead.b.id}`,
        params: { id: world.lead.b.id },
        token: world.confA.token
      });

      expect(res.status).toBe(404);
      expect(JSON.stringify(res.body)).not.toMatch(/scope|policy|deny/i);

      const rows = (await admin()`
        SELECT decision, matched_policy, resource_type
        FROM awcms_abac_decision_logs
        WHERE tenant_id = ${world.tenantId}
          AND tenant_user_id = ${world.confA.tenantUserId}
        ORDER BY created_at
      `) as {
        decision: string;
        matched_policy: string | null;
        resource_type: string | null;
      }[];

      // The route's own allow, then the scope decision's deny with its reason.
      expect(
        rows.some(
          (row) =>
            row.decision === "deny" &&
            row.matched_policy === "business_scope_unresolved" &&
            row.resource_type === "crm_lead"
        )
      ).toBe(true);
    });

    test("a lead of a tenant-wide pipeline is refused with a deny row too (the confined caller holds no tenant-wide scope)", async () => {
      await admin()`DELETE FROM awcms_abac_decision_logs WHERE tenant_id = ${world.tenantId}`;
      const res = await call(getLead, {
        path: `${BASE}/leads/${world.lead.wide.id}`,
        params: { id: world.lead.wide.id },
        token: world.confA.token
      });

      expect(res.status).toBe(404);

      const rows = (await admin()`
        SELECT 1 FROM awcms_abac_decision_logs
        WHERE tenant_id = ${world.tenantId}
          AND tenant_user_id = ${world.confA.tenantUserId}
          AND decision = 'deny' AND matched_policy = 'business_scope_unresolved'
      `) as unknown[];

      expect(rows.length).toBeGreaterThan(0);
    });
  });

  describe("a missing lead costs a confined caller the same decision as a refused one", () => {
    test("an unknown id writes the same kind of deny row, so the shape of the work does not tell which one it was", async () => {
      const count = async () =>
        (
          (await admin()`
            SELECT count(*)::int AS n FROM awcms_abac_decision_logs
            WHERE tenant_id = ${world.tenantId}
              AND tenant_user_id = ${world.confA.tenantUserId}
              AND decision = 'deny' AND resource_type = 'crm_lead'
          `) as { n: number }[]
        )[0]!.n;
      const get = (id: string) =>
        call(getLead, {
          path: `${BASE}/leads/${id}`,
          params: { id },
          token: world.confA.token
        });

      const before = await count();

      expect((await get(world.lead.b.id)).status).toBe(404);

      const afterRefused = await count();

      expect((await get(crypto.randomUUID())).status).toBe(404);

      const afterMissing = await count();

      // One deny row for the refused lead, one for the missing id.
      expect(afterRefused - before).toBe(1);
      expect(afterMissing - afterRefused).toBe(1);
    });
  });

  describe("replay of an Idempotency-Key", () => {
    test("a key that once succeeded answers 404 after the caller lost the scope", async () => {
      const replayer = await seedCaller(
        world.tenantId,
        world.owner.tenantUserId,
        "replayer",
        {
          tenantWideKeys: ALL_PERMISSIONS,
          assignments: [{ officeId: world.office.c }]
        }
      );
      const target = await scratchLead("Replay target");
      const key = nextKey();
      const args = (id: string) => ({
        method: "PATCH",
        path: `${BASE}/leads/${id}`,
        params: { id },
        body: { expectedVersion: 1, displayName: "First rename" },
        token: replayer.token,
        idempotencyKey: key
      });
      const first = await call(patchLead, args(target.id));

      expect(first.status).toBe(200);

      // The scope is taken away (the way the assignment service ends one) and
      // the caller is confined to ANOTHER office: still confined, C is not theirs.
      await admin()`
        UPDATE awcms_business_scope_assignments
        SET status = 'revoked', revoked_at = now(),
            revoked_by_tenant_user_id = ${world.owner.tenantUserId}
        WHERE tenant_id = ${world.tenantId}
          AND tenant_user_id = ${replayer.tenantUserId}
      `;
      await admin()`
        INSERT INTO awcms_business_scope_assignments
          (tenant_id, tenant_user_id, scope_type, scope_id,
           granted_by_tenant_user_id, effective_from)
        VALUES (${world.tenantId}, ${replayer.tenantUserId}, 'office',
                ${world.office.b}, ${world.owner.tenantUserId},
                now() - interval '1 minute')
      `;

      const replay = await call(patchLead, args(target.id));
      const unknown = await call(patchLead, args(crypto.randomUUID()));

      expect(replay.status).toBe(404);
      expect(shape(replay)).toEqual(shape(unknown));
      // The stored success is not served, so the name is not echoed back.
      expect(JSON.stringify(replay.body)).not.toContain("First rename");
    });

    test("a refusal replays as the same 404", async () => {
      const key = nextKey();
      const args = {
        method: "PATCH",
        path: `${BASE}/leads/${world.lead.b.id}`,
        params: { id: world.lead.b.id },
        body: { expectedVersion: 1, displayName: "x" },
        token: world.confA.token,
        idempotencyKey: key
      };
      const first = await call(patchLead, args);
      const second = await call(patchLead, args);

      expect(first.status).toBe(404);
      expect(shape(second)).toEqual(shape(first));
    });
  });

  describe("lists are filtered in the query, never afterwards", () => {
    const ids = (res: { body: Envelope }) =>
      (res.body.data.items as { id: string }[]).map((item) => item.id).sort();

    test("each caller kind sees exactly the leads of the scopes it covers", async () => {
      const list = (token: string) =>
        call(listLeads, { path: `${BASE}/leads`, token });
      const L = world.lead;

      // The tenant-wide operator sees every baseline lead (the scratch and
      // hidden pipelines hold more, written by the mutating tests).
      expect(ids(await list(world.wide.token))).toEqual(
        expect.arrayContaining(
          [L.a.id, L.a2.id, L.b.id, L.b2.id, L.region.id, L.wide.id].sort()
        )
      );
      expect(ids(await list(world.confA.token))).toEqual(
        [L.a.id, L.a2.id].sort()
      );
      expect(ids(await list(world.confB.token))).toEqual(
        [L.b.id, L.b2.id].sort()
      );
      expect(ids(await list(world.confRegion.token))).toEqual(
        [L.a.id, L.a2.id, L.b.id, L.b2.id, L.region.id].sort()
      );
      // Child of the region: A only. The region's own lead is an ancestor's.
      expect(ids(await list(world.confChild.token))).toEqual(
        [L.a.id, L.a2.id].sort()
      );
    });

    test("the keyset page and its cursor run over the filtered set", async () => {
      const seen: string[] = [];
      let cursor: string | null = null;
      let pages = 0;

      do {
        const res: any = await call(listLeads, {
          path: `${BASE}/leads`,
          query: `limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
          token: world.confRegion.token
        });

        expect(res.status).toBe(200);
        seen.push(...res.body.data.items.map((item: any) => item.id));
        cursor = res.body.data.nextCursor;
        pages += 1;
      } while (cursor && pages < 10);

      const L = world.lead;

      // 5 covered leads in pages of 2: 3 pages, no short or empty page in the
      // middle (a post-filter would produce them), and nothing else appears.
      expect(pages).toBe(3);
      expect(seen.sort()).toEqual(
        [L.a.id, L.a2.id, L.b.id, L.b2.id, L.region.id].sort()
      );
    });

    test("a requested pipeline outside the scope is an empty page, like a pipeline with no leads", async () => {
      const outside = await call(listLeads, {
        path: `${BASE}/leads`,
        query: `pipelineId=${world.pipe.b}`,
        token: world.confA.token
      });
      const unknown = await call(listLeads, {
        path: `${BASE}/leads`,
        query: `pipelineId=${crypto.randomUUID()}`,
        token: world.confA.token
      });

      expect(outside.status).toBe(200);
      expect(shape(outside)).toEqual(shape(unknown));
    });

    test("includeDeleted lists the deleted leads of the covered pipelines only", async () => {
      const res = await call(listLeads, {
        path: `${BASE}/leads`,
        query: "includeDeleted=true",
        token: world.confA.token
      });

      expect(ids(res)).toEqual(
        [world.lead.a.id, world.lead.a2.id, world.lead.deletedA.id].sort()
      );
    });

    test("lookup by a contact value finds only the leads of covered pipelines", async () => {
      const find = (token: string) =>
        call(lookupLeads, {
          method: "POST",
          path: `${BASE}/leads/lookup`,
          body: { kind: "email", value: SHARED_EMAIL },
          token,
          idempotencyKey: null
        });
      const asA = await find(world.confA.token);
      const asWide = await find(world.wide.token);

      expect(asWide.status).toBe(200);
      expect(asWide.body.data.items.map((m: any) => m.leadId).sort()).toEqual(
        [world.lead.a.id, world.lead.b.id].sort()
      );
      // The same value sits on a lead of scope B: A must not learn that.
      expect(asA.body.data.items.map((m: any) => m.leadId)).toEqual([
        world.lead.a.id
      ]);
    });

    test("identity candidates exclude a lead of another scope", async () => {
      const asA = await call(getCandidates, {
        path: `${BASE}/leads/${world.lead.a.id}/candidates`,
        params: { id: world.lead.a.id },
        token: world.confA.token
      });
      const asWide = await call(getCandidates, {
        path: `${BASE}/leads/${world.lead.a.id}/candidates`,
        params: { id: world.lead.a.id },
        token: world.wide.token
      });

      expect(asWide.body.data.items.map((c: any) => c.leadId)).toEqual([
        world.lead.b.id
      ]);
      expect(asA.body.data.items).toEqual([]);
    });
  });

  describe("includeDeleted: live rows follow leads.read, deleted rows follow the key that opened it (Issue #1820 L5)", () => {
    test("restore held only through a scoped grant confines the DELETED rows; leads.read, tenant-wide, still decides the live ones", async () => {
      const restorer = await seedCaller(
        world.tenantId,
        world.owner.tenantUserId,
        "restore-grant",
        {
          tenantWideKeys: ["crm_leads.leads.read"],
          scopedGrant: {
            officeId: world.office.a,
            keys: ["crm_leads.leads.restore"]
          }
        }
      );
      const withDeleted = await call(listLeads, {
        path: `${BASE}/leads`,
        query: "includeDeleted=true&limit=100",
        token: restorer.token
      });
      const found = pageIds(withDeleted);

      expect(withDeleted.status).toBe(200);
      // Live: `read` is tenant-wide, so every live lead.
      expect(found).toContain(world.lead.b.id);
      expect(found).toContain(world.lead.wide.id);
      // Deleted: the scope of `restore` (office A) only.
      expect(found).toContain(world.lead.deletedA.id);
      expect(found).not.toContain(world.lead.deletedB.id);
    });

    test("scenario A: leads.read confined to office A, leads.restore tenant-wide: includeDeleted must not open the LIVE leads of the rest of the tenant", async () => {
      const caller = await seedCaller(
        world.tenantId,
        world.owner.tenantUserId,
        "read-a-restore-wide",
        {
          tenantWideKeys: ["crm_leads.leads.restore"],
          scopedGrant: {
            officeId: world.office.a,
            keys: ["crm_leads.leads.read"]
          }
        }
      );
      const plain = await call(listLeads, {
        path: `${BASE}/leads`,
        query: "limit=100",
        token: caller.token
      });
      const withDeleted = await call(listLeads, {
        path: `${BASE}/leads`,
        query: "includeDeleted=true&limit=100",
        token: caller.token
      });
      const found = pageIds(withDeleted);

      expect(pageIds(plain)).toContain(world.lead.a.id);
      expect(pageIds(plain)).not.toContain(world.lead.b.id);
      expect(withDeleted.status).toBe(200);
      // Live rows: exactly what the plain list shows.
      expect(found).toContain(world.lead.a.id);
      expect(found).not.toContain(world.lead.b.id);
      expect(found).not.toContain(world.lead.wide.id);
      expect(found).not.toContain(world.lead.region.id);
      // Deleted rows: `restore` is tenant-wide.
      expect(found).toContain(world.lead.deletedA.id);
      expect(found).toContain(world.lead.deletedB.id);
    });

    test("scenario B: an ABAC deny on leads.read for crm_lead resources is not stepped over by a holder of restore", async () => {
      const caller = await seedCaller(
        world.tenantId,
        world.owner.tenantUserId,
        "read-denied-restore",
        {
          tenantWideKeys: ["crm_leads.leads.read", "crm_leads.leads.restore"],
          assignments: [{ officeId: world.office.a }]
        }
      );
      const code = `test.deny-crm-lead-read-${crypto.randomUUID().slice(0, 8)}`;

      await admin()`
        INSERT INTO awcms_abac_policies
          (tenant_id, policy_code, effect, module_key, activity_code, action,
           conditions, is_dsl_managed, is_active)
        VALUES (${world.tenantId}, ${code}, 'deny', 'crm_leads', 'leads', 'read',
                '{"attr": "resource.resourceType", "op": "eq", "value": "crm_lead"}'::jsonb,
                true, true)
      `;
      invalidatePolicyCache(world.tenantId);

      try {
        const withDeleted = await call(listLeads, {
          path: `${BASE}/leads`,
          query: "includeDeleted=true&limit=100",
          token: caller.token
        });
        const found = pageIds(withDeleted);

        expect(withDeleted.status).toBe(200);
        // The deny covers every scope for `read`: no LIVE lead at all.
        expect(found).not.toContain(world.lead.a.id);
        expect(found).not.toContain(world.lead.a2.id);
        // `restore` is not denied: the deleted lead of the covered office stays.
        expect(found).toContain(world.lead.deletedA.id);
      } finally {
        await admin()`DELETE FROM awcms_abac_policies WHERE tenant_id = ${world.tenantId} AND policy_code = ${code}`;
        invalidatePolicyCache(world.tenantId);
      }
    });
  });

  describe("an ABAC deny of resourceType crm_lead reaches confined callers only (Issue #1820 L2, documented behaviour)", () => {
    test("a tenant-wide caller is answered without the chokepoint being asked; a confined caller is asked", async () => {
      async function probe(caller: Caller, leadId: string) {
        const asked: unknown[] = [];
        const visible = await withTenantOrThrow(
          getHandlerDatabaseClient(),
          world.tenantId,
          async (tx) => {
            const base = leadScopeActorFor({
              tx,
              tenantId: world.tenantId,
              tokenHash: hashSessionToken(caller.token),
              auth: { context: { tenantUserId: caller.tenantUserId } } as never,
              now: new Date(),
              request: new Request("http://localhost/l2"),
              clientAddress: "127.0.0.1"
            });
            const spy: LeadScopeActor = {
              ...base,
              decide: (request, options) => {
                asked.push(request);

                return base.decide(request, options);
              }
            };

            return leadVisible(spy, CRM_LEADS_GUARDS.readLeads, leadId);
          }
        );

        return { visible, asked: asked.length };
      }

      const wide = await probe(world.wide, world.lead.a.id);
      const confined = await probe(world.confA, world.lead.a.id);

      expect(wide).toEqual({ visible: true, asked: 0 });
      expect(confined.visible).toBe(true);
      expect(confined.asked).toBeGreaterThan(0);
    });
  });

  describe("intake", () => {
    const intake = (token: string, pipelineId: string, source: any) =>
      call(createLead, {
        method: "POST",
        path: `${BASE}/leads`,
        body: {
          pipelineId,
          displayName: "Intake",
          contactPoints: [],
          source
        },
        token
      });

    test("the pipeline's scope must be covered; an uncovered, a tenant-wide and an unknown pipeline are one 422", async () => {
      const own = await intake(world.confC.token, world.pipe.scratch, {
        kind: "manual"
      });
      const other = await intake(world.confA.token, world.pipe.b, {
        kind: "manual"
      });
      const wide = await intake(world.confA.token, world.pipe.wide, {
        kind: "manual"
      });
      const unknown = await intake(world.confA.token, crypto.randomUUID(), {
        kind: "manual"
      });

      expect(own.status).toBe(201);
      expect(other.status).toBe(422);
      expect(shape(other)).toEqual(shape(unknown));
      expect(shape(wide)).toEqual(shape(unknown));
    });

    test("a named owner must be able to see the lead: an ineligible, an inactive-or-unknown and a foreign-scope owner are one 422 (Issue #1820 L4)", async () => {
      const withOwner = (token: string, ownerTenantUserId: string) =>
        call(createLead, {
          method: "POST",
          path: `${BASE}/leads`,
          body: {
            pipelineId: world.pipe.scratch,
            displayName: "Owned intake",
            contactPoints: [],
            source: { kind: "manual" },
            ownerTenantUserId
          },
          token
        });
      const ineligible = await withOwner(
        world.owner.token,
        world.confB.tenantUserId
      );
      const unknown = await withOwner(world.owner.token, crypto.randomUUID());
      const eligible = await withOwner(
        world.owner.token,
        world.confC.tenantUserId
      );
      const self = await withOwner(world.confC.token, world.confC.tenantUserId);

      expect(ineligible.status).toBe(422);
      expect(ineligible.body.error?.code).toBe("OWNER_NOT_FOUND");
      expect(shape(ineligible)).toEqual(shape(unknown));
      expect(eligible.status).toBe(201);
      expect(eligible.body.data.ownerTenantUserId).toBe(
        world.confC.tenantUserId
      );
      expect(self.status).toBe(201);
    });

    test("a duplicate source event of a lead the caller may not reach is a uniform 409 with no lead data and no id", async () => {
      const hiddenSource = { kind: "import", externalEventId: "evt-hidden-1" };
      const ownSource = { kind: "import", externalEventId: "evt-own-1" };
      const hidden = await lead(
        world.owner.token,
        world.pipe.hidden,
        "Hidden",
        null,
        hiddenSource
      );
      const own = await lead(
        world.owner.token,
        world.pipe.scratch,
        "Own",
        null,
        ownSource
      );

      // A tenant-wide operator still gets the id (today's behaviour).
      const asWide = await intake(
        world.wide.token,
        world.pipe.scratch,
        hiddenSource
      );

      expect(asWide.status).toBe(200);
      expect(asWide.body.data).toEqual({ id: hidden.id, duplicate: true });

      // The confined caller names a pipeline it covers, with the same event.
      const asC = await intake(
        world.confC.token,
        world.pipe.scratch,
        hiddenSource
      );

      expect(asC.status).toBe(409);
      expect(asC.body.error?.code).toBe("SOURCE_EVENT_ALREADY_RECORDED");
      expect(JSON.stringify(asC.body)).not.toContain(hidden.id);
      expect(asC.body.data).toBeUndefined();

      // The same caller, for a duplicate of a lead it covers, gets the id.
      const asCOwn = await intake(
        world.confC.token,
        world.pipe.scratch,
        ownSource
      );

      expect(asCOwn.status).toBe(200);
      expect(asCOwn.body.data).toEqual({ id: own.id, duplicate: true });
    });
  });

  describe("merge, rollback and assignment", () => {
    const merge = (token: string, survivor: any, absorbed: any) =>
      call(mergeLeads, {
        method: "POST",
        path: `${BASE}/leads/merge`,
        body: {
          survivorLeadId: survivor.id,
          absorbedLeadId: absorbed.id,
          survivorVersion: survivor.version,
          absorbedVersion: absorbed.version,
          note: "reviewed"
        },
        token
      });

    test("both leads must be covered: one outside is the 404 a missing lead gets, even across pipelines", async () => {
      const L = world.lead;
      const mine1 = await scratchLead("Merge 1");
      const mine2 = await scratchLead("Merge 2");
      const missing = { id: crypto.randomUUID(), version: 1 };
      const refused = await merge(world.confC.token, L.b, L.b2);
      const mixed = await merge(world.confC.token, mine1, L.b);
      const unknown = await merge(world.confC.token, missing, mine1);

      expect(refused.status).toBe(404);
      expect(shape(mixed)).toEqual(shape(refused));
      expect(shape(unknown)).toEqual(shape(refused));
      expect((await merge(world.confC.token, mine1, mine2)).status).toBe(201);
    });

    test("a merge of another scope cannot be rolled back; its own can; a missing merge is the same 404", async () => {
      const foreign = await merge(
        world.owner.token,
        await lead(world.owner.token, world.pipe.hidden, "H1", null),
        await lead(world.owner.token, world.pipe.hidden, "H2", null)
      );
      const own = await merge(
        world.owner.token,
        await scratchLead("S1"),
        await scratchLead("S2")
      );

      expect(foreign.status).toBe(201);
      expect(own.status).toBe(201);

      const rollback = (token: string, mergeId: string) =>
        call(revertMerge, {
          method: "POST",
          path: `${BASE}/merges/${mergeId}/revert`,
          params: { id: mergeId },
          token
        });
      const refused = await rollback(
        world.confC.token,
        foreign.body.data.mergeId
      );
      const missing = await rollback(world.confC.token, crypto.randomUUID());

      expect(refused.status).toBe(404);
      expect(shape(refused)).toEqual(shape(missing));
      expect(
        (await rollback(world.confC.token, own.body.data.mergeId)).status
      ).toBe(200);
    });

    test("a conversion of another scope cannot be reversed (the same 404 as a missing conversion)", async () => {
      const hidden = await lead(
        world.owner.token,
        world.pipe.hidden,
        "H3",
        null
      );
      const moved = await call(moveLead, {
        method: "POST",
        path: `${BASE}/leads/${hidden.id}/move`,
        params: { id: hidden.id },
        body: { expectedVersion: hidden.version, toStageKey: "contacted" },
        token: world.owner.token
      });

      expect(moved.status).toBe(200);

      const converted = await call(manualConvertLead, {
        method: "POST",
        path: `${BASE}/leads/${hidden.id}/manual-conversions`,
        params: { id: hidden.id },
        body: {
          mode: "authority_unconfirmed",
          expectedVersion: moved.body.data.version,
          evidenceRef: "evidence-hidden",
          note: "converted by hand",
          toStageKey: "won"
        },
        token: world.owner.token
      });

      expect(converted.status).toBe(201);

      const conversionId = converted.body.data.conversionId as string;
      const reverse = (token: string, id: string) =>
        call(reverseConversion, {
          method: "POST",
          path: `${BASE}/conversions/${id}/reverse`,
          params: { id },
          body: { evidenceRef: "reversal-1", reason: "undo" },
          token
        });
      const refused = await reverse(world.confC.token, conversionId);
      const missing = await reverse(world.confC.token, crypto.randomUUID());

      expect(refused.status).toBe(404);
      expect(shape(refused)).toEqual(shape(missing));
      // A tenant-wide caller reaches it (the 404 above is the scope's).
      expect((await reverse(world.wide.token, conversionId)).status).toBe(200);
    });

    test("the new owner must be able to see the lead: eligibility follows the lead's scope", async () => {
      const assign = (leadId: string, ownerId: string, version = 1) =>
        call(assignLead, {
          method: "POST",
          path: `${BASE}/leads/${leadId}/assign`,
          params: { id: leadId },
          body: { expectedVersion: version, ownerTenantUserId: ownerId },
          token: world.owner.token
        });
      const eligible = async (leadId: string) => {
        const res = await call(eligibleOwners, {
          path: `${BASE}/leads/${leadId}/eligible-owners`,
          params: { id: leadId },
          token: world.owner.token
        });

        return (res.body.data.items as { tenantUserId: string }[]).map(
          (item) => item.tenantUserId
        );
      };

      const forA = await eligible(world.lead.a.id);

      expect(forA).toContain(world.wide.tenantUserId);
      expect(forA).toContain(world.confA.tenantUserId);
      // Holding the region covers the office under it.
      expect(forA).toContain(world.confRegion.tenantUserId);
      expect(forA).not.toContain(world.confB.tenantUserId);
      expect(forA).not.toContain(world.confFuture.tenantUserId);

      // Never a confined person for a tenant-wide pipeline's lead.
      const forWide = await eligible(world.lead.wide.id);

      expect(forWide).toContain(world.wide.tenantUserId);
      expect(forWide).not.toContain(world.confA.tenantUserId);
      expect(forWide).not.toContain(world.confRegion.tenantUserId);

      // The write-time check is the same answer: one 422 for every refusal.
      expect(
        (await assign(world.lead.a.id, world.confB.tenantUserId)).status
      ).toBe(422);
      expect(
        (await assign(world.lead.wide.id, world.confA.tenantUserId)).status
      ).toBe(422);

      const mine = await scratchLead("Assignable");

      expect((await assign(mine.id, world.confC.tenantUserId)).status).toBe(
        200
      );
    });
  });

  describe("contact link evidence", () => {
    async function plantLink(leadId: string): Promise<string> {
      const rows = await admin().begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;

        return (await tx`
          INSERT INTO awcms_contact_link_evidence
            (tenant_id, lead_id, channel_account_id, contact_ref, method,
             provenance_ref, occurred_at, recorded_by)
          VALUES (${world.tenantId}, ${leadId}, ${crypto.randomUUID()},
                  ${`contact-${crypto.randomUUID()}`}, 'first_party_form',
                  'prov-1', now(), ${world.owner.tenantUserId})
          RETURNING id
        `) as { id: string }[];
      });

      return rows[0]!.id;
    }

    test("the list, the read and the revoke follow the lead's scope; another scope's link is a missing link", async () => {
      const linkC = await plantLink((await scratchLead("Link C")).id);
      const linkB = await plantLink(world.lead.b.id);
      const linkW = await plantLink(world.lead.wide.id);
      const listIds = async (token: string) =>
        (
          (
            await call(listLinks, {
              path: `${BASE}/contact-link-evidence`,
              token
            })
          ).body.data.items as { id: string }[]
        ).map((l) => l.id);
      const asC = await listIds(world.confC.token);
      const asWide = await listIds(world.wide.token);

      expect(asC).toContain(linkC);
      expect(asC).not.toContain(linkB);
      expect(asC).not.toContain(linkW);
      expect(asWide).toEqual(expect.arrayContaining([linkC, linkB, linkW]));

      const read = (id: string) =>
        call(getLink, {
          path: `${BASE}/contact-link-evidence/${id}`,
          params: { id },
          token: world.confC.token
        });
      const revoke = (id: string) =>
        call(revokeLink, {
          method: "POST",
          path: `${BASE}/contact-link-evidence/${id}/revoke`,
          params: { id },
          body: { reason: "wrong_person" },
          token: world.confC.token
        });
      const missing = crypto.randomUUID();

      expect((await read(linkC)).status).toBe(200);
      expect(shape(await read(linkB))).toEqual(shape(await read(missing)));
      expect(shape(await read(linkW))).toEqual(shape(await read(missing)));
      expect(shape(await revoke(linkB))).toEqual(shape(await revoke(missing)));
      expect((await revoke(linkB)).status).toBe(404);
      expect((await revoke(linkC)).status).toBe(200);
    });

    test("recording a link on a lead of another scope is the 404 an unknown lead gets", async () => {
      const record = (leadId: string) =>
        call(recordLink, {
          method: "POST",
          path: `${BASE}/contact-link-evidence`,
          body: {
            leadId,
            channelAccountId: crypto.randomUUID(),
            contactRef: "ref-1",
            method: "first_party_form",
            provenanceRef: "prov-1",
            occurredAt: new Date().toISOString()
          },
          token: world.confA.token
        });
      const refused = await record(world.lead.b.id);
      const missing = await record(crypto.randomUUID());

      expect(refused.status).toBe(404);
      expect(shape(refused)).toEqual(shape(missing));
    });
  });

  describe("a scope that cannot be resolved, and a caller with more scopes than the cap", () => {
    test("an office that stops resolving makes its pipeline's leads invisible to confined callers (fail-closed), and to nobody who is tenant-wide", async () => {
      const office = (await admin()`
        INSERT INTO awcms_offices (tenant_id, office_code, office_name)
        VALUES (${world.tenantId}, 'unresolved-u', 'Unresolved U') RETURNING id
      `) as { id: string }[];
      const officeId = office[0]!.id;
      const holder = await seedCaller(
        world.tenantId,
        world.owner.tenantUserId,
        "holder-u",
        {
          tenantWideKeys: ALL_PERMISSIONS,
          assignments: [{ officeId }]
        }
      );
      const pipelineId = await pipeline(world.owner.token, "pipe-u", {
        type: "office",
        id: officeId
      });
      const inU = await lead(world.owner.token, pipelineId, "In U", null);
      const get = (token: string) =>
        call(getLead, {
          path: `${BASE}/leads/${inU.id}`,
          params: { id: inU.id },
          token
        });
      const list = async (token: string) =>
        (
          (await call(listLeads, { path: `${BASE}/leads`, token })).body.data
            .items as { id: string }[]
        ).map((item) => item.id);

      // While the office resolves, the holder reaches it.
      expect((await get(holder.token)).status).toBe(200);
      expect(await list(holder.token)).toContain(inU.id);

      await admin()`
        UPDATE awcms_offices SET status = 'inactive'
        WHERE tenant_id = ${world.tenantId} AND id = ${officeId}
      `;

      try {
        // The assignment row is still active, yet the scope no longer resolves.
        expect((await get(holder.token)).status).toBe(404);
        expect(await list(holder.token)).not.toContain(inU.id);
        // Tenant-wide callers are not confined by a scope at all.
        expect((await get(world.wide.token)).status).toBe(200);
        expect(await list(world.wide.token)).toContain(inU.id);
      } finally {
        await admin()`
          UPDATE awcms_offices SET status = 'active'
          WHERE tenant_id = ${world.tenantId} AND id = ${officeId}
        `;
      }

      expect((await get(holder.token)).status).toBe(200);
    });

    test("a list covers at most MAX_COVERED_PIPELINES pipelines and writes no ALLOW row for its probes, while a single lead still logs (Issue #1820 M2)", async () => {
      const sql = admin();
      const count = MAX_COVERED_PIPELINES + 5;
      const caller = await seedCaller(
        world.tenantId,
        world.owner.tenantUserId,
        "many",
        { tenantWideKeys: ALL_PERMISSIONS }
      );
      const made: { pipelineId: string; leadId: string }[] = [];

      for (let index = 0; index < count; index += 1) {
        const office = (await sql`
          INSERT INTO awcms_offices (tenant_id, office_code, office_name)
          VALUES (${world.tenantId}, ${`many-${index}`}, ${`Many ${index}`})
          RETURNING id
        `) as { id: string }[];

        await sql`
          INSERT INTO awcms_business_scope_assignments
            (tenant_id, tenant_user_id, scope_type, scope_id,
             granted_by_tenant_user_id, effective_from)
          VALUES (${world.tenantId}, ${caller.tenantUserId}, 'office', ${office[0]!.id},
                  ${world.owner.tenantUserId}, now() - interval '1 minute')
        `;

        const pipelineId = await pipeline(
          world.owner.token,
          `pipe-many-${index}`,
          { type: "office", id: office[0]!.id }
        );
        const made1 = await lead(
          world.owner.token,
          pipelineId,
          `Many ${index}`,
          null
        );

        made.push({ pipelineId, leadId: made1.id });
      }

      // `ORDER BY (archived), p.id LIMIT cap`: the covered set is the lowest active ids.
      const sorted = [...made].sort((x, y) =>
        x.pipelineId.localeCompare(y.pipelineId)
      );
      // The three lowest ids are ARCHIVED: archived pipelines sort after active
      // ones, so the cut falls on them first and the active ones stay listed.
      const archived = sorted.slice(0, 3);

      await sql`
        UPDATE awcms_crm_pipelines SET status = 'archived'
        WHERE tenant_id = ${world.tenantId}
          AND id IN ${sql(archived.map((row) => row.pipelineId))}
      `;

      const active = sorted.slice(3);
      const inside = active.slice(0, MAX_COVERED_PIPELINES);
      const beyond = [...active.slice(MAX_COVERED_PIPELINES), ...archived];

      await sql`DELETE FROM awcms_abac_decision_logs WHERE tenant_id = ${world.tenantId}`;

      const lines: string[] = [];
      const spy = spyOn(console, "log").mockImplementation((...args) => {
        lines.push(args.map(String).join(" "));
      });
      let page: Awaited<ReturnType<typeof call>>;

      try {
        page = await call(listLeads, {
          path: `${BASE}/leads`,
          query: "limit=100",
          token: caller.token
        });
      } finally {
        spy.mockRestore();
      }

      // The truncation is said ONCE per request, with the tenant and the cap and
      // nothing about a person.
      const warnings = lines.filter((line) =>
        line.includes("crm_leads.scope.covered_truncated")
      );

      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain(world.tenantId);

      // A NAMED pipeline beyond the cap is decided directly and is listed.
      const named = await call(listLeads, {
        path: `${BASE}/leads`,
        query: `limit=100&pipelineId=${beyond[0]!.pipelineId}`,
        token: caller.token
      });

      expect(pageIds(named)).toEqual([beyond[0]!.leadId]);
      // ...and the per-stage counts of that named pipeline are exact too.
      const counts = await call(stageCountsRoute, {
        path: `${BASE}/leads/stage-counts`,
        query: `pipelineId=${beyond[0]!.pipelineId}`,
        token: caller.token
      });

      expect(counts.body.data.total).toBe(1);

      // Another scope's pipeline named by the same caller is an empty page.
      const foreign = await call(listLeads, {
        path: `${BASE}/leads`,
        query: `limit=100&pipelineId=${world.pipe.b}`,
        token: caller.token
      });

      expect(pageIds(foreign)).toEqual([]);

      expect(page.status).toBe(200);
      expect(pageIds(page)).toEqual(inside.map((row) => row.leadId).sort());
      expect(pageIds(page)).toHaveLength(MAX_COVERED_PIPELINES);

      const listed = (await sql`
        SELECT decision FROM awcms_abac_decision_logs
        WHERE tenant_id = ${world.tenantId}
          AND tenant_user_id = ${caller.tenantUserId}
          AND resource_type = 'crm_lead'
      `) as { decision: string }[];

      // The candidate probes of the list are quiet; no deny is hidden either.
      expect(listed.filter((row) => row.decision === "allow")).toHaveLength(0);

      // A lead beyond the cap opens by id, and THAT decision is logged.
      await sql`DELETE FROM awcms_abac_decision_logs WHERE tenant_id = ${world.tenantId}`;
      const single = await call(getLead, {
        path: `${BASE}/leads/${beyond[0]!.leadId}`,
        params: { id: beyond[0]!.leadId },
        token: caller.token
      });
      const logged = (await sql`
        SELECT decision FROM awcms_abac_decision_logs
        WHERE tenant_id = ${world.tenantId}
          AND tenant_user_id = ${caller.tenantUserId}
          AND resource_type = 'crm_lead'
      `) as { decision: string }[];

      expect(single.status).toBe(200);
      expect(logged.filter((row) => row.decision === "allow").length).toBe(1);
    });

    test("past 200 held scopes a LIST is truncated, which only HIDES leads: the scope beyond the cap is not listed, nothing extra is", async () => {
      const sql = admin();
      const target = "ffffffff-ffff-4fff-8fff-ffffffffffff";

      await sql`
        INSERT INTO awcms_offices (id, tenant_id, office_code, office_name)
        SELECT ('00000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid,
               ${world.tenantId}, 'cap-' || n, 'Cap ' || n
        FROM generate_series(1, 205) AS n
      `;
      await sql`
        INSERT INTO awcms_offices (id, tenant_id, office_code, office_name)
        VALUES (${target}, ${world.tenantId}, 'cap-target', 'Cap target')
      `;

      const heavy = await seedCaller(
        world.tenantId,
        world.owner.tenantUserId,
        "heavy",
        { tenantWideKeys: ALL_PERMISSIONS }
      );

      // 206 started assignments: 205 sequential offices and the target, whose
      // id sorts LAST, so it is the one beyond the cap of 200.
      await sql`
        INSERT INTO awcms_business_scope_assignments
          (tenant_id, tenant_user_id, scope_type, scope_id,
           granted_by_tenant_user_id, effective_from)
        SELECT ${world.tenantId}, ${heavy.tenantUserId}, 'office', o.id,
               ${world.owner.tenantUserId}, now() - interval '1 minute'
        FROM awcms_offices o
        WHERE o.tenant_id = ${world.tenantId}
          AND (o.office_code LIKE 'cap-%')
      `;

      const inside = await lead(
        world.owner.token,
        await pipeline(world.owner.token, "pipe-cap-in", {
          type: "office",
          id: "00000000-0000-4000-8000-000000000001"
        }),
        "Inside the cap",
        null
      );
      const beyond = await lead(
        world.owner.token,
        await pipeline(world.owner.token, "pipe-cap-out", {
          type: "office",
          id: target
        }),
        "Beyond the cap",
        null
      );
      const seen = (
        (await call(listLeads, { path: `${BASE}/leads`, token: heavy.token }))
          .body.data.items as { id: string }[]
      ).map((item) => item.id);

      expect(seen).toContain(inside.id);
      expect(seen).not.toContain(beyond.id);
      // Nothing else appears: the covered set is the one pipeline.
      expect(seen).toEqual([inside.id]);
      // The cap bounds LISTS. A single lead is decided by the chokepoint itself
      // (every held scope is a fact there), so a caller who really holds the
      // scope can still open the lead by its id: truncation never refuses
      // someone who holds it by id and never shows anyone more.
      expect(
        (
          await call(getLead, {
            path: `${BASE}/leads/${beyond.id}`,
            params: { id: beyond.id },
            token: heavy.token
          })
        ).status
      ).toBe(200);
    });
  });

  describe("the admin screens answer like the endpoints behind them", () => {
    /** Runs a loader the way the pages do: the real `loadAdminScreen`, one transaction, the viewer's own session. */
    async function screen<T>(
      caller: Caller,
      entry: {
        moduleKey: string;
        activityCode: string;
        action:
          | "read"
          | "update"
          | "delete"
          | "anonymize"
          | "restore"
          | "create"
          | "manage";
      },
      run: (input: {
        context: CrmLeadsScreenContext;
        can: CrmLeadsCan;
      }) => Promise<T>
    ): Promise<T> {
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
              me: auth.context.tenantUserId,
              tokenHash,
              auth,
              now: new Date(),
              request: new Request("http://localhost/screen"),
              clientAddress: undefined
            },
            can
          }),
        onError: (error) => {
          throw error;
        }
      });

      expect(outcome.state).toBe("allowed");

      return (outcome as { data: T }).data;
    }

    const G = CRM_LEADS_GUARDS;

    test("the list shows a confined viewer the covered pipelines' leads and pipelines only", async () => {
      const asA = (await screen(world.confA, G.readLeads, ({ context, can }) =>
        loadLeadList({
          context,
          filters: {},
          configureGuard: G.configurePipelines,
          can
        })
      )) as any;
      const asWide = (await screen(
        world.wide,
        G.readLeads,
        ({ context, can }) =>
          loadLeadList({
            context,
            filters: {},
            configureGuard: G.configurePipelines,
            can
          })
      )) as any;

      expect(asA.leads.map((l: any) => l.id).sort()).toEqual(
        [world.lead.a.id, world.lead.a2.id].sort()
      );
      expect(asA.pipelines.map((p: any) => p.id)).toEqual([world.pipe.a]);
      expect(asWide.leads.length).toBeGreaterThanOrEqual(6);
      expect(asWide.pipelines.length).toBeGreaterThanOrEqual(4);
    });

    test("the detail, edit, merge, conversion and erasure screens say `found: false` for another scope, exactly like an unknown id", async () => {
      const unknown = crypto.randomUUID();
      const detail = (id: string) =>
        screen(world.confA, G.readLeads, ({ context, can }) =>
          loadLeadDetail({
            context,
            leadId: id,
            moveGuard: G.moveLeads,
            assignGuard: G.assignLeads,
            can
          })
        );
      const edit = (id: string) =>
        screen(world.confA, G.updateLeads, ({ context, can }) =>
          loadLeadEdit({
            context,
            leadId: id,
            deleteGuard: G.deleteLeads,
            anonymizeGuard: G.anonymizeLeads,
            can
          })
        );
      const merge = (id: string) =>
        screen(world.confA, G.manageMerges, ({ context }) =>
          loadLeadMerge({ context, leadId: id })
        );
      const conversion = (id: string) =>
        screen(world.confA, G.readLeads, ({ context, can }) =>
          loadLeadConversion({
            context,
            leadId: id,
            approveGuard: G.confirmConversions,
            manualGuard: G.manualConversions,
            can
          })
        );
      const anonymize = async (id: string) => {
        // The erasure screen needs an enrolled holder (Issue #1868, ADR-0141).
        await prepareErasureSession(world.confA.token);

        return withMfaFeature(() =>
          screen(world.confA, G.anonymizeLeads, ({ context }) =>
            loadLeadAnonymize({ context, leadId: id })
          )
        );
      };

      for (const [name, run] of [
        ["detail", detail],
        ["edit", edit],
        ["merge", merge],
        ["conversion", conversion],
        ["anonymize", anonymize]
      ] as const) {
        const refused = await run(world.lead.b.id);
        const wide = await run(world.lead.wide.id);
        const missing = await run(unknown);

        expect(refused, name).toEqual({ enabled: true, found: false });
        expect(wide, name).toEqual(missing);
        expect(refused, name).toEqual(missing);
        // The covered lead is found.
        expect(((await run(world.lead.a.id)) as any).found, name).toBe(true);
      }
    });

    test("the affordances follow the scope too: a tenant-wide viewer gets them on any lead, a confined one only on a covered lead", async () => {
      const detail = (caller: Caller, id: string) =>
        screen(caller, G.readLeads, ({ context, can }) =>
          loadLeadDetail({
            context,
            leadId: id,
            moveGuard: G.moveLeads,
            assignGuard: G.assignLeads,
            can
          })
        ) as Promise<any>;

      expect((await detail(world.confA, world.lead.a.id)).canMove).toBe(true);
      expect((await detail(world.wide, world.lead.wide.id)).canMove).toBe(true);
      // The lead of another scope is not found at all, so there is nothing to act on.
      expect((await detail(world.confA, world.lead.b.id)).found).toBe(false);
    });

    test("the deleted list and the new-lead form offer a confined viewer only what is theirs", async () => {
      const deleted = (await screen(
        world.confA,
        G.restoreLeads,
        ({ context }) => loadDeletedLeads({ context })
      )) as any;
      const create = (await screen(world.confA, G.createLeads, ({ context }) =>
        loadLeadCreate({ context })
      )) as any;

      expect(deleted.leads.map((l: any) => l.id)).toEqual([
        world.lead.deletedA.id
      ]);
      expect(create.pipelines.map((p: any) => p.id)).toEqual([world.pipe.a]);
    });
  });

  describe("the catalogues are tenant-wide configuration (audit M3)", () => {
    test("every kind of confined caller is refused on the milestone-type and extension-field writes, and a tenant-wide caller is not", async () => {
      const confined = [
        ["confA", world.confA],
        ["confB", world.confB],
        ["confFuture (nothing covered yet)", world.confFuture],
        ["grantOnlyA (the key only through a scoped grant)", world.grantOnlyA],
        ["confC", world.confC]
      ] as const;

      for (const [name, person] of confined) {
        const milestone = await call(createMilestoneType, {
          method: "POST",
          path: `${BASE}/milestone-types`,
          body: { code: "confined-try", label: "Try" },
          token: person.token
        });
        const extension = await call(createExtensionField, {
          method: "POST",
          path: `${BASE}/extension-fields`,
          body: {
            key: "confined_try",
            label: "Try",
            type: "number",
            pii: false
          },
          token: person.token
        });

        expect(milestone.status, name).toBe(403);
        expect(milestone.body.error?.code, name).toBe("ACCESS_DENIED");
        expect(extension.status, name).toBe(403);
        expect(extension.body.error?.code, name).toBe("ACCESS_DENIED");
      }

      const written = (await admin()`
        SELECT
          (SELECT count(*)::int FROM awcms_crm_milestone_types
            WHERE tenant_id = ${world.tenantId} AND code = 'confined-try') AS milestones,
          (SELECT count(*)::int FROM awcms_crm_extension_fields
            WHERE tenant_id = ${world.tenantId} AND key = 'confined_try') AS extensions
      `) as { milestones: number; extensions: number }[];

      expect(written[0]).toEqual({ milestones: 0, extensions: 0 });
      expect(
        (
          await call(createMilestoneType, {
            method: "POST",
            path: `${BASE}/milestone-types`,
            body: { code: "wide-try", label: "Try" },
            token: world.wide.token
          })
        ).status
      ).toBe(201);
    });
  });

  describe("the rollback switch", () => {
    test("CRM_LEADS_SCOPE_ENFORCED=false restores tenant-wide access for every caller (fail-open, and the only thing it changes)", async () => {
      process.env.CRM_LEADS_SCOPE_ENFORCED = "false";

      const list = await call(listLeads, {
        path: `${BASE}/leads`,
        token: world.confA.token
      });
      const other = await call(getLead, {
        path: `${BASE}/leads/${world.lead.b.id}`,
        params: { id: world.lead.b.id },
        token: world.confA.token
      });

      expect(list.body.data.items.length).toBeGreaterThanOrEqual(6);
      expect(other.status).toBe(200);

      // Any value but the exact string `false` keeps the confinement ON.
      process.env.CRM_LEADS_SCOPE_ENFORCED = "0";

      const typo = await call(getLead, {
        path: `${BASE}/leads/${world.lead.b.id}`,
        params: { id: world.lead.b.id },
        token: world.confA.token
      });

      expect(typo.status).toBe(404);
    });
  });

  describe("the impact report (dry run)", () => {
    test("counts who would lose sight of leads, and says nothing about anyone", async () => {
      // A pipeline whose scope the hierarchy port cannot resolve (only `office`
      // does): its leads would be visible to NO confined caller.
      await admin().begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`
          INSERT INTO awcms_crm_pipelines
            (tenant_id, code, name, scope_type, scope_id, current_revision_number)
          VALUES (${world.tenantId}, 'pipe-brand', 'Brand pipeline', 'brand',
                  ${crypto.randomUUID()}, 1)
        `;
      });

      const report = await withTenantOrThrow(
        getHandlerDatabaseClient(),
        world.tenantId,
        (tx) =>
          buildScopeImpactReport(
            tx,
            world.tenantId,
            new Date(),
            officeScopeHierarchyPortAdapter
          )
      );

      expect(report.leadsOfTenantWidePipelines).toBeGreaterThanOrEqual(1);
      expect(report.leadsOfScopedPipelines).toBeGreaterThanOrEqual(5);
      expect(report.pipelinesWithUnresolvedScope).toBe(1);
      // confA, confB, confRegion, confChild, confFuture, grantOnlyA, confC (and
      // the replayer the replay test added) are not tenant-wide; `wide` and the
      // owner are.
      expect(report.affectedCallers).toBeGreaterThanOrEqual(7);
      // Every one of them loses at least the tenant-wide pipeline's lead.
      expect(report.callersLosingSight).toBe(report.affectedCallers);
      expect(report.maxLeadsLostByOneCaller).toBeGreaterThanOrEqual(
        report.leadsOfTenantWidePipelines
      );
      expect(report.callersNotExamined).toBe(0);

      // Counts only: no person, no id of one, no contact value.
      const text = JSON.stringify(report);

      for (const person of [world.confA, world.wide, world.owner]) {
        expect(text).not.toContain(person.tenantUserId);
      }

      expect(text).not.toContain(SHARED_EMAIL);
      expect(text).not.toContain("example.com");
    });
  });

  describe("publishing a pipeline revision follows the pipeline's scope (audit HIGH-1, #1814)", () => {
    // The revision that removes the stage every fresh lead starts in.
    const WITHOUT_NEW = {
      initialStageKey: "contacted",
      stages: [
        { key: "contacted", name: "Contacted", category: "working" },
        { key: "won", name: "Won", category: "converted" },
        { key: "lost", name: "Lost", category: "lost" }
      ],
      transitions: [{ from: "contacted", to: "won" }]
    };

    async function pipelineWithLeads(
      code: string,
      scope: { type: string; id: string } | null,
      count: number
    ) {
      const id = await pipeline(world.owner.token, code, scope);

      for (let i = 0; i < count; i += 1) {
        await lead(world.owner.token, id, `${code} lead ${i}`, null);
      }

      return id;
    }

    const publish = (
      token: string,
      id: string,
      stageMigrations: Record<string, string> | undefined,
      idempotencyKey?: string
    ) =>
      call(publishRevision, {
        method: "POST",
        path: `${BASE}/pipelines/${id}/revisions`,
        params: { id },
        body: {
          expectedVersion: 1,
          definition: WITHOUT_NEW,
          ...(stageMigrations ? { stageMigrations } : {})
        },
        token,
        ...(idempotencyKey ? { idempotencyKey } : {})
      });

    /** What a publish must NOT have touched: the stage, the version and the transition rows of every lead of the pipeline. */
    async function leadState(pipelineId: string) {
      const rows = (await admin()`
        SELECT l.stage_key, l.version,
               (SELECT count(*)::int FROM awcms_crm_lead_transitions t
                WHERE t.tenant_id = l.tenant_id AND t.lead_id = l.id) AS transitions
        FROM awcms_crm_leads l
        WHERE l.tenant_id = ${world.tenantId} AND l.pipeline_id = ${pipelineId}
        ORDER BY l.id
      `) as { stage_key: string; version: number; transitions: number }[];

      return rows.map((row) => ({ ...row }));
    }

    test("a caller confined to office A cannot publish a revision of office B's pipeline: the same 404 an unknown pipeline gets, no stageKeys, nothing moved", async () => {
      const other = await pipelineWithLeads(
        "rev-b",
        { type: "office", id: world.office.b },
        3
      );
      const before = await leadState(other);

      expect(before).toHaveLength(3);

      const unknown = crypto.randomUUID();
      const missing = shape(
        await publish(world.confA.token, unknown, undefined)
      );

      expect(missing.status).toBe(404);

      // Without a mapping: the leak was a `409 STAGES_IN_USE` naming `new`.
      const unmapped = await publish(world.confA.token, other, undefined);

      expect(unmapped.status).toBe(404);
      expect(unmapped.body.error?.code).toBe("RESOURCE_NOT_FOUND");
      expect(JSON.stringify(unmapped.body)).not.toContain("stageKeys");
      expect(JSON.stringify(unmapped.body)).not.toContain("STAGES_IN_USE");
      expect(shape(unmapped)).toEqual(missing);

      // With a mapping: the leak was a `201 migratedLeadCount: 3`.
      const mapped = await publish(world.confA.token, other, {
        new: "contacted"
      });

      expect(mapped.status).toBe(404);
      expect(JSON.stringify(mapped.body)).not.toContain("migratedLeadCount");
      expect(shape(mapped)).toEqual(missing);

      // No lead of office B moved, no revision was written, no transition row.
      expect(await leadState(other)).toEqual(before);

      const revisions = (await admin()`
        SELECT count(*)::int AS n FROM awcms_crm_pipeline_revisions
        WHERE tenant_id = ${world.tenantId} AND pipeline_id = ${other}
      `) as { n: number }[];

      expect(revisions[0]!.n).toBe(1);
    });

    test("a confined caller cannot publish a revision of a TENANT-WIDE pipeline, and the refusal is the same 404", async () => {
      const wide = await pipelineWithLeads("rev-wide", null, 2);
      const before = await leadState(wide);
      const missing = shape(
        await publish(world.confA.token, crypto.randomUUID(), {
          new: "contacted"
        })
      );
      const refused = await publish(world.confA.token, wide, {
        new: "contacted"
      });

      expect(refused.status).toBe(404);
      expect(shape(refused)).toEqual(missing);
      expect(await leadState(wide)).toEqual(before);
    });

    test("a refusal replays as the same 404 (the decision is made before the idempotent runner)", async () => {
      const other = await pipelineWithLeads(
        "rev-replay",
        { type: "office", id: world.office.b },
        1
      );
      const key = nextKey();
      const first = await publish(
        world.confA.token,
        other,
        { new: "contacted" },
        key
      );
      const again = await publish(
        world.confA.token,
        other,
        { new: "contacted" },
        key
      );

      expect(first.status).toBe(404);
      expect(shape(again)).toEqual(shape(first));
    });

    test("the caller still publishes the pipeline of its OWN scope, and the leads move", async () => {
      const own = await pipelineWithLeads(
        "rev-own",
        { type: "office", id: world.office.a },
        2
      );
      const res = await publish(world.confA.token, own, { new: "contacted" });

      expect(res.status).toBe(201);
      expect(res.body.data.migratedLeadCount).toBe(2);
      expect(
        (await leadState(own)).every((r) => r.stage_key === "contacted")
      ).toBe(true);
    });

    test("a tenant-wide operator publishes any pipeline's revision, a tenant-wide pipeline's included", async () => {
      const wide = await pipelineWithLeads("rev-wide-op", null, 1);
      const scoped = await pipelineWithLeads(
        "rev-scoped-op",
        { type: "office", id: world.office.b },
        1
      );

      for (const id of [wide, scoped]) {
        const res = await publish(world.wide.token, id, { new: "contacted" });

        expect(res.status).toBe(201);
        expect(res.body.data.migratedLeadCount).toBe(1);
      }
    });
  });

  // Keep this describe LAST in the file: it creates pipelines in the shared
  // world, which the earlier describes count and list.
  describe("creating a pipeline follows the caller's scope (Issue #2153, ADR-0181 section 1)", () => {
    const create = (
      token: string,
      code: string,
      scope: { type: string; id: string } | null,
      idempotencyKey?: string
    ) =>
      call(createPipeline, {
        method: "POST",
        path: `${BASE}/pipelines`,
        body: {
          code,
          name: `Pipeline ${code}`,
          timeZone: "Asia/Jakarta",
          ...(scope ? { scope } : {}),
          definition: DEFINITION
        },
        token,
        ...(idempotencyKey ? { idempotencyKey } : {})
      });

    const stored = async (code: string) =>
      (
        (await admin()`
          SELECT count(*)::int AS n FROM awcms_crm_pipelines
          WHERE tenant_id = ${world.tenantId} AND code = ${code}
        `) as { n: number }[]
      )[0]!.n;

    const clearDecisionLog = async () => {
      await admin()`DELETE FROM awcms_abac_decision_logs WHERE tenant_id = ${world.tenantId}`;
    };

    /**
     * Deny rows the SCOPE decision wrote for this caller: the question put to the
     * chokepoint is about a `crm_lead` scope and a deny of it is
     * `business_scope_unresolved`. A refusal by the route's own `authorize` (the
     * key not held) would write a deny of another resource type and policy, so
     * this count is what tells a scope refusal from an authorize denial.
     */
    const scopeDenyRows = async (tenantUserId: string) =>
      (
        (await admin()`
          SELECT count(*)::int AS n FROM awcms_abac_decision_logs
          WHERE tenant_id = ${world.tenantId}
            AND tenant_user_id = ${tenantUserId}
            AND decision = 'deny'
            AND matched_policy = 'business_scope_unresolved'
            AND resource_type = 'crm_lead'
        `) as { n: number }[]
      )[0]!.n;

    test("a confined caller creating a TENANT-WIDE pipeline is refused with the uniform 403, a scope decision denied it, and nothing is written", async () => {
      await clearDecisionLog();

      const refused = await create(world.confA.token, "create-wide-a", null);

      expect(refused.status).toBe(403);
      expect(refused.body.error?.code).toBe("ACCESS_DENIED");
      expect(await stored("create-wide-a")).toBe(0);
      expect(await scopeDenyRows(world.confA.tenantUserId)).toBeGreaterThan(0);
    });

    test("the confined callers used below hold the configure key: each creates a pipeline in a scope it covers, so their refusals are scope refusals and not authorize denials", async () => {
      // confFuture is left out on purpose: its assignment has not started, so
      // it covers NOTHING and every create it makes is refused, whatever the
      // scope; the scope deny row asserted in the refusal tests below is what
      // shows its refusal is a scope decision.
      for (const [name, person, officeId] of [
        ["confA", world.confA, world.office.a],
        ["confB", world.confB, world.office.b],
        ["grantOnlyA", world.grantOnlyA, world.office.a]
      ] as const) {
        const created = await create(
          person.token,
          `create-positive-${name.toLowerCase()}`,
          {
            type: "office",
            id: officeId
          }
        );

        expect(created.status, name).toBe(201);
      }
    });

    test("every kind of confined caller is refused a tenant-wide pipeline, including one whose assignment has not started and one holding the key only through a scoped grant", async () => {
      for (const [name, person] of [
        ["confB", world.confB],
        ["confRegion", world.confRegion],
        ["confFuture", world.confFuture],
        ["grantOnlyA", world.grantOnlyA]
      ] as const) {
        const code = `create-wide-${name.toLowerCase()}`;

        await clearDecisionLog();

        const refused = await create(person.token, code, null);

        expect(refused.status, name).toBe(403);
        expect(refused.body.error?.code, name).toBe("ACCESS_DENIED");
        expect(await stored(code), name).toBe(0);
        expect(await scopeDenyRows(person.tenantUserId), name).toBeGreaterThan(
          0
        );
      }
    });

    test("a confined caller creating a pipeline of an UNCOVERED scope is refused with the same 403: another office, an ancestor, an office that does not exist all answer alike", async () => {
      const uncovered = [
        ["another office", { type: "office", id: world.office.b }],
        [
          "an ancestor of its office",
          { type: "office", id: world.office.region }
        ],
        ["an unrelated office", { type: "office", id: world.office.c }],
        [
          "an office that does not exist",
          { type: "office", id: crypto.randomUUID() }
        ],
        [
          "a scope type that never resolves",
          { type: "brand", id: crypto.randomUUID() }
        ]
      ] as const;
      const answers: ReturnType<typeof shape>[] = [];

      for (const [name, scope] of uncovered) {
        const code = `create-uncovered-${answers.length}`;

        await clearDecisionLog();

        const refused = await create(world.confA.token, code, scope);

        expect(refused.status, name).toBe(403);
        expect(refused.body.error?.code, name).toBe("ACCESS_DENIED");
        expect(await stored(code), name).toBe(0);
        expect(
          await scopeDenyRows(world.confA.tenantUserId),
          name
        ).toBeGreaterThan(0);
        answers.push(shape(refused));
      }

      // The tenant-wide refusal is indistinguishable from the scope refusals,
      // so a refusal never says whether the office exists.
      const wide = shape(
        await create(world.confA.token, "create-same-wide", null)
      );

      for (const answer of answers) expect(answer).toEqual(wide);
    });

    test("a confined caller creates a pipeline of a scope it covers: its own office, and an office below the one it holds", async () => {
      const own = await create(world.confA.token, "create-own-a", {
        type: "office",
        id: world.office.a
      });

      expect(own.status).toBe(201);
      expect(own.body.data.scope).toEqual({
        type: "office",
        id: world.office.a
      });

      // A person holding the region covers the offices under it (descendant).
      const below = await create(
        world.confRegion.token,
        "create-below-region",
        {
          type: "office",
          id: world.office.b
        }
      );
      const region = await create(world.confRegion.token, "create-region", {
        type: "office",
        id: world.office.region
      });

      expect(below.status).toBe(201);
      expect(region.status).toBe(201);
    });

    test("the refusal is decided before the idempotent runner: a replay of a refused key answers the same 403, and the key is not spent", async () => {
      const recordsOf = async (key: string) =>
        (
          (await admin()`
            SELECT count(*)::int AS n FROM awcms_idempotency_keys
            WHERE tenant_id = ${world.tenantId}
              AND request_scope = 'crm_leads_pipeline_create'
              AND idempotency_key = ${key}
          `) as { n: number }[]
        )[0]!.n;
      const key = nextKey();
      const first = await create(world.confA.token, "create-replay", null, key);
      const again = await create(world.confA.token, "create-replay", null, key);

      expect(first.status).toBe(403);
      expect(shape(again)).toEqual(shape(first));
      expect(await stored("create-replay")).toBe(0);
      // No idempotency record was stored for the refused key, so a replay can
      // never be answered from a stored success.
      expect(await recordsOf(key)).toBe(0);

      // Control: the same query does see the record of a create that succeeds,
      // so the zero above is not a wrong table, scope or column.
      const okKey = nextKey();
      const created = await create(
        world.confA.token,
        "create-replay-control",
        { type: "office", id: world.office.a },
        okKey
      );

      expect(created.status).toBe(201);
      expect(await recordsOf(okKey)).toBe(1);
    });

    test("a tenant-wide caller is unchanged: it creates a tenant-wide pipeline and a pipeline of any scope", async () => {
      const wide = await create(world.wide.token, "create-op-wide", null);
      const scoped = await create(world.wide.token, "create-op-scoped", {
        type: "office",
        id: world.office.b
      });

      expect(wide.status).toBe(201);
      expect(wide.body.data.scope ?? null).toBeNull();
      expect(scoped.status).toBe(201);
    });

    test("a tenant-wide caller still gets 422 SCOPE_UNRESOLVED for a scope that does not resolve (the existing rule is untouched)", async () => {
      const res = await create(world.wide.token, "create-op-unresolved", {
        type: "office",
        id: crypto.randomUUID()
      });

      expect(res.status).toBe(422);
      expect(res.body.error?.code).toBe("SCOPE_UNRESOLVED");
    });

    test("with the rollback switch OFF every caller is tenant-wide again, the confined one included", async () => {
      process.env.CRM_LEADS_SCOPE_ENFORCED = "false";

      const res = await create(world.confA.token, "create-switch-off", null);

      expect(res.status).toBe(201);
    });
  });
});
