/**
 * The end of a customer relationship, and what it does to a converted lead
 * (Issue #2338, ADR-0189 amendment of 26 December 2026): the report through the
 * `crm_lead` port, the tenant's period through the settings API, and the
 * refusal of a new name or contact once that period has passed. Real route
 * handlers, real logins, the port as the request role.
 *
 * What the SWEEP then erases, and that nothing else can, is proved in
 * `crm-leads-retention-sweep.integration.test.ts`.
 *
 * Gated on `DATABASE_URL` (harness section Gating).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import {
  ensureHandlerDatabaseReady,
  getHandlerDatabaseClient,
  integrationEnabled,
  resetHandlerDatabase,
  teardownHandlerDatabase
} from "./harness";
import {
  BASE,
  createCrmFixture,
  persistedText,
  restoreCrmEnv,
  useCrmEnv
} from "./crm-leads-fixture";
import { prepareErasureSession } from "./erasure-session";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import type { CrmLeadRelationshipEndRequest } from "../../src/modules/_shared/ports/crm-lead-port";
import { createCrmLeadPortAdapter } from "../../src/modules/crm-leads/application/crm-lead-port-adapter";
import {
  GET as getSettings,
  PATCH as patchSettings
} from "../../src/pages/api/v1/crm-leads/settings";
import { PATCH as patchLead } from "../../src/pages/api/v1/crm-leads/leads/[id]/index";

const fx = createCrmFixture("end-2338");
const port = createCrmLeadPortAdapter();
const DAY = 24 * 60 * 60 * 1000;
const daysAgo = (days: number) => new Date(Date.now() - days * DAY);
const suite = integrationEnabled ? describe : describe.skip;

type World = Awaited<ReturnType<typeof fx.buildBase>> & {
  unenrolled: { token: string; tenantUserId: string };
};

let world: World;
let savedMfa: string | undefined;
let counter = 0;

const inTenant = <T>(work: (tx: Bun.SQL) => Promise<T>, tenant?: string) =>
  withTenantOrThrow(getHandlerDatabaseClient(), tenant ?? world.tenantId, work);

type Converted = { leadId: string; conversionId: string };

async function converted(): Promise<Converted> {
  counter += 1;

  const lead = await fx.lead(
    world.owner.token,
    world.pipe.wide,
    `Customer ${counter}`,
    `customer-${counter}@example.com`
  );

  await fx.admin().begin(async (tx) => {
    await tx`SET LOCAL session_replication_role = replica`;
    await tx`
      UPDATE awcms_crm_leads SET stage_key = 'contacted', stage_category = 'working'
      WHERE id = ${lead.id}
    `;
  });

  const done = await inTenant((tx) =>
    port.confirmConversion(tx, world.tenantId, world.owner.tenantUserId, {
      leadId: lead.id,
      expectedVersion: lead.version,
      externalCustomerRef: `cust-${counter}`,
      evidenceRef: `ev-${counter}`,
      occurredAt: new Date()
    })
  );

  if (done.outcome !== "converted") throw new Error(done.outcome);

  return { leadId: lead.id, conversionId: done.conversionId };
}

const report = (
  conversionId: string,
  patch: Partial<CrmLeadRelationshipEndRequest> = {},
  tenant?: string
) =>
  inTenant(
    (tx) =>
      port.recordRelationshipEnd(
        tx,
        tenant ?? world.tenantId,
        world.owner.tenantUserId,
        {
          conversionId,
          endedAt: daysAgo(10),
          changeRef: "sub-1:ended",
          occurredAt: daysAgo(10),
          ...patch
        },
        "corr-end"
      ),
    tenant
  );

const stored = async (leadId: string) =>
  (
    (await fx.admin()`
      SELECT relationship_ended_at AS ended, relationship_end_change_ref AS ref,
             relationship_end_recorded_at AS recorded, version
      FROM awcms_crm_leads WHERE id = ${leadId}
    `) as {
      ended: Date | null;
      ref: string | null;
      recorded: Date | null;
      version: number;
    }[]
  )[0]!;

const settings = (token: string, body: unknown, key?: string) =>
  fx.call(patchSettings, {
    method: "PATCH",
    path: `${BASE}/settings`,
    body,
    token,
    ...(key ? { idempotencyKey: key } : {})
  });

async function backdate(
  leadId: string,
  endedAgo: string,
  recordedAgo: string
): Promise<void> {
  await fx.admin().begin(async (tx) => {
    await tx`SET LOCAL session_replication_role = replica`;
    await tx`
      UPDATE awcms_crm_leads
      SET relationship_ended_at = now() - ${endedAgo}::interval,
          relationship_end_recorded_at = now() - ${recordedAgo}::interval
      WHERE id = ${leadId}
    `;
    await tx`
      UPDATE awcms_crm_leads_settings
      SET retention_converted_identity_months = 12,
          retention_converted_identity_changed_at = now() - interval '31 days'
      WHERE tenant_id = ${world.tenantId}
    `;
  });
}

suite("the end of a customer relationship (Issue #2338)", () => {
  beforeAll(async () => {
    if (!(await ensureHandlerDatabaseReady())) return;

    useCrmEnv();
    savedMfa = process.env.AUTH_MFA_ENABLED;
    process.env.AUTH_MFA_ENABLED = "true";
    await resetHandlerDatabase();

    const base = await fx.buildBase("end-2338");

    world = {
      ...base,
      unenrolled: await base.mk("unenrolled", {
        tenantWideKeys: [
          "crm_leads.pipelines.configure",
          "crm_leads.leads.read"
        ]
      })
    };
    await prepareErasureSession(world.owner.token);
    await prepareErasureSession(world.confA.token);
  });

  afterAll(async () => {
    restoreCrmEnv();

    if (savedMfa === undefined) delete process.env.AUTH_MFA_ENABLED;
    else process.env.AUTH_MFA_ENABLED = savedMfa;

    await teardownHandlerDatabase();
  });

  describe("the report", () => {
    test("an end is stored on the lead and audited with ids only; the open edit of a person stays valid", async () => {
      const one = await converted();
      const before = await stored(one.leadId);
      const endedAt = daysAgo(40);

      expect(await report(one.conversionId, { endedAt })).toMatchObject({
        outcome: "recorded",
        leadId: one.leadId
      });

      const after = await stored(one.leadId);

      expect(after.ended?.getTime()).toBe(endedAt.getTime());
      expect(after.ref).toBe("sub-1:ended");
      expect(after.recorded!.getTime()).toBeGreaterThan(Date.now() - 60_000);
      expect(after.version).toBe(before.version);

      const audit = (await fx.admin()`
        SELECT severity, attributes, correlation_id FROM awcms_audit_events
        WHERE action = 'crm_leads.relationship_end.change'
          AND resource_id = ${one.leadId}
      `) as {
        severity: string;
        attributes: Record<string, unknown>;
        correlation_id: string;
      }[];

      expect(audit).toHaveLength(1);
      expect(audit[0]!.severity).toBe("warning");
      expect(audit[0]!.correlation_id).toBe("corr-end");
      expect(audit[0]!.attributes).toEqual({
        leadId: one.leadId,
        conversionId: one.conversionId,
        changeRef: "sub-1:ended",
        endedAt: endedAt.toISOString(),
        previousEndedAt: null
      });
      expect(
        await inTenant((tx) =>
          port.readLeadState(tx, world.tenantId, one.leadId)
        )
      ).toMatchObject({ identityErasedAt: null });
    });

    test("a repeat, a reused key, an older report and an unchanged end write nothing new", async () => {
      const one = await converted();
      const endedAt = daysAgo(10);
      const occurredAt = daysAgo(9);
      const first = { endedAt, occurredAt, changeRef: "c-1" };

      expect((await report(one.conversionId, first)).outcome).toBe("recorded");
      expect((await report(one.conversionId, first)).outcome).toBe("replayed");
      expect(
        (await report(one.conversionId, { ...first, endedAt: null })).outcome
      ).toBe("change_ref_reused");
      expect(
        (
          await report(one.conversionId, {
            endedAt: null,
            changeRef: "c-0",
            occurredAt
          })
        ).outcome
      ).toBe("stale");
      expect(
        (
          await report(one.conversionId, {
            endedAt,
            changeRef: "c-2",
            occurredAt: daysAgo(5)
          })
        ).outcome
      ).toBe("unchanged");
      // The watermark moved with it, so a change between the two is late now.
      expect(
        (
          await report(one.conversionId, {
            endedAt: null,
            changeRef: "c-3",
            occurredAt: daysAgo(7)
          })
        ).outcome
      ).toBe("stale");
      expect((await stored(one.leadId)).ended?.getTime()).toBe(
        endedAt.getTime()
      );
      expect(
        (
          await fx.admin()`
          SELECT count(*)::int AS n FROM awcms_audit_events
          WHERE action = 'crm_leads.relationship_end.change'
            AND resource_id = ${one.leadId}
        `
        )[0].n
      ).toBe(1);
    });

    test("active again clears the end; a first report of an active relationship only sets the order", async () => {
      const one = await converted();

      expect(
        (
          await report(one.conversionId, {
            endedAt: null,
            changeRef: "a-1",
            occurredAt: daysAgo(30)
          })
        ).outcome
      ).toBe("unchanged");
      expect((await report(one.conversionId)).outcome).toBe("recorded");
      expect(
        (
          await report(one.conversionId, {
            endedAt: null,
            changeRef: "a-3",
            occurredAt: daysAgo(1)
          })
        ).outcome
      ).toBe("recorded");
      expect(await stored(one.leadId)).toMatchObject({
        ended: null,
        recorded: null,
        ref: "a-3"
      });
    });

    test("a conversion that is unknown, another tenant's, reversed, or on an anonymised lead is refused", async () => {
      const one = await converted();

      expect((await report(crypto.randomUUID())).outcome).toBe("not_found");

      const other = crypto.randomUUID();

      await fx.admin()`
        INSERT INTO awcms_tenants (id, tenant_code, tenant_name, status)
        VALUES (${other}, 'end-other', 'Other', 'active')
      `;
      await fx.admin()`
        INSERT INTO awcms_crm_leads_settings (tenant_id, enabled) VALUES (${other}, true)
      `;
      expect((await report(one.conversionId, {}, other)).outcome).toBe(
        "not_found"
      );

      await report(one.conversionId);
      await inTenant((tx) =>
        port.reverseConversion(tx, world.tenantId, world.owner.tenantUserId, {
          conversionId: one.conversionId,
          evidenceRef: `rev-${counter}`,
          occurredAt: new Date()
        })
      );
      expect(await stored(one.leadId)).toMatchObject({
        ended: null,
        ref: null
      });
      expect(
        (
          await report(one.conversionId, {
            changeRef: "late",
            occurredAt: new Date()
          })
        ).outcome
      ).toBe("conversion_reversed");

      const gone = await converted();

      await fx.admin().begin(async (tx) => {
        await tx`SELECT set_config('app.current_tenant_id', ${world.tenantId}, true)`;
        await tx`
          UPDATE awcms_crm_leads
          SET status = 'anonymized', display_name = NULL, anonymized_at = now()
          WHERE id = ${gone.leadId}
        `;
      });
      expect((await report(gone.conversionId)).outcome).toBe("not_open");
    });

    test("a deleted lead still takes the report: its name is still stored", async () => {
      const one = await converted();

      await fx.admin().begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`UPDATE awcms_crm_leads SET deleted_at = now() WHERE id = ${one.leadId}`;
      });
      expect((await report(one.conversionId)).outcome).toBe("recorded");
    });

    test("a malformed report is refused before anything is read", async () => {
      const one = await converted();

      for (const patch of [
        { endedAt: new Date(Date.now() + 2 * DAY) },
        { occurredAt: new Date(Date.now() + 2 * DAY) },
        { endedAt: new Date("nonsense") },
        { endedAt: undefined },
        { endedAt: new Date("1899-12-31T00:00:00Z") },
        { changeRef: "a name with spaces" },
        { changeRef: "x".repeat(129) },
        { conversionId: "not-a-uuid" },
        { reason: "moved away" }
      ]) {
        expect(
          (
            await report(
              one.conversionId,
              patch as Partial<CrmLeadRelationshipEndRequest>
            )
          ).outcome,
          JSON.stringify(patch)
        ).toBe("input_invalid");
      }

      expect((await stored(one.leadId)).ref).toBeNull();
    });

    test("with the module off for the deployment or the tenant no end is recorded, but a relationship can be reported active again", async () => {
      const one = await converted();
      const offDeployment = await converted();
      const offTenant = await converted();
      const activeAgain = {
        endedAt: null,
        changeRef: "again-1",
        occurredAt: daysAgo(1)
      };

      for (const lead of [offDeployment, offTenant]) {
        expect(
          (await report(lead.conversionId, { occurredAt: daysAgo(3) })).outcome
        ).toBe("recorded");
      }

      process.env.CRM_LEADS_ENABLED = "false";

      try {
        expect((await report(one.conversionId)).outcome).toBe(
          "module_disabled"
        );
        // The sweep runs with the module off, so a correction must get through.
        expect(
          (await report(offDeployment.conversionId, activeAgain)).outcome
        ).toBe("recorded");
      } finally {
        process.env.CRM_LEADS_ENABLED = "true";
      }

      await settings(world.owner.token, { enabled: false });

      try {
        expect((await report(one.conversionId)).outcome).toBe(
          "module_disabled"
        );
        expect(
          (await report(offTenant.conversionId, activeAgain)).outcome
        ).toBe("recorded");
      } finally {
        await settings(world.owner.token, { enabled: true });
      }

      expect((await stored(offDeployment.leadId)).ended).toBeNull();
      expect((await stored(offTenant.leadId)).ended).toBeNull();

      expect((await report(one.conversionId)).outcome).toBe("recorded");
    });
  });

  describe("the tenant's period", () => {
    const months = async () =>
      (
        await fx.call(getSettings, {
          path: `${BASE}/settings`,
          token: world.owner.token
        })
      ).body.data.retentionConvertedIdentityMonths;

    test("it is off, can be set and cleared, and is audited with both values", async () => {
      expect(await months()).toBeNull();

      const on = await settings(world.owner.token, {
        retentionConvertedIdentityMonths: 24
      });

      expect(on.status, JSON.stringify(on.body)).toBe(200);
      expect(on.body.data).toMatchObject({
        enabled: true,
        retentionConvertedIdentityMonths: 24
      });

      // A change of something else keeps it.
      await settings(world.owner.token, { mergeUndoHours: 100 });
      expect(await months()).toBe(24);
      await settings(world.owner.token, {
        retentionConvertedIdentityMonths: null
      });
      expect(await months()).toBeNull();

      const audit = (await fx.admin()`
        SELECT attributes FROM awcms_audit_events
        WHERE action = 'crm_leads.settings.configure'
        ORDER BY created_at DESC LIMIT 1
      `) as { attributes: Record<string, unknown> }[];

      expect(audit[0]!.attributes).toMatchObject({
        previousRetentionConvertedIdentityMonths: 24,
        retentionConvertedIdentityMonths: null
      });
    });

    test("anything but a whole number from 1 to 120, or null, is refused", async () => {
      for (const value of [0, 121, -1, 1.5, "12", true, [], {}]) {
        const res = await settings(world.owner.token, {
          retentionConvertedIdentityMonths: value
        });

        expect(res.status, JSON.stringify(value)).toBe(400);
      }

      expect(await months()).toBeNull();
    });

    test("switching on or shortening needs an enrolled factor; lengthening, switching off and other settings do not", async () => {
      const set = (token: string, value: number | null) =>
        settings(token, { retentionConvertedIdentityMonths: value });
      const refusedOn = await set(world.unenrolled.token, 24);

      expect(refusedOn.status).toBe(403);
      expect(refusedOn.body.error!.code).toBe("MFA_ENROLMENT_REQUIRED");
      expect(await months()).toBeNull();

      expect((await set(world.owner.token, 24)).status).toBe(200);
      expect((await set(world.unenrolled.token, 23)).status).toBe(403);
      expect(await months()).toBe(24);
      expect((await set(world.unenrolled.token, 24)).status).toBe(200);
      expect((await set(world.unenrolled.token, 36)).status).toBe(200);
      expect(
        (await settings(world.unenrolled.token, { mergeUndoHours: 90 })).status
      ).toBe(200);
      expect((await set(world.unenrolled.token, null)).status).toBe(200);

      const audit = (await fx.admin()`
        SELECT severity, attributes FROM awcms_audit_events
        WHERE action = 'crm_leads.settings.mfa_refused'
      `) as { severity: string; attributes: Record<string, unknown> }[];

      expect(audit).toHaveLength(2);
      expect(audit[0]!.severity).toBe("warning");
    });

    test("a holder confined to one office cannot set it for the whole tenant", async () => {
      process.env.CRM_LEADS_SCOPE_ENFORCED = "true";

      try {
        const res = await settings(world.confA.token, {
          retentionConvertedIdentityMonths: 1
        });

        expect(res.status).toBe(403);
      } finally {
        delete process.env.CRM_LEADS_SCOPE_ENFORCED;
      }

      expect(await months()).toBeNull();
    });
  });

  describe("a new name or contact once the period has passed", () => {
    const patch = async (leadId: string, body: Record<string, unknown>) =>
      fx.call(patchLead, {
        method: "PATCH",
        path: `${BASE}/leads/${leadId}`,
        params: { id: leadId },
        body: { expectedVersion: (await stored(leadId)).version, ...body },
        token: world.owner.token
      });
    const newContact = {
      addContactPoints: [{ kind: "email", value: "back-again@example.com" }]
    };

    test("is refused with an explanation, and the refusal stores nothing", async () => {
      const one = await converted();

      await report(one.conversionId);
      await backdate(one.leadId, "13 months", "31 days");

      for (const body of [{ displayName: "Back Again" }, newContact]) {
        const res = await patch(one.leadId, body);

        expect(res.status, JSON.stringify(res.body)).toBe(409);
        expect(res.body.error!.code).toBe("RELATIONSHIP_ENDED");
      }

      expect(await persistedText()).not.toContain("Back Again");

      // Taking data away is still possible.
      const point = (await fx.admin()`
        SELECT id FROM awcms_crm_lead_contact_points WHERE lead_id = ${one.leadId}
      `) as { id: string }[];

      expect(
        (await patch(one.leadId, { revokeContactPointIds: [point[0]!.id] }))
          .status
      ).toBe(200);
      expect((await patch(one.leadId, { displayName: null })).status).toBe(200);

      // Reported active again: both are possible.
      await report(one.conversionId, {
        endedAt: null,
        changeRef: "back",
        occurredAt: new Date()
      });
      expect(
        (await patch(one.leadId, { displayName: "Back Again", ...newContact }))
          .status
      ).toBe(200);
    });

    test("is possible before the period has passed, and while the report can still be corrected", async () => {
      for (const [endedAgo, recordedAgo] of [
        ["11 months", "31 days"],
        ["13 months", "29 days"]
      ] as const) {
        const one = await converted();

        await report(one.conversionId);
        await backdate(one.leadId, endedAgo, recordedAgo);
        expect(
          (await patch(one.leadId, { displayName: "Still Here" })).status,
          `${endedAgo} / ${recordedAgo}`
        ).toBe(200);
      }
    });
  });
});
