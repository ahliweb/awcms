/**
 * The data subject's access export of ONE lead (Issue #1684, ADR-0153 section 7
 * and T-P1), through the REAL route handler against a real PostgreSQL, with
 * real logins. The permission, MFA and step-up gates are
 * `crm-leads-subject-export-gate.integration.test.ts`.
 *
 * What this proves:
 *
 *   * the content: the name, the stored MASKED contact point, stage history,
 *     milestones, an extension value and the merge-related lead ids are
 *     exported; no raw contact value, no note text, no free-text reason, no
 *     evidence reference and no staff identifier is anywhere in the answer;
 *   * staff notes are metadata only, and `withheld` names every omission;
 *   * a soft-deleted lead is still answered, an anonymised one holds nothing;
 *   * ADR-0181 scope: a lead of an uncovered pipeline answers exactly like an
 *     id that does not exist, and another tenant's data is never reachable;
 *   * the audit row is critical, counts only, and the reason's text is nowhere;
 *   * a replay re-reads (it shows an erasure made since), stores no body, and a
 *     different request under the same key is a conflict.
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
  ALL_PERMISSIONS,
  BASE,
  createCrmFixture,
  persistedText,
  restoreCrmEnv,
  useCrmEnv,
  type Caller
} from "./crm-leads-fixture";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { readLeadSubjectExport } from "../../src/modules/crm-leads/application/lead-subject-export";
import { POST as exportSubject } from "../../src/pages/api/v1/crm-leads/leads/[id]/subject-export";
import { POST as anonymizeLead } from "../../src/pages/api/v1/crm-leads/leads/[id]/anonymize";
import { DELETE as deleteLead } from "../../src/pages/api/v1/crm-leads/leads/[id]/index";
import { POST as moveLead } from "../../src/pages/api/v1/crm-leads/leads/[id]/move";
import { POST as convertLead } from "../../src/pages/api/v1/crm-leads/leads/[id]/conversions";
import { POST as mergeLeads } from "../../src/pages/api/v1/crm-leads/leads/merge";
import { POST as addNote } from "../../src/pages/api/v1/crm-leads/leads/[id]/notes/index";
import { POST as recordMilestone } from "../../src/pages/api/v1/crm-leads/leads/[id]/milestones";
import { POST as createMilestoneType } from "../../src/pages/api/v1/crm-leads/milestone-types/index";
import { PUT as setExtensions } from "../../src/pages/api/v1/crm-leads/leads/[id]/extensions";
import { POST as createExtensionField } from "../../src/pages/api/v1/crm-leads/extension-fields/index";

const fx = createCrmFixture("subject-export-1684");
const { call, shape, admin } = fx;

const RAW_EMAIL = "alice.subject@example.com";
const NAME = "Alice Subjectname";
const NOTE_TEXT = "Spoke to her husband Bernard Thirdparty about pricing";
const LOSS_REASON = "Chose the rival offered by Carol Thirdparty";
const EVIDENCE = "doc:secret-evidence-77";
const REQUEST_REASON = "Subject access request received by post on 2026-12-16";
const CODE = "data_subject_access_request";
const BODY = { reasonCode: CODE, reason: REQUEST_REASON };
const SECRETS = [
  RAW_EMAIL,
  NOTE_TEXT,
  LOSS_REASON,
  EVIDENCE,
  REQUEST_REASON,
  "Thirdparty"
];

let world: Awaited<ReturnType<typeof fx.buildBase>> & {
  exporter: Caller;
  eraser: Caller;
};
let savedMfa: string | undefined;
const lead: Record<string, any> = {};

const exportLead = (
  token: string,
  id: string,
  body: unknown = BODY,
  key?: string | null
) =>
  call(exportSubject, {
    method: "POST",
    path: `${BASE}/leads/${id}/subject-export`,
    params: { id },
    body,
    token,
    ...(key !== undefined ? { idempotencyKey: key } : {})
  });
const auditRows = async (leadId: string) =>
  (await admin()`
    SELECT severity, attributes::text AS attributes, message
    FROM awcms_audit_events
    WHERE action = 'crm_leads.lead.subject_export' AND resource_id = ${leadId}
    ORDER BY created_at
  `) as { severity: string; attributes: string; message: string }[];

const suite = integrationEnabled ? describe : describe.skip;

suite("crm_leads subject export (Issue #1684)", () => {
  beforeAll(async () => {
    if (!(await ensureHandlerDatabaseReady())) return;

    useCrmEnv();
    savedMfa = process.env.AUTH_MFA_ENABLED;
    process.env.AUTH_MFA_ENABLED = "true";
    await resetHandlerDatabase();

    const base = await fx.buildBase("subject-export-1684");

    world = {
      ...base,
      exporter: await base.mk("exporter", { tenantWideKeys: ALL_PERMISSIONS }),
      eraser: await base.mk("eraser", { tenantWideKeys: ALL_PERMISSIONS })
    };

    const owner = world.owner.token;

    // The subject: a name, an e-mail, a transition with a free-text reason is
    // made on a SECOND lead (a lost lead is terminal), a note, a milestone with
    // evidence, an extension value.
    lead.full = await fx.lead(owner, world.pipe.a, NAME, RAW_EMAIL);

    const note = await call(addNote, {
      method: "POST",
      path: `${BASE}/leads/${lead.full.id}/notes`,
      params: { id: lead.full.id },
      body: { body: NOTE_TEXT },
      token: owner
    });

    expect(note.status, JSON.stringify(note.body)).toBe(201);

    const type = await call(createMilestoneType, {
      method: "POST",
      path: `${BASE}/milestone-types`,
      body: { code: "demo-booked", label: "Demo booked" },
      token: owner
    });

    expect(type.status, JSON.stringify(type.body)).toBe(201);

    const milestone = await call(recordMilestone, {
      method: "POST",
      path: `${BASE}/leads/${lead.full.id}/milestones`,
      params: { id: lead.full.id },
      body: {
        milestoneTypeId: type.body.data.id,
        occurredAt: "2026-11-30T08:00:00Z",
        evidenceRef: EVIDENCE
      },
      token: owner
    });

    expect(milestone.status, JSON.stringify(milestone.body)).toBe(201);

    const field = await call(createExtensionField, {
      method: "POST",
      path: `${BASE}/extension-fields`,
      body: { key: "seats", label: "Seats", type: "number", pii: false },
      token: owner
    });

    expect(field.status, JSON.stringify(field.body)).toBe(201);

    const values = await call(setExtensions, {
      method: "PUT",
      path: `${BASE}/leads/${lead.full.id}/extensions`,
      params: { id: lead.full.id },
      body: { values: { seats: 12 } },
      token: owner
    });

    expect(values.status, JSON.stringify(values.body)).toBe(200);

    lead.lost = await fx.lead(owner, world.pipe.a, "Lost One", null);

    const lost = await call(moveLead, {
      method: "POST",
      path: `${BASE}/leads/${lead.lost.id}/move`,
      params: { id: lead.lost.id },
      body: {
        expectedVersion: lead.lost.version,
        toStageKey: "lost",
        reason: LOSS_REASON
      },
      token: owner
    });

    expect(lost.status, JSON.stringify(lost.body)).toBe(200);

    // A merge: `survivor` absorbs `absorbed` (the same pipeline).
    lead.survivor = await fx.lead(owner, world.pipe.a, "Survivor", null);
    lead.absorbed = await fx.lead(owner, world.pipe.a, "Absorbed", null);

    const merged = await call(mergeLeads, {
      method: "POST",
      path: `${BASE}/leads/merge`,
      body: {
        survivorLeadId: lead.survivor.id,
        absorbedLeadId: lead.absorbed.id,
        survivorVersion: lead.survivor.version,
        absorbedVersion: lead.absorbed.version,
        note: "merge note"
      },
      token: owner
    });

    expect(merged.status, JSON.stringify(merged.body)).toBe(201);

    lead.other = await fx.lead(owner, world.pipe.b, "Other Office", null);
    lead.gone = await fx.lead(owner, world.pipe.a, "Deleted Subject", null);

    const removed = await call(deleteLead, {
      method: "DELETE",
      path: `${BASE}/leads/${lead.gone.id}`,
      params: { id: lead.gone.id },
      headers: { "if-match": `"${lead.gone.version}"` },
      token: owner
    });

    expect(removed.status, JSON.stringify(removed.body)).toBe(200);
  });

  afterAll(async () => {
    restoreCrmEnv();
    if (savedMfa === undefined) delete process.env.AUTH_MFA_ENABLED;
    else process.env.AUTH_MFA_ENABLED = savedMfa;
    await teardownHandlerDatabase();
  });

  describe("the content", () => {
    test("the lead's own data leaves, with the contact point in its stored MASKED form", async () => {
      const res = await exportLead(world.exporter.token, lead.full.id);

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.response.headers.get("cache-control")).toBe("no-store");

      const data = res.body.data!;
      const stored = (await admin()`
        SELECT value_masked FROM awcms_crm_lead_contact_points
        WHERE lead_id = ${lead.full.id}
      `) as { value_masked: string }[];

      expect(data.lead.id).toBe(lead.full.id);
      expect(data.lead.displayName).toBe(NAME);
      expect(data.lead.status).toBe("open");
      expect(stored[0]!.value_masked).toBeTruthy();
      expect(data.contactPoints).toHaveLength(1);
      expect(data.contactPoints[0].masked).toBe(stored[0]!.value_masked);
      expect(data.contactPoints[0].kind).toBe("email");
      expect(data.sourceTouches[0].sourceKind).toBe("manual");
      expect(data.transitions[0].kind).toBe("created");
      expect(data.milestones).toHaveLength(1);
      expect(data.milestones[0].typeCode).toBe("demo-booked");
      expect(data.extensions).toEqual([
        expect.objectContaining({ key: "seats", value: 12 })
      ]);
      expect(data.consent.referencePresent).toBe(false);
      expect(data.profileLink).toBeNull();
    });

    test("nothing in the answer carries a raw contact value, a note, a reason, an evidence reference or a staff id", async () => {
      const res = await exportLead(world.exporter.token, lead.full.id);
      const text = JSON.stringify(res.body);

      for (const secret of [
        RAW_EMAIL,
        NOTE_TEXT,
        EVIDENCE,
        "Thirdparty",
        // Staff identifiers: the owner who wrote everything, the caller.
        world.owner.tenantUserId,
        world.exporter.tenantUserId
      ]) {
        expect(text, secret).not.toContain(secret);
      }

      const lost = await exportLead(world.exporter.token, lead.lost.id);

      expect(JSON.stringify(lost.body)).not.toContain("Thirdparty");
    });

    test("staff notes are metadata only, and every omission is named", async () => {
      const res = await exportLead(world.exporter.token, lead.full.id);
      const data = res.body.data!;

      expect(data.notes.liveCount).toBe(1);
      expect(data.notes.erasedCount).toBe(0);
      expect(Object.keys(data.notes.items[0]).sort()).toEqual([
        "createdAt",
        "erased",
        "id"
      ]);
      expect(data.milestones[0].evidenceRefWithheld).toBe(true);
      expect(data.milestones[0]).not.toHaveProperty("evidenceRef");

      const keys = data.withheld.map((entry: any) => entry.key).sort();

      expect(keys).toEqual([
        "contact_point_values",
        "external_customer_ref",
        "free_text",
        "staff_identifiers",
        "staff_note_text"
      ]);
      expect(
        data.withheld.find((entry: any) => entry.key === "staff_note_text")
          .count
      ).toBe(1);
    });

    test("a transition's free-text reason is redacted, only its presence is told", async () => {
      const res = await exportLead(world.exporter.token, lead.lost.id);
      const moved = res.body.data!.transitions.find(
        (t: any) => t.toStageKey === "lost"
      );

      expect(moved.reasonWithheld).toBe(true);
      expect(moved).not.toHaveProperty("reason");
      expect(
        res.body
          .data!.transitions.filter((t: any) => t.toStageKey !== "lost")
          .every((t: any) => t.reasonWithheld === false)
      ).toBe(true);
    });

    test("the leads related by merge are listed, from both sides", async () => {
      const survivor = await exportLead(world.exporter.token, lead.survivor.id);
      const absorbed = await exportLead(world.exporter.token, lead.absorbed.id);

      expect(survivor.body.data!.relatedLeads).toEqual({
        mergedIntoLeadId: null,
        absorbedLeadIds: [lead.absorbed.id]
      });
      expect(absorbed.body.data!.relatedLeads).toEqual({
        mergedIntoLeadId: lead.survivor.id,
        absorbedLeadIds: []
      });
      // One lead per call: the survivor's answer is not the absorbed lead's.
      expect(survivor.body.data!.lead.id).toBe(lead.survivor.id);
    });

    test("a soft-deleted lead is still answered, with its deletion time", async () => {
      const res = await exportLead(world.exporter.token, lead.gone.id);

      expect(res.status).toBe(200);
      expect(res.body.data!.lead.deletedAt).not.toBeNull();
    });
  });

  describe("business scope and tenant isolation", () => {
    test("a lead of an uncovered pipeline answers exactly like an id that does not exist", async () => {
      const covered = await exportLead(world.confA.token, lead.full.id);
      const uncovered = await exportLead(world.confA.token, lead.other.id);
      const unknown = await exportLead(world.confA.token, crypto.randomUUID());

      expect(covered.status).toBe(200);
      expect(uncovered.status).toBe(404);
      expect(unknown.status).toBe(404);
      expect(JSON.stringify(shape(uncovered))).toBe(
        JSON.stringify(shape(unknown))
      );
      // Nothing was disclosed, so nothing was audited for the refused ids.
      expect(await auditRows(lead.other.id)).toHaveLength(0);
    });

    test("another tenant never reaches this tenant's lead, by the read or by the route", async () => {
      const otherTenant = crypto.randomUUID();

      await admin()`
        INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
        VALUES (${otherTenant}, 'subject-export-other', 'subject-export-other')
      `;

      const read = await withTenantOrThrow(
        getHandlerDatabaseClient(),
        otherTenant,
        (tx) => readLeadSubjectExport(tx, otherTenant, lead.full.id)
      );

      expect(read).toBeNull();

      // This tenant's session presented to the OTHER tenant is no session there.
      const route = await exportLead(world.exporter.token, lead.full.id);
      const crossed = await call(exportSubject, {
        method: "POST",
        path: `${BASE}/leads/${lead.full.id}/subject-export`,
        params: { id: lead.full.id },
        body: BODY,
        token: world.exporter.token,
        headers: { "x-awcms-tenant-id": otherTenant }
      });

      expect(route.status).toBe(200);
      expect([401, 403, 404]).toContain(crossed.status);
      expect(JSON.stringify(crossed.body)).not.toContain(NAME);
    });
  });

  describe("the request", () => {
    test("a body without a reason of 8 characters, an unknown field and a missing key are refused", async () => {
      for (const body of [
        {},
        { reasonCode: CODE, reason: "short" },
        { ...BODY, extra: 1 },
        { ...BODY, reasonCode: 7 }
      ]) {
        const res = await exportLead(world.exporter.token, lead.full.id, body);

        expect(res.status, JSON.stringify(body)).toBe(400);
      }

      const noKey = await exportLead(
        world.exporter.token,
        lead.full.id,
        BODY,
        null
      );

      expect(noKey.status).toBe(400);
      expect(noKey.body.error?.code).toBe("IDEMPOTENCY_REQUIRED");
      expect(
        (await exportLead(world.exporter.token, "not-a-uuid")).status
      ).toBe(400);
    });

    test("a missing or unknown reason code is a 422, and nothing is disclosed, stored or audited", async () => {
      const before = (await auditRows(lead.full.id)).length;

      for (const body of [
        { reason: REQUEST_REASON },
        { reason: REQUEST_REASON, reasonCode: "whatever" },
        { reason: REQUEST_REASON, reasonCode: "" },
        { reason: REQUEST_REASON, reasonCode: "OTHER" },
        { reason: REQUEST_REASON, reasonCode: REQUEST_REASON }
      ]) {
        const key = `code-${crypto.randomUUID()}`;
        const res = await exportLead(
          world.exporter.token,
          lead.full.id,
          body,
          key
        );

        expect(res.status, JSON.stringify(body)).toBe(422);
        expect(res.body.error?.code).toBe("REASON_CODE_INVALID");
        expect(JSON.stringify(res.body)).not.toContain(NAME);
        expect(
          (await admin()`
            SELECT 1 FROM awcms_idempotency_keys WHERE idempotency_key = ${key}
          `) as unknown[]
        ).toHaveLength(0);
      }

      expect(await auditRows(lead.full.id)).toHaveLength(before);
    });

    test("every listed code is accepted, and it is the code that reaches the audit row", async () => {
      for (const code of [
        "data_subject_access_request",
        "legal_obligation",
        "other"
      ]) {
        const subject = await fx.lead(
          world.owner.token,
          world.pipe.a,
          `Code ${code}`,
          null
        );
        const res = await exportLead(world.exporter.token, subject.id, {
          reasonCode: code,
          reason: REQUEST_REASON
        });

        expect(res.status, code).toBe(200);

        const rows = await auditRows(subject.id);

        expect(rows).toHaveLength(1);
        expect(JSON.parse(rows[0]!.attributes).reasonCode).toBe(code);
      }
    });

    test("a different purpose under the same Idempotency-Key is a conflict", async () => {
      const key = `purpose-${crypto.randomUUID()}`;

      expect(
        (await exportLead(world.exporter.token, lead.full.id, BODY, key)).status
      ).toBe(200);

      const other = await exportLead(
        world.exporter.token,
        lead.full.id,
        { ...BODY, reasonCode: "legal_obligation" },
        key
      );

      expect(other.status).toBe(409);
    });
  });

  describe("the answer is an allow-list", () => {
    const keys = (value: object) => Object.keys(value).sort();

    test("a newly mapped column cannot leak: every object has exactly the documented keys", async () => {
      // A converted lead with a customer reference, an evidence reference and a
      // note, so the conversion and the withheld counts are exercised too.
      const conv = await fx.lead(world.owner.token, world.pipe.a, "Conv", null);
      const moved = await call(moveLead, {
        method: "POST",
        path: `${BASE}/leads/${conv.id}/move`,
        params: { id: conv.id },
        body: { expectedVersion: conv.version, toStageKey: "contacted" },
        token: world.owner.token
      });

      expect(moved.status, JSON.stringify(moved.body)).toBe(200);

      const converted = await call(convertLead, {
        method: "POST",
        path: `${BASE}/leads/${conv.id}/conversions`,
        params: { id: conv.id },
        body: {
          mode: "authority_confirmed",
          expectedVersion: moved.body.data.version,
          externalCustomerRef: "cust-9",
          evidenceRef: "invoice-77",
          note: "Converted after talking to Dave Thirdparty"
        },
        token: world.owner.token
      });

      expect(converted.status, JSON.stringify(converted.body)).toBe(201);

      const res = await exportLead(world.exporter.token, conv.id);
      const data = res.body.data!;

      expect(res.status).toBe(200);
      expect(keys(data)).toEqual([
        "consent",
        "contactLinkEvidence",
        "contactPoints",
        "conversions",
        "extensions",
        "lead",
        "milestones",
        "notes",
        "profileLink",
        "relatedLeads",
        "sourceTouches",
        "transitions",
        "withheld"
      ]);
      expect(keys(data.lead)).toEqual([
        "anonymizedAt",
        "createdAt",
        "deletedAt",
        "displayName",
        "id",
        "pipelineId",
        "stageCategory",
        "stageEnteredAt",
        "stageKey",
        "status",
        "updatedAt"
      ]);
      expect(data.conversions).toHaveLength(1);
      expect(keys(data.conversions[0])).toEqual([
        "id",
        "mode",
        "noteWithheld",
        "occurredAt",
        "recordedAt",
        "reversalOccurredAt",
        "reversedAt"
      ]);
      expect(data.conversions[0].noteWithheld).toBe(true);
      expect(keys(data.sourceTouches[0])).toEqual([
        "campaignRef",
        "landingPath",
        "legalBasis",
        "occurredAt",
        "recordedAt",
        "referrerHost",
        "sourceKind",
        "touchNumber",
        "utmCampaign",
        "utmMedium",
        "utmSource"
      ]);
      expect(keys(data.transitions[0])).toEqual([
        "fromCategory",
        "fromStageKey",
        "kind",
        "occurredAt",
        "reasonWithheld",
        "sequence",
        "toCategory",
        "toStageKey"
      ]);
      expect(keys(data.consent)).toEqual(["referencePresent"]);
      expect(keys(data.relatedLeads)).toEqual([
        "absorbedLeadIds",
        "mergedIntoLeadId"
      ]);
      expect(keys(data.notes)).toEqual(["erasedCount", "items", "liveCount"]);
      for (const entry of data.withheld) {
        expect(keys(entry)).toEqual(["count", "key", "reason"]);
      }

      // The customer reference, the evidence reference and the note never leave;
      // the reference is withheld and counted (the lead's own and the conversion's).
      const text = JSON.stringify(res.body);

      for (const secret of ["cust-9", "invoice-77", "Thirdparty"]) {
        expect(text, secret).not.toContain(secret);
      }

      expect(
        data.withheld.find((e: any) => e.key === "external_customer_ref").count
      ).toBe(2);

      // The fully populated lead: contacts, milestone, extension, note.
      const full = (await exportLead(world.exporter.token, lead.full.id)).body
        .data!;

      expect(keys(full.contactPoints[0])).toEqual([
        "createdAt",
        "erased",
        "id",
        "kind",
        "masked",
        "platform",
        "revokedAt"
      ]);
      expect(keys(full.milestones[0])).toEqual([
        "evidenceRefWithheld",
        "id",
        "occurredAt",
        "recordedAt",
        "typeCode",
        "typeLabel"
      ]);
      expect(keys(full.extensions[0])).toEqual([
        "archived",
        "key",
        "label",
        "type",
        "updatedAt",
        "value"
      ]);
      expect(keys(full.notes.items[0])).toEqual(["createdAt", "erased", "id"]);
    });
  });

  describe("related leads are filtered through the caller's scope", () => {
    /** Moves a lead to another pipeline behind the application's back (a merge is pipeline-bound today, so only the database can make this state). */
    const moveBehindTheScenes = (leadId: string, pipelineId: string) =>
      admin().begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`UPDATE awcms_crm_leads SET pipeline_id = ${pipelineId} WHERE id = ${leadId}`;
      });
    const mergePair = async (name: string) => {
      const survivor = await fx.lead(
        world.owner.token,
        world.pipe.a,
        `${name} S`,
        null
      );
      const absorbed = await fx.lead(
        world.owner.token,
        world.pipe.a,
        `${name} A`,
        null
      );
      const merged = await call(mergeLeads, {
        method: "POST",
        path: `${BASE}/leads/merge`,
        body: {
          survivorLeadId: survivor.id,
          absorbedLeadId: absorbed.id,
          survivorVersion: survivor.version,
          absorbedVersion: absorbed.version,
          note: "scope merge"
        },
        token: world.owner.token
      });

      expect(merged.status, JSON.stringify(merged.body)).toBe(201);

      return { survivor, absorbed };
    };

    test("an absorbed lead outside the caller's scope is not listed; a tenant-wide caller still sees it", async () => {
      const pair = await mergePair("Abs");

      await moveBehindTheScenes(pair.absorbed.id, world.pipe.b);

      const wide = await exportLead(world.exporter.token, pair.survivor.id);
      const confined = await exportLead(world.confA.token, pair.survivor.id);

      expect(wide.body.data!.relatedLeads.absorbedLeadIds).toEqual([
        pair.absorbed.id
      ]);
      expect(confined.status).toBe(200);
      expect(confined.body.data!.relatedLeads).toEqual({
        mergedIntoLeadId: null,
        absorbedLeadIds: []
      });
      // No count, no marker: nothing tells that the hidden lead exists.
      expect(JSON.stringify(confined.body)).not.toContain(pair.absorbed.id);
      expect(
        (await auditRows(pair.survivor.id)).map(
          (r) => JSON.parse(r.attributes).relatedLeadCount
        )
      ).toEqual([1, 0]);
    });

    test("a survivor outside the caller's scope is not named on the absorbed lead", async () => {
      const pair = await mergePair("Sur");

      await moveBehindTheScenes(pair.survivor.id, world.pipe.b);

      const wide = await exportLead(world.exporter.token, pair.absorbed.id);
      const confined = await exportLead(world.confA.token, pair.absorbed.id);

      expect(wide.body.data!.relatedLeads.mergedIntoLeadId).toBe(
        pair.survivor.id
      );
      expect(confined.body.data!.relatedLeads.mergedIntoLeadId).toBeNull();
      expect(JSON.stringify(confined.body)).not.toContain(pair.survivor.id);
    });

    test("the reader applies the decision it is given to every id", async () => {
      const pair = await mergePair("Dec");
      const seen: string[] = [];
      const data = await withTenantOrThrow(
        getHandlerDatabaseClient(),
        world.tenantId,
        (tx) =>
          readLeadSubjectExport(
            tx,
            world.tenantId,
            pair.survivor.id,
            async (otherId) => {
              seen.push(otherId);

              return false;
            }
          )
      );

      expect(seen).toEqual([pair.absorbed.id]);
      expect(data!.relatedLeads.absorbedLeadIds).toEqual([]);
    });
  });

  describe("the audit trail", () => {
    test("one critical row per disclosure, with counts only", async () => {
      const subject = await fx.lead(
        world.owner.token,
        world.pipe.a,
        "Audit Subject",
        "audit.subject@example.com"
      );
      const res = await exportLead(world.exporter.token, subject.id);

      expect(res.status).toBe(200);

      const rows = await auditRows(subject.id);

      expect(rows).toHaveLength(1);
      expect(rows[0]!.severity).toBe("critical");
      expect(JSON.parse(rows[0]!.attributes)).toEqual({
        contactPointCount: 1,
        sourceTouchCount: 1,
        transitionCount: 1,
        milestoneCount: 0,
        extensionCount: 0,
        conversionCount: 0,
        noteCount: 0,
        contactLinkCount: 0,
        relatedLeadCount: 0,
        withheldCount: 5,
        reasonCode: CODE,
        reasonLength: REQUEST_REASON.length,
        replayed: false
      });
      for (const text of [rows[0]!.attributes, rows[0]!.message]) {
        expect(text).not.toMatch(/Audit Subject|example\.com|@/);
        expect(text).not.toContain(REQUEST_REASON);
      }
    });

    test("no persisted text outside the answer holds a name, a contact value, a note, a reason or the request's reason", async () => {
      await exportLead(world.exporter.token, lead.full.id);

      const persisted = await persistedText();

      for (const secret of [...SECRETS, NAME]) {
        // The data itself lives in its own tables, never in these three.
        expect(persisted, secret).not.toContain(secret);
      }
    });
  });

  describe("idempotency and replay", () => {
    test("a replay re-reads the lead, is audited again, and stores no body", async () => {
      const subject = await fx.lead(
        world.owner.token,
        world.pipe.a,
        "Replay Subject",
        "replay.subject@example.com"
      );
      const key = `replay-${crypto.randomUUID()}`;
      const first = await exportLead(world.eraser.token, subject.id, BODY, key);

      expect(first.status).toBe(200);
      expect(first.body.data!.lead.displayName).toBe("Replay Subject");

      const stored = (await admin()`
        SELECT response_body::text AS body FROM awcms_idempotency_keys
        WHERE idempotency_key = ${key}
      `) as { body: string }[];

      expect(stored).toHaveLength(1);
      expect(stored[0]!.body).not.toContain("Replay Subject");
      expect(stored[0]!.body).not.toContain("replay.subject");
      expect(JSON.parse(stored[0]!.body).data).toEqual({
        id: subject.id,
        disclosed: true
      });

      // The person is erased between the two calls.
      const erased = await call(anonymizeLead, {
        method: "POST",
        path: `${BASE}/leads/${subject.id}/anonymize`,
        params: { id: subject.id },
        token: world.eraser.token
      });

      expect(erased.status, JSON.stringify(erased.body)).toBe(200);

      const replay = await exportLead(
        world.eraser.token,
        subject.id,
        BODY,
        key
      );

      expect(replay.status).toBe(200);
      expect(replay.body.data!.lead.displayName).toBeNull();
      expect(replay.body.data!.lead.status).toBe("anonymized");
      expect(replay.body.data!.contactPoints[0].masked).toBeNull();
      expect(replay.body.data!.contactPoints[0].erased).toBe(true);
      expect(JSON.stringify(replay.body)).not.toContain("replay.subject");

      const rows = await auditRows(subject.id);

      expect(rows).toHaveLength(2);
      expect(JSON.parse(rows[0]!.attributes).replayed).toBe(false);
      expect(JSON.parse(rows[1]!.attributes).replayed).toBe(true);
    });

    test("the same key with a different reason, or for a different lead, is a conflict", async () => {
      const key = `conflict-${crypto.randomUUID()}`;
      const before = (await auditRows(lead.survivor.id)).length;
      const first = await exportLead(
        world.exporter.token,
        lead.full.id,
        BODY,
        key
      );
      const otherReason = await exportLead(
        world.exporter.token,
        lead.full.id,
        { ...BODY, reason: "A different, equally long reason" },
        key
      );
      const otherLead = await exportLead(
        world.exporter.token,
        lead.survivor.id,
        BODY,
        key
      );

      expect(first.status).toBe(200);
      expect(otherReason.status).toBe(409);
      expect(otherReason.body.error?.code).toBe("IDEMPOTENCY_CONFLICT");
      expect(otherLead.status).toBe(409);
      // A conflict discloses nothing, so it audits nothing for the other lead.
      expect(await auditRows(lead.survivor.id)).toHaveLength(before);
    });
  });

  test("an anonymised lead holds nothing personal", async () => {
    const subject = await fx.lead(
      world.owner.token,
      world.pipe.a,
      "Erased Subject",
      "erased.subject@example.com"
    );

    await call(addNote, {
      method: "POST",
      path: `${BASE}/leads/${subject.id}/notes`,
      params: { id: subject.id },
      body: { body: NOTE_TEXT },
      token: world.owner.token
    });
    expect(
      (
        await call(anonymizeLead, {
          method: "POST",
          path: `${BASE}/leads/${subject.id}/anonymize`,
          params: { id: subject.id },
          token: world.eraser.token
        })
      ).status
    ).toBe(200);

    const res = await exportLead(world.exporter.token, subject.id);
    const data = res.body.data!;

    expect(res.status).toBe(200);
    expect(data.lead.displayName).toBeNull();
    expect(data.lead.anonymizedAt).not.toBeNull();
    expect(data.contactPoints.every((p: any) => p.masked === null)).toBe(true);
    expect(data.notes.liveCount).toBe(0);
    expect(data.notes.erasedCount).toBe(1);
    expect(JSON.stringify(res.body)).not.toMatch(
      /Erased Subject|erased\.subject|Thirdparty/
    );
  });
});
