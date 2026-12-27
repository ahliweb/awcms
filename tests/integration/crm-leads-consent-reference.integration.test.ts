/**
 * The opaque consent reference of a lead (Issue #1676, `sql/951`, ADR-0153 N3),
 * against a real PostgreSQL under the world-1 ephemeral-database harness, as the
 * REAL roles: the runtime role `awcms_app` writes through the port adapter (the
 * only writer), and `awcms_worker` runs the retention sweep.
 *
 * What is proved here, and could not be by a pure test:
 *
 * - the write: columns, event, audit row, no `version` bump, tenant isolation;
 * - replay, order and re-statement semantics under the lead's row lock,
 *   including two concurrent identical changes;
 * - the fail-closed refusals (module off at the deployment and the tenant
 *   level, another tenant's lead, an anonymised lead, a malformed request);
 * - erasure for EVERY writer of an anonymised row: the application path, a raw
 *   UPDATE by the runtime role and the retention sweep (a SECURITY DEFINER
 *   function whose column grants were NOT changed by `sql/951`);
 * - the privilege surface: the worker role cannot read the columns, and the
 *   database refuses a half-written change.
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

import {
  appRoleActivated,
  assertRejected,
  getAdminSql,
  getAppRoleSql,
  getWorkerRoleSql,
  integrationEnabled,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase,
  workerRoleActivated
} from "./harness";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { createLeadConsentReferencePortAdapter } from "../../src/modules/crm-leads/application/lead-consent-reference-port-adapter";
import { legalHoldGuardPortAdapter } from "../../src/modules/data-lifecycle/application/legal-hold-guard-port-adapter";
import { anonymizeLead } from "../../src/modules/crm-leads/application/lead-directory";
import { sweepLeadRetention } from "../../src/modules/crm-leads/application/lead-retention";
import type { LeadConsentReferenceRequest } from "../../src/modules/_shared/ports/lead-consent-reference-port";

const T1 = "a1676000-0000-4000-8000-0000000000a1";
const T2 = "a1676000-0000-4000-8000-0000000000b1";
const EVENT_TYPE = "awcms.crm_leads.lead.consent_changed";

const port = createLeadConsentReferencePortAdapter();
const users: Record<string, string> = {};
const pipelines: Record<string, { pipeline: string; revision: string }> = {};
let counter = 0;
let savedSwitch: string | undefined;

async function seedTenants(): Promise<void> {
  const admin = getAdminSql();

  for (const [id, code] of [
    [T1, "consent-one"],
    [T2, "consent-two"]
  ] as const) {
    await admin`
      INSERT INTO awcms_tenants (id, tenant_code, tenant_name, status)
      VALUES (${id}, ${code}, ${code}, 'active')
    `;

    counter += 1;
    const profile = (await admin`
      INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
      VALUES (${id}, 'person', 'Staff') RETURNING id
    `) as { id: string }[];
    const identity = (await admin`
      INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
      VALUES (${id}, ${profile[0]!.id}, ${`cr-${counter}@example.test`}, 'x')
      RETURNING id
    `) as { id: string }[];
    const user = (await admin`
      INSERT INTO awcms_tenant_users (tenant_id, identity_id)
      VALUES (${id}, ${identity[0]!.id}) RETURNING id
    `) as { id: string }[];

    users[id] = user[0]!.id;

    pipelines[id] = await admin.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;

      const pipeline = (await tx`
        INSERT INTO awcms_crm_pipelines (tenant_id, code, name, current_revision_number)
        VALUES (${id}, 'cr', 'Consent', 1) RETURNING id
      `) as { id: string }[];
      const revision = (await tx`
        INSERT INTO awcms_crm_pipeline_revisions
          (tenant_id, pipeline_id, revision_number, initial_stage_key,
           definition_hash, published_by)
        VALUES (${id}, ${pipeline[0]!.id}, 1, 'new', ${"0".repeat(64)}, ${users[id]!})
        RETURNING id
      `) as { id: string }[];

      await tx`
        INSERT INTO awcms_crm_pipeline_stages
          (tenant_id, revision_id, stage_key, name, position, category)
        VALUES (${id}, ${revision[0]!.id}, 'new', 'New', 1, 'new')
      `;

      return { pipeline: pipeline[0]!.id, revision: revision[0]!.id };
    });

    await switchTenant(id, true);
  }
}

async function switchTenant(tenant: string, enabled: boolean): Promise<void> {
  await getAdminSql()`
    INSERT INTO awcms_crm_leads_settings (tenant_id, enabled)
    VALUES (${tenant}, ${enabled})
    ON CONFLICT (tenant_id) DO UPDATE SET enabled = EXCLUDED.enabled
  `;
}

async function lead(
  tenant: string,
  options: {
    status?: "open" | "merged" | "anonymized";
    deleted?: boolean;
    old?: boolean;
    consent?: string;
  } = {}
): Promise<string> {
  const { pipeline, revision } = pipelines[tenant]!;

  counter += 1;

  return getAdminSql().begin(async (tx) => {
    await tx`SET LOCAL session_replication_role = replica`;

    const survivor =
      options.status === "merged"
        ? (
            (await tx`
            INSERT INTO awcms_crm_leads
              (tenant_id, pipeline_id, revision_id, stage_key, stage_category, display_name)
            VALUES (${tenant}, ${pipeline}, ${revision}, 'new', 'new', 'Survivor')
            RETURNING id
          `) as { id: string }[]
          )[0]!.id
        : null;
    const rows = (await tx`
      INSERT INTO awcms_crm_leads
        (tenant_id, pipeline_id, revision_id, stage_key, stage_category,
         stage_entered_at, display_name, status, anonymized_at,
         merged_into_lead_id, deleted_at, deleted_by,
         consent_ref, consent_ref_authority, consent_ref_change_ref,
         consent_ref_occurred_at, consent_ref_recorded_at)
      VALUES (${tenant}, ${pipeline}, ${revision}, 'new', 'new',
              ${options.old ? tx`now() - interval '13 months'` : tx`now()`},
              ${options.status === "anonymized" ? null : `Prospect ${counter}`},
              ${options.status ?? "open"},
              ${options.status === "anonymized" ? tx`now()` : null},
              ${survivor},
              ${options.deleted ? tx`now()` : null},
              ${options.deleted ? users[tenant]! : null},
              ${options.consent ?? null},
              ${options.consent ? "commerce" : null},
              ${options.consent ? "seed-1" : null},
              ${options.consent ? tx`now() - interval '1 day'` : null},
              ${options.consent ? tx`now() - interval '1 day'` : null})
      RETURNING id
    `) as { id: string }[];

    return rows[0]!.id;
  });
}

function change(
  leadId: string,
  overrides: Partial<LeadConsentReferenceRequest> = {}
): LeadConsentReferenceRequest {
  return {
    leadId,
    authorityKey: "commerce",
    changeRef: "chg-1",
    reference: "consent:rec-1",
    occurredAt: new Date(Date.now() - 60_000),
    ...overrides
  };
}

function record(
  tenant: string,
  request: LeadConsentReferenceRequest,
  correlationId: string | null = null
) {
  return withTenantOrThrow(getAppRoleSql(), tenant, (tx) =>
    port.recordConsentReference(
      tx,
      tenant,
      users[tenant]!,
      request,
      correlationId
    )
  );
}

function read(tenant: string, leadId: string) {
  return withTenantOrThrow(getAppRoleSql(), tenant, (tx) =>
    port.readConsentReference(tx, tenant, leadId)
  );
}

async function events(leadId: string) {
  return (await getAdminSql()`
    SELECT payload, producer_module, aggregate_type, aggregate_id, occurred_at
    FROM awcms_domain_events
    WHERE event_type = ${EVENT_TYPE} AND aggregate_id = ${leadId}
    ORDER BY event_sequence
  `) as {
    payload: Record<string, unknown>;
    producer_module: string;
    aggregate_type: string;
    aggregate_id: string;
    occurred_at: Date;
  }[];
}

async function audits(leadId: string) {
  return (await getAdminSql()`
    SELECT action, severity, actor_tenant_user_id, correlation_id, attributes, message
    FROM awcms_audit_events
    WHERE action = 'crm_leads.consent_reference.change' AND resource_id = ${leadId}
    ORDER BY created_at, id
  `) as {
    action: string;
    severity: string;
    actor_tenant_user_id: string | null;
    correlation_id: string | null;
    attributes: Record<string, unknown>;
    message: string;
  }[];
}

async function columns(leadId: string) {
  return (
    (await getAdminSql()`
      SELECT consent_ref, consent_ref_authority, consent_ref_change_ref,
             consent_ref_occurred_at, consent_ref_recorded_at,
             version, updated_at, updated_by, status
      FROM awcms_crm_leads WHERE id = ${leadId}
    `) as {
      consent_ref: string | null;
      consent_ref_authority: string | null;
      consent_ref_change_ref: string | null;
      consent_ref_occurred_at: Date | null;
      consent_ref_recorded_at: Date | null;
      version: number;
      updated_at: Date;
      updated_by: string | null;
      status: string;
    }[]
  )[0]!;
}

function ready(): boolean {
  if (appRoleActivated && workerRoleActivated) return true;

  if (process.env.CI) {
    throw new Error(
      "awcms_app or awcms_worker is not activated in the CI integration database; the consent reference tests would silently pass."
    );
  }

  return false;
}

const suite = integrationEnabled ? describe : describe.skip;

suite("crm_leads opaque consent reference (#1676)", () => {
  beforeAll(async () => {
    await setupIntegrationDatabase();
  });

  afterAll(async () => {
    await teardownIntegrationDatabase();
  });

  beforeEach(async () => {
    savedSwitch = process.env.CRM_LEADS_ENABLED;
    process.env.CRM_LEADS_ENABLED = "true";
    await resetDatabase();
    await seedTenants();
  });

  afterEach(() => {
    if (savedSwitch === undefined) delete process.env.CRM_LEADS_ENABLED;
    else process.env.CRM_LEADS_ENABLED = savedSwitch;
  });

  describe("the write", () => {
    test("stores the reference, publishes lead.consent_changed and audits at warning", async () => {
      if (!ready()) return;

      const id = await lead(T1);
      const before = await columns(id);
      const occurredAt = new Date(Date.now() - 90_000);

      expect(await read(T1, id)).toBeNull();

      const outcome = await record(T1, change(id, { occurredAt }), "corr-1676");

      expect(outcome.outcome).toBe("recorded");

      const after = await columns(id);

      expect(after.consent_ref).toBe("consent:rec-1");
      expect(after.consent_ref_authority).toBe("commerce");
      expect(after.consent_ref_change_ref).toBe("chg-1");
      expect(after.consent_ref_occurred_at?.getTime()).toBe(
        occurredAt.getTime()
      );
      expect(after.consent_ref_recorded_at).not.toBeNull();
      // Not an edit staff made: the version and the stamps do not move.
      expect(after.version).toBe(before.version);
      expect(after.updated_at.getTime()).toBe(before.updated_at.getTime());
      expect(after.updated_by).toBe(before.updated_by);

      const view = await read(T1, id);

      expect(view).toEqual({
        reference: "consent:rec-1",
        authorityKey: "commerce",
        changeRef: "chg-1",
        occurredAt,
        recordedAt: after.consent_ref_recorded_at!
      });

      const published = await events(id);

      expect(published).toHaveLength(1);
      expect(published[0]!.producer_module).toBe("crm_leads");
      expect(published[0]!.aggregate_type).toBe("crm_leads.lead");
      expect(published[0]!.payload).toEqual({
        contractVersion: "1",
        leadId: id,
        reference: "consent:rec-1",
        authorityKey: "commerce",
        changeRef: "chg-1",
        occurredAt: occurredAt.toISOString(),
        recordedAt: after.consent_ref_recorded_at!.toISOString(),
        privacyClass: "pseudonymous"
      });

      const trail = await audits(id);

      expect(trail).toHaveLength(1);
      expect(trail[0]!.severity).toBe("warning");
      expect(trail[0]!.actor_tenant_user_id).toBe(users[T1]!);
      expect(trail[0]!.correlation_id).toBe("corr-1676");
      expect(trail[0]!.attributes).toEqual({
        leadId: id,
        authorityKey: "commerce",
        changeRef: "chg-1",
        referenceSet: true,
        previousReferenceSet: false,
        previousAuthorityKey: null
      });
      // Ids and codes only: the audit trail holds no pointer into the
      // authority's records.
      expect(JSON.stringify(trail[0])).not.toContain("consent:rec-1");
    });

    test("replaces and clears the reference, each a published change", async () => {
      if (!ready()) return;

      const id = await lead(T1);
      const t = Date.now();

      await record(T1, change(id, { occurredAt: new Date(t - 3000) }));

      expect(
        (
          await record(
            T1,
            change(id, {
              changeRef: "chg-2",
              reference: "consent:rec-2",
              occurredAt: new Date(t - 2000)
            })
          )
        ).outcome
      ).toBe("recorded");
      expect((await read(T1, id))?.reference).toBe("consent:rec-2");

      expect(
        (
          await record(
            T1,
            change(id, {
              changeRef: "chg-3",
              reference: null,
              occurredAt: new Date(t - 1000)
            })
          )
        ).outcome
      ).toBe("recorded");

      const cleared = await read(T1, id);

      expect(cleared?.reference).toBeNull();
      expect(cleared?.changeRef).toBe("chg-3");
      expect((await events(id)).map((e) => e.payload.reference)).toEqual([
        "consent:rec-1",
        "consent:rec-2",
        null
      ]);

      const trail = await audits(id);

      expect(trail).toHaveLength(3);
      expect(trail[2]!.attributes).toMatchObject({
        referenceSet: false,
        previousReferenceSet: true
      });
    });

    test("a different authority replaces it and the previous authority is audited", async () => {
      if (!ready()) return;

      const id = await lead(T1);
      const t = Date.now();

      await record(T1, change(id, { occurredAt: new Date(t - 2000) }));
      await record(
        T1,
        change(id, {
          authorityKey: "other.authority",
          changeRef: "chg-9",
          occurredAt: new Date(t - 1000)
        })
      );

      expect((await read(T1, id))?.authorityKey).toBe("other.authority");
      expect((await audits(id))[1]!.attributes).toMatchObject({
        previousAuthorityKey: "commerce"
      });
    });
  });

  describe("replay and order", () => {
    test("the same change delivered again is a replay and writes nothing", async () => {
      if (!ready()) return;

      const id = await lead(T1);
      const request = change(id);

      expect((await record(T1, request)).outcome).toBe("recorded");

      const first = await columns(id);

      expect((await record(T1, request)).outcome).toBe("replayed");
      expect(await columns(id)).toEqual(first);
      expect(await events(id)).toHaveLength(1);
      expect(await audits(id)).toHaveLength(1);
    });

    test("a reused change id with different content is refused", async () => {
      if (!ready()) return;

      const id = await lead(T1);
      const request = change(id);

      await record(T1, request);

      for (const altered of [
        { reference: "consent:rec-other" },
        { authorityKey: "other.authority" },
        { occurredAt: new Date(request.occurredAt.getTime() + 1) }
      ]) {
        expect((await record(T1, { ...request, ...altered })).outcome).toBe(
          "change_ref_reused"
        );
      }

      expect((await read(T1, id))?.reference).toBe("consent:rec-1");
      expect(await events(id)).toHaveLength(1);
    });

    test("an older or equal change delivered late never overwrites a newer one", async () => {
      if (!ready()) return;

      const id = await lead(T1);
      const newer = new Date(Date.now() - 1000);

      await record(
        T1,
        change(id, {
          changeRef: "chg-new",
          reference: "consent:new",
          occurredAt: newer
        })
      );

      for (const occurredAt of [new Date(newer.getTime() - 1), newer]) {
        expect(
          (
            await record(
              T1,
              change(id, {
                changeRef: "chg-late",
                reference: "consent:late",
                occurredAt
              })
            )
          ).outcome
        ).toBe("stale");
      }

      expect((await read(T1, id))?.reference).toBe("consent:new");
      expect(await events(id)).toHaveLength(1);
    });

    test("a re-statement only advances the watermark: no event, no audit, and a later older change stays stale", async () => {
      if (!ready()) return;

      const id = await lead(T1);
      const t = Date.now();

      await record(T1, change(id, { occurredAt: new Date(t - 5000) }));

      expect(
        (
          await record(
            T1,
            change(id, { changeRef: "chg-2", occurredAt: new Date(t - 1000) })
          )
        ).outcome
      ).toBe("unchanged");
      expect((await read(T1, id))?.changeRef).toBe("chg-2");
      expect(await events(id)).toHaveLength(1);
      expect(await audits(id)).toHaveLength(1);

      // Older than the re-statement, newer than the first: must NOT win.
      expect(
        (
          await record(
            T1,
            change(id, {
              changeRef: "chg-3",
              reference: "consent:rec-3",
              occurredAt: new Date(t - 3000)
            })
          )
        ).outcome
      ).toBe("stale");
      expect((await read(T1, id))?.reference).toBe("consent:rec-1");
    });

    test("a first clear of nothing records who spoke and publishes nothing", async () => {
      if (!ready()) return;

      const id = await lead(T1);

      expect((await record(T1, change(id, { reference: null }))).outcome).toBe(
        "unchanged"
      );
      expect((await read(T1, id))?.reference).toBeNull();
      expect(await events(id)).toHaveLength(0);
    });

    test("two concurrent deliveries of the same change: one writes, one replays", async () => {
      if (!ready()) return;

      const id = await lead(T1);
      const request = change(id);
      const outcomes = await Promise.all([
        record(T1, request),
        record(T1, request)
      ]);

      expect(outcomes.map((o) => o.outcome).sort()).toEqual([
        "recorded",
        "replayed"
      ]);
      expect(await events(id)).toHaveLength(1);
      expect(await audits(id)).toHaveLength(1);
    });
  });

  describe("fail closed", () => {
    test("the tenant switch off refuses and writes nothing", async () => {
      if (!ready()) return;

      const id = await lead(T1);

      await switchTenant(T1, false);

      expect((await record(T1, change(id))).outcome).toBe("module_disabled");
      expect((await columns(id)).consent_ref).toBeNull();
      expect(await events(id)).toHaveLength(0);
      expect(await audits(id)).toHaveLength(0);

      await switchTenant(T1, true);

      expect((await record(T1, change(id))).outcome).toBe("recorded");
    });

    test("a tenant that never switched the module on is refused", async () => {
      if (!ready()) return;

      const id = await lead(T1);

      await getAdminSql()`DELETE FROM awcms_crm_leads_settings WHERE tenant_id = ${T1}`;

      expect((await record(T1, change(id))).outcome).toBe("module_disabled");
    });

    test("the deployment switch off refuses", async () => {
      if (!ready()) return;

      const id = await lead(T1);

      process.env.CRM_LEADS_ENABLED = "false";

      expect((await record(T1, change(id))).outcome).toBe("module_disabled");
      expect((await columns(id)).consent_ref).toBeNull();
    });

    test("another tenant's lead is not found, and is untouched", async () => {
      if (!ready()) return;

      const foreign = await lead(T2);

      expect((await record(T1, change(foreign))).outcome).toBe("not_found");
      expect((await columns(foreign)).consent_ref).toBeNull();
      expect(await events(foreign)).toHaveLength(0);
      expect(await read(T1, foreign)).toBeNull();
    });

    test("an unknown and an anonymised lead are not found", async () => {
      if (!ready()) return;

      const gone = await lead(T1, { status: "anonymized" });

      expect((await record(T1, change(crypto.randomUUID()))).outcome).toBe(
        "not_found"
      );
      expect((await record(T1, change(gone))).outcome).toBe("not_found");
      expect(await read(T1, gone)).toBeNull();
    });

    test("a malformed request is refused before the database is touched", async () => {
      if (!ready()) return;

      const id = await lead(T1);

      for (const bad of [
        change(id, { reference: "a@b.test" }),
        change(id, { authorityKey: "Bad Key" }),
        change(id, { changeRef: "" }),
        change(id, { occurredAt: new Date(Date.now() + 3_600_000) }),
        change("not-a-uuid")
      ]) {
        expect((await record(T1, bad)).outcome).toBe("input_invalid");
      }

      expect((await columns(id)).consent_ref).toBeNull();
      expect(await audits(id)).toHaveLength(0);
    });

    test("a merged-away and a soft-deleted lead still take the change (a withdrawal must not be lost)", async () => {
      if (!ready()) return;

      const merged = await lead(T1, { status: "merged" });
      const deleted = await lead(T1, { deleted: true });

      expect((await record(T1, change(merged))).outcome).toBe("recorded");
      expect((await record(T1, change(deleted))).outcome).toBe("recorded");
    });
  });

  describe("erasure, for every writer of an anonymised row", () => {
    test("the application erasure clears every column and the lead stays", async () => {
      if (!ready()) return;

      const id = await lead(T1);

      await record(T1, change(id));

      const result = await withTenantOrThrow(getAppRoleSql(), T1, (tx) =>
        anonymizeLead(tx, T1, users[T1]!, id, legalHoldGuardPortAdapter)
      );

      expect(result.outcome).toBe("anonymized");

      const after = await columns(id);

      expect(after.status).toBe("anonymized");
      expect(after.consent_ref).toBeNull();
      expect(after.consent_ref_authority).toBeNull();
      expect(after.consent_ref_change_ref).toBeNull();
      expect(after.consent_ref_occurred_at).toBeNull();
      expect(after.consent_ref_recorded_at).toBeNull();
      expect(await read(T1, id)).toBeNull();
      // A late change for an erased person is refused, not stored.
      expect(
        (await record(T1, change(id, { changeRef: "chg-late" }))).outcome
      ).toBe("not_found");
    });

    test("a raw UPDATE of the runtime role that anonymises a lead cannot leave a reference behind", async () => {
      if (!ready()) return;

      const id = await lead(T1);

      await record(T1, change(id));
      await withTenantOrThrow(
        getAppRoleSql(),
        T1,
        (tx) => tx`
          UPDATE awcms_crm_leads
          SET display_name = NULL, status = 'anonymized', anonymized_at = now()
          WHERE tenant_id = ${T1} AND id = ${id}
        `
      );

      expect((await columns(id)).consent_ref_authority).toBeNull();
      expect((await columns(id)).consent_ref).toBeNull();
    });

    test("an anonymised row cannot be written WITH a reference, by any role", async () => {
      if (!ready()) return;

      const id = await lead(T1, { status: "anonymized" });

      // The trigger nulls the columns before the CHECK sees them, so a writer
      // that tries to attach a reference to an erased person gets nothing back.
      await getAdminSql().begin(async (tx) => {
        // The deferred consistency trigger of the lead table wants the tenant.
        await tx`SELECT set_config('app.current_tenant_id', ${T1}, true)`;
        await tx`
          UPDATE awcms_crm_leads
          SET consent_ref = 'consent:x', consent_ref_authority = 'commerce',
              consent_ref_change_ref = 'c1', consent_ref_occurred_at = now(),
              consent_ref_recorded_at = now()
          WHERE id = ${id}
        `;
      });

      expect((await columns(id)).consent_ref).toBeNull();
      expect((await columns(id)).consent_ref_authority).toBeNull();
    });

    test("the retention sweep (a definer with its own column grants) clears it too", async () => {
      if (!ready()) return;

      const due = await lead(T1, { old: true, consent: "consent:old" });
      const young = await lead(T1, { consent: "consent:young" });

      expect((await columns(due)).consent_ref).toBe("consent:old");

      const swept = await withTenantOrThrow(
        getWorkerRoleSql(),
        T1,
        (tx) => sweepLeadRetention(tx, T1, 100),
        { workClass: "maintenance" }
      );

      expect(swept.leadsAnonymized).toBe(1);

      const gone = await columns(due);

      expect(gone.status).toBe("anonymized");
      expect(gone.consent_ref).toBeNull();
      expect(gone.consent_ref_authority).toBeNull();
      expect(gone.consent_ref_change_ref).toBeNull();
      // A young lead keeps its reference.
      expect((await columns(young)).consent_ref).toBe("consent:young");
    });
  });

  describe("the database itself", () => {
    test("a half-written change is refused (the five columns move together)", async () => {
      if (!ready()) return;

      const id = await lead(T1);

      for (const set of [
        getAdminSql()`UPDATE awcms_crm_leads SET consent_ref = 'consent:x' WHERE id = ${id}`,
        getAdminSql()`UPDATE awcms_crm_leads SET consent_ref_authority = 'commerce' WHERE id = ${id}`,
        getAdminSql()`UPDATE awcms_crm_leads SET consent_ref = 'a@b.test', consent_ref_authority = 'commerce', consent_ref_change_ref = 'c', consent_ref_occurred_at = now(), consent_ref_recorded_at = now() WHERE id = ${id}`,
        getAdminSql()`UPDATE awcms_crm_leads SET consent_ref = 'x', consent_ref_authority = 'Bad Authority', consent_ref_change_ref = 'c', consent_ref_occurred_at = now(), consent_ref_recorded_at = now() WHERE id = ${id}`
      ]) {
        await assertRejected(set, "a consent reference that breaks the CHECKs");
      }

      expect((await columns(id)).consent_ref).toBeNull();
    });

    test("the worker role (jobs) cannot read or write the columns", async () => {
      if (!ready()) return;

      await assertRejected(
        withTenantOrThrow(
          getWorkerRoleSql(),
          T1,
          (tx) => tx`SELECT consent_ref FROM awcms_crm_leads`,
          { workClass: "maintenance" }
        ),
        "the worker reading a consent reference"
      );
      await assertRejected(
        withTenantOrThrow(
          getWorkerRoleSql(),
          T1,
          (tx) => tx`UPDATE awcms_crm_leads SET consent_ref = 'x'`,
          { workClass: "maintenance" }
        ),
        "the worker writing a consent reference"
      );
    });

    test("row level security hides another tenant's reference from the runtime role", async () => {
      if (!ready()) return;

      const mine = await lead(T1);
      const theirs = await lead(T2, { consent: "consent:theirs" });

      await record(T1, change(mine));

      const seen = (await withTenantOrThrow(
        getAppRoleSql(),
        T1,
        (tx) => tx`SELECT id, consent_ref FROM awcms_crm_leads ORDER BY id`
      )) as { id: string; consent_ref: string | null }[];

      expect(seen.map((row) => row.id)).toEqual([mine]);
      expect(seen.some((row) => row.id === theirs)).toBe(false);
    });
  });
});
