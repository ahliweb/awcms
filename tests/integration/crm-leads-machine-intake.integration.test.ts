/**
 * Lead intake by a MACHINE CREDENTIAL (Issue #1685, ADR-0153 section 4, ADR-0092,
 * ADR-0181), through the REAL route handlers against a real PostgreSQL.
 *
 * What this proves, each as an assertion that fails when its control is broken:
 *
 *   * a WRITE credential (create, a CIDR, a service account that holds the key)
 *     creates a lead through `POST /intake` and the answer carries the id only;
 *     the lead is `api`, unowned, filed under the service account, audited, and
 *     its event is published; a replay (same key) answers the stored response,
 *     the same source key under a new key answers `200 {id, duplicate}`;
 *   * a PERSON is refused on the machine route and the closed body refuses a
 *     source kind and an owner;
 *   * every other class of credential is refused (read-only, no `create`, a
 *     caller outside its CIDRs, a key the service account does not hold, a
 *     revoked credential) and nothing is written;
 *   * a credential holding EVERY crm_leads key and the widest write class still
 *     cannot use any other write endpoint (the admin endpoints);
 *   * a service account confined to an office: a pipeline of another scope, a
 *     tenant-wide pipeline and an unknown id are ONE answer (also on a replayed
 *     key after the scope moved), a duplicate source key of a lead out of scope
 *     is the uniform `409`;
 *   * tenant isolation: a credential is useless in another tenant, and another
 *     tenant's pipeline id is "not found";
 *   * the per-credential budget answers `429`, and another credential is not
 *     affected.
 *
 * Gated on `DATABASE_URL` (harness section Gating).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import {
  ensureHandlerDatabaseReady,
  getHandlerAdminSql,
  getHandlerDatabaseClient,
  integrationEnabled,
  resetHandlerDatabase,
  teardownHandlerDatabase
} from "./harness";
import {
  ALL_PERMISSIONS,
  BASE,
  createCrmFixture,
  restoreCrmEnv,
  useCrmEnv,
  type Caller
} from "./crm-leads-fixture";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { resetRateLimitForTests } from "../../src/lib/security/rate-limit";
import {
  issueMachineCredential,
  revokeMachineCredential
} from "../../src/modules/identity-access/application/machine-credential-directory";
import type { AccessAction } from "../../src/modules/identity-access/domain/access-control";
import { MACHINE_INTAKE_RATE_LIMIT } from "../../src/modules/crm-leads/domain/crm-leads-constants";
import { POST as intakeRoute } from "../../src/pages/api/v1/crm-leads/intake";
import { PATCH as patchSettings } from "../../src/pages/api/v1/crm-leads/settings";
import { POST as createPipeline } from "../../src/pages/api/v1/crm-leads/pipelines/index";
import { POST as createLead } from "../../src/pages/api/v1/crm-leads/leads/index";
import {
  DELETE as deleteLead,
  PATCH as patchLead
} from "../../src/pages/api/v1/crm-leads/leads/[id]/index";
import { POST as moveLead } from "../../src/pages/api/v1/crm-leads/leads/[id]/move";
import { POST as assignLead } from "../../src/pages/api/v1/crm-leads/leads/[id]/assign";
import { POST as restoreLead } from "../../src/pages/api/v1/crm-leads/leads/[id]/restore";
import { POST as anonymizeLead } from "../../src/pages/api/v1/crm-leads/leads/[id]/anonymize";
import { POST as addTouch } from "../../src/pages/api/v1/crm-leads/leads/[id]/touches";
import { POST as mergeLeads } from "../../src/pages/api/v1/crm-leads/leads/merge";
import { POST as recordLink } from "../../src/pages/api/v1/crm-leads/contact-link-evidence/index";
import { POST as addNote } from "../../src/pages/api/v1/crm-leads/leads/[id]/notes/index";

const fx = createCrmFixture("machine-1685");
const { call, shape } = fx;

const INTAKE = `${BASE}/intake`;
const LOCAL = "127.0.0.1/32";
const WRITE: AccessAction[] = ["create"];
const OTHER_TENANT = "a1685000-0000-4000-8000-0000000000b1";
const SECRET_EMAIL = "prospect.private.1685@example.test";
const SECRET_NAME = "Prospect Privatename";

type World = Awaited<ReturnType<typeof fx.buildBase>> & {
  svcWide: Caller;
  svcA: Caller;
  svcAll: Caller;
  svcNoKey: Caller;
};

let world: World;
let counter = 0;
const suite = integrationEnabled ? describe : describe.skip;
let handlerReady = false;

async function issue(
  svc: Caller,
  keys: string[],
  options: {
    write?: AccessAction[];
    cidrs?: string[];
    tenantId?: string;
    actor?: string;
  } = {}
): Promise<{ token: string; id: string }> {
  const tenantId = options.tenantId ?? world.tenantId;
  const write = options.write ?? [];
  const result = await withTenantOrThrow(
    getHandlerDatabaseClient(),
    tenantId,
    (tx) =>
      issueMachineCredential(
        tx,
        tenantId,
        options.actor ?? world.owner.tenantUserId,
        {
          name: `integration ${(counter += 1)}`,
          tenantUserId: svc.tenantUserId,
          allowedPermissionKeys: keys,
          allowedWriteActions: write,
          allowedIpCidrs: options.cidrs ?? (write.length > 0 ? [LOCAL] : []),
          expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000)
        },
        new Date()
      )
  );

  if (result.outcome !== "issued") throw new Error(result.outcome);

  return { token: result.token, id: result.credential.id };
}

const body = (pipelineId: string, eventId: string, extra: object = {}) => ({
  pipelineId,
  displayName: SECRET_NAME,
  contactPoints: [{ kind: "email", value: SECRET_EMAIL }],
  source: { externalEventId: eventId },
  ...extra
});

const intake = (
  token: string,
  payload: unknown,
  key?: string,
  headers: Record<string, string> = {}
) =>
  call(intakeRoute, {
    method: "POST",
    path: INTAKE,
    body: payload,
    token,
    ...(key ? { idempotencyKey: key } : {}),
    headers
  });

async function newChannelAccount(): Promise<string> {
  const rows = (await getHandlerAdminSql()`
    INSERT INTO awcms_channel_accounts
      (tenant_id, provider, account_kind, external_id, display_name, auth_mode, status)
    VALUES (${world.tenantId}, 'telegram', 'bot', 'bot-2331', 'Support bot',
            'api_token', 'pending')
    RETURNING id
  `) as { id: string }[];

  return rows[0]!.id;
}

async function leadCount(tenantId = world.tenantId): Promise<number> {
  const rows = (await getHandlerAdminSql()`
    SELECT count(*)::int AS n FROM awcms_crm_leads WHERE tenant_id = ${tenantId}
  `) as { n: number }[];

  return rows[0]!.n;
}

suite("crm_leads machine-credential intake (Issue #1685)", () => {
  let wide: { token: string; id: string };

  beforeAll(async () => {
    handlerReady = await ensureHandlerDatabaseReady();

    if (!handlerReady) return;

    useCrmEnv();
    await resetHandlerDatabase();
    resetRateLimitForTests();

    const base = await fx.buildBase("machine-1685");

    world = {
      ...base,
      svcWide: await base.mk("svc-wide", {
        tenantWideKeys: ["crm_leads.leads.create"]
      }),
      svcA: await base.mk("svc-a", {
        tenantWideKeys: ["crm_leads.leads.create"],
        assignments: [{ officeId: base.office.a }]
      }),
      svcAll: await base.mk("svc-all", { tenantWideKeys: ALL_PERMISSIONS }),
      svcNoKey: await base.mk("svc-nokey", {
        tenantWideKeys: ["crm_leads.leads.read"]
      })
    };
    wide = await issue(world.svcWide, ["crm_leads.leads.create"], {
      write: WRITE
    });
  });

  afterAll(async () => {
    restoreCrmEnv();
    resetRateLimitForTests();
    await teardownHandlerDatabase();
  });

  describe("the intake", () => {
    test("creates an `api` lead with the id only, unowned, filed under the service account, audited and published", async () => {
      const before = await leadCount();
      const res = await intake(
        wide.token,
        body(world.pipe.wide, "evt-create-1"),
        "k-create-1"
      );

      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect(Object.keys(res.body.data!).sort()).toEqual(["duplicate", "id"]);
      expect(res.body.data!.duplicate).toBe(false);

      const text = JSON.stringify(res.body).toLowerCase();

      expect(text).not.toContain(SECRET_NAME.toLowerCase());
      expect(text).not.toContain("example.test");
      expect(await leadCount()).toBe(before + 1);

      const admin = getHandlerAdminSql();
      const id = res.body.data!.id as string;
      const lead = (await admin`
        SELECT owner_tenant_user_id, created_by, status, stage_key
        FROM awcms_crm_leads WHERE id = ${id}
      `) as {
        owner_tenant_user_id: string | null;
        created_by: string;
        status: string;
        stage_key: string;
      }[];

      expect(lead[0]!.owner_tenant_user_id).toBeNull();
      expect(lead[0]!.created_by).toBe(world.svcWide.tenantUserId);
      expect(lead[0]!.stage_key).toBe("new");

      const touch = (await admin`
        SELECT source_kind, external_event_id, recorded_by
        FROM awcms_crm_lead_source_touches WHERE lead_id = ${id}
      `) as { source_kind: string; external_event_id: string }[];

      expect(touch).toHaveLength(1);
      expect(touch[0]!.source_kind).toBe("api");
      expect(touch[0]!.external_event_id).toBe("evt-create-1");

      const audit = (await admin`
        SELECT actor_tenant_user_id, attributes::text AS attributes
        FROM awcms_audit_events
        WHERE resource_id = ${id} AND action = 'crm_leads.lead.create'
      `) as { actor_tenant_user_id: string; attributes: string }[];

      expect(audit).toHaveLength(1);
      expect(audit[0]!.actor_tenant_user_id).toBe(world.svcWide.tenantUserId);
      expect(audit[0]!.attributes).toContain('"intake": "machine"');
      expect(audit[0]!.attributes.toLowerCase()).not.toContain("example.test");

      const events = (await admin`
        SELECT event_type FROM awcms_domain_events
        WHERE producer_module = 'crm_leads' AND aggregate_id = ${id}
      `) as { event_type: string }[];

      expect(events.map((e) => e.event_type)).toEqual([
        "awcms.crm_leads.lead.created"
      ]);

      const decision = (await admin`
        SELECT machine_credential_id FROM awcms_abac_decision_logs
        WHERE tenant_id = ${world.tenantId}
          AND machine_credential_id = ${wide.id} AND decision = 'allow'
        LIMIT 1
      `) as { machine_credential_id: string }[];

      expect(decision).toHaveLength(1);

      const stored = (await admin`
        SELECT response_body::text AS body FROM awcms_idempotency_keys
        WHERE tenant_id = ${world.tenantId}
          AND request_scope = 'crm_leads_lead_machine_intake'
          AND idempotency_key = 'k-create-1'
      `) as { body: string }[];

      expect(stored).toHaveLength(1);
      expect(stored[0]!.body.toLowerCase()).not.toContain("example.test");
    });

    test("a replay of the key answers the stored response; a different body under it is a conflict; the same source key under a new key is a duplicate", async () => {
      const first = await intake(
        wide.token,
        body(world.pipe.wide, "evt-replay-1"),
        "k-replay-1"
      );

      expect(first.status).toBe(201);

      const count = await leadCount();
      const replay = await intake(
        wide.token,
        body(world.pipe.wide, "evt-replay-1"),
        "k-replay-1"
      );

      expect(replay.status).toBe(201);
      expect(replay.body.data!.id).toBe(first.body.data!.id);

      const conflict = await intake(
        wide.token,
        body(world.pipe.wide, "evt-replay-1", { displayName: "Someone else" }),
        "k-replay-1"
      );

      expect(conflict.status).toBe(409);
      expect(conflict.body.error!.code).toBe("IDEMPOTENCY_CONFLICT");

      const duplicate = await intake(
        wide.token,
        body(world.pipe.wide, "evt-replay-1"),
        "k-replay-2"
      );

      expect(duplicate.status).toBe(200);
      expect(duplicate.body.data).toEqual({
        id: first.body.data!.id,
        duplicate: true
      });
      expect(await leadCount()).toBe(count);
    });

    test("the Idempotency-Key is required", async () => {
      const count = await leadCount();
      const res = await call(intakeRoute, {
        method: "POST",
        path: INTAKE,
        body: body(world.pipe.wide, "evt-nokey"),
        token: wide.token,
        idempotencyKey: null
      });

      expect(res.status).toBe(400);
      expect(res.body.error!.code).toBe("IDEMPOTENCY_REQUIRED");
      expect(await leadCount()).toBe(count);
    });

    test("the body is closed: no source kind, no owner, no missing replay key; nothing is written", async () => {
      const count = await leadCount();
      const attempts = [
        body(world.pipe.wide, "evt-x", {
          source: { kind: "api", externalEventId: "evt-x" }
        }),
        body(world.pipe.wide, "evt-x", {
          source: { kind: "manual", externalEventId: "evt-x" }
        }),
        body(world.pipe.wide, "evt-x", {
          ownerTenantUserId: world.owner.tenantUserId
        }),
        body(world.pipe.wide, "evt-x", { source: {} }),
        { ...body(world.pipe.wide, "evt-x"), unknown: 1 }
      ];

      for (const attempt of attempts) {
        const res = await intake(wide.token, attempt);

        expect(res.status, JSON.stringify(attempt)).toBe(400);
        expect(res.body.error!.code).toBe("VALIDATION_ERROR");
      }

      expect(await leadCount()).toBe(count);
    });

    test("the tenant switch off is a 409 and writes nothing", async () => {
      const admin = getHandlerAdminSql();
      const count = await leadCount();

      await admin`
        UPDATE awcms_crm_leads_settings SET enabled = false
        WHERE tenant_id = ${world.tenantId}
      `;

      try {
        const res = await intake(
          wide.token,
          body(world.pipe.wide, "evt-off-1"),
          "k-off-1"
        );

        expect(res.status).toBe(409);
        expect(res.body.error!.code).toBe("CRM_LEADS_TENANT_DISABLED");
        expect(await leadCount()).toBe(count);
      } finally {
        await admin`
          UPDATE awcms_crm_leads_settings SET enabled = true
          WHERE tenant_id = ${world.tenantId}
        `;
      }
    });
  });

  describe("who may call it", () => {
    test("#2331: a machine credential records no link by a staff method, whatever it holds", async () => {
      const wideOpen = await issue(world.svcAll, [...ALL_PERMISSIONS], {
        write: ["create", "update"]
      });
      const made = await intake(
        wide.token,
        body(world.pipe.wide, "evt-link-2331"),
        "k-link-2331"
      );

      const byPerson = await call(recordLink, {
        method: "POST",
        path: `${BASE}/contact-link-evidence`,
        body: {
          leadId: made.body.data!.id,
          channelAccountId: await newChannelAccount(),
          contactRef: "contact:2331",
          method: "lead_created_from_conversation",
          provenanceRef: "conversation:2331",
          occurredAt: new Date(Date.now() - 60_000).toISOString()
        },
        token: world.owner.token,
        idempotencyKey: "k-link-2331-person"
      });

      // The machine intake fills `created_by` too; the origin still says `api`.
      expect(byPerson.body.error?.code).toBe(
        "CONTACT_LINK_METHOD_NOT_APPLICABLE"
      );

      for (const method of [
        "lead_created_from_conversation",
        "staff_selected_existing_lead"
      ]) {
        const res = await call(recordLink, {
          method: "POST",
          path: `${BASE}/contact-link-evidence`,
          body: {
            leadId: made.body.data!.id,
            channelAccountId: crypto.randomUUID(),
            contactRef: "contact:2331",
            method,
            provenanceRef: "conversation:2331",
            occurredAt: new Date(Date.now() - 60_000).toISOString()
          },
          token: wideOpen.token,
          idempotencyKey: `k-${method}`
        });

        expect(res.status).toBe(403);
        expect(res.body.error!.code).toBe("INTERACTIVE_SESSION_REQUIRED");
      }
    });

    test("a person, even one holding leads.create tenant-wide, is refused and nothing is written", async () => {
      const count = await leadCount();

      for (const person of [world.owner, world.wide]) {
        const res = await intake(
          person.token,
          body(world.pipe.wide, "evt-person"),
          `k-person-${person.tenantUserId}`
        );

        expect(res.status).toBe(403);
        expect(res.body.error!.code).toBe("MACHINE_CREDENTIAL_REQUIRED");
      }

      expect(await leadCount()).toBe(count);
    });

    test("no other class of credential is served, and nothing is written", async () => {
      const count = await leadCount();
      const readOnly = await issue(world.svcWide, ["crm_leads.leads.create"]);
      const noCreate = await issue(world.svcWide, ["crm_leads.leads.read"], {
        write: WRITE
      });
      const wrongNetwork = await issue(
        world.svcWide,
        ["crm_leads.leads.create"],
        { write: WRITE, cidrs: ["203.0.113.0/24"] }
      );
      const accountLacksKey = await issue(
        world.svcNoKey,
        ["crm_leads.leads.create"],
        { write: WRITE }
      );
      const revoked = await issue(world.svcWide, ["crm_leads.leads.create"], {
        write: WRITE
      });

      await withTenantOrThrow(
        getHandlerDatabaseClient(),
        world.tenantId,
        (tx) =>
          revokeMachineCredential(
            tx,
            world.tenantId,
            revoked.id,
            world.owner.tenantUserId,
            new Date()
          )
      );

      const cases: [string, { token: string }, number][] = [
        ["read-only credential", readOnly, 403],
        ["allow-list without the key", noCreate, 403],
        ["caller outside the CIDRs", wrongNetwork, 403],
        ["service account without the key", accountLacksKey, 403],
        ["revoked credential", revoked, 401]
      ];

      for (const [label, credential, status] of cases) {
        const res = await intake(
          credential.token,
          body(world.pipe.wide, `evt-class-${label}`),
          `k-class-${label}`
        );

        expect(res.status, label).toBe(status);
      }

      expect(await leadCount()).toBe(count);
    });

    test("a credential holding every crm_leads key and the widest write class cannot use any other write endpoint", async () => {
      const wideOpen = await issue(world.svcAll, [...ALL_PERMISSIONS], {
        write: ["create", "update"]
      });
      const target = await fx.lead(
        world.owner.token,
        world.pipe.wide,
        "Admin sweep target",
        null,
        { kind: "manual" }
      );
      const second = await fx.lead(
        world.owner.token,
        world.pipe.wide,
        "Admin sweep second",
        null,
        { kind: "manual" }
      );
      const id = target.id as string;
      const attempts: [string, Parameters<typeof call>[0], any][] = [
        [
          "POST /leads",
          createLead,
          {
            path: `${BASE}/leads`,
            body: {
              pipelineId: world.pipe.wide,
              source: { kind: "manual" }
            }
          }
        ],
        [
          "PATCH /leads/{id}",
          patchLead,
          {
            method: "PATCH",
            path: `${BASE}/leads/${id}`,
            params: { id },
            body: { expectedVersion: target.version, displayName: "Hijacked" }
          }
        ],
        [
          "DELETE /leads/{id}",
          deleteLead,
          {
            method: "DELETE",
            path: `${BASE}/leads/${id}`,
            params: { id },
            body: { expectedVersion: target.version }
          }
        ],
        [
          "POST /leads/{id}/move",
          moveLead,
          {
            path: `${BASE}/leads/${id}/move`,
            params: { id },
            body: { expectedVersion: target.version, toStageKey: "contacted" }
          }
        ],
        [
          "POST /leads/{id}/assign",
          assignLead,
          {
            path: `${BASE}/leads/${id}/assign`,
            params: { id },
            body: {
              expectedVersion: target.version,
              ownerTenantUserId: world.svcAll.tenantUserId
            }
          }
        ],
        [
          "POST /leads/{id}/restore",
          restoreLead,
          { path: `${BASE}/leads/${id}/restore`, params: { id }, body: {} }
        ],
        [
          "POST /leads/{id}/anonymize",
          anonymizeLead,
          { path: `${BASE}/leads/${id}/anonymize`, params: { id }, body: {} }
        ],
        [
          "POST /leads/{id}/touches",
          addTouch,
          {
            path: `${BASE}/leads/${id}/touches`,
            params: { id },
            body: { source: { kind: "import", externalEventId: "evt-sweep" } }
          }
        ],
        [
          "POST /leads/merge",
          mergeLeads,
          {
            path: `${BASE}/leads/merge`,
            body: {
              survivorLeadId: id,
              absorbedLeadId: second.id,
              survivorVersion: target.version,
              absorbedVersion: second.version,
              note: "sweep"
            }
          }
        ],
        [
          "POST /leads/{id}/notes",
          addNote,
          {
            path: `${BASE}/leads/${id}/notes`,
            params: { id },
            body: { body: "a note" }
          }
        ],
        [
          "POST /pipelines",
          createPipeline,
          {
            path: `${BASE}/pipelines`,
            body: {
              code: "swept",
              name: "Swept",
              timeZone: "Asia/Jakarta",
              definition: {
                initialStageKey: "new",
                stages: [{ key: "new", name: "New", category: "new" }],
                transitions: []
              }
            }
          }
        ],
        [
          "PATCH /settings",
          patchSettings,
          {
            method: "PATCH",
            path: `${BASE}/settings`,
            body: { enabled: false }
          }
        ]
      ];
      const admin = getHandlerAdminSql();
      const snapshot = async () =>
        JSON.stringify([
          await admin`SELECT id, version, display_name, status, owner_tenant_user_id, deleted_at FROM awcms_crm_leads WHERE tenant_id = ${world.tenantId} ORDER BY id`,
          await admin`SELECT count(*)::int AS n FROM awcms_crm_pipelines WHERE tenant_id = ${world.tenantId}`,
          await admin`SELECT enabled FROM awcms_crm_leads_settings WHERE tenant_id = ${world.tenantId}`,
          await admin`SELECT count(*)::int AS n FROM awcms_crm_lead_source_touches WHERE tenant_id = ${world.tenantId}`
        ]);
      const before = await snapshot();

      for (const [label, handler, options] of attempts) {
        const res = await call(handler, {
          method: "POST",
          ...options,
          token: wideOpen.token
        });

        expect(res.status, label).toBe(403);
        expect(
          ["INTERACTIVE_SESSION_REQUIRED", "ACCESS_DENIED"],
          `${label}: ${JSON.stringify(res.body)}`
        ).toContain(res.body.error!.code);
      }

      expect(await snapshot()).toBe(before);
    });
  });

  describe("business scope (ADR-0181)", () => {
    test("a service account confined to office A reaches pipeline A, and pipeline B, the tenant-wide pipeline and an unknown id are ONE answer", async () => {
      const a = await issue(world.svcA, ["crm_leads.leads.create"], {
        write: WRITE
      });
      const ok = await intake(
        a.token,
        body(world.pipe.a, "evt-scope-a"),
        "k-scope-a"
      );

      expect(ok.status, JSON.stringify(ok.body)).toBe(201);

      const count = await leadCount();
      const unknown = await intake(
        a.token,
        body("99999999-9999-4999-8999-999999999999", "evt-scope-x"),
        "k-scope-x"
      );
      const other = await intake(
        a.token,
        body(world.pipe.b, "evt-scope-x"),
        "k-scope-x"
      );
      const tenantWide = await intake(
        a.token,
        body(world.pipe.wide, "evt-scope-x"),
        "k-scope-x"
      );

      expect(unknown.status).toBe(422);
      expect(unknown.body.error!.code).toBe("PIPELINE_NOT_FOUND");
      expect(shape(other)).toEqual(shape(unknown));
      expect(shape(tenantWide)).toEqual(shape(unknown));
      expect(await leadCount()).toBe(count);
    });

    test("a replayed key answers the same refusal once the service account's scope has moved away", async () => {
      const a = await issue(world.svcA, ["crm_leads.leads.create"], {
        write: WRITE
      });
      const first = await intake(
        a.token,
        body(world.pipe.a, "evt-moved-1"),
        "k-moved-1"
      );

      expect(first.status).toBe(201);

      const admin = getHandlerAdminSql();

      await admin`
        UPDATE awcms_business_scope_assignments SET scope_id = ${world.office.c}
        WHERE tenant_id = ${world.tenantId}
          AND tenant_user_id = ${world.svcA.tenantUserId}
      `;

      try {
        const replay = await intake(
          a.token,
          body(world.pipe.a, "evt-moved-1"),
          "k-moved-1"
        );
        const unknown = await intake(
          a.token,
          body("99999999-9999-4999-8999-999999999999", "evt-moved-1"),
          "k-moved-1"
        );

        expect(replay.status).toBe(422);
        expect(shape(replay)).toEqual(shape(unknown));
      } finally {
        await admin`
          UPDATE awcms_business_scope_assignments SET scope_id = ${world.office.a}
          WHERE tenant_id = ${world.tenantId}
            AND tenant_user_id = ${world.svcA.tenantUserId}
        `;
      }
    });

    test("a duplicate source key: the id for a lead in scope, ONE uniform 409 (no id) for a lead out of scope", async () => {
      const a = await issue(world.svcA, ["crm_leads.leads.create"], {
        write: WRITE
      });
      const mine = await intake(
        a.token,
        body(world.pipe.a, "evt-dup-mine"),
        "k-dup-mine"
      );
      const inScope = await intake(
        a.token,
        body(world.pipe.a, "evt-dup-mine"),
        "k-dup-mine-2"
      );

      expect(inScope.status).toBe(200);
      expect(inScope.body.data).toEqual({
        id: mine.body.data!.id,
        duplicate: true
      });

      // The service account's scope moves to office B: its OWN earlier lead (of
      // pipeline A) is now out of reach, and the same event id answers the
      // uniform 409 with no id (the source key is the account's namespace).
      const admin = getHandlerAdminSql();

      await admin`
        UPDATE awcms_business_scope_assignments SET scope_id = ${world.office.b}
        WHERE tenant_id = ${world.tenantId}
          AND tenant_user_id = ${world.svcA.tenantUserId}
      `;

      try {
        const outOfScope = await intake(
          a.token,
          body(world.pipe.b, "evt-dup-mine"),
          "k-dup-out"
        );

        expect(outOfScope.status).toBe(409);
        expect(outOfScope.body.error!.code).toBe(
          "SOURCE_EVENT_ALREADY_RECORDED"
        );
        expect(JSON.stringify(outOfScope.body)).not.toContain(
          mine.body.data!.id
        );
      } finally {
        await admin`
          UPDATE awcms_business_scope_assignments SET scope_id = ${world.office.a}
          WHERE tenant_id = ${world.tenantId}
            AND tenant_user_id = ${world.svcA.tenantUserId}
        `;
      }
    });
  });

  describe("the source key is the recording service account's (audit MEDIUM-1)", () => {
    test("two integrations that reuse one event id each get their own lead, and neither learns of the other", async () => {
      const x = await issue(world.svcWide, ["crm_leads.leads.create"], {
        write: WRITE
      });
      const y = await issue(world.svcAll, ["crm_leads.leads.create"], {
        write: WRITE
      });
      const fromX = await intake(
        x.token,
        body(world.pipe.wide, "shared-event-1"),
        "k-ns-x"
      );
      const fromY = await intake(
        y.token,
        body(world.pipe.wide, "shared-event-1"),
        "k-ns-y"
      );

      expect(fromX.status).toBe(201);
      expect(fromY.status).toBe(201);
      expect(fromY.body.data!.id).not.toBe(fromX.body.data!.id);
      expect(fromY.body.data!.duplicate).toBe(false);

      const rows = (await getHandlerAdminSql()`
        SELECT lead_id, channel_account_id, legal_basis, source_kind
        FROM awcms_crm_lead_source_touches
        WHERE lead_id IN (${fromX.body.data!.id}, ${fromY.body.data!.id})
        ORDER BY lead_id
      `) as {
        lead_id: string;
        channel_account_id: string;
        legal_basis: string;
        source_kind: string;
      }[];
      const byLead = new Map(rows.map((row) => [row.lead_id, row]));

      expect(byLead.get(fromX.body.data!.id)!.channel_account_id).toBe(
        world.svcWide.tenantUserId
      );
      expect(byLead.get(fromY.body.data!.id)!.channel_account_id).toBe(
        world.svcAll.tenantUserId
      );
      for (const row of rows) {
        expect(row.legal_basis).toBe("not_stated");
        expect(row.source_kind).toBe("api");
      }
    });

    test("the body cannot name a channel account or a legal basis (a 400, nothing written)", async () => {
      const count = await leadCount();

      for (const extra of [
        { channelAccountId: world.svcAll.tenantUserId },
        { legalBasis: "consent" }
      ]) {
        const res = await intake(
          wide.token,
          body(world.pipe.wide, "evt-ns-body", {
            source: { externalEventId: "evt-ns-body", ...extra }
          })
        );

        expect(res.status).toBe(400);
      }

      expect(await leadCount()).toBe(count);
    });

    test("a person cannot name `api` on the intake or on a later touch, so no one can squat an integration's event ids", async () => {
      const count = await leadCount();
      const squat = await call(createLead, {
        method: "POST",
        path: `${BASE}/leads`,
        body: {
          pipelineId: world.pipe.wide,
          source: {
            kind: "api",
            externalEventId: "shared-event-1",
            channelAccountId: world.svcWide.tenantUserId
          }
        },
        token: world.owner.token
      });

      expect(squat.status).toBe(400);
      expect(await leadCount()).toBe(count);

      const target = await fx.lead(
        world.owner.token,
        world.pipe.wide,
        "Touch target",
        null,
        { kind: "manual" }
      );
      const touch = await call(addTouch, {
        method: "POST",
        path: `${BASE}/leads/${target.id}/touches`,
        params: { id: target.id },
        body: {
          source: {
            kind: "api",
            externalEventId: "shared-event-1",
            channelAccountId: world.svcWide.tenantUserId
          }
        },
        token: world.owner.token
      });

      expect(touch.status).toBe(400);
    });

    test("the audit row names the credential that acted, under a key the redactor keeps", async () => {
      const res = await intake(
        wide.token,
        body(world.pipe.wide, "evt-audit-id"),
        "k-audit-id"
      );
      const rows = (await getHandlerAdminSql()`
        SELECT attributes->>'integrationId' AS id FROM awcms_audit_events
        WHERE resource_id = ${res.body.data!.id} AND action = 'crm_leads.lead.create'
      `) as { id: string }[];

      expect(rows[0]!.id).toBe(wide.id);
    });
  });

  describe("tenant isolation", () => {
    test("a credential acts in its own tenant only: a header cannot redirect it, a transplanted token is unknown, another tenant's pipeline id is not found", async () => {
      const admin = getHandlerAdminSql();

      await admin`
        INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
        VALUES (${OTHER_TENANT}, 'machine-1685-b', 'Machine 1685 B')
      `;

      const other = await fx.seedCaller(
        OTHER_TENANT,
        world.owner.tenantUserId,
        "svc-b",
        { tenantWideKeys: ["crm_leads.leads.create"] }
      );

      await admin`
        INSERT INTO awcms_crm_leads_settings (tenant_id, enabled)
        VALUES (${OTHER_TENANT}, true)
      `;

      const own = await issue(world.svcWide, ["crm_leads.leads.create"], {
        write: WRITE
      });
      const foreign = await issue(other, ["crm_leads.leads.create"], {
        write: WRITE,
        tenantId: OTHER_TENANT,
        actor: other.tenantUserId
      });
      const countB = await leadCount(OTHER_TENANT);
      const hex = (tenantId: string) => tenantId.replaceAll("-", "");
      // `awcmsm_` + 32 hex + `_` = 40 characters; the base64url secret may itself contain `_`.
      const secretOf = (token: string) => token.slice(40);

      // The header is unauthenticated input and the TOKEN wins (ADR-0049): A's
      // credential with B's header still acts in A, and B is untouched.
      const redirected = await intake(
        own.token,
        body(world.pipe.wide, "evt-iso-1"),
        "k-iso-1",
        { "x-awcms-tenant-id": OTHER_TENANT }
      );

      expect(redirected.status, JSON.stringify(redirected.body)).toBe(201);

      const landed = (await admin`
        SELECT tenant_id FROM awcms_crm_leads WHERE id = ${redirected.body.data!.id}
      `) as { tenant_id: string }[];

      expect(landed[0]!.tenant_id).toBe(world.tenantId);
      expect(await leadCount(OTHER_TENANT)).toBe(countB);

      // A's secret under B's tenant, and a never-issued token of B: the same
      // 401 as a token that does not exist at all.
      const transplanted = await intake(
        `awcmsm_${hex(OTHER_TENANT)}_${secretOf(own.token)}`,
        body(world.pipe.wide, "evt-iso-2"),
        "k-iso-2"
      );
      const neverIssued = await intake(
        `awcmsm_${hex(OTHER_TENANT)}_${"A".repeat(43)}`,
        body(world.pipe.wide, "evt-iso-3"),
        "k-iso-3"
      );
      const unknownTenant = await intake(
        `awcmsm_${hex("99999999-9999-4999-8999-999999999999")}_${"A".repeat(43)}`,
        body(world.pipe.wide, "evt-iso-4"),
        "k-iso-4"
      );

      expect(transplanted.status).toBe(401);
      expect(shape(transplanted)).toEqual(shape(neverIssued));
      expect(shape(unknownTenant)).toEqual(shape(neverIssued));

      // B's credential in B, naming A's pipeline: not found, and not written in
      // either tenant (RLS: A's pipeline is not visible from B).
      const countA = await leadCount();
      const crossPipeline = await intake(
        foreign.token,
        body(world.pipe.wide, "evt-iso-5"),
        "k-iso-5"
      );

      expect(crossPipeline.status).toBe(422);
      expect(crossPipeline.body.error!.code).toBe("PIPELINE_NOT_FOUND");
      expect(await leadCount()).toBe(countA);
      expect(await leadCount(OTHER_TENANT)).toBe(countB);
    });
  });

  describe("the request budget", () => {
    test("the 121st request of one credential is a 429 with Retry-After, and another credential is unaffected", async () => {
      resetRateLimitForTests();

      const busy = await issue(world.svcWide, ["crm_leads.leads.create"], {
        write: WRITE
      });
      const calm = await issue(world.svcWide, ["crm_leads.leads.create"], {
        write: WRITE
      });
      const first = await intake(
        busy.token,
        body(world.pipe.wide, "evt-budget-1"),
        "k-budget"
      );

      expect(first.status).toBe(201);

      // Replays spend the budget exactly like a first delivery: the budget is
      // no oracle for "this key was seen".
      for (let i = 1; i < MACHINE_INTAKE_RATE_LIMIT.maxAttempts; i += 1) {
        const replay = await intake(
          busy.token,
          body(world.pipe.wide, "evt-budget-1"),
          "k-budget"
        );

        expect(replay.status).toBe(201);
      }

      const refused = await intake(
        busy.token,
        body(world.pipe.wide, "evt-budget-1"),
        "k-budget"
      );

      expect(refused.status).toBe(429);
      expect(refused.body.error!.code).toBe("RATE_LIMITED");
      expect(
        Number(refused.response.headers.get("retry-after"))
      ).toBeGreaterThan(0);

      const other = await intake(
        calm.token,
        body(world.pipe.wide, "evt-budget-2"),
        "k-budget-2"
      );

      expect(other.status).toBe(201);
      resetRateLimitForTests();
    });
  });
});
