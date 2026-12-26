/**
 * `contact_link_evidence` through the REAL route handlers against a real
 * PostgreSQL (Issue #1500, owner decision K19.9, ADR-0148 section 6, I7).
 *
 *   * default-deny: no token is 401, a user with no role is 403, and every
 *     guard BITES (a user holding every permission but one is refused that
 *     route), which also proves each guard names a seeded permission;
 *   * the closed method list is refused by the API AND by the database;
 *   * a link is recorded, replayed (Idempotency-Key and live-link duplicate),
 *     paginated, revoked in place and never deleted (the trigger binds even
 *     the owner role);
 *   * uniform refusal: a lead or channel account of another tenant, a missing
 *     one and a soft-deleted lead answer the SAME body;
 *   * tenant isolation under FORCE RLS, in the API and in raw SQL;
 *   * no contact reference in any response of a mutation, audit row or
 *     idempotency row; anonymising erasure keeps the row and erases the ref.
 *
 * Gated on `DATABASE_URL`.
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
import { hashSessionToken } from "../../src/lib/auth/session-token";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { grantRolePolicy } from "../../src/modules/identity-access/application/access-policy-writer";
import { crmLeadsModule } from "../../src/modules/crm-leads/module";
import { POST as authLogin } from "../../src/pages/api/v1/auth/login";
import { POST as setupInitialize } from "../../src/pages/api/v1/setup/initialize";
import { PATCH as patchSettings } from "../../src/pages/api/v1/crm-leads/settings";
import { POST as createPipeline } from "../../src/pages/api/v1/crm-leads/pipelines/index";
import { POST as createLead } from "../../src/pages/api/v1/crm-leads/leads/index";
import { POST as anonymizeLead } from "../../src/pages/api/v1/crm-leads/leads/[id]/anonymize";
import {
  GET as listLinks,
  POST as recordLink
} from "../../src/pages/api/v1/crm-leads/contact-link-evidence/index";
import { GET as getLink } from "../../src/pages/api/v1/crm-leads/contact-link-evidence/[id]/index";
import { POST as revokeLink } from "../../src/pages/api/v1/crm-leads/contact-link-evidence/[id]/revoke";

const OWNER_PASSWORD = randomBytes(12).toString("hex") + "-Aa1!";
const BASE = "/api/v1/crm-leads";
const LINKS = `${BASE}/contact-link-evidence`;
const RING_KEY = Buffer.from(
  Array.from({ length: 32 }, (_, i) => (i * 7 + 3) % 251)
).toString("base64");
const HASH_KEY = Buffer.from(
  Array.from({ length: 32 }, (_, i) => (i * 13 + 17) % 251)
).toString("base64");
const OTHER_TENANT = "a1500000-0000-4000-8000-0000000000bb";
const SECRET_REF = "contact:secretref-zebra-9";
const MISSING = "99999999-9999-4999-8999-999999999999";

type Envelope<T = any> = {
  success: boolean;
  data?: T;
  error?: { code: string; message: string; details?: any };
};

let env: { tenantId: string; token: string };
let keyCounter = 0;
let userCounter = 0;
let accountCounter = 0;
const savedEnv: Record<string, string | undefined> = {};
const admin = () => getHandlerAdminSql();
const nextKey = () => `idem-${(keyCounter += 1)}-${crypto.randomUUID()}`;

async function bootstrap() {
  const loginIdentifier = "links-owner@example.com";
  const setup = await invoke<{ data: { tenantId: string } }>(setupInitialize, {
    method: "POST",
    path: "/api/v1/setup/initialize",
    headers: { "content-type": "application/json" },
    body: {
      tenantName: "Links Co",
      tenantCode: "links-co",
      officeCode: "hq",
      officeName: "HQ",
      ownerLoginIdentifier: loginIdentifier,
      ownerPassword: OWNER_PASSWORD,
      ownerDisplayName: "Owner"
    }
  });

  expect(setup.status).toBe(200);

  const tenantId = setup.body.data.tenantId;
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

  return { tenantId, token: login.body.data.token };
}

async function seedUser(
  tenantId: string,
  label: string,
  permissionKeys: readonly string[]
): Promise<{ token: string; tenantUserId: string }> {
  userCounter += 1;
  const sql = admin();
  const tag = `${label}-${userCounter}`;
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
  const token = `links-${tag}-${Math.random().toString(36).slice(2)}`;

  await sql`
    INSERT INTO awcms_sessions
      (tenant_id, identity_id, token_hash, expires_at, assurance_level, last_authenticated_at)
    VALUES (${tenantId}, ${identity[0]!.id}, ${hashSessionToken(token)},
            now() + interval '8 hours', 'aal1', now())
  `;

  if (permissionKeys.length > 0) {
    const role = (await sql`
      INSERT INTO awcms_roles (tenant_id, role_code, role_name)
      VALUES (${tenantId}, ${`role-${tag}`}, ${`Role ${tag}`}) RETURNING id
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
        tenantUserId: tenantUser[0]!.id,
        roleId: role[0]!.id,
        grantedByTenantUserId: null,
        reason: "contact link evidence fixture"
      })
    );
  }

  return { token, tenantUserId: tenantUser[0]!.id };
}

const ALL_PERMISSIONS = (crmLeadsModule.permissions ?? []).map(
  (p) => `crm_leads.${p.activityCode}.${p.action}`
);

function call<T = any>(
  handler: Parameters<typeof invoke>[0],
  options: {
    method?: string;
    path: string;
    body?: unknown;
    params?: Record<string, string>;
    token?: string | null;
    idempotencyKey?: string | null;
    query?: string;
    tenantId?: string;
  }
) {
  const token = options.token === undefined ? env.token : options.token;
  const mutating = (options.method ?? "GET") !== "GET";
  const key =
    options.idempotencyKey === undefined && mutating
      ? nextKey()
      : options.idempotencyKey;
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "x-awcms-tenant-id": options.tenantId ?? env.tenantId
  };

  if (token) headers.authorization = `Bearer ${token}`;
  if (key) headers["idempotency-key"] = key;

  return invoke<Envelope<T>>(handler, {
    method: options.method,
    path: options.query ? `${options.path}?${options.query}` : options.path,
    headers,
    body: options.body,
    params: options.params,
    locals: { correlationId: "corr-links-1500" }
  });
}

const DEFINITION = {
  initialStageKey: "new",
  stages: [
    { key: "new", name: "New", category: "new" },
    { key: "won", name: "Won", category: "converted" }
  ],
  transitions: [{ from: "new", to: "won" }]
};

async function enableTenant(token?: string, tenantId?: string) {
  const res = await call(patchSettings, {
    method: "PATCH",
    path: `${BASE}/settings`,
    body: { enabled: true },
    token,
    tenantId
  });
  expect(res.status).toBe(200);
}

async function newPipeline(token?: string, tenantId?: string): Promise<any> {
  const res = await call(createPipeline, {
    method: "POST",
    path: `${BASE}/pipelines`,
    body: {
      code: "sales",
      name: "Sales",
      timeZone: "Asia/Jakarta",
      definition: DEFINITION
    },
    token,
    tenantId
  });
  expect(res.status).toBe(201);
  return res.body.data;
}

async function newLead(
  pipelineId: string,
  token?: string,
  tenantId?: string
): Promise<any> {
  const res = await call(createLead, {
    method: "POST",
    path: `${BASE}/leads`,
    body: { pipelineId, source: { kind: "manual" } },
    token,
    tenantId
  });
  expect([200, 201]).toContain(res.status);
  return res.body.data;
}

async function newAccount(tenantId: string): Promise<string> {
  accountCounter += 1;
  const rows = (await admin()`
    INSERT INTO awcms_channel_accounts
      (tenant_id, provider, account_kind, external_id, display_name, auth_mode, status)
    VALUES (${tenantId}, 'telegram', 'bot', ${`bot-${accountCounter}-${tenantId.slice(0, 8)}`},
            'Support bot', 'api_token', 'pending')
    RETURNING id
  `) as { id: string }[];

  return rows[0]!.id;
}

function link(
  leadId: string,
  accountId: string,
  over: Record<string, unknown> = {}
) {
  return {
    leadId,
    channelAccountId: accountId,
    contactRef: SECRET_REF,
    method: "first_party_form",
    provenanceRef: "submission:42",
    occurredAt: new Date(Date.now() - 60_000).toISOString(),
    ...over
  };
}

async function persistedText(): Promise<string> {
  const rows = (await admin()`
    SELECT to_jsonb(t)::text AS row FROM awcms_audit_events t
    UNION ALL SELECT to_jsonb(t)::text FROM awcms_idempotency_keys t
    UNION ALL SELECT to_jsonb(t)::text FROM awcms_domain_events t
  `) as { row: string }[];

  return rows.map((entry) => entry.row).join("\n");
}

async function rejects(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (error) {
    return String((error as Error).message);
  }

  throw new Error("expected the statement to be refused");
}

const suite = integrationEnabled ? describe : describe.skip;
let handlerReady = false;

suite("contact_link_evidence HTTP surface (Issue #1500)", () => {
  beforeAll(async () => {
    for (const name of [
      "CRM_LEADS_ENABLED",
      "CRM_LEADS_ENCRYPTION_KEYS",
      "CRM_LEADS_HASH_KEYS"
    ]) {
      savedEnv[name] = process.env[name];
    }

    handlerReady = await ensureHandlerDatabaseReady();
  });

  afterAll(async () => {
    for (const [name, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }

    await teardownHandlerDatabase();
  });

  beforeEach(async () => {
    if (!handlerReady) return;

    process.env.CRM_LEADS_ENABLED = "true";
    process.env.CRM_LEADS_ENCRYPTION_KEYS = `k1:${RING_KEY}`;
    process.env.CRM_LEADS_HASH_KEYS = `h1:${HASH_KEY}`;
    await resetHandlerDatabase();
    env = await bootstrap();
    await enableTenant();
  });

  test("default deny: 401 without a token, 403 without a role, and every guard bites", async () => {
    const pipeline = await newPipeline();
    const lead = await newLead(pipeline.id);
    const account = await newAccount(env.tenantId);
    const created = await call(recordLink, {
      method: "POST",
      path: LINKS,
      body: link(lead.id, account)
    });
    const linkId = created.body.data.id as string;

    const routes = [
      {
        permission: "crm_leads.contact_links.read",
        run: (t: string | null) => call(listLinks, { path: LINKS, token: t })
      },
      {
        permission: "crm_leads.contact_links.read",
        run: (t: string | null) =>
          call(getLink, {
            path: `${LINKS}/${linkId}`,
            params: { id: linkId },
            token: t
          })
      },
      {
        permission: "crm_leads.contact_links.create",
        run: (t: string | null) =>
          call(recordLink, {
            method: "POST",
            path: LINKS,
            body: link(lead.id, account, { contactRef: "contact:probe" }),
            token: t
          })
      },
      {
        permission: "crm_leads.contact_links.revoke",
        run: (t: string | null) =>
          call(revokeLink, {
            method: "POST",
            path: `${LINKS}/${linkId}/revoke`,
            params: { id: linkId },
            body: { reason: "wrong_person" },
            token: t
          })
      }
    ];
    const noRole = await seedUser(env.tenantId, "norole", []);

    for (const route of routes) {
      expect((await route.run(null)).status).toBe(401);
      expect((await route.run(noRole.token)).status).toBe(403);

      const almost = await seedUser(
        env.tenantId,
        "almost",
        ALL_PERMISSIONS.filter((p) => p !== route.permission)
      );

      expect((await route.run(almost.token)).status).toBe(403);
    }
  });

  test("the method list is closed: the API refuses a third method, and so does the database", async () => {
    const pipeline = await newPipeline();
    const lead = await newLead(pipeline.id);
    const account = await newAccount(env.tenantId);
    const refused = await call(recordLink, {
      method: "POST",
      path: LINKS,
      body: link(lead.id, account, { method: "fuzzy_name_match" })
    });

    expect(refused.status).toBe(400);
    expect(refused.body.error?.code).toBe("VALIDATION_ERROR");
    expect(JSON.stringify(refused.body)).not.toContain("fuzzy_name_match");

    const message = await rejects(
      () => admin()`
        INSERT INTO awcms_contact_link_evidence
          (tenant_id, lead_id, channel_account_id, contact_ref, method,
           provenance_ref, occurred_at, recorded_by)
        SELECT ${env.tenantId}, ${lead.id}, ${account}, 'contact:x', 'fuzzy_name_match',
               'p:1', now(), id
        FROM awcms_tenant_users WHERE tenant_id = ${env.tenantId} LIMIT 1
      `
    );

    expect(message).toContain("awcms_contact_link_evidence_method_check");

    const count = (await admin()`
      SELECT count(*)::int AS n FROM awcms_contact_link_evidence
    `) as { n: number }[];

    expect(count[0]!.n).toBe(0);
  });

  test("#2331: a person records how a conversation and a lead came together, and the origin must be true", async () => {
    const pipeline = await newPipeline();
    const account = await newAccount(env.tenantId);
    const other = await newAccount(env.tenantId);
    const lead = async (source: Record<string, unknown>) => {
      const res = await call(createLead, {
        method: "POST",
        path: `${BASE}/leads`,
        body: { pipelineId: pipeline.id, source }
      });

      expect(res.status).toBe(201);
      return res.body.data.id as string;
    };
    const record = (leadId: string, method: string, over = {}) =>
      call(recordLink, {
        method: "POST",
        path: LINKS,
        body: link(leadId, account, {
          method,
          contactRef: `contact:${crypto.randomUUID()}`,
          provenanceRef: `conversation:${crypto.randomUUID()}`,
          ...over
        })
      });
    const made = await lead({ kind: "manual", channelAccountId: account });
    const recorded = await record(made, "lead_created_from_conversation");

    expect(recorded.status).toBe(201);
    expect(recorded.body.data.method).toBe("lead_created_from_conversation");

    const rows = (await admin()`
      SELECT method, recorded_by FROM awcms_contact_link_evidence
      WHERE id = ${recorded.body.data.id}
    `) as { method: string; recorded_by: string }[];
    const audits = (await admin()`
      SELECT actor_tenant_user_id, attributes::text AS attributes
      FROM awcms_audit_events
      WHERE action = 'crm_leads.contact_link.record'
        AND resource_id = ${recorded.body.data.id}
    `) as { actor_tenant_user_id: string; attributes: string }[];

    expect(rows[0]!.method).toBe("lead_created_from_conversation");
    expect(audits).toHaveLength(1);
    expect(audits[0]!.actor_tenant_user_id).toBe(rows[0]!.recorded_by);
    expect(audits[0]!.attributes).toContain("lead_created_from_conversation");

    // The first touch says otherwise: nothing is written.
    for (const source of [
      { kind: "manual" },
      { kind: "manual", channelAccountId: other },
      {
        kind: "import",
        channelAccountId: account,
        externalEventId: "row-1"
      }
    ]) {
      const id = await lead(source);
      const refused = await record(id, "lead_created_from_conversation");

      expect(refused.status, JSON.stringify(source)).toBe(409);
      expect(refused.body.error?.code).toBe(
        "CONTACT_LINK_METHOD_NOT_APPLICABLE"
      );
      // A LATER touch that fits does not change where the lead came from.
      await admin()`
        INSERT INTO awcms_crm_lead_source_touches
          (tenant_id, lead_id, touch_number, source_kind, channel_account_id,
           occurred_at)
        VALUES (${env.tenantId}, ${id}, 2, 'manual', ${account}, now())
      `;
      expect((await record(id, "lead_created_from_conversation")).status).toBe(
        409
      );
      // Choosing it for this conversation is what happened, and is accepted.
      expect((await record(id, "staff_selected_existing_lead")).status).toBe(
        201
      );
    }

    const count = (await admin()`
      SELECT method, count(*)::int AS n FROM awcms_contact_link_evidence
      GROUP BY method ORDER BY method
    `) as { method: string; n: number }[];

    expect(count).toEqual([
      { method: "lead_created_from_conversation", n: 1 },
      { method: "staff_selected_existing_lead", n: 3 }
    ]);
  });

  test("#2331: the database refuses a link that names nobody, or somebody of another tenant", async () => {
    const pipeline = await newPipeline();
    const lead = await newLead(pipeline.id);
    const account = await newAccount(env.tenantId);

    await admin()`
      INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
      VALUES (${OTHER_TENANT}, 'links-other', 'links-other')
    `;

    const stranger = await seedUser(OTHER_TENANT, "stranger", []);

    for (const method of [
      "lead_created_from_conversation",
      "staff_selected_existing_lead"
    ]) {
      const insert = (recordedBy: string | null) =>
        rejects(
          () => admin()`
            INSERT INTO awcms_contact_link_evidence
              (tenant_id, lead_id, channel_account_id, contact_ref, method,
               provenance_ref, occurred_at, recorded_by)
            VALUES (${env.tenantId}, ${lead.id}, ${account}, 'contact:x',
                    ${method}, 'p:1', now(), ${recordedBy})
          `
        );

      expect(await insert(null)).toContain('"recorded_by"');
      expect(await insert(stranger.tenantUserId)).toContain("recorded_by_fk");
    }
  });

  test("record, replay, duplicate, elsewhere, revoke, never delete, and the row survives", async () => {
    const pipeline = await newPipeline();
    const a = await newLead(pipeline.id);
    const b = await newLead(pipeline.id);
    const account = await newAccount(env.tenantId);
    const key = nextKey();
    const body = link(a.id, account);
    const first = await call(recordLink, {
      method: "POST",
      path: LINKS,
      body,
      idempotencyKey: key
    });

    expect(first.status).toBe(201);
    expect(first.body.data).toEqual({
      id: expect.any(String),
      method: "first_party_form",
      duplicate: false
    });

    const id = first.body.data.id as string;
    // Same Idempotency-Key and body: the stored response.
    const replay = await call(recordLink, {
      method: "POST",
      path: LINKS,
      body,
      idempotencyKey: key
    });

    expect(replay.status).toBe(201);
    expect(replay.body.data.id).toBe(id);
    // Same key, different request: conflict.
    const conflict = await call(recordLink, {
      method: "POST",
      path: LINKS,
      body: link(a.id, account, { provenanceRef: "submission:43" }),
      idempotencyKey: key
    });

    expect(conflict.status).toBe(409);
    expect(conflict.body.error?.code).toBe("IDEMPOTENCY_CONFLICT");
    // The live link again, a new key: a duplicate, one row.
    const dup = await call(recordLink, {
      method: "POST",
      path: LINKS,
      body: link(a.id, account, { method: "reply_to_addressed_message" })
    });

    expect(dup.status).toBe(200);
    expect(dup.body.data).toEqual({
      id,
      method: "first_party_form",
      duplicate: true
    });
    // The same contact, live on ANOTHER lead: refused.
    const elsewhere = await call(recordLink, {
      method: "POST",
      path: LINKS,
      body: link(b.id, account)
    });

    expect(elsewhere.status).toBe(409);
    expect(elsewhere.body.error?.code).toBe("CONTACT_ALREADY_LINKED");

    const detail = await call(getLink, {
      path: `${LINKS}/${id}`,
      params: { id }
    });

    expect(detail.body.data).toMatchObject({
      id,
      leadId: a.id,
      channelAccountId: account,
      contactRef: "cont…ra-9",
      method: "first_party_form",
      revokedAt: null
    });

    // The whole reference never leaves the API: not in the detail, not in a list.
    const listed = await call(listLinks, { path: LINKS, query: "status=all" });

    expect(JSON.stringify(detail.body)).not.toContain(SECRET_REF);
    expect(JSON.stringify(listed.body)).not.toContain(SECRET_REF);
    expect(listed.body.data.items[0].contactRef).toBe("cont…ra-9");

    // Revoke in place; a second revoke is a conflict; the row is kept.
    const revoked = await call(revokeLink, {
      method: "POST",
      path: `${LINKS}/${id}/revoke`,
      params: { id },
      body: { reason: "wrong_person" }
    });

    expect(revoked.status).toBe(200);
    expect(revoked.body.data).toEqual({ id, revoked: true });

    const again = await call(revokeLink, {
      method: "POST",
      path: `${LINKS}/${id}/revoke`,
      params: { id },
      body: { reason: "customer_request" }
    });

    expect(again.status).toBe(409);
    expect(again.body.error?.code).toBe("ALREADY_REVOKED");
    // `lead_anonymized` is not a caller's reason.
    const forged = await call(revokeLink, {
      method: "POST",
      path: `${LINKS}/${id}/revoke`,
      params: { id },
      body: { reason: "lead_anonymized" }
    });

    expect(forged.status).toBe(400);

    // After the revoke the contact may be re-pointed; both facts are kept.
    const repointed = await call(recordLink, {
      method: "POST",
      path: LINKS,
      body: link(b.id, account)
    });

    expect(repointed.status).toBe(201);

    const rows = (await admin()`
      SELECT lead_id, revoked_at IS NOT NULL AS revoked, revoke_reason
      FROM awcms_contact_link_evidence ORDER BY recorded_at
    `) as { lead_id: string; revoked: boolean; revoke_reason: string | null }[];

    expect(rows).toEqual([
      { lead_id: a.id, revoked: true, revoke_reason: "wrong_person" },
      { lead_id: b.id, revoked: false, revoke_reason: null }
    ]);

    // Nothing deletes a row, and nothing rewrites one: the trigger binds the
    // owner role too.
    expect(
      await rejects(
        () => admin()`DELETE FROM awcms_contact_link_evidence WHERE id = ${id}`
      )
    ).toContain("never deleted");
    expect(
      await rejects(
        () => admin()`
          UPDATE awcms_contact_link_evidence SET method = 'reply_to_addressed_message'
          WHERE id = ${id}
        `
      )
    ).toContain("keeps what was recorded");
    expect(
      await rejects(
        () => admin()`
          UPDATE awcms_contact_link_evidence SET revoke_reason = 'no_longer_valid'
          WHERE id = ${id}
        `
      )
    ).toContain("stamped once");
    expect(
      await rejects(
        () => admin()`
          UPDATE awcms_contact_link_evidence SET contact_ref = 'contact:other'
          WHERE id = ${id}
        `
      )
    ).toContain("only be erased");

    // No contact reference in any mutation response, audit row, idempotency
    // row or event.
    expect(
      JSON.stringify([first.body, replay.body, dup.body, revoked.body])
    ).not.toContain(SECRET_REF);
    expect(await persistedText()).not.toContain(SECRET_REF);
  });

  test("uniform refusal: another tenant's, a missing and a deleted lead, and a foreign account, answer the same", async () => {
    const pipeline = await newPipeline();
    const lead = await newLead(pipeline.id);
    const deleted = await newLead(pipeline.id);
    const account = await newAccount(env.tenantId);

    // The deferred consistency guard runs under RLS (sql/721): set the tenant.
    await admin().begin(async (tx) => {
      await tx`SELECT set_config('app.current_tenant_id', ${env.tenantId}, true)`;
      await tx`UPDATE awcms_crm_leads SET deleted_at = now() WHERE id = ${deleted.id}`;
    });
    await admin()`
      INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
      VALUES (${OTHER_TENANT}, 'links-other', 'links-other')
    `;

    const otherOwner = await seedUser(OTHER_TENANT, "other", ALL_PERMISSIONS);

    await enableTenant(otherOwner.token, OTHER_TENANT);

    const otherPipeline = await newPipeline(otherOwner.token, OTHER_TENANT);
    const otherLead = await newLead(
      otherPipeline.id,
      otherOwner.token,
      OTHER_TENANT
    );
    const otherAccount = await newAccount(OTHER_TENANT);
    const attempts = [
      link(otherLead.id, account),
      link(MISSING, account),
      link(deleted.id, account),
      link(lead.id, otherAccount),
      link(lead.id, MISSING)
    ];
    const bodies: string[] = [];

    for (const body of attempts) {
      const res = await call(recordLink, { method: "POST", path: LINKS, body });

      expect(res.status).toBe(404);
      bodies.push(
        JSON.stringify({
          code: res.body.error?.code,
          message: res.body.error?.message
        })
      );
    }

    expect(new Set(bodies).size).toBe(1);

    const count = (await admin()`
      SELECT count(*)::int AS n FROM awcms_contact_link_evidence
    `) as { n: number }[];

    expect(count[0]!.n).toBe(0);
  });

  test("tenant isolation in the API (raw SQL as `awcms_app` is in contact-link-evidence-rls.integration.test.ts)", async () => {
    const pipeline = await newPipeline();
    const lead = await newLead(pipeline.id);
    const account = await newAccount(env.tenantId);
    const created = await call(recordLink, {
      method: "POST",
      path: LINKS,
      body: link(lead.id, account)
    });
    const id = created.body.data.id as string;

    await admin()`
      INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
      VALUES (${OTHER_TENANT}, 'links-other', 'links-other')
    `;

    const otherOwner = await seedUser(OTHER_TENANT, "other", ALL_PERMISSIONS);
    const list = await call(listLinks, {
      path: LINKS,
      token: otherOwner.token,
      tenantId: OTHER_TENANT,
      query: "status=all"
    });

    expect(list.status).toBe(200);
    expect(list.body.data.items).toEqual([]);

    const read = await call(getLink, {
      path: `${LINKS}/${id}`,
      params: { id },
      token: otherOwner.token,
      tenantId: OTHER_TENANT
    });
    const missing = await call(getLink, {
      path: `${LINKS}/${MISSING}`,
      params: { id: MISSING },
      token: otherOwner.token,
      tenantId: OTHER_TENANT
    });

    expect(read.status).toBe(404);
    expect(missing.status).toBe(404);
    expect(read.body).toEqual(missing.body);

    const revoke = await call(revokeLink, {
      method: "POST",
      path: `${LINKS}/${id}/revoke`,
      params: { id },
      body: { reason: "wrong_person" },
      token: otherOwner.token,
      tenantId: OTHER_TENANT
    });

    expect(revoke.status).toBe(404);

    const stillLive = (await admin()`
      SELECT revoked_at FROM awcms_contact_link_evidence WHERE id = ${id}
    `) as { revoked_at: Date | null }[];

    expect(stillLive[0]!.revoked_at).toBeNull();
  });

  test("keyset pagination and filters", async () => {
    const pipeline = await newPipeline();
    const lead = await newLead(pipeline.id);
    const account = await newAccount(env.tenantId);
    const ids: string[] = [];

    for (const ref of ["contact:p1", "contact:p2", "contact:p3"]) {
      const res = await call(recordLink, {
        method: "POST",
        path: LINKS,
        body: link(lead.id, account, { contactRef: ref })
      });

      expect(res.status).toBe(201);
      ids.push(res.body.data.id);
    }

    await call(revokeLink, {
      method: "POST",
      path: `${LINKS}/${ids[0]}/revoke`,
      params: { id: ids[0]! },
      body: { reason: "no_longer_valid" }
    });

    const page1 = await call(listLinks, {
      path: LINKS,
      query: "status=all&limit=2"
    });

    expect(page1.body.data.items).toHaveLength(2);
    expect(page1.body.data.nextCursor).toEqual(expect.any(String));

    const page2 = await call(listLinks, {
      path: LINKS,
      query: `status=all&limit=2&cursor=${page1.body.data.nextCursor}`
    });

    expect(page2.body.data.items).toHaveLength(1);
    expect(page2.body.data.nextCursor).toBeNull();

    const seen = [...page1.body.data.items, ...page2.body.data.items].map(
      (item: { id: string }) => item.id
    );

    expect(new Set(seen).size).toBe(3);

    const live = await call(listLinks, { path: LINKS });
    const revoked = await call(listLinks, {
      path: LINKS,
      query: `status=revoked&leadId=${lead.id}`
    });

    expect(live.body.data.items).toHaveLength(2);
    expect(
      revoked.body.data.items.map((item: { id: string }) => item.id)
    ).toEqual([ids[0]]);
    expect(
      (await call(listLinks, { path: LINKS, query: "limit=500" })).status
    ).toBe(400);
  });

  test("keyset pages are complete when many rows share one recorded_at, to the microsecond", async () => {
    const pipeline = await newPipeline();
    const lead = await newLead(pipeline.id);
    const account = await newAccount(env.tenantId);
    // Seven rows with the SAME microsecond-precision recorded_at: a cursor that
    // went through a JS Date (milliseconds) would skip the rest of them.
    await admin()`
      INSERT INTO awcms_contact_link_evidence
        (tenant_id, lead_id, channel_account_id, contact_ref, method,
         provenance_ref, occurred_at, recorded_at, recorded_by)
      SELECT ${env.tenantId}, ${lead.id}, ${account}, 'contact:same-' || g,
             'first_party_form', 'form:' || g,
             '2026-01-01T00:00:00Z', '2026-12-01T10:00:00.029058Z', u.id
      FROM generate_series(1, 7) g,
           (SELECT id FROM awcms_tenant_users WHERE tenant_id = ${env.tenantId} LIMIT 1) u
    `;

    const seen: string[] = [];
    let cursor: string | null = null;

    for (let page = 0; page < 10; page += 1) {
      const res: any = await call(listLinks, {
        path: LINKS,
        query: `status=all&limit=2${cursor ? `&cursor=${cursor}` : ""}`
      });

      expect(res.status).toBe(200);
      seen.push(...res.body.data.items.map((item: { id: string }) => item.id));
      cursor = res.body.data.nextCursor;

      if (!cursor) break;
    }

    expect(seen).toHaveLength(7);
    expect(new Set(seen).size).toBe(7);
  });

  test("the tenant switch stops recording but never revoking; the deployment switch answers 503", async () => {
    const pipeline = await newPipeline();
    const lead = await newLead(pipeline.id);
    const account = await newAccount(env.tenantId);
    const created = await call(recordLink, {
      method: "POST",
      path: LINKS,
      body: link(lead.id, account)
    });
    const id = created.body.data.id as string;

    await call(patchSettings, {
      method: "PATCH",
      path: `${BASE}/settings`,
      body: { enabled: false }
    });

    const off = await call(recordLink, {
      method: "POST",
      path: LINKS,
      body: link(lead.id, account, { contactRef: "contact:later" })
    });

    expect(off.status).toBe(409);
    expect(off.body.error?.code).toBe("CRM_LEADS_TENANT_DISABLED");

    const revoked = await call(revokeLink, {
      method: "POST",
      path: `${LINKS}/${id}/revoke`,
      params: { id },
      body: { reason: "customer_request" }
    });

    expect(revoked.status).toBe(200);

    process.env.CRM_LEADS_ENABLED = "false";

    const disabled = await call(listLinks, { path: LINKS });

    expect(disabled.status).toBe(503);
    expect(disabled.body.error?.code).toBe("CRM_LEADS_DISABLED");
  });

  test("anonymising the person revokes and erases the contact reference but keeps the evidence row", async () => {
    const pipeline = await newPipeline();
    const lead = await newLead(pipeline.id);
    const account = await newAccount(env.tenantId);
    const created = await call(recordLink, {
      method: "POST",
      path: LINKS,
      body: link(lead.id, account)
    });
    const id = created.body.data.id as string;
    const anonymized = await call(anonymizeLead, {
      method: "POST",
      path: `${BASE}/leads/${lead.id}/anonymize`,
      params: { id: lead.id }
    });

    expect(anonymized.status).toBe(200);

    const detail = await call(getLink, {
      path: `${LINKS}/${id}`,
      params: { id }
    });

    expect(detail.body.data).toMatchObject({
      id,
      leadId: lead.id,
      contactRef: null,
      method: "first_party_form",
      revokeReason: "lead_anonymized"
    });
    expect(detail.body.data.erasedAt).toEqual(expect.any(String));
    expect(detail.body.data.revokedAt).toEqual(expect.any(String));

    // The person is gone: a new link to it is refused like a missing lead, and
    // the reference is not in the database any more.
    const relink = await call(recordLink, {
      method: "POST",
      path: LINKS,
      body: link(lead.id, account, { contactRef: "contact:again" })
    });

    expect(relink.status).toBe(404);

    const text = (await admin()`
      SELECT to_jsonb(t)::text AS row FROM awcms_contact_link_evidence t
    `) as { row: string }[];

    expect(text.map((r) => r.row).join("\n")).not.toContain(SECRET_REF);
  });
});
