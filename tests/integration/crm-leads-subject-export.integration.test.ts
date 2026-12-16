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
  body: unknown = { reason: REQUEST_REASON },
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
        body: { reason: REQUEST_REASON },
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
        { reason: "short" },
        { reason: REQUEST_REASON, extra: 1 }
      ]) {
        const res = await exportLead(world.exporter.token, lead.full.id, body);

        expect(res.status, JSON.stringify(body)).toBe(400);
      }

      const noKey = await exportLead(
        world.exporter.token,
        lead.full.id,
        { reason: REQUEST_REASON },
        null
      );

      expect(noKey.status).toBe(400);
      expect(noKey.body.error?.code).toBe("IDEMPOTENCY_REQUIRED");
      expect(
        (await exportLead(world.exporter.token, "not-a-uuid")).status
      ).toBe(400);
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
        withheldCount: 4,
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
      const first = await exportLead(
        world.eraser.token,
        subject.id,
        { reason: REQUEST_REASON },
        key
      );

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
        { reason: REQUEST_REASON },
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
        { reason: REQUEST_REASON },
        key
      );
      const otherReason = await exportLead(
        world.exporter.token,
        lead.full.id,
        { reason: "A different, equally long reason" },
        key
      );
      const otherLead = await exportLead(
        world.exporter.token,
        lead.survivor.id,
        { reason: REQUEST_REASON },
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
