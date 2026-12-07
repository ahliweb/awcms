/**
 * Business milestones (Issue #1680, ADR-0153 section 3), through the REAL route
 * handlers against a real PostgreSQL, with real logins.
 *
 * What this proves:
 *
 *   * `milestones.configure` is seeded and ENFORCED: it alone creates, relabels
 *     and archives milestone types, and `leads.update` alone does not;
 *   * every change of the catalogue is in the audit trail (and a request that
 *     changes nothing leaves none);
 *   * a type's code is fixed, a type is archived and never deleted, the version
 *     guards concurrent edits, the catalogue and a lead's milestones are bounded;
 *   * recording needs an open lead, an ACTIVE type, a time that is not in the
 *     future and an evidence reference when the type demands one; the answer
 *     carries ids and the time only;
 *   * business scope (ADR-0181): a lead of another scope, a lead of a tenant-wide
 *     pipeline and an unknown id are the same `404` on the milestone routes,
 *     also on a replayed `Idempotency-Key`; the type catalogue is configuration
 *     and is not narrowed (a recorded decision).
 *
 * Gated on `DATABASE_URL` (harness section Gating).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import {
  ensureHandlerDatabaseReady,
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
import { PATCH as patchSettings } from "../../src/pages/api/v1/crm-leads/settings";
import { POST as anonymizeLead } from "../../src/pages/api/v1/crm-leads/leads/[id]/anonymize";
import { DELETE as deleteLead } from "../../src/pages/api/v1/crm-leads/leads/[id]/index";
import {
  GET as listMilestones,
  POST as recordMilestone
} from "../../src/pages/api/v1/crm-leads/leads/[id]/milestones";
import {
  GET as listTypes,
  POST as createType
} from "../../src/pages/api/v1/crm-leads/milestone-types/index";
import { PATCH as patchType } from "../../src/pages/api/v1/crm-leads/milestone-types/[id]";

const fx = createCrmFixture("milestones-1680");
const { call, shape, admin } = fx;

type World = Awaited<ReturnType<typeof fx.buildBase>> & {
  leadsOnly: Caller;
  updaterOnly: Caller;
  configurer: Caller;
};

let world: World;
let codeCounter = 0;
const nextCode = () => `ms-${(codeCounter += 1)}`;

const typeBody = (extra: Record<string, unknown> = {}) => ({
  code: nextCode(),
  label: "A milestone",
  ...extra
});
const makeType = async (
  token = world.owner.token,
  extra: Record<string, unknown> = {}
) => {
  const res = await call(createType, {
    method: "POST",
    path: `${BASE}/milestone-types`,
    body: typeBody(extra),
    token
  });

  expect(res.status).toBe(201);

  return res.body.data;
};
const patch = (
  token: string,
  id: string,
  body: Record<string, unknown>,
  key?: string
) =>
  call(patchType, {
    method: "PATCH",
    path: `${BASE}/milestone-types/${id}`,
    params: { id },
    body,
    token,
    ...(key ? { idempotencyKey: key } : {})
  });
const record = (
  token: string,
  leadId: string,
  body: Record<string, unknown>,
  key?: string
) =>
  call(recordMilestone, {
    method: "POST",
    path: `${BASE}/leads/${leadId}/milestones`,
    params: { id: leadId },
    body,
    token,
    ...(key ? { idempotencyKey: key } : {})
  });
const list = (token: string, leadId: string) =>
  call(listMilestones, {
    path: `${BASE}/leads/${leadId}/milestones`,
    params: { id: leadId },
    token
  });
const newLead = (name: string, pipeline = world.pipe.a) =>
  fx.lead(world.owner.token, pipeline, name, null);

const setSwitch = async (enabled: boolean) => {
  const res = await call(patchSettings, {
    method: "PATCH",
    path: `${BASE}/settings`,
    body: { enabled },
    token: world.owner.token
  });

  expect(res.status).toBe(200);
};

const suite = integrationEnabled ? describe : describe.skip;
let handlerReady = false;

suite("crm_leads milestones (Issue #1680)", () => {
  beforeAll(async () => {
    handlerReady = await ensureHandlerDatabaseReady();

    if (!handlerReady) return;

    useCrmEnv();
    await resetHandlerDatabase();

    const base = await fx.buildBase("milestones-1680");

    world = {
      ...base,
      leadsOnly: await base.mk("leads-only", {
        tenantWideKeys: ["crm_leads.leads.read"]
      }),
      updaterOnly: await base.mk("updater-only", {
        tenantWideKeys: ["crm_leads.leads.read", "crm_leads.leads.update"]
      }),
      configurer: await base.mk("configurer", {
        tenantWideKeys: ["crm_leads.milestones.configure"]
      })
    };
  });

  afterAll(async () => {
    restoreCrmEnv();
    await teardownHandlerDatabase();
  });

  describe("the catalogue of milestone types", () => {
    test("milestones.configure creates, relabels and archives a type; the code is fixed", async () => {
      const created = await makeType(world.configurer.token, {
        label: "First contact",
        requiresEvidence: true
      });

      expect(created).toMatchObject({
        label: "First contact",
        requiresEvidence: true,
        status: "active",
        version: 1
      });

      const relabelled = await patch(world.configurer.token, created.id, {
        expectedVersion: 1,
        label: "First call",
        requiresEvidence: false
      });

      expect(relabelled.status).toBe(200);
      expect(relabelled.body.data).toMatchObject({
        code: created.code,
        label: "First call",
        requiresEvidence: false,
        version: 2
      });

      const archived = await patch(world.configurer.token, created.id, {
        expectedVersion: 2,
        status: "archived"
      });

      expect(archived.body.data).toMatchObject({
        status: "archived",
        version: 3
      });

      const listed = await call(listTypes, {
        path: `${BASE}/milestone-types`,
        token: world.leadsOnly.token
      });

      expect(listed.status).toBe(200);
      expect(listed.body.data!.limit).toBe(200);
      expect(
        listed.body.data!.items.find((t: any) => t.id === created.id)
      ).toMatchObject({ status: "archived", label: "First call" });

      // The code is not a field of the update: refused, not ignored.
      const codeChange = await patch(world.configurer.token, created.id, {
        expectedVersion: 3,
        code: "renamed"
      });

      expect(codeChange.status).toBe(400);
    });

    test("the permission is its own: leads.update does not configure, milestones.configure does not record", async () => {
      expect(
        (
          await call(createType, {
            method: "POST",
            path: `${BASE}/milestone-types`,
            body: typeBody(),
            token: world.updaterOnly.token
          })
        ).status
      ).toBe(403);

      const type = await makeType();
      const lead = await newLead("Permission lead");

      expect(
        (
          await patch(world.updaterOnly.token, type.id, {
            expectedVersion: 1,
            label: "x"
          })
        ).status
      ).toBe(403);
      // The configurer holds no lead key: it cannot record on a lead.
      expect(
        (
          await record(world.configurer.token, lead.id, {
            milestoneTypeId: type.id
          })
        ).status
      ).toBe(403);
    });

    test("a taken code is 409, a stale version is 409, an unknown id is 404, a replay answers the stored result", async () => {
      const type = await makeType();
      const taken = await call(createType, {
        method: "POST",
        path: `${BASE}/milestone-types`,
        body: { code: type.code, label: "again" },
        token: world.owner.token
      });

      expect(taken.status).toBe(409);
      expect(taken.body.error?.code).toBe("MILESTONE_TYPE_CODE_TAKEN");

      const stale = await patch(world.owner.token, type.id, {
        expectedVersion: 7,
        label: "x"
      });

      expect(stale.status).toBe(409);
      expect(stale.body.error?.code).toBe("VERSION_CONFLICT");
      expect(
        (
          await patch(world.owner.token, crypto.randomUUID(), {
            expectedVersion: 1,
            label: "x"
          })
        ).status
      ).toBe(404);

      const key = `ms-replay-${crypto.randomUUID()}`;
      const first = await patch(
        world.owner.token,
        type.id,
        { expectedVersion: 1, label: "Once" },
        key
      );
      const again = await patch(
        world.owner.token,
        type.id,
        { expectedVersion: 1, label: "Once" },
        key
      );

      expect(first.status).toBe(200);
      expect(again.status).toBe(200);
      expect(again.body.data).toEqual(first.body.data);
      expect(first.body.data.version).toBe(2);
    });

    test("every change is audited at warning with the changed field names; a request that changes nothing is not", async () => {
      const type = await makeType(world.owner.token, {
        requiresEvidence: false
      });

      await patch(world.owner.token, type.id, {
        expectedVersion: 1,
        label: "Renamed"
      });

      const same = await patch(world.owner.token, type.id, {
        expectedVersion: 2,
        label: "Renamed"
      });

      expect(same.status).toBe(200);
      // No write: the version did not move.
      expect(same.body.data.version).toBe(2);

      const audit = (await admin()`
        SELECT action, severity, attributes::text AS attributes
        FROM awcms_audit_events
        WHERE resource_type = 'crm_leads_milestone_type' AND resource_id = ${type.id}
        ORDER BY created_at, action
      `) as { action: string; severity: string; attributes: string }[];

      expect(audit.map((row) => [row.action, row.severity])).toEqual([
        ["crm_leads.milestone_type.create", "warning"],
        ["crm_leads.milestone_type.update", "warning"]
      ]);
      expect(JSON.parse(audit[1]!.attributes)).toMatchObject({
        code: type.code,
        fields: ["label"]
      });
    });

    test("the catalogue may be prepared with the tenant switch off by a tenant-wide holder of the key", async () => {
      await setSwitch(false);

      try {
        expect((await makeType(world.owner.token)).status).toBe("active");
        expect((await makeType(world.wide.token)).status).toBe("active");
      } finally {
        await setSwitch(true);
      }
    });

    test("the catalogue is TENANT-WIDE configuration: a caller confined by business scope cannot create or change a type, with one answer whatever the id (audit M3)", async () => {
      const type = await makeType();
      const before = (await admin()`
        SELECT count(*)::int AS n FROM awcms_crm_milestone_types WHERE tenant_id = ${world.tenantId}
      `) as { n: number }[];

      for (const person of [world.confA, world.confB]) {
        const create = await call(createType, {
          method: "POST",
          path: `${BASE}/milestone-types`,
          body: typeBody(),
          token: person.token
        });
        const known = await patch(person.token, type.id, {
          expectedVersion: 1,
          label: "Hijacked",
          status: "archived"
        });
        const unknown = await patch(person.token, crypto.randomUUID(), {
          expectedVersion: 1,
          label: "Hijacked"
        });

        expect(create.status).toBe(403);
        expect(create.body.error?.code).toBe("ACCESS_DENIED");
        // The id decides nothing: a type that exists and one that does not answer alike.
        expect(shape(known)).toEqual(shape(create));
        expect(shape(unknown)).toEqual(shape(create));
      }

      const after = (await admin()`
        SELECT count(*)::int AS n, bool_or(label = 'Hijacked') AS hijacked
        FROM awcms_crm_milestone_types WHERE tenant_id = ${world.tenantId}
      `) as { n: number; hijacked: boolean | null }[];

      expect(after[0]!.n).toBe(before[0]!.n);
      expect(after[0]!.hijacked).toBeFalsy();
      expect(
        (
          await patch(world.owner.token, type.id, {
            expectedVersion: 1,
            label: "Owner relabel"
          })
        ).status
      ).toBe(200);
    });

    test("a replayed Idempotency-Key answers the refusal, not the stored success, once the caller is confined (audit M3)", async () => {
      const person = await world.mk("ms-cat-replay", {
        tenantWideKeys: ALL_PERMISSIONS
      });
      const key = `ms-cat-${crypto.randomUUID()}`;
      const body = typeBody();
      const first = await call(createType, {
        method: "POST",
        path: `${BASE}/milestone-types`,
        body,
        token: person.token,
        idempotencyKey: key
      });

      expect(first.status).toBe(201);

      // The person is confined afterwards (an assignment to an office).
      await admin()`
        INSERT INTO awcms_business_scope_assignments
          (tenant_id, tenant_user_id, scope_type, scope_id,
           granted_by_tenant_user_id, effective_from)
        VALUES (${world.tenantId}, ${person.tenantUserId}, 'office', ${world.office.a},
                ${world.owner.tenantUserId}, now() - interval '1 minute')
      `;

      const replay = await call(createType, {
        method: "POST",
        path: `${BASE}/milestone-types`,
        body,
        token: person.token,
        idempotencyKey: key
      });

      expect(replay.status).toBe(403);
      expect(replay.body.error?.code).toBe("ACCESS_DENIED");
    });
  });

  describe("recording a milestone on a lead", () => {
    test("a milestone is recorded, listed with its type, and the answer carries ids and the time only", async () => {
      const type = await makeType();
      const lead = await newLead("Record");
      const res = await record(world.wide.token, lead.id, {
        milestoneTypeId: type.id,
        occurredAt: "2026-11-30T08:00:00Z",
        evidenceRef: "doc:2026-17"
      });

      expect(res.status).toBe(201);
      expect(Object.keys(res.body.data!).sort()).toEqual([
        "leadId",
        "milestoneId",
        "recordedAt"
      ]);
      expect(JSON.stringify(res.body)).not.toContain("doc:2026-17");

      const listed = await list(world.wide.token, lead.id);

      expect(listed.status).toBe(200);
      expect(listed.body.data!.limit).toBe(100);
      expect(listed.body.data!.items).toEqual([
        {
          id: res.body.data!.milestoneId,
          milestoneTypeId: type.id,
          typeCode: type.code,
          typeLabel: "A milestone",
          occurredAt: "2026-11-30T08:00:00.000Z",
          evidenceRef: "doc:2026-17",
          recordedAt: res.body.data!.recordedAt,
          recordedBy: world.wide.tenantUserId
        }
      ]);

      const audit = (await admin()`
        SELECT action, severity, attributes::text AS attributes
        FROM awcms_audit_events
        WHERE resource_type = 'crm_leads_lead_milestone'
          AND resource_id = ${res.body.data!.milestoneId}
      `) as { action: string; severity: string; attributes: string }[];

      expect(audit).toHaveLength(1);
      expect(audit[0]!.action).toBe("crm_leads.lead_milestone.record");
      // Ids and a flag; never the reference itself.
      expect(JSON.parse(audit[0]!.attributes)).toEqual({
        leadId: lead.id,
        milestoneTypeId: type.id,
        hasEvidence: true
      });
    });

    test("a type that demands evidence refuses a record without it; one that does not, takes none", async () => {
      const strict = await makeType(world.owner.token, {
        requiresEvidence: true
      });
      const lax = await makeType(world.owner.token, {
        requiresEvidence: false
      });
      const lead = await newLead("Evidence");
      const missing = await record(world.wide.token, lead.id, {
        milestoneTypeId: strict.id
      });

      expect(missing.status).toBe(422);
      expect(missing.body.error?.code).toBe("EVIDENCE_REF_REQUIRED");
      expect(
        (await record(world.wide.token, lead.id, { milestoneTypeId: lax.id }))
          .status
      ).toBe(201);
      expect(
        (
          await record(world.wide.token, lead.id, {
            milestoneTypeId: strict.id,
            evidenceRef: "contract-7"
          })
        ).status
      ).toBe(201);
    });

    test("an archived type, an unknown type and a future time are refused; an archived type's old records stay", async () => {
      const type = await makeType();
      const lead = await newLead("Refusals");

      expect(
        (await record(world.wide.token, lead.id, { milestoneTypeId: type.id }))
          .status
      ).toBe(201);

      await patch(world.owner.token, type.id, {
        expectedVersion: 1,
        status: "archived"
      });

      const archived = await record(world.wide.token, lead.id, {
        milestoneTypeId: type.id
      });

      expect(archived.status).toBe(409);
      expect(archived.body.error?.code).toBe("MILESTONE_TYPE_ARCHIVED");

      const unknown = await record(world.wide.token, lead.id, {
        milestoneTypeId: crypto.randomUUID()
      });

      expect(unknown.status).toBe(422);
      expect(unknown.body.error?.code).toBe("MILESTONE_TYPE_NOT_FOUND");

      const future = await record(world.wide.token, lead.id, {
        milestoneTypeId: type.id,
        occurredAt: "2999-01-01T00:00:00Z"
      });

      expect(future.status).toBe(400);
      expect(
        (await list(world.wide.token, lead.id)).body.data!.items
      ).toHaveLength(1);

      // Reactivated, it records again.
      await patch(world.owner.token, type.id, {
        expectedVersion: 2,
        status: "active"
      });
      expect(
        (await record(world.wide.token, lead.id, { milestoneTypeId: type.id }))
          .status
      ).toBe(201);
    });

    test("an open lead only (deleted, anonymised), and the tenant switch on", async () => {
      const type = await makeType();
      const gone = await newLead("Deleted");
      const erased = await newLead("Erased");
      const del = await call(deleteLead, {
        method: "DELETE",
        path: `${BASE}/leads/${gone.id}`,
        params: { id: gone.id },
        headers: { "if-match": `"${gone.version}"` },
        token: world.owner.token
      });

      expect(del.status).toBe(200);

      for (const id of [gone.id]) {
        const refused = await record(world.wide.token, id, {
          milestoneTypeId: type.id
        });

        expect(refused.status).toBe(409);
        expect(refused.body.error?.code).toBe("LEAD_NOT_OPEN");
      }

      await call(anonymizeLead, {
        method: "POST",
        path: `${BASE}/leads/${erased.id}/anonymize`,
        params: { id: erased.id },
        token: world.owner.token
      });
      expect(
        (
          await record(world.wide.token, erased.id, {
            milestoneTypeId: type.id
          })
        ).body.error?.code
      ).toBe("LEAD_NOT_OPEN");
      expect(
        (
          await record(world.wide.token, crypto.randomUUID(), {
            milestoneTypeId: type.id
          })
        ).status
      ).toBe(404);

      const offLead = await newLead("Switch");

      await setSwitch(false);

      try {
        const switched = await record(world.wide.token, offLead.id, {
          milestoneTypeId: type.id
        });

        expect(switched.status).toBe(409);
        expect(switched.body.error?.code).toBe("CRM_LEADS_TENANT_DISABLED");
        // Reading still works with the switch off.
        expect((await list(world.wide.token, offLead.id)).status).toBe(200);
      } finally {
        await setSwitch(true);
      }
    });

    test("an occurredAt PostgreSQL cannot hold, or older than 1900, is a 400 and records nothing, never a 500 (audit L2)", async () => {
      const type = await makeType();
      const lead = await newLead("Old dates");

      for (const occurredAt of [
        "0000-01-01T00:00:00Z",
        "0001-06-15T12:00:00Z",
        "-000001-01-01T00:00:00Z",
        "1899-12-31T23:59:59Z"
      ]) {
        const res = await record(world.wide.token, lead.id, {
          milestoneTypeId: type.id,
          occurredAt
        });

        expect(res.status, occurredAt).toBe(400);
        expect(res.body.error?.code).toBe("VALIDATION_ERROR");
        expect(JSON.stringify(res.body)).not.toContain(occurredAt);
      }

      expect(
        (await list(world.wide.token, lead.id)).body.data!.items
      ).toHaveLength(0);
      expect(
        (
          await record(world.wide.token, lead.id, {
            milestoneTypeId: type.id,
            occurredAt: "1900-01-01T00:00:00Z"
          })
        ).status
      ).toBe(201);
    });

    test("anonymising the lead erases every milestone's evidence reference, even one shaped like a national id, and keeps the milestone rows (audit M1)", async () => {
      const strict = await makeType(world.owner.token, {
        requiresEvidence: true
      });
      const lax = await makeType(world.owner.token, {
        requiresEvidence: false
      });
      const lead = await newLead("Erase evidence");
      const other = await newLead("Keeps evidence");
      const nikShaped = "3201234567890001";

      for (const [id, type, evidenceRef] of [
        [lead.id, strict.id, nikShaped],
        [lead.id, strict.id, "0812-3456-7890"],
        [lead.id, lax.id, undefined],
        [other.id, strict.id, "kept-ref-1"]
      ] as const) {
        const res = await record(world.wide.token, id, {
          milestoneTypeId: type,
          ...(evidenceRef ? { evidenceRef } : {})
        });

        expect(res.status).toBe(201);
      }

      const res = await call(anonymizeLead, {
        method: "POST",
        path: `${BASE}/leads/${lead.id}/anonymize`,
        params: { id: lead.id },
        token: world.wide.token
      });

      expect(res.status).toBe(200);
      expect(res.body.data!.erasedMilestoneEvidence).toBe(2);

      const rows = (await admin()`
        SELECT lead_id, evidence_ref FROM awcms_crm_lead_milestones
        WHERE lead_id IN (${lead.id}, ${other.id}) ORDER BY recorded_at, id
      `) as { lead_id: string; evidence_ref: string | null }[];

      // Three milestones stay on the erased lead, none with a reference; the other lead is untouched.
      expect(rows.filter((r) => r.lead_id === lead.id)).toHaveLength(3);
      expect(
        rows.filter((r) => r.lead_id === lead.id).map((r) => r.evidence_ref)
      ).toEqual([null, null, null]);
      expect(
        rows.filter((r) => r.lead_id === other.id).map((r) => r.evidence_ref)
      ).toEqual(["kept-ref-1"]);
      expect(
        (await list(world.wide.token, lead.id)).body.data!.items.map(
          (item: any) => item.evidenceRef
        )
      ).toEqual([null, null, null]);

      const dump = (await admin()`
        SELECT to_jsonb(t)::text AS row FROM awcms_crm_lead_milestones t WHERE lead_id = ${lead.id}
      `) as { row: string }[];

      expect(dump.map((r) => r.row).join("\n")).not.toContain(nikShaped);
      expect(dump.map((r) => r.row).join("\n")).not.toContain("0812-3456-7890");

      const audit = (await admin()`
        SELECT attributes::text AS attributes FROM awcms_audit_events
        WHERE action = 'crm_leads.lead.anonymize' AND resource_id = ${lead.id}
      `) as { attributes: string }[];

      expect(JSON.parse(audit[0]!.attributes)).toMatchObject({
        erasedMilestoneEvidence: 2
      });
      expect(audit[0]!.attributes).not.toContain(nikShaped);
    });

    test("a lead holds at most 100 milestones", async () => {
      const type = await makeType();
      const lead = await newLead("Cap");

      await admin()`
        INSERT INTO awcms_crm_lead_milestones
          (tenant_id, lead_id, milestone_type_id, occurred_at, recorded_by)
        SELECT ${world.tenantId}, ${lead.id}, ${type.id}, now(), ${world.wide.tenantUserId}
        FROM generate_series(1, 100)
      `;

      const full = await record(world.wide.token, lead.id, {
        milestoneTypeId: type.id
      });

      expect(full.status).toBe(409);
      expect(full.body.error?.code).toBe("LEAD_MILESTONES_LIMIT_REACHED");
      expect(
        (await list(world.wide.token, lead.id)).body.data!.items
      ).toHaveLength(100);
    });

    test("a replay of the same Idempotency-Key answers the stored result and records one", async () => {
      const type = await makeType();
      const lead = await newLead("Replay");
      const key = `ms-rec-${crypto.randomUUID()}`;
      const first = await record(
        world.wide.token,
        lead.id,
        { milestoneTypeId: type.id },
        key
      );
      const again = await record(
        world.wide.token,
        lead.id,
        { milestoneTypeId: type.id },
        key
      );

      expect(first.status).toBe(201);
      expect(again.status).toBe(201);
      expect(again.body.data).toEqual(first.body.data);
      expect(
        (await list(world.wide.token, lead.id)).body.data!.items
      ).toHaveLength(1);
    });
  });

  describe("business scope (ADR-0181)", () => {
    test("a caller confined to another scope gets the 404 of a lead that does not exist, on both milestone routes, and nothing is recorded", async () => {
      const type = await makeType();
      const inA = await newLead("In A", world.pipe.a);
      const inWide = await newLead("In wide", world.pipe.wide);
      const unknown = crypto.randomUUID();
      const routes = [
        (token: string, id: string) => list(token, id),
        (token: string, id: string) =>
          record(token, id, { milestoneTypeId: type.id })
      ];

      for (const [index, run] of routes.entries()) {
        const missing = shape(await run(world.confB.token, unknown));
        const other = shape(await run(world.confB.token, inA.id));
        const wide = shape(await run(world.confB.token, inWide.id));

        expect(other.status, `route ${index}`).toBe(404);
        expect(other, `route ${index}`).toEqual(missing);
        expect(wide, `route ${index}`).toEqual(missing);
      }

      expect((await list(world.wide.token, inA.id)).body.data!.items).toEqual(
        []
      );
      expect((await list(world.confA.token, inA.id)).status).toBe(200);
      expect(
        (await record(world.confA.token, inA.id, { milestoneTypeId: type.id }))
          .status
      ).toBe(201);
    });

    test("a replayed Idempotency-Key answers the 404, not the stored success, once the scope is gone", async () => {
      const type = await makeType();
      const lead = await newLead("Replay scope", world.pipe.a);
      const person = await world.mk("replay-conf", {
        tenantWideKeys: ALL_PERMISSIONS,
        assignments: [{ officeId: world.office.a }]
      });
      const key = `ms-scope-${crypto.randomUUID()}`;
      const first = await record(
        person.token,
        lead.id,
        { milestoneTypeId: type.id },
        key
      );

      expect(first.status).toBe(201);

      await admin()`
        UPDATE awcms_business_scope_assignments SET scope_id = ${world.office.b}
        WHERE tenant_id = ${world.tenantId} AND tenant_user_id = ${person.tenantUserId}
      `;

      const replay = await record(
        person.token,
        lead.id,
        { milestoneTypeId: type.id },
        key
      );
      const missing = await record(
        person.token,
        crypto.randomUUID(),
        { milestoneTypeId: type.id },
        key
      );

      expect(replay.status).toBe(404);
      expect(shape(replay)).toEqual(shape(missing));
    });
  });

  // LAST: it fills the tenant's catalogue, so no test after it may add a type.
  describe("the bound of the catalogue", () => {
    test("the catalogue is bounded at 200 types (archived ones count)", async () => {
      const sql = admin();

      await sql`
        INSERT INTO awcms_crm_milestone_types (tenant_id, code, label)
        SELECT ${world.tenantId}, 'cap-' || g, 'Cap ' || g
        FROM generate_series(1, 200) AS g
      `;

      const full = await call(createType, {
        method: "POST",
        path: `${BASE}/milestone-types`,
        body: { code: "one-too-many", label: "x" },
        token: world.owner.token
      });

      expect(full.status).toBe(409);
      expect(full.body.error?.code).toBe("MILESTONE_TYPE_LIMIT_REACHED");
    });
  });
});
