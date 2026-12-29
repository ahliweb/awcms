/**
 * The optional lead-to-profile link through the REAL route handlers against a
 * real PostgreSQL (Issue #1678, ADR-0153 section 5 and N2, owner decision O6):
 *
 *   * default-deny and every guard bites (which also proves each permission is
 *     seeded by sql/942);
 *   * the link is written by `profile_identity`'s port into
 *     `awcms_profile_entity_links` with method, provenance (the evidence id),
 *     who and when; it needs a LIVE evidence row of the SAME lead;
 *   * a profile of another tenant, a missing, a soft-deleted and a merged
 *     profile all answer the same 404; so do foreign or revoked evidence;
 *   * tenant isolation under FORCE RLS; a database CHECK refuses a lead link
 *     without its evidence, and a trigger refuses editing one;
 *   * revoking and the anonymising erasure DELETE the link, so the profile is
 *     no longer held out of its 90-day anonymisation (sql/940);
 *   * no profile name in any response, audit row or idempotency row.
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
import {
  generateSessionToken,
  hashSessionToken
} from "../../src/lib/auth/session-token";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { grantRolePolicy } from "../../src/modules/identity-access/application/access-policy-writer";
import { softDeleteParty } from "../../src/modules/profile-identity/application/party-directory";
import { crmLeadsModule } from "../../src/modules/crm-leads/module";
import { POST as authLogin } from "../../src/pages/api/v1/auth/login";
import { POST as setupInitialize } from "../../src/pages/api/v1/setup/initialize";
import { PATCH as patchSettings } from "../../src/pages/api/v1/crm-leads/settings";
import { POST as createPipeline } from "../../src/pages/api/v1/crm-leads/pipelines/index";
import { POST as createLead } from "../../src/pages/api/v1/crm-leads/leads/index";
import { POST as anonymizeLead } from "../../src/pages/api/v1/crm-leads/leads/[id]/anonymize";
import { POST as recordLink } from "../../src/pages/api/v1/crm-leads/contact-link-evidence/index";
import {
  GET as getProfileLink,
  POST as linkProfile
} from "../../src/pages/api/v1/crm-leads/leads/[id]/profile-link/index";
import { POST as revokeEvidence } from "../../src/pages/api/v1/crm-leads/contact-link-evidence/[id]/revoke";
import { POST as revokeProfileLink } from "../../src/pages/api/v1/crm-leads/leads/[id]/profile-link/revoke";

const OWNER_PASSWORD = randomBytes(12).toString("hex") + "-Aa1!";
const BASE = "/api/v1/crm-leads";
const RING_KEY = Buffer.from(
  Array.from({ length: 32 }, (_, i) => (i * 7 + 3) % 251)
).toString("base64");
const HASH_KEY = Buffer.from(
  Array.from({ length: 32 }, (_, i) => (i * 13 + 17) % 251)
).toString("base64");
const OTHER_TENANT = "a1678000-0000-4000-8000-0000000000bb";
const SECRET_REF = "contact:secretref-zebra-9";
const PROFILE_NAME = "Zebra Profile Name 9";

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
  const loginIdentifier = "plinks-owner@example.com";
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
  const token = generateSessionToken();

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

async function persistedText(): Promise<string> {
  const rows = (await admin()`
    SELECT to_jsonb(t)::text AS row FROM awcms_audit_events t
    UNION ALL SELECT to_jsonb(t)::text FROM awcms_idempotency_keys t
    UNION ALL SELECT to_jsonb(t)::text FROM awcms_domain_events t
  `) as { row: string }[];

  return rows.map((entry) => entry.row).join("\n");
}

/**
 * An evidence UPDATE the way every real path runs it: inside a tenant
 * transaction (the cleanup trigger's owner is not a superuser, so the tenant
 * isolation policy needs `app.current_tenant_id`, exactly like any other tenant
 * table). The retention sweep and the application both set it.
 */
async function inTenant(
  tenantId: string,
  work: (tx: Bun.SQL) => Promise<unknown>
): Promise<void> {
  await admin().begin(async (tx) => {
    await tx`SELECT set_config('app.current_tenant_id', ${tenantId}, true)`;
    await work(tx);
  });
}

async function rejects(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (error) {
    return String((error as Error).message);
  }

  throw new Error("expected the statement to be refused");
}

async function newProfile(
  tenantId: string,
  over: { deletedDays?: number; mergedInto?: string } = {}
): Promise<string> {
  const rows = (await admin()`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name,
                                deleted_at, merged_into_profile_id)
    VALUES (${tenantId}, 'person', ${PROFILE_NAME},
            ${over.deletedDays === undefined ? null : admin()`now() - make_interval(days => ${over.deletedDays}::int)`},
            ${over.mergedInto ?? null})
    RETURNING id
  `) as { id: string }[];

  return rows[0]!.id;
}

async function newEvidence(
  leadId: string,
  tenantId = env.tenantId,
  token?: string,
  method = "first_party_form"
): Promise<string> {
  const account = await newAccount(tenantId);
  const created = await call(recordLink, {
    method: "POST",
    path: `${BASE}/contact-link-evidence`,
    body: {
      leadId,
      channelAccountId: account,
      contactRef: `contact:${crypto.randomUUID()}`,
      method,
      provenanceRef: "submission:42",
      occurredAt: new Date(Date.now() - 60_000).toISOString()
    },
    token,
    tenantId
  });

  expect(created.status).toBe(201);

  return created.body.data.id as string;
}

function profileLink(
  leadId: string,
  body: { profileId: string; evidenceId: string },
  extra: { token?: string | null; tenantId?: string; key?: string | null } = {}
) {
  return call(linkProfile, {
    method: "POST",
    path: `${BASE}/leads/${leadId}/profile-link`,
    params: { id: leadId },
    body,
    token: extra.token,
    tenantId: extra.tenantId,
    idempotencyKey: extra.key
  });
}

function readProfileLink(
  leadId: string,
  token?: string | null,
  tenantId?: string
) {
  return call(getProfileLink, {
    path: `${BASE}/leads/${leadId}/profile-link`,
    params: { id: leadId },
    token,
    tenantId
  });
}

function removeProfileLink(leadId: string, token?: string | null) {
  return call(revokeProfileLink, {
    method: "POST",
    path: `${BASE}/leads/${leadId}/profile-link/revoke`,
    params: { id: leadId },
    body: { reason: "wrong_person" },
    token
  });
}

async function linkRows(leadId: string) {
  return (await admin()`
    SELECT profile_id, method, provenance_ref, linked_by, module_key, entity_type
    FROM awcms_profile_entity_links WHERE entity_id = ${leadId}
  `) as {
    profile_id: string;
    method: string;
    provenance_ref: string;
    linked_by: string;
    module_key: string;
    entity_type: string;
  }[];
}

const suite = integrationEnabled ? describe : describe.skip;
let handlerReady = false;

suite("lead profile link (Issue #1678)", () => {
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

  test("default deny: 401, 403, and every guard bites", async () => {
    const pipeline = await newPipeline();
    const lead = await newLead(pipeline.id);
    const profile = await newProfile(env.tenantId);
    const evidence = await newEvidence(lead.id);
    const permissions = ["read", "create", "revoke"].map(
      (action) => `crm_leads.profile_links.${action}`
    );
    const routes = [
      {
        permission: permissions[0]!,
        run: (t: string | null) => readProfileLink(lead.id, t)
      },
      {
        permission: permissions[1]!,
        run: (t: string | null) =>
          profileLink(
            lead.id,
            { profileId: profile, evidenceId: evidence },
            { token: t }
          )
      },
      {
        permission: permissions[2]!,
        run: (t: string | null) => removeProfileLink(lead.id, t)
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

    // Nothing was written by the refused calls.
    expect(await linkRows(lead.id)).toEqual([]);
  });

  test("a link carries method, provenance, who and when; it is idempotent and exclusive", async () => {
    const pipeline = await newPipeline();
    const lead = await newLead(pipeline.id);
    const profile = await newProfile(env.tenantId);
    const evidence = await newEvidence(lead.id);
    const key = nextKey();
    const created = await profileLink(
      lead.id,
      { profileId: profile, evidenceId: evidence },
      { key }
    );

    expect(created.status).toBe(201);
    expect(created.body.data.link).toMatchObject({
      leadId: lead.id,
      profileId: profile,
      method: "first_party_form",
      evidenceId: evidence
    });

    const rows = await linkRows(lead.id);

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      profile_id: profile,
      method: "first_party_form",
      provenance_ref: evidence,
      module_key: "crm_leads",
      entity_type: "lead"
    });
    expect(rows[0]!.linked_by).toEqual(expect.any(String));

    // Same Idempotency-Key replays; the same link under a new key is a duplicate.
    const replay = await profileLink(
      lead.id,
      { profileId: profile, evidenceId: evidence },
      { key }
    );

    expect(replay.status).toBe(201);

    const duplicate = await profileLink(lead.id, {
      profileId: profile,
      evidenceId: evidence
    });

    expect(duplicate.status).toBe(200);
    expect(duplicate.body.data.duplicate).toBe(true);
    expect(await linkRows(lead.id)).toHaveLength(1);

    // Another profile for the same lead is refused.
    const other = await newProfile(env.tenantId);
    const clash = await profileLink(lead.id, {
      profileId: other,
      evidenceId: evidence
    });

    expect(clash.status).toBe(409);
    expect(clash.body.error?.code).toBe("LEAD_ALREADY_LINKED");

    const read = await readProfileLink(lead.id);

    expect(read.status).toBe(200);
    expect(read.body.data.link.profileId).toBe(profile);
  });

  test("a profile of another tenant, a missing, a deleted and a merged profile all answer the same 404", async () => {
    const pipeline = await newPipeline();
    const lead = await newLead(pipeline.id);
    const evidence = await newEvidence(lead.id);

    await admin()`
      INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
      VALUES (${OTHER_TENANT}, 'plinks-other', 'plinks-other')
    `;

    const foreign = await newProfile(OTHER_TENANT);
    const deleted = await newProfile(env.tenantId, { deletedDays: 1 });
    const survivor = await newProfile(env.tenantId);
    const merged = await newProfile(env.tenantId, { mergedInto: survivor });
    const bodies: string[] = [];

    for (const profileId of [
      foreign,
      deleted,
      merged,
      "99999999-9999-4999-8999-999999999999"
    ]) {
      const res = await profileLink(lead.id, {
        profileId,
        evidenceId: evidence
      });

      expect(res.status).toBe(404);
      bodies.push(JSON.stringify(res.body));
    }

    expect(new Set(bodies.map((b) => b.replace(/corr-[\w-]+/g, ""))).size).toBe(
      1
    );
    expect(await linkRows(lead.id)).toEqual([]);
  });

  test("#2331: evidence of a staff member's own act does not justify a canonical profile", async () => {
    const pipeline = await newPipeline();
    const lead = await newLead(pipeline.id);
    const profile = await newProfile(env.tenantId);
    const evidence = await newEvidence(
      lead.id,
      env.tenantId,
      undefined,
      "staff_selected_existing_lead"
    );
    const refused = await profileLink(lead.id, {
      profileId: profile,
      evidenceId: evidence
    });

    expect(refused.status).toBe(409);
    expect(refused.body.error?.code).toBe("PROFILE_LINK_EVIDENCE_NOT_ACCEPTED");
    expect(await linkRows(lead.id)).toHaveLength(0);

    const answered = await newEvidence(
      lead.id,
      env.tenantId,
      undefined,
      "reply_to_addressed_message"
    );

    expect(
      (
        await profileLink(lead.id, {
          profileId: profile,
          evidenceId: answered
        })
      ).status
    ).toBe(201);
  });

  test("the evidence must be live and belong to the SAME lead", async () => {
    const pipeline = await newPipeline();
    const lead = await newLead(pipeline.id);
    const otherLead = await newLead(pipeline.id);
    const profile = await newProfile(env.tenantId);
    const foreignEvidence = await newEvidence(otherLead.id);
    const revokedEvidence = await newEvidence(lead.id);

    await inTenant(env.tenantId, async (tx) => {
      await tx`
        UPDATE awcms_contact_link_evidence
        SET revoked_at = now(), revoked_by = recorded_by, revoke_reason = 'wrong_person'
        WHERE id = ${revokedEvidence}
      `;
    });

    for (const evidenceId of [
      foreignEvidence,
      revokedEvidence,
      "99999999-9999-4999-8999-999999999999"
    ]) {
      const res = await profileLink(lead.id, {
        profileId: profile,
        evidenceId
      });

      expect(res.status).toBe(404);
    }

    expect(await linkRows(lead.id)).toEqual([]);
  });

  test("tenant isolation: another tenant sees no link, and cannot link this lead", async () => {
    const pipeline = await newPipeline();
    const lead = await newLead(pipeline.id);
    const profile = await newProfile(env.tenantId);
    const evidence = await newEvidence(lead.id);

    expect(
      (await profileLink(lead.id, { profileId: profile, evidenceId: evidence }))
        .status
    ).toBe(201);

    await admin()`
      INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
      VALUES (${OTHER_TENANT}, 'plinks-other', 'plinks-other')
    `;

    const otherOwner = await seedUser(OTHER_TENANT, "other", ALL_PERMISSIONS);

    await enableTenant(otherOwner.token, OTHER_TENANT);

    const otherProfile = await newProfile(OTHER_TENANT);
    const attempt = await profileLink(
      lead.id,
      { profileId: otherProfile, evidenceId: evidence },
      { token: otherOwner.token, tenantId: OTHER_TENANT }
    );

    expect(attempt.status).toBe(404);

    // The row is invisible through the other tenant API. Raw-SQL RLS as the
    // non-superuser role is covered by the role-separation suites; this harness
    // world connects as a superuser.
    expect(
      (await readProfileLink(lead.id, otherOwner.token, OTHER_TENANT)).status
    ).toBe(404);
  });

  test("the database refuses a lead link without evidence, and refuses editing one", async () => {
    const pipeline = await newPipeline();
    const lead = await newLead(pipeline.id);
    const profile = await newProfile(env.tenantId);
    const evidence = await newEvidence(lead.id);

    const bare = await rejects(
      () => admin()`
        INSERT INTO awcms_profile_entity_links
          (tenant_id, profile_id, module_key, entity_type, entity_id)
        VALUES (${env.tenantId}, ${profile}, 'crm_leads', 'lead', ${lead.id})
      `
    );

    expect(bare).toContain("awcms_profile_entity_links_provenance_check");

    const badMethod = await rejects(
      () => admin()`
        INSERT INTO awcms_profile_entity_links
          (tenant_id, profile_id, module_key, entity_type, entity_id,
           method, provenance_ref, linked_by)
        SELECT ${env.tenantId}, ${profile}, 'crm_leads', 'lead', ${lead.id},
               'fuzzy_name_match', 'x', id
        FROM awcms_tenant_users WHERE tenant_id = ${env.tenantId} LIMIT 1
      `
    );

    expect(badMethod).toContain("awcms_profile_entity_links_provenance_check");

    expect(
      (await profileLink(lead.id, { profileId: profile, evidenceId: evidence }))
        .status
    ).toBe(201);

    const edit = await rejects(
      () => admin()`
        UPDATE awcms_profile_entity_links SET method = 'reply_to_addressed_message'
        WHERE entity_id = ${lead.id}
      `
    );

    expect(edit).toContain("never edited");

    // Nor can another module's row be turned into a lead link.
    const other = await newProfile(env.tenantId);

    await admin()`
      INSERT INTO awcms_profile_entity_links
        (tenant_id, profile_id, module_key, entity_type, entity_id)
      VALUES (${env.tenantId}, ${other}, 'probe', 'probe', ${crypto.randomUUID()})
    `;

    const retarget = await rejects(
      () => admin()`
        UPDATE awcms_profile_entity_links SET module_key = 'crm_leads'
        WHERE profile_id = ${other}
      `
    );

    expect(retarget).toContain("never edited");
  });

  test("revoking and the anonymising erasure DELETE the link, so the profile is no longer held", async () => {
    const pipeline = await newPipeline();
    const profile = await newProfile(env.tenantId, { deletedDays: 100 });
    const heldBy = async (): Promise<number> =>
      (
        (await admin()`
        SELECT count(*)::int AS n FROM awcms_profile_entity_links
        WHERE profile_id = ${profile}
      `) as { n: number }[]
      )[0]!.n;

    // Soft-deleted profiles are refused for a NEW link, so link a live one and
    // age it afterwards (the same state a profile reaches after the link).
    const live = await newProfile(env.tenantId);
    const leadA = await newLead(pipeline.id);
    const evidenceA = await newEvidence(leadA.id);

    expect(
      (
        await profileLink(leadA.id, {
          profileId: live,
          evidenceId: evidenceA
        })
      ).status
    ).toBe(201);

    // While linked, the 90-day sweep sees the profile as in use.
    await admin()`
      UPDATE awcms_profiles SET deleted_at = now() - interval '100 days'
      WHERE id = ${live}
    `;
    // Nothing but the link may hold it: the person was recorded as not reachable (#2405).
    await admin()`
      INSERT INTO awcms_data_lifecycle_erasure_notices
        (tenant_id, profile_id, episode_started_at, before_outcome, before_recorded_at)
      SELECT tenant_id, id, deleted_at, 'no_address', now()
      FROM awcms_profiles WHERE id = ${live}
    `;
    await admin().begin(async (tx) => {
      await tx`SELECT set_config('app.current_tenant_id', ${env.tenantId}, true)`;

      const due = (await tx`
        SELECT count(*)::int AS n FROM awcms_retained_profile_eligible(${env.tenantId}::uuid, 100)
        WHERE kind = 'profile' AND row_id = ${live}
      `) as { n: number }[];

      expect(due[0]!.n).toBe(0);
    });

    // Revoke: the row is gone and the profile is due again.
    expect((await removeProfileLink(leadA.id)).status).toBe(200);
    expect(await linkRows(leadA.id)).toEqual([]);
    expect((await removeProfileLink(leadA.id)).status).toBe(404);
    await admin().begin(async (tx) => {
      await tx`SELECT set_config('app.current_tenant_id', ${env.tenantId}, true)`;

      const due = (await tx`
        SELECT count(*)::int AS n FROM awcms_retained_profile_eligible(${env.tenantId}::uuid, 100)
        WHERE kind = 'profile' AND row_id = ${live}
      `) as { n: number }[];

      expect(due[0]!.n).toBe(1);
    });
    expect(await heldBy()).toBe(0);

    // The anonymising erasure of the lead removes its link too.
    const profileB = await newProfile(env.tenantId);
    const leadB = await newLead(pipeline.id);
    const evidenceB = await newEvidence(leadB.id);

    expect(
      (
        await profileLink(leadB.id, {
          profileId: profileB,
          evidenceId: evidenceB
        })
      ).status
    ).toBe(201);

    const anonymized = await call(anonymizeLead, {
      method: "POST",
      path: `${BASE}/leads/${leadB.id}/anonymize`,
      params: { id: leadB.id }
    });

    expect(anonymized.status).toBe(200);
    expect(await linkRows(leadB.id)).toEqual([]);
    // The profile row itself is untouched by the lead's erasure.
    expect(
      (
        (await admin()`SELECT count(*)::int AS n FROM awcms_profiles WHERE id = ${profileB}`) as {
          n: number;
        }[]
      )[0]!.n
    ).toBe(1);
    // An erased lead can no longer be linked.
    expect(
      (
        await profileLink(leadB.id, {
          profileId: profileB,
          evidenceId: evidenceB
        })
      ).status
    ).toBe(404);
  });

  test("soft-deleting the profile ends its links, so a lead link never holds it out of its own retention", async () => {
    const pipeline = await newPipeline();
    const lead = await newLead(pipeline.id);
    const profile = await newProfile(env.tenantId);
    const evidence = await newEvidence(lead.id);

    expect(
      (await profileLink(lead.id, { profileId: profile, evidenceId: evidence }))
        .status
    ).toBe(201);
    expect(await linkRows(lead.id)).toHaveLength(1);

    const actor = (await seedUser(env.tenantId, "deleter", [])).tenantUserId;
    const deleted = await withTenantOrThrow(
      getHandlerDatabaseClient(),
      env.tenantId,
      (tx) =>
        softDeleteParty(tx, env.tenantId, actor, profile, "customer request")
    );

    expect(deleted).toBe(true);
    expect(await linkRows(lead.id)).toEqual([]);

    // The lead reads as unlinked (the read goes through the port, no copy).
    const read = await readProfileLink(lead.id);

    expect(read.status).toBe(200);
    expect(read.body.data.link).toBeNull();

    // The deletion audit row says how many links ended with the profile.
    const audit = (await admin()`
      SELECT attributes->>'entityLinksRemoved' AS n FROM awcms_audit_events
      WHERE module_key = 'profile_identity' AND action = 'delete'
        AND resource_id = ${profile}
    `) as { n: string }[];

    expect(audit[0]?.n).toBe("1");

    const rows = (await admin()`
      SELECT attributes FROM awcms_audit_events
      WHERE module_key = 'profile_identity' AND action = 'entity_link.remove'
        AND attributes->>'profileId' = ${profile}
    `) as { attributes: Record<string, unknown> }[];

    expect(rows).toHaveLength(1);
    expect(rows[0]!.attributes).toMatchObject({
      entityId: lead.id,
      evidenceId: evidence,
      method: "first_party_form",
      reason: "profile_deleted"
    });
    expect(rows[0]!.attributes.linkedBy).toEqual(expect.any(String));
  });

  test("revoking the evidence ends the profile link in the same transaction, with an audit row", async () => {
    const pipeline = await newPipeline();
    const lead = await newLead(pipeline.id);
    const profile = await newProfile(env.tenantId);
    const evidence = await newEvidence(lead.id);

    expect(
      (await profileLink(lead.id, { profileId: profile, evidenceId: evidence }))
        .status
    ).toBe(201);

    const revoked = await call(revokeEvidence, {
      method: "POST",
      path: `${BASE}/contact-link-evidence/${evidence}/revoke`,
      params: { id: evidence },
      body: { reason: "wrong_person" }
    });

    expect(revoked.status).toBe(200);
    expect(await linkRows(lead.id)).toEqual([]);
    expect((await readProfileLink(lead.id)).body.data.link).toBeNull();

    const audit = (await admin()`
      SELECT attributes FROM awcms_audit_events
      WHERE action = 'crm_leads.profile_link.revoke'
        AND attributes->>'leadId' = ${lead.id}
    `) as { attributes: Record<string, unknown> }[];

    expect(audit).toHaveLength(1);
    expect(audit[0]!.attributes).toMatchObject({
      evidenceId: evidence,
      reason: "evidence_revoked",
      profileId: profile
    });

    // With the evidence revoked a new link needs a new, live evidence row.
    expect(
      (await profileLink(lead.id, { profileId: profile, evidenceId: evidence }))
        .status
    ).toBe(404);
  });

  test("the anonymising erasure ends the link with an evidence_erased audit row", async () => {
    const pipeline = await newPipeline();
    const lead = await newLead(pipeline.id);
    const profile = await newProfile(env.tenantId);
    const evidence = await newEvidence(lead.id);

    expect(
      (await profileLink(lead.id, { profileId: profile, evidenceId: evidence }))
        .status
    ).toBe(201);
    expect(
      (
        await call(anonymizeLead, {
          method: "POST",
          path: `${BASE}/leads/${lead.id}/anonymize`,
          params: { id: lead.id }
        })
      ).status
    ).toBe(200);
    expect(await linkRows(lead.id)).toEqual([]);

    const audit = (await admin()`
      SELECT attributes FROM awcms_audit_events
      WHERE action = 'crm_leads.profile_link.revoke'
        AND attributes->>'leadId' = ${lead.id}
    `) as { attributes: Record<string, unknown> }[];

    expect(audit).toHaveLength(1);
    expect(audit[0]!.attributes).toMatchObject({ reason: "evidence_erased" });
  });

  test("a path that runs no application code (the SQL retention sweep) cannot leave a link behind: the database ends it", async () => {
    const pipeline = await newPipeline();
    const lead = await newLead(pipeline.id);
    const profile = await newProfile(env.tenantId);
    const evidence = await newEvidence(lead.id);

    expect(
      (await profileLink(lead.id, { profileId: profile, evidenceId: evidence }))
        .status
    ).toBe(201);

    await inTenant(env.tenantId, async (tx) => {
      await tx`
        UPDATE awcms_contact_link_evidence
        SET contact_ref = NULL, erased_at = now(), revoked_at = now(),
            revoked_by = recorded_by, revoke_reason = 'lead_anonymized'
        WHERE id = ${evidence}
      `;
    });

    expect(await linkRows(lead.id)).toEqual([]);
  });

  test("a caller confined to another office gets the same 404 for the link of an out-of-scope lead as for a missing one", async () => {
    const owner = env.token;
    const sql = admin();
    const offices: string[] = [];

    for (const code of ["pl-a", "pl-b"]) {
      const row = (await sql`
        INSERT INTO awcms_offices (tenant_id, office_code, office_name)
        VALUES (${env.tenantId}, ${code}, ${code}) RETURNING id
      `) as { id: string }[];

      offices.push(row[0]!.id);
    }

    const scoped = await call(createPipeline, {
      method: "POST",
      path: `${BASE}/pipelines`,
      body: {
        code: "scoped",
        name: "Scoped",
        timeZone: "Asia/Jakarta",
        scope: { type: "office", id: offices[1]! },
        definition: DEFINITION
      },
      token: owner
    });

    expect(scoped.status).toBe(201);

    const lead = await newLead(scoped.body.data.id);
    const profile = await newProfile(env.tenantId);
    const evidence = await newEvidence(lead.id);

    expect(
      (await profileLink(lead.id, { profileId: profile, evidenceId: evidence }))
        .status
    ).toBe(201);

    const confined = await seedUser(env.tenantId, "confined", ALL_PERMISSIONS);

    await sql`
      INSERT INTO awcms_business_scope_assignments
        (tenant_id, tenant_user_id, scope_type, scope_id,
         granted_by_tenant_user_id, effective_from)
      VALUES (${env.tenantId}, ${confined.tenantUserId}, 'office', ${offices[0]!},
              ${confined.tenantUserId}, now() - interval '1 minute')
    `;

    const refused = await readProfileLink(lead.id, confined.token);
    const missing = await readProfileLink(
      "99999999-9999-4999-8999-999999999999",
      confined.token
    );
    const scrub = (body: unknown) =>
      JSON.stringify(body).replace(/corr-[\w-]+/g, "");

    expect(refused.status).toBe(404);
    expect(missing.status).toBe(404);
    expect(scrub(refused.body)).toBe(scrub(missing.body));
    // The owner (tenant-wide) still reads it.
    expect((await readProfileLink(lead.id)).body.data.link.profileId).toBe(
      profile
    );
  });

  test("no profile name reaches a response, an audit row or an idempotency row", async () => {
    const pipeline = await newPipeline();
    const lead = await newLead(pipeline.id);
    const profile = await newProfile(env.tenantId);
    const evidence = await newEvidence(lead.id);
    const created = await profileLink(lead.id, {
      profileId: profile,
      evidenceId: evidence
    });
    const read = await readProfileLink(lead.id);
    const removed = await removeProfileLink(lead.id);
    const text =
      JSON.stringify([created.body, read.body, removed.body]) +
      (await persistedText());

    expect(text).not.toContain(PROFILE_NAME);
    expect(text).not.toContain(SECRET_REF);
    expect(text).toContain("crm_leads.profile_link.create");
    expect(text).toContain("crm_leads.profile_link.revoke");
  });
});
