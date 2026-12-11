/**
 * Staff notes on a lead (Issue #1677), through the REAL route handlers and the
 * real detail loader against a real PostgreSQL, with real logins.
 *
 * The owner's decision (6 December 2026): free text is allowed with a bounded
 * length; it is erased when the lead is anonymised; its retention is the lead's;
 * and it NEVER appears in an event, an audit row or a log. So this file proves:
 *
 *   * the write and erase cycle (a note is listed, erased, no longer listed, and
 *     the row is a tombstone without text);
 *   * the text is in ONE response (the notes list) and nowhere else: not the
 *     lead, not the write answers, not the audit rows, the stored idempotent
 *     replays or the outbox;
 *   * anonymising the lead erases every note's text in the same transaction;
 *   * the bounds (length, NUL, per-lead cap) and the refusals (lead not open,
 *     tenant switch off, permission, validation);
 *   * business scope: a caller confined to another scope gets the uniform
 *     `404`, also on a replayed `Idempotency-Key`, and the detail screen's
 *     loader offers the notes only to a viewer who may see them.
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
import { loadAdminScreen } from "../../src/lib/auth/admin-screen";
import { hashSessionToken } from "../../src/lib/auth/session-token";
import type { SsrContext } from "../../src/lib/auth/ssr-session";
import {
  loadLeadDetail,
  type CrmLeadsCan,
  type CrmLeadsScreenContext
} from "../../src/modules/crm-leads/application/screen-loaders";
import {
  CRM_LEADS_GUARDS,
  MAX_LIVE_NOTES_PER_LEAD
} from "../../src/modules/crm-leads/domain/crm-leads-constants";
import { PATCH as patchSettings } from "../../src/pages/api/v1/crm-leads/settings";
import { POST as anonymizeLead } from "../../src/pages/api/v1/crm-leads/leads/[id]/anonymize";
import { GET as getLead } from "../../src/pages/api/v1/crm-leads/leads/[id]/index";
import { POST as moveLead } from "../../src/pages/api/v1/crm-leads/leads/[id]/move";
import {
  GET as listNotes,
  POST as addNote
} from "../../src/pages/api/v1/crm-leads/leads/[id]/notes/index";
import { DELETE as eraseNote } from "../../src/pages/api/v1/crm-leads/leads/[id]/notes/[noteId]";

const fx = createCrmFixture("notes-1677");
const { call, shape, admin } = fx;
const MARKER = "zq-note-marker-7f3a91";

type World = Awaited<ReturnType<typeof fx.buildBase>> & {
  readOnly: Caller;
  notesOnly: Caller;
  writeOnly: Caller;
};

let world: World;

const noteRoute = (token: string, leadId: string) => ({
  path: `${BASE}/leads/${leadId}/notes`,
  params: { id: leadId },
  token
});
const create = (
  token: string,
  leadId: string,
  body: unknown,
  key?: string | null
) =>
  call(addNote, {
    method: "POST",
    ...noteRoute(token, leadId),
    body,
    ...(key !== undefined ? { idempotencyKey: key } : {})
  });
const list = (token: string, leadId: string) =>
  call(listNotes, noteRoute(token, leadId));
const erase = (token: string, leadId: string, noteId: string, key?: string) =>
  call(eraseNote, {
    method: "DELETE",
    path: `${BASE}/leads/${leadId}/notes/${noteId}`,
    params: { id: leadId, noteId },
    token,
    ...(key ? { idempotencyKey: key } : {})
  });
const newLead = (name: string, pipeline = world.pipe.a) =>
  fx.lead(world.owner.token, pipeline, name, null);
const noteRows = (leadId: string) =>
  admin()`
    SELECT id, body, erased_at, erased_by, erase_reason, created_by
    FROM awcms_crm_lead_notes WHERE lead_id = ${leadId}
    ORDER BY created_at, id
  ` as Promise<
    {
      id: string;
      body: string | null;
      erased_at: Date | null;
      erased_by: string | null;
      erase_reason: string | null;
      created_by: string | null;
    }[]
  >;

const suite = integrationEnabled ? describe : describe.skip;
let handlerReady = false;

suite("crm_leads staff notes (Issue #1677)", () => {
  beforeAll(async () => {
    handlerReady = await ensureHandlerDatabaseReady();

    if (!handlerReady) return;

    useCrmEnv();
    await resetHandlerDatabase();

    const base = await fx.buildBase("notes-1677");

    world = {
      ...base,
      readOnly: await base.mk("read-only", {
        tenantWideKeys: ["crm_leads.leads.read"]
      }),
      notesOnly: await base.mk("notes-only", {
        tenantWideKeys: ["crm_leads.notes.read"]
      }),
      writeOnly: await base.mk("write-only", {
        tenantWideKeys: ["crm_leads.notes.create"]
      })
    };
  });

  afterAll(async () => {
    restoreCrmEnv();
    await teardownHandlerDatabase();
  });

  describe("the write and erase cycle", () => {
    test("a note is added, listed with its text, erased, and no longer listed; the row stays as a tombstone without text", async () => {
      const lead = await newLead("Cycle");
      const added = await create(world.wide.token, lead.id, {
        body: `  call back on Monday ${MARKER}  `
      });

      expect(added.status).toBe(201);
      // The answer carries ids and the time, never the text.
      expect(Object.keys(added.body.data!).sort()).toEqual([
        "createdAt",
        "leadId",
        "noteId"
      ]);
      expect(JSON.stringify(added.body)).not.toContain(MARKER);

      const listed = await list(world.wide.token, lead.id);

      expect(listed.status).toBe(200);
      expect(listed.body.data!.limit).toBe(MAX_LIVE_NOTES_PER_LEAD);
      expect(listed.body.data!.items).toEqual([
        {
          id: added.body.data!.noteId,
          // Trimmed on the way in.
          body: `call back on Monday ${MARKER}`,
          createdAt: added.body.data!.createdAt,
          createdBy: world.wide.tenantUserId
        }
      ]);

      const erased = await erase(
        world.wide.token,
        lead.id,
        added.body.data!.noteId
      );

      expect(erased.status).toBe(200);
      expect(erased.body.data).toEqual({
        leadId: lead.id,
        noteId: added.body.data!.noteId,
        erased: true
      });
      expect((await list(world.wide.token, lead.id)).body.data!.items).toEqual(
        []
      );

      const rows = await noteRows(lead.id);

      expect(rows).toHaveLength(1);
      expect(rows[0]!.body).toBeNull();
      expect(rows[0]!.erase_reason).toBe("deleted");
      expect(rows[0]!.erased_by).toBe(world.wide.tenantUserId);
      expect(rows[0]!.erased_at).not.toBeNull();
      expect(rows[0]!.created_by).toBe(world.wide.tenantUserId);
    });

    test("newest first", async () => {
      const lead = await newLead("Order");
      const first = await create(world.wide.token, lead.id, { body: "first" });
      const second = await create(world.wide.token, lead.id, {
        body: "second"
      });
      const items = (await list(world.wide.token, lead.id)).body.data!.items;

      expect(items.map((item: any) => item.id)).toEqual([
        second.body.data!.noteId,
        first.body.data!.noteId
      ]);
    });

    test("erasing twice, or a note of another lead, or an unknown note, is one 404 Note", async () => {
      const lead = await newLead("Twice");
      const other = await newLead("Other");
      const note = await create(world.wide.token, lead.id, { body: "x" });
      const id = note.body.data!.noteId;

      expect((await erase(world.wide.token, lead.id, id)).status).toBe(200);

      const again = await erase(world.wide.token, lead.id, id);
      const foreign = await erase(world.wide.token, other.id, id);
      const unknown = await erase(
        world.wide.token,
        lead.id,
        crypto.randomUUID()
      );

      for (const res of [again, foreign, unknown]) {
        expect(res.status).toBe(404);
        expect(res.body.error?.message).toBe("Note not found.");
      }
    });

    test("a replay of the same Idempotency-Key answers the stored result and writes one note", async () => {
      const lead = await newLead("Replay");
      const key = `note-replay-${crypto.randomUUID()}`;
      const first = await create(
        world.wide.token,
        lead.id,
        { body: "once" },
        key
      );
      const again = await create(
        world.wide.token,
        lead.id,
        { body: "once" },
        key
      );
      const clash = await create(
        world.wide.token,
        lead.id,
        { body: "twice" },
        key
      );

      expect(first.status).toBe(201);
      expect(again.status).toBe(201);
      expect(again.body.data).toEqual(first.body.data);
      expect(clash.status).toBe(409);
      expect(clash.body.error?.code).toBe("IDEMPOTENCY_CONFLICT");
      expect(await noteRows(lead.id)).toHaveLength(1);
    });
  });

  describe("the text is in one response and nowhere else", () => {
    test("not in the lead, the write answers, the audit rows, the stored replays or the outbox", async () => {
      const lead = await newLead("Secret holder");
      const secret = `${MARKER}-never-elsewhere`;
      const added = await create(world.wide.token, lead.id, { body: secret });

      expect(added.status).toBe(201);

      const detail = await call(getLead, {
        path: `${BASE}/leads/${lead.id}`,
        params: { id: lead.id },
        token: world.wide.token
      });

      expect(detail.status).toBe(200);
      expect(JSON.stringify(detail.body)).not.toContain(secret);
      expect(JSON.stringify(added.body)).not.toContain(secret);

      await erase(world.wide.token, lead.id, added.body.data!.noteId);

      expect(await persistedText()).not.toContain(secret);
      // The audit rows exist (and carry ids only).
      const audit = (await admin()`
        SELECT action, severity, attributes::text AS attributes
        FROM awcms_audit_events
        WHERE action LIKE 'crm_leads.lead_note.%' AND resource_id = ${added.body.data!.noteId}
        ORDER BY action
      `) as { action: string; severity: string; attributes: string }[];

      expect(audit.map((row) => [row.action, row.severity])).toEqual([
        ["crm_leads.lead_note.create", "info"],
        ["crm_leads.lead_note.delete", "warning"]
      ]);
      expect(JSON.parse(audit[0]!.attributes)).toEqual({ leadId: lead.id });
    });
  });

  describe("anonymising the lead erases the text", () => {
    test("every note's text goes in the same transaction; a note staff already erased keeps its own reason", async () => {
      const lead = await newLead("To be erased");
      const secret = `${MARKER}-anonymise`;
      const kept = await create(world.wide.token, lead.id, { body: secret });
      const second = await create(world.wide.token, lead.id, {
        body: `${secret}-2`
      });
      const staffErased = await create(world.wide.token, lead.id, {
        body: `${secret}-3`
      });

      await erase(world.wide.token, lead.id, staffErased.body.data!.noteId);

      const res = await call(anonymizeLead, {
        method: "POST",
        path: `${BASE}/leads/${lead.id}/anonymize`,
        params: { id: lead.id },
        token: world.wide.token
      });

      expect(res.status).toBe(200);
      expect(res.body.data!.erasedNotes).toBe(2);
      expect((await list(world.wide.token, lead.id)).body.data!.items).toEqual(
        []
      );

      const rows = await noteRows(lead.id);

      expect(rows).toHaveLength(3);
      expect(rows.every((row) => row.body === null)).toBe(true);
      expect(
        Object.fromEntries(rows.map((row) => [row.id, row.erase_reason]))
      ).toEqual({
        [kept.body.data!.noteId]: "lead_anonymized",
        [second.body.data!.noteId]: "lead_anonymized",
        [staffErased.body.data!.noteId]: "deleted"
      });

      // The text is nowhere in the table either (not merely hidden by the list).
      const dump = (await admin()`
        SELECT to_jsonb(t)::text AS row FROM awcms_crm_lead_notes t
        WHERE lead_id = ${lead.id}
      `) as { row: string }[];

      expect(dump.map((row) => row.row).join("\n")).not.toContain(MARKER);
      expect(await persistedText()).not.toContain(MARKER);

      // An anonymised lead takes no new note.
      const refused = await create(world.wide.token, lead.id, { body: "late" });

      expect(refused.status).toBe(409);
      expect(refused.body.error?.code).toBe("LEAD_NOT_OPEN");
    });
  });

  describe("bounds and refusals", () => {
    test("1 to 2000 characters, trimmed, no NUL, no unknown field, and the error never echoes the text", async () => {
      const lead = await newLead("Bounds");
      const bad: unknown[] = [
        {},
        { body: "" },
        { body: "   " },
        { body: 7 },
        { body: "x".repeat(2001) },
        { body: "nul\u0000inside" },
        { body: "ok", extra: true },
        "just a string"
      ];

      for (const body of bad) {
        const res = await create(world.wide.token, lead.id, body);

        expect(res.status, JSON.stringify(body).slice(0, 40)).toBe(400);
        expect(JSON.stringify(res.body)).not.toContain("inside");
      }

      const exact = await create(world.wide.token, lead.id, {
        body: "y".repeat(2000)
      });

      expect(exact.status).toBe(201);
      expect(
        (await create(world.wide.token, lead.id, { body: "ok" }, null)).status
      ).toBe(400);
    });

    test("a lead holds at most MAX_LIVE_NOTES_PER_LEAD live notes; erasing one makes room", async () => {
      const lead = await newLead("Cap");

      await admin()`
        INSERT INTO awcms_crm_lead_notes (tenant_id, lead_id, body, created_by)
        SELECT ${world.tenantId}, ${lead.id}, 'n' || g, ${world.wide.tenantUserId}
        FROM generate_series(1, ${MAX_LIVE_NOTES_PER_LEAD}) AS g
      `;

      const full = await create(world.wide.token, lead.id, {
        body: "one too many"
      });

      expect(full.status).toBe(409);
      expect(full.body.error?.code).toBe("LEAD_NOTES_LIMIT_REACHED");

      const items = (await list(world.wide.token, lead.id)).body.data!.items;

      expect(items).toHaveLength(MAX_LIVE_NOTES_PER_LEAD);
      expect((await erase(world.wide.token, lead.id, items[0].id)).status).toBe(
        200
      );
      expect(
        (await create(world.wide.token, lead.id, { body: "now it fits" }))
          .status
      ).toBe(201);
    });

    test("a lead that is not open takes no note (merged, soft-deleted); an unknown lead is a 404", async () => {
      const lead = await newLead("Deleted lead");

      // The deferred consistency guard runs under RLS (sql/721): set the tenant.
      await admin().begin(async (tx) => {
        await tx`SELECT set_config('app.current_tenant_id', ${world.tenantId}, true)`;
        await tx`UPDATE awcms_crm_leads SET deleted_at = now() WHERE id = ${lead.id}`;
      });

      const refused = await create(world.wide.token, lead.id, { body: "x" });

      expect(refused.status).toBe(409);
      expect(refused.body.error?.code).toBe("LEAD_NOT_OPEN");
      expect(
        (await create(world.wide.token, crypto.randomUUID(), { body: "x" }))
          .status
      ).toBe(404);
    });

    test("the tenant switch off refuses a write, not a read", async () => {
      const lead = await newLead("Switch");
      const note = await create(world.wide.token, lead.id, { body: "before" });
      const off = await call(patchSettings, {
        method: "PATCH",
        path: `${BASE}/settings`,
        body: { enabled: false },
        token: world.owner.token
      });

      expect(off.status).toBe(200);

      try {
        const refused = await create(world.wide.token, lead.id, { body: "x" });
        const refusedErase = await erase(
          world.wide.token,
          lead.id,
          note.body.data!.noteId
        );

        expect(refused.status).toBe(409);
        expect(refused.body.error?.code).toBe("CRM_LEADS_TENANT_DISABLED");
        expect(refusedErase.status).toBe(409);
        expect((await list(world.wide.token, lead.id)).status).toBe(200);
      } finally {
        await call(patchSettings, {
          method: "PATCH",
          path: `${BASE}/settings`,
          body: { enabled: true },
          token: world.owner.token
        });
      }
    });

    test("each of the three permissions is its own: read does not write, write does not read", async () => {
      const lead = await newLead("Permissions");
      const note = await create(world.wide.token, lead.id, { body: "p" });

      // Reads the lead, holds no notes key: nothing.
      expect((await list(world.readOnly.token, lead.id)).status).toBe(403);
      expect(
        (await create(world.readOnly.token, lead.id, { body: "x" })).status
      ).toBe(403);
      expect(
        (await erase(world.readOnly.token, lead.id, note.body.data!.noteId))
          .status
      ).toBe(403);
      // Notes.read lists but does not add or erase.
      expect((await list(world.notesOnly.token, lead.id)).status).toBe(200);
      expect(
        (await create(world.notesOnly.token, lead.id, { body: "x" })).status
      ).toBe(403);
      expect(
        (await erase(world.notesOnly.token, lead.id, note.body.data!.noteId))
          .status
      ).toBe(403);
      // Notes.create adds but does not read or erase.
      expect(
        (await create(world.writeOnly.token, lead.id, { body: "w" })).status
      ).toBe(201);
      expect((await list(world.writeOnly.token, lead.id)).status).toBe(403);
      expect(
        (await erase(world.writeOnly.token, lead.id, note.body.data!.noteId))
          .status
      ).toBe(403);
    });
  });

  describe("business scope (ADR-0181)", () => {
    test("a caller confined to another scope, or to nothing of this lead, gets the 404 of a lead that does not exist, on every notes route", async () => {
      const inA = await newLead("In A", world.pipe.a);
      const inWide = await newLead("In wide", world.pipe.wide);
      const note = await create(world.wide.token, inA.id, { body: MARKER });
      const unknown = crypto.randomUUID();
      const routes = [
        (token: string, id: string) => list(token, id),
        (token: string, id: string) => create(token, id, { body: "x" }),
        (token: string, id: string) => erase(token, id, note.body.data!.noteId)
      ];

      for (const [index, run] of routes.entries()) {
        const missing = shape(await run(world.confB.token, unknown));
        const other = shape(await run(world.confB.token, inA.id));
        const wide = shape(await run(world.confB.token, inWide.id));

        expect(other.status, `route ${index}`).toBe(404);
        expect(other, `route ${index}`).toEqual(missing);
        expect(wide, `route ${index}`).toEqual(missing);
      }

      // Nothing was written or erased by the refused calls.
      expect((await noteRows(inA.id)).map((row) => row.body)).toEqual([MARKER]);
      // The covered caller is served.
      expect((await list(world.confA.token, inA.id)).status).toBe(200);
      expect(
        (await create(world.confA.token, inA.id, { body: "mine" })).status
      ).toBe(201);
    });

    test("a replayed Idempotency-Key answers the 404, not the stored success, once the scope is gone", async () => {
      const lead = await newLead("Replay scope", world.pipe.a);
      const person = await world.mk("replay-conf", {
        tenantWideKeys: ALL_PERMISSIONS,
        assignments: [{ officeId: world.office.a }]
      });
      const key = `scope-replay-${crypto.randomUUID()}`;
      const first = await create(person.token, lead.id, { body: "mine" }, key);

      expect(first.status).toBe(201);

      // Their assignment ends: they are confined, and now to nothing that covers A.
      await admin()`
        UPDATE awcms_business_scope_assignments
        SET scope_id = ${world.office.b}
        WHERE tenant_id = ${world.tenantId} AND tenant_user_id = ${person.tenantUserId}
      `;

      const replay = await create(person.token, lead.id, { body: "mine" }, key);
      const missing = await create(
        person.token,
        crypto.randomUUID(),
        { body: "mine" },
        key
      );

      expect(replay.status).toBe(404);
      expect(shape(replay)).toEqual(shape(missing));
    });

    test("a replayed DELETE of a note answers the 404, not the stored success, once the scope is gone (audit L1)", async () => {
      const lead = await newLead("Replay erase", world.pipe.a);
      const person = await world.mk("replay-erase", {
        tenantWideKeys: ALL_PERMISSIONS,
        assignments: [{ officeId: world.office.a }]
      });
      const note = await create(person.token, lead.id, { body: "to erase" });
      const noteId = note.body.data!.noteId as string;
      const key = `scope-erase-${crypto.randomUUID()}`;
      const first = await erase(person.token, lead.id, noteId, key);

      expect(first.status).toBe(200);
      expect(first.body.data).toEqual({
        leadId: lead.id,
        noteId,
        erased: true
      });

      // Their assignment moves to another office: they are confined away from A.
      await admin()`
        UPDATE awcms_business_scope_assignments
        SET scope_id = ${world.office.b}
        WHERE tenant_id = ${world.tenantId} AND tenant_user_id = ${person.tenantUserId}
      `;

      const replay = await erase(person.token, lead.id, noteId, key);
      const missing = await erase(
        person.token,
        crypto.randomUUID(),
        crypto.randomUUID(),
        key
      );

      expect(replay.status).toBe(404);
      expect(shape(replay)).toEqual(shape(missing));
      expect(JSON.stringify(replay.body)).not.toContain(noteId);
    });

    /** Runs the detail loader the way the page does: the real `loadAdminScreen`, the viewer's own session. */
    async function detailAs(caller: Caller, leadId: string) {
      const tokenHash = hashSessionToken(caller.token);
      const guards = {
        read: CRM_LEADS_GUARDS.readNotes,
        create: CRM_LEADS_GUARDS.createNotes,
        delete: CRM_LEADS_GUARDS.deleteNotes
      };
      const outcome = await loadAdminScreen({
        ssr: { tenantId: world.tenantId, tokenHash } as unknown as SsrContext,
        sql: getHandlerDatabaseClient(),
        workClass: "interactive",
        authorize: CRM_LEADS_GUARDS.readLeads,
        load: ({ tx, auth, can }) =>
          loadLeadDetail({
            context: {
              tx,
              tenantId: world.tenantId,
              me: auth.context.tenantUserId,
              tokenHash,
              auth,
              now: new Date(),
              request: new Request("http://localhost/screen"),
              clientAddress: undefined
            } as CrmLeadsScreenContext,
            leadId,
            moveGuard: CRM_LEADS_GUARDS.moveLeads,
            assignGuard: CRM_LEADS_GUARDS.assignLeads,
            noteGuards: guards,
            can: can as CrmLeadsCan
          }),
        onError: (error) => {
          throw error;
        }
      });

      expect(outcome.state).toBe("allowed");

      return (outcome as { data: any }).data;
    }

    test("the detail screen hands over the notes only to a viewer who holds notes.read AND the lead's scope", async () => {
      const lead = await newLead("Screen", world.pipe.a);

      await create(world.wide.token, lead.id, { body: MARKER });

      const asWide = await detailAs(world.wide, lead.id);
      const asConf = await detailAs(world.confA, lead.id);
      const noKey = await detailAs(world.readOnly, lead.id);
      const otherScope = await detailAs(world.confB, lead.id);

      expect(asWide.notes.map((n: any) => n.body)).toEqual([MARKER]);
      expect(asWide.canAddNote).toBe(true);
      expect(asWide.canDeleteNote).toBe(true);
      expect(asConf.notes.map((n: any) => n.body)).toEqual([MARKER]);
      // Reads the lead but holds no notes key: no text, no affordance.
      expect(noKey.notes).toBeNull();
      expect(noKey.canAddNote).toBe(false);
      expect(noKey.canDeleteNote).toBe(false);
      // Another scope: the lead is not found at all, so there is no notes list.
      expect(otherScope).toEqual({ enabled: true, found: false });
    });
  });

  describe("moving a lead does not touch its notes", () => {
    test("a stage change leaves the notes and the lead's version alone", async () => {
      const lead = await newLead("Moves");
      const note = await create(world.wide.token, lead.id, { body: "stay" });
      const moved = await call(moveLead, {
        method: "POST",
        path: `${BASE}/leads/${lead.id}/move`,
        params: { id: lead.id },
        body: { expectedVersion: lead.version, toStageKey: "contacted" },
        token: world.wide.token
      });

      expect(moved.status).toBe(200);
      expect(
        (await list(world.wide.token, lead.id)).body.data!.items.map(
          (n: any) => n.id
        )
      ).toEqual([note.body.data!.noteId]);
    });
  });
});
