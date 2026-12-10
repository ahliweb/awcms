/**
 * A small, shared fixture for the crm_leads integration tests that need REAL
 * logins, REAL route handlers and a business-scope world (Issues #1677, #1680,
 * #1679, #1673): one tenant, its owner, three offices, three pipelines (offices
 * A and B, and a tenant-wide one) and callers of the kinds those tests need.
 *
 * It is the same recipe as `crm-leads-scope.integration.test.ts` (which keeps
 * its own, larger, copy so that file stays self-contained): people are created
 * with a real password hash and log in through the login handler, so a session
 * is what a browser would hold; a CONFINED caller is one with a started
 * business-scope assignment, which is what ADR-0181 confines.
 */
import { randomBytes } from "node:crypto";

import { expect } from "bun:test";

import {
  createCookieJar,
  getHandlerAdminSql,
  getHandlerDatabaseClient,
  invoke
} from "./harness";
import { hashPassword } from "../../src/lib/auth/password";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { grantRolePolicy } from "../../src/modules/identity-access/application/access-policy-writer";
import { crmLeadsModule } from "../../src/modules/crm-leads/module";
import { POST as authLogin } from "../../src/pages/api/v1/auth/login";
import { POST as setupInitialize } from "../../src/pages/api/v1/setup/initialize";
import { PATCH as patchSettings } from "../../src/pages/api/v1/crm-leads/settings";
import { POST as createPipeline } from "../../src/pages/api/v1/crm-leads/pipelines/index";
import { POST as createLead } from "../../src/pages/api/v1/crm-leads/leads/index";
import { POST as intakeRoute } from "../../src/pages/api/v1/crm-leads/intake";
import { issueMachineCredential } from "../../src/modules/identity-access/application/machine-credential-directory";

export const PASSWORD = randomBytes(12).toString("hex") + "-Aa1!";
export const BASE = "/api/v1/crm-leads";
const RING_KEY = Buffer.from(
  Array.from({ length: 32 }, (_, i) => (i * 7 + 3) % 251)
).toString("base64");
const HASH_KEY = Buffer.from(
  Array.from({ length: 32 }, (_, i) => (i * 13 + 17) % 251)
).toString("base64");

/** Every permission the module declares, as `crm_leads.<activity>.<action>`. */
export const ALL_PERMISSIONS = (crmLeadsModule.permissions ?? []).map(
  (p) => `crm_leads.${p.activityCode}.${p.action}`
);

export type Envelope<T = any> = {
  success: boolean;
  data?: T;
  error?: { code: string; message: string; details?: any };
};

export const DEFINITION = {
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

export type Caller = { token: string; tenantUserId: string };

export type CallerSpec = {
  /** Keys held through a TENANT-WIDE grant. */
  tenantWideKeys?: readonly string[];
  /** Business-scope assignments (office id, and when they start). */
  assignments?: { officeId: string; startsInFuture?: boolean }[];
};

const savedEnv: Record<string, string | undefined> = {};
const ENV_NAMES = [
  "CRM_LEADS_ENABLED",
  "CRM_LEADS_ENCRYPTION_KEYS",
  "CRM_LEADS_HASH_KEYS",
  "CRM_LEADS_SCOPE_ENFORCED"
];

/** Turns the module on with throwaway key rings; `restoreCrmEnv` undoes it. */
export function useCrmEnv(): void {
  for (const name of ENV_NAMES) savedEnv[name] = process.env[name];

  process.env.CRM_LEADS_ENABLED = "true";
  process.env.CRM_LEADS_ENCRYPTION_KEYS = `k1:${RING_KEY}`;
  process.env.CRM_LEADS_HASH_KEYS = `h1:${HASH_KEY}`;
  delete process.env.CRM_LEADS_SCOPE_ENFORCED;
}

export function restoreCrmEnv(): void {
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}

let passwordHash: Promise<string> | undefined;
const hashOnce = () => (passwordHash ??= hashPassword(PASSWORD));

export type CrmFixture = ReturnType<typeof createCrmFixture>;

export function createCrmFixture(label: string) {
  let activeTenant = "";
  let keyCounter = 0;
  let userCounter = 0;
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
      locals: { correlationId: `corr-${label}` }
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

  async function seedCaller(
    tenantId: string,
    ownerTenantUserId: string,
    name: string,
    spec: CallerSpec
  ): Promise<Caller> {
    userCounter += 1;
    const sql = admin();
    const tag = `${name}-${userCounter}`;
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

    if (spec.tenantWideKeys && spec.tenantWideKeys.length > 0) {
      const role = (await sql`
        INSERT INTO awcms_roles (tenant_id, role_code, role_name)
        VALUES (${tenantId}, ${`role-${tag}`}, ${`Role ${tag}`}) RETURNING id
      `) as { id: string }[];

      for (const key of spec.tenantWideKeys) {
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

      await withTenantOrThrow(getHandlerDatabaseClient(), tenantId, (tx) =>
        grantRolePolicy(tx, tenantId, {
          tenantUserId,
          roleId: role[0]!.id,
          grantedByTenantUserId: null,
          reason: "crm_leads fixture"
        })
      );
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

  async function pipeline(
    token: string,
    code: string,
    scope: { type: string; id: string } | null,
    definition: unknown = DEFINITION
  ): Promise<string> {
    const res = await call(createPipeline, {
      method: "POST",
      path: `${BASE}/pipelines`,
      body: {
        code,
        name: `Pipeline ${code}`,
        timeZone: "Asia/Jakarta",
        ...(scope ? { scope } : {}),
        definition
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

  let machineToken: string | undefined;

  /**
   * A lead made through the MACHINE intake (Issue #1685): `api` is the one source
   * kind a person cannot name. A service account (tenant-wide `leads.create`) and
   * a write credential are made once per fixture. Returns the id (the intake
   * answers nothing else).
   */
  async function machineLead(
    ownerTenantUserId: string,
    tenantId: string,
    pipelineId: string,
    externalEventId: string
  ): Promise<{ id: string }> {
    if (!machineToken) {
      const svc = await seedCaller(tenantId, ownerTenantUserId, "svc-machine", {
        tenantWideKeys: ["crm_leads.leads.create"]
      });
      const issued = await withTenantOrThrow(
        getHandlerDatabaseClient(),
        tenantId,
        (tx) =>
          issueMachineCredential(
            tx,
            tenantId,
            ownerTenantUserId,
            {
              name: "fixture machine intake",
              tenantUserId: svc.tenantUserId,
              allowedPermissionKeys: ["crm_leads.leads.create"],
              allowedWriteActions: ["create"],
              allowedIpCidrs: ["127.0.0.1/32"],
              expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000)
            },
            new Date()
          )
      );

      if (issued.outcome !== "issued") throw new Error(issued.outcome);

      machineToken = issued.token;
    }

    const res = await call(intakeRoute, {
      method: "POST",
      path: `${BASE}/intake`,
      body: { pipelineId, source: { externalEventId } },
      token: machineToken
    });

    expect([200, 201], JSON.stringify(res.body)).toContain(res.status);

    return { id: res.body.data.id };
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

  /**
   * One tenant with its owner (tenant-wide, every permission), offices A, B and
   * C, three pipelines (`a` of office A, `b` of office B, `wide` of no scope),
   * the module switched on for the tenant, and callers: `wide` (tenant-wide,
   * unconfined), `confA` (confined to A, holding every key tenant-wide) and
   * `confB` (confined to B).
   *
   * Call it ONCE per database: the platform's `setup/initialize` runs once, so a
   * second call answers `403`. A test that needs another switch state flips the
   * tenant switch of this tenant and restores it.
   */
  async function buildBase(tenantCode: string) {
    const ownerIdentifier = `${tenantCode}-owner@example.com`;
    const setup = await invoke<{ data: { tenantId: string } }>(
      setupInitialize,
      {
        method: "POST",
        path: "/api/v1/setup/initialize",
        headers: { "content-type": "application/json" },
        body: {
          tenantName: `${tenantCode} Co`,
          tenantCode,
          officeCode: "hq",
          officeName: "HQ",
          ownerLoginIdentifier: ownerIdentifier,
          ownerPassword: PASSWORD,
          ownerDisplayName: "Owner"
        }
      }
    );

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
    const sql = admin();
    const office: Record<"a" | "b" | "c", string> = { a: "", b: "", c: "" };

    for (const code of ["a", "b", "c"] as const) {
      const row = (await sql`
        INSERT INTO awcms_offices (tenant_id, office_code, office_name)
        VALUES (${tenantId}, ${`branch-${code}`}, ${`branch-${code}`}) RETURNING id
      `) as { id: string }[];

      office[code] = row[0]!.id;
    }

    const enabled = await call(patchSettings, {
      method: "PATCH",
      path: `${BASE}/settings`,
      body: { enabled: true },
      token: owner.token
    });

    expect(enabled.status).toBe(200);

    const pipe = {
      a: await pipeline(owner.token, "pipe-a", {
        type: "office",
        id: office.a
      }),
      b: await pipeline(owner.token, "pipe-b", {
        type: "office",
        id: office.b
      }),
      wide: await pipeline(owner.token, "pipe-wide", null)
    };
    const mk = (name: string, spec: CallerSpec) =>
      seedCaller(tenantId, owner.tenantUserId, name, spec);

    return {
      tenantId,
      owner,
      office,
      pipe,
      wide: await mk("wide", { tenantWideKeys: ALL_PERMISSIONS }),
      confA: await mk("conf-a", {
        tenantWideKeys: ALL_PERMISSIONS,
        assignments: [{ officeId: office.a }]
      }),
      confB: await mk("conf-b", {
        tenantWideKeys: ALL_PERMISSIONS,
        assignments: [{ officeId: office.b }]
      }),
      mk
    };
  }

  return {
    call,
    login,
    seedCaller,
    pipeline,
    lead,
    machineLead,
    shape,
    buildBase,
    admin,
    tenantId: () => activeTenant
  };
}

/** Everything a note-like free text could leak into: audit rows, stored idempotent replays and the outbox, as text. */
export async function persistedText(): Promise<string> {
  const rows = (await getHandlerAdminSql()`
    SELECT to_jsonb(t)::text AS row FROM awcms_audit_events t
    UNION ALL SELECT to_jsonb(t)::text FROM awcms_idempotency_keys t
    UNION ALL SELECT to_jsonb(t)::text FROM awcms_domain_events t
  `) as { row: string }[];

  return rows.map((entry) => entry.row).join("\n");
}
