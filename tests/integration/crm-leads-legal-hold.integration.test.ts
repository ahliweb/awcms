/**
 * A legal hold wins over the manual erasures of a lead: anonymizing it and
 * erasing one staff note. Through the REAL route handlers against a real
 * PostgreSQL. The retention sweep asks the same question in SQL (`sql/981`): a
 * tenant-wide hold, or a hold on a `crm_leads.*` descriptor.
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
  BASE,
  createCrmFixture,
  restoreCrmEnv,
  useCrmEnv
} from "./crm-leads-fixture";
import { POST as anonymizeLead } from "../../src/pages/api/v1/crm-leads/leads/[id]/anonymize";
import { POST as addNote } from "../../src/pages/api/v1/crm-leads/leads/[id]/notes/index";
import { DELETE as eraseNote } from "../../src/pages/api/v1/crm-leads/leads/[id]/notes/[noteId]";

const fx = createCrmFixture("legal-hold");
const { call, admin } = fx;

let world: Awaited<ReturnType<typeof fx.buildBase>>;

async function leadWithNote(name: string) {
  const lead = await fx.lead(world.owner.token, world.pipe.a, name, null);
  const added = await call(addNote, {
    method: "POST",
    path: `${BASE}/leads/${lead.id}/notes`,
    params: { id: lead.id },
    token: world.wide.token,
    body: { body: "a staff note" }
  });

  return { id: lead.id, noteId: added.body.data!.noteId as string };
}

const anonymize = (id: string, key: string) =>
  call(anonymizeLead, {
    method: "POST",
    path: `${BASE}/leads/${id}/anonymize`,
    params: { id },
    token: world.wide.token,
    idempotencyKey: key
  });

const erase = (id: string, noteId: string, key: string) =>
  call(eraseNote, {
    method: "DELETE",
    path: `${BASE}/leads/${id}/notes/${noteId}`,
    params: { id, noteId },
    token: world.wide.token,
    idempotencyKey: key
  });

async function state(leadId: string) {
  const rows = (await admin()`
    SELECT l.status, l.display_name, n.body
    FROM awcms_crm_leads l
    JOIN awcms_crm_lead_notes n ON n.lead_id = l.id
    WHERE l.id = ${leadId}
  `) as {
    status: string;
    display_name: string | null;
    body: string | null;
  }[];

  return rows[0]!;
}

const placeHold = (descriptorKey: string | null) => admin()`
  INSERT INTO awcms_data_lifecycle_legal_holds
    (tenant_id, descriptor_key, scope_description, reason, authority_reference, requested_by)
  VALUES (${world.tenantId}, ${descriptorKey}, 'scope', 'reason long enough',
          'ref-1', ${world.owner.tenantUserId})
`;

const releaseHolds = () => admin()`
  UPDATE awcms_data_lifecycle_legal_holds
  SET status = 'released', released_at = now(), released_by = requested_by,
      release_reason = 'done'
  WHERE tenant_id = ${world.tenantId} AND status = 'active'
`;

const suite = integrationEnabled ? describe : describe.skip;

suite("a legal hold wins over a manual lead erasure", () => {
  beforeAll(async () => {
    if (!(await ensureHandlerDatabaseReady())) return;

    useCrmEnv();
    await resetHandlerDatabase();
    world = await fx.buildBase("legal-hold");
  });

  afterAll(async () => {
    restoreCrmEnv();
    await teardownHandlerDatabase();
  });

  for (const [label, descriptorKey] of [
    ["a tenant-wide hold", null],
    ["a hold on the leads", "crm_leads.leads"]
  ] as const) {
    test(`${label} refuses anonymizing and note erasure until released`, async () => {
      if (!world) return;
      const lead = await leadWithNote(`Held ${label}`);
      await placeHold(descriptorKey);

      const anonymized = await anonymize(lead.id, `hold-a-${lead.id}`);
      const erased = await erase(lead.id, lead.noteId, `hold-e-${lead.id}`);

      for (const answer of [anonymized, erased]) {
        expect(answer.status).toBe(409);
        expect(answer.body.error!.code).toBe("LEGAL_HOLD_ACTIVE");
      }
      // A note that does not exist is not reported as held.
      const missing = crypto.randomUUID();
      expect((await erase(lead.id, missing, `hold-m-${lead.id}`)).status).toBe(
        404
      );
      const held = await state(lead.id);
      expect(held.status).toBe("open");
      expect(held.display_name).toBe(`Held ${label}`);
      expect(held.body).toBe("a staff note");
      const audits = (await admin()`
        SELECT action FROM awcms_audit_events
        WHERE tenant_id = ${world.tenantId}
          AND resource_id IN (${lead.id}, ${lead.noteId})
          AND action LIKE '%refused_legal_hold'
        ORDER BY action
      `) as { action: string }[];
      expect(audits.map((entry) => entry.action)).toEqual([
        "crm_leads.lead.anonymize_refused_legal_hold",
        "crm_leads.lead_note.delete_refused_legal_hold"
      ]);

      // A refusal is not stored: the same keys succeed once the hold is gone.
      await releaseHolds();
      expect(
        (await erase(lead.id, lead.noteId, `hold-e-${lead.id}`)).status
      ).toBe(200);
      expect((await anonymize(lead.id, `hold-a-${lead.id}`)).status).toBe(200);
      expect((await state(lead.id)).status).toBe("anonymized");
    });
  }

  test("a hold on another module's records does not stop it", async () => {
    if (!world) return;
    const lead = await leadWithNote("Not held");
    await placeHold("newsletter.subscribers");

    expect((await anonymize(lead.id, `other-${lead.id}`)).status).toBe(200);
    await releaseHolds();
  });
});
