/**
 * Typed lead extensions, NON-PII only (Issue #1679, ADR-0153 O9), through the
 * REAL route handlers against a real PostgreSQL, with real logins.
 *
 * What this proves:
 *
 *   * a `pii` declaration is refused (declared, or by a key that names personal
 *     data): `422 PII_EXTENSION_NOT_ALLOWED`, nothing stored, and the database
 *     refuses it too when the route is bypassed;
 *   * the declaration cycle (declare, relabel, archive) under
 *     `extensions.configure`, audited; the type, key, cap and enum values are
 *     fixed; a request that changes nothing leaves no audit row; bounded at 50;
 *   * values: each type is validated against its declaration, all or nothing, a
 *     refusal names the key and a closed reason and never the value; `null`
 *     clears; an archived field keeps its old value and takes no new one;
 *   * the value is in ONE response (the lead's extension list) and nowhere else
 *     (not the write answer, the audit rows, the stored replays or the outbox);
 *   * anonymising the lead clears every value, in the same transaction;
 *   * business scope (ADR-0181): the uniform `404` on both lead routes, also on
 *     a replayed `Idempotency-Key`.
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
import {
  GET as listValues,
  PUT as setValues
} from "../../src/pages/api/v1/crm-leads/leads/[id]/extensions";
import {
  GET as listFields,
  POST as createField
} from "../../src/pages/api/v1/crm-leads/extension-fields/index";
import { PATCH as patchField } from "../../src/pages/api/v1/crm-leads/extension-fields/[id]";

const fx = createCrmFixture("extensions-1679");
const { call, shape, admin } = fx;
const MARKER = "zq-ext-marker-5c2e18";

type World = Awaited<ReturnType<typeof fx.buildBase>> & {
  leadsOnly: Caller;
  updaterOnly: Caller;
  configurer: Caller;
};

let world: World;
let keyCounter = 0;
const nextKey = (stem = "fld") => `${stem}_${(keyCounter += 1)}`;

const declare = (token: string, body: Record<string, unknown>, key?: string) =>
  call(createField, {
    method: "POST",
    path: `${BASE}/extension-fields`,
    body,
    token,
    ...(key ? { idempotencyKey: key } : {})
  });
const makeField = async (
  extra: Record<string, unknown> = {},
  token = world.owner.token
) => {
  const res = await declare(token, {
    key: nextKey(),
    label: "A field",
    type: "number",
    pii: false,
    ...extra
  });

  expect(res.status, JSON.stringify(res.body)).toBe(201);

  return res.body.data;
};
const patch = (
  token: string,
  id: string,
  body: Record<string, unknown>,
  key?: string
) =>
  call(patchField, {
    method: "PATCH",
    path: `${BASE}/extension-fields/${id}`,
    params: { id },
    body,
    token,
    ...(key ? { idempotencyKey: key } : {})
  });
const put = (
  token: string,
  leadId: string,
  values: Record<string, unknown>,
  key?: string
) =>
  call(setValues, {
    method: "PUT",
    path: `${BASE}/leads/${leadId}/extensions`,
    params: { id: leadId },
    body: { values },
    token,
    ...(key ? { idempotencyKey: key } : {})
  });
const get = (token: string, leadId: string) =>
  call(listValues, {
    path: `${BASE}/leads/${leadId}/extensions`,
    params: { id: leadId },
    token
  });
const newLead = (name: string, pipeline = world.pipe.a) =>
  fx.lead(world.owner.token, pipeline, name, null);
const valuesByKey = async (token: string, leadId: string) =>
  Object.fromEntries(
    ((await get(token, leadId)).body.data!.items as any[]).map((item) => [
      item.key,
      item.value
    ])
  );

const suite = integrationEnabled ? describe : describe.skip;
let handlerReady = false;

suite("crm_leads typed extensions (Issue #1679, O9)", () => {
  beforeAll(async () => {
    handlerReady = await ensureHandlerDatabaseReady();

    if (!handlerReady) return;

    useCrmEnv();
    await resetHandlerDatabase();

    const base = await fx.buildBase("extensions-1679");

    world = {
      ...base,
      leadsOnly: await base.mk("leads-only", {
        tenantWideKeys: ["crm_leads.leads.read"]
      }),
      updaterOnly: await base.mk("updater-only", {
        tenantWideKeys: ["crm_leads.leads.read", "crm_leads.leads.update"]
      }),
      configurer: await base.mk("configurer", {
        tenantWideKeys: ["crm_leads.extensions.configure"]
      })
    };
  });

  afterAll(async () => {
    restoreCrmEnv();
    await teardownHandlerDatabase();
  });

  describe("O9: no PII extension", () => {
    test("a declaration that says it holds personal data is refused, and nothing is stored", async () => {
      const key = nextKey("declared");
      const res = await declare(world.owner.token, {
        key,
        label: "Whatever",
        type: "number",
        pii: true
      });

      expect(res.status).toBe(422);
      expect(res.body.error?.code).toBe("PII_EXTENSION_NOT_ALLOWED");
      expect(res.body.error?.details).toEqual({ reason: "declared_pii" });

      const stored = (await admin()`
        SELECT count(*)::int AS n FROM awcms_crm_extension_fields WHERE key = ${key}
      `) as { n: number }[];

      expect(stored[0]!.n).toBe(0);
    });

    test("a key that names personal data is refused even when it says pii: false", async () => {
      for (const key of [
        "customer_nik",
        "date_of_birth",
        "contact_email",
        "home_address"
      ]) {
        const res = await declare(world.owner.token, {
          key,
          label: "Looks careless",
          type: "number",
          pii: false
        });

        expect(res.status, key).toBe(422);
        expect(res.body.error?.code).toBe("PII_EXTENSION_NOT_ALLOWED");
        expect(res.body.error?.details).toEqual({ reason: "likely_pii_key" });
      }
    });

    test("a refusal is never stored for replay: the same Idempotency-Key with a corrected body works", async () => {
      const key = `ext-corrected-${crypto.randomUUID()}`;
      const fieldKey = nextKey("corrected");
      const refused = await declare(
        world.owner.token,
        { key: fieldKey, label: "x", type: "number", pii: true },
        key
      );
      const corrected = await declare(
        world.owner.token,
        { key: fieldKey, label: "x", type: "number", pii: false },
        key
      );

      expect(refused.status).toBe(422);
      expect(corrected.status).toBe(201);
    });

    test("the database refuses it as well, for the owner of the table (the route bypassed)", async () => {
      let failure: unknown;

      try {
        await admin()`
          INSERT INTO awcms_crm_extension_fields (tenant_id, key, label, field_type, pii)
          VALUES (${world.tenantId}, 'bypass_attempt', 'x', 'boolean', true)
        `;
      } catch (error) {
        failure = error;
      }

      expect((failure as { errno?: string } | undefined)?.errno).toBe("23514");
    });
  });

  describe("no free-text extension (owner decision 2026-12-07, M2)", () => {
    test("a `text` declaration, with or without a cap, is 400 and nothing is stored: free text stays in the notes", async () => {
      for (const body of [
        { type: "text", maxLength: 50 },
        { type: "text" },
        { type: "number", maxLength: 50 },
        { type: "enum", enumValues: ["a"], maxLength: 50 }
      ]) {
        const key = nextKey("freetext");
        const res = await declare(world.owner.token, {
          key,
          label: "Free text",
          pii: false,
          ...body
        });

        expect(res.status, JSON.stringify(body)).toBe(400);
        expect(res.body.error?.code).toBe("VALIDATION_ERROR");

        const stored = (await admin()`
          SELECT count(*)::int AS n FROM awcms_crm_extension_fields WHERE key = ${key}
        `) as { n: number }[];

        expect(stored[0]!.n).toBe(0);
      }
    });
  });

  describe("the declarations", () => {
    test("extensions.configure declares, relabels and archives; the type, key and values are fixed", async () => {
      const field = await makeField(
        { type: "enum", enumValues: ["a", "b"], label: "Note" },
        world.configurer.token
      );

      expect(field).toMatchObject({
        type: "enum",
        enumValues: ["a", "b"],
        pii: false,
        status: "active",
        version: 1
      });

      const relabelled = await patch(world.configurer.token, field.id, {
        expectedVersion: 1,
        label: "Renamed"
      });

      expect(relabelled.body.data).toMatchObject({
        label: "Renamed",
        version: 2
      });

      const archived = await patch(world.configurer.token, field.id, {
        expectedVersion: 2,
        status: "archived"
      });

      expect(archived.body.data).toMatchObject({
        status: "archived",
        version: 3
      });

      for (const body of [
        { expectedVersion: 3, type: "number" },
        { expectedVersion: 3, key: "other" },
        { expectedVersion: 3, maxLength: 5 },
        { expectedVersion: 3, pii: true }
      ]) {
        expect(
          (await patch(world.configurer.token, field.id, body)).status,
          JSON.stringify(body)
        ).toBe(400);
      }

      const listed = await call(listFields, {
        path: `${BASE}/extension-fields`,
        token: world.leadsOnly.token
      });

      expect(field.maxLength).toBeUndefined();
      expect(listed.status).toBe(200);
      expect(listed.body.data!.limit).toBe(50);
      expect(
        listed.body.data!.items.find((f: any) => f.id === field.id)
      ).toMatchObject({
        status: "archived",
        label: "Renamed"
      });
    });

    test("the declarations are TENANT-WIDE configuration: a caller confined by business scope cannot declare or change a field, with one answer whatever the id (audit M3)", async () => {
      const field = await makeField();
      const before = (await admin()`
        SELECT count(*)::int AS n FROM awcms_crm_extension_fields WHERE tenant_id = ${world.tenantId}
      `) as { n: number }[];

      for (const person of [world.confA, world.confB]) {
        const create = await declare(person.token, {
          key: nextKey("confined"),
          label: "Confined",
          type: "number",
          pii: false
        });
        const known = await patch(person.token, field.id, {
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
        expect(shape(known)).toEqual(shape(create));
        expect(shape(unknown)).toEqual(shape(create));
      }

      const after = (await admin()`
        SELECT count(*)::int AS n, bool_or(label = 'Hijacked') AS hijacked
        FROM awcms_crm_extension_fields WHERE tenant_id = ${world.tenantId}
      `) as { n: number; hijacked: boolean | null }[];

      expect(after[0]!.n).toBe(before[0]!.n);
      expect(after[0]!.hijacked).toBeFalsy();
      expect(
        (
          await patch(world.owner.token, field.id, {
            expectedVersion: 1,
            label: "Owner relabel"
          })
        ).status
      ).toBe(200);
    });

    test("a replayed Idempotency-Key answers the refusal, not the stored success, once the caller is confined (audit M3)", async () => {
      const person = await world.mk("ext-cat-replay", {
        tenantWideKeys: ALL_PERMISSIONS
      });
      const key = `ext-cat-${crypto.randomUUID()}`;
      const body = {
        key: nextKey("replayed"),
        label: "Replayed",
        type: "number",
        pii: false
      };
      const first = await declare(person.token, body, key);

      expect(first.status).toBe(201);

      await admin()`
        INSERT INTO awcms_business_scope_assignments
          (tenant_id, tenant_user_id, scope_type, scope_id,
           granted_by_tenant_user_id, effective_from)
        VALUES (${world.tenantId}, ${person.tenantUserId}, 'office', ${world.office.a},
                ${world.owner.tenantUserId}, now() - interval '1 minute')
      `;

      const replay = await declare(person.token, body, key);

      expect(replay.status).toBe(403);
      expect(replay.body.error?.code).toBe("ACCESS_DENIED");
    });

    test("the permission is its own: leads.update does not declare, extensions.configure does not set a value", async () => {
      const body = { key: nextKey(), label: "x", type: "number", pii: false };

      expect((await declare(world.updaterOnly.token, body)).status).toBe(403);

      const field = await makeField();
      const lead = await newLead("Permissions");

      expect(
        (
          await patch(world.updaterOnly.token, field.id, {
            expectedVersion: 1,
            label: "y"
          })
        ).status
      ).toBe(403);
      expect(
        (await put(world.configurer.token, lead.id, { [field.key]: 1 })).status
      ).toBe(403);
    });

    test("a taken key is 409, a stale version is 409, an unknown id is 404, a replay answers the stored result", async () => {
      const field = await makeField();
      const taken = await declare(world.owner.token, {
        key: field.key,
        label: "again",
        type: "number",
        pii: false
      });

      expect(taken.status).toBe(409);
      expect(taken.body.error?.code).toBe("EXTENSION_FIELD_KEY_TAKEN");
      expect(
        (
          await patch(world.owner.token, field.id, {
            expectedVersion: 9,
            label: "x"
          })
        ).body.error?.code
      ).toBe("VERSION_CONFLICT");
      expect(
        (
          await patch(world.owner.token, crypto.randomUUID(), {
            expectedVersion: 1,
            label: "x"
          })
        ).status
      ).toBe(404);

      const key = `ext-replay-${crypto.randomUUID()}`;
      const first = await patch(
        world.owner.token,
        field.id,
        { expectedVersion: 1, label: "Once" },
        key
      );
      const again = await patch(
        world.owner.token,
        field.id,
        { expectedVersion: 1, label: "Once" },
        key
      );

      expect(first.status).toBe(200);
      expect(again.body.data).toEqual(first.body.data);
    });

    test("changes are audited at warning with field names; a request that changes nothing is not", async () => {
      const field = await makeField();

      await patch(world.owner.token, field.id, {
        expectedVersion: 1,
        label: "Renamed"
      });

      const same = await patch(world.owner.token, field.id, {
        expectedVersion: 2,
        label: "Renamed"
      });

      expect(same.body.data.version).toBe(2);

      const audit = (await admin()`
        SELECT action, severity, attributes::text AS attributes
        FROM awcms_audit_events
        WHERE resource_type = 'crm_leads_extension_field' AND resource_id = ${field.id}
        ORDER BY created_at, action
      `) as { action: string; severity: string; attributes: string }[];

      expect(audit.map((row) => [row.action, row.severity])).toEqual([
        ["crm_leads.extension_field.create", "warning"],
        ["crm_leads.extension_field.update", "warning"]
      ]);
      expect(JSON.parse(audit[1]!.attributes)).toMatchObject({
        key: field.key,
        fields: ["label"]
      });
    });
  });

  describe("values", () => {
    test("each type is set, listed with its field, and cleared with null", async () => {
      const lead = await newLead("Values");
      const num = await makeField({ type: "number" });
      const date = await makeField({ type: "date" });
      const bool = await makeField({ type: "boolean" });
      const en = await makeField({
        type: "enum",
        enumValues: ["gold", "silver"]
      });
      const res = await put(world.wide.token, lead.id, {
        [num.key]: 12.5,
        [date.key]: "2026-12-01",
        [bool.key]: false,
        [en.key]: "gold"
      });

      expect(res.status).toBe(200);
      expect(res.body.data!.cleared).toBe(0);
      expect(await valuesByKey(world.wide.token, lead.id)).toEqual({
        [num.key]: 12.5,
        [date.key]: "2026-12-01",
        [bool.key]: false,
        [en.key]: "gold"
      });

      // Overwrite one, clear two.
      await put(world.wide.token, lead.id, {
        [num.key]: 0,
        [en.key]: null,
        [bool.key]: null
      });

      expect(await valuesByKey(world.wide.token, lead.id)).toEqual({
        [num.key]: 0,
        [date.key]: "2026-12-01"
      });
    });

    test("a value that does not fit is 422 naming the key and a closed reason, all or nothing, and never echoing the value", async () => {
      const lead = await newLead("Invalid");
      const good = await makeField({ type: "number" });
      const en = await makeField({ type: "enum", enumValues: ["a", "b"] });
      const date = await makeField({ type: "date" });
      const cases: [string, unknown, string][] = [
        [en.key, `${MARKER}-not-a-member`, "not_in_enum"],
        [en.key, 12, "wrong_type"],
        [en.key, "c", "not_in_enum"],
        [good.key, "12", "wrong_type"],
        [good.key, 1e15, "out_of_range"],
        [date.key, "2026-02-30", "invalid_date"],
        // Audit L2: a year PostgreSQL cannot store is a refusal, never a 500.
        [date.key, "0000-01-01", "invalid_date"],
        [date.key, "0001-06-15", "invalid_date"],
        [date.key, "1899-12-31", "invalid_date"]
      ];

      for (const [key, value, reason] of cases) {
        const res = await put(world.wide.token, lead.id, {
          [good.key]: 1,
          [key]: value
        });

        expect(res.status, `${key}:${reason}`).toBe(422);
        expect(res.body.error?.code).toBe("EXTENSION_VALUE_INVALID");
        expect(res.body.error?.details).toEqual({ key, reason });
        expect(JSON.stringify(res.body)).not.toContain(MARKER);
      }

      // All or nothing: the valid `good` value of every refused request was not written.
      expect(await valuesByKey(world.wide.token, lead.id)).toEqual({});
      expect(
        (await put(world.wide.token, lead.id, { no_such_field: 1 })).body.error
          ?.code
      ).toBe("EXTENSION_FIELD_NOT_FOUND");
    });

    test("an archived field keeps its old value and takes no new one; reactivated, it takes one again", async () => {
      const lead = await newLead("Archived");
      const field = await makeField({ type: "number" });

      await put(world.wide.token, lead.id, { [field.key]: 7 });
      await patch(world.owner.token, field.id, {
        expectedVersion: 1,
        status: "archived"
      });

      expect(
        ((await get(world.wide.token, lead.id)).body.data!.items as any[]).map(
          (i) => [i.key, i.value, i.archived]
        )
      ).toEqual([[field.key, 7, true]]);
      expect(
        (await put(world.wide.token, lead.id, { [field.key]: 8 })).body.error
          ?.code
      ).toBe("EXTENSION_FIELD_NOT_FOUND");

      await patch(world.owner.token, field.id, {
        expectedVersion: 2,
        status: "active"
      });
      expect(
        (await put(world.wide.token, lead.id, { [field.key]: 8 })).status
      ).toBe(200);
    });

    test("an archived field's old value can be CLEARED (sql/810 says clearing is always allowed), never set (audit L6)", async () => {
      const lead = await newLead("Clear archived");
      const field = await makeField({ type: "number" });

      await put(world.wide.token, lead.id, { [field.key]: 7 });
      await patch(world.owner.token, field.id, {
        expectedVersion: 1,
        status: "archived"
      });

      expect(
        (await put(world.wide.token, lead.id, { [field.key]: 8 })).body.error
          ?.code
      ).toBe("EXTENSION_FIELD_NOT_FOUND");

      const cleared = await put(world.wide.token, lead.id, {
        [field.key]: null
      });

      expect(cleared.status).toBe(200);
      expect(cleared.body.data).toEqual({
        leadId: lead.id,
        keys: [field.key],
        cleared: 1
      });
      expect(await valuesByKey(world.wide.token, lead.id)).toEqual({});

      // Mixed with a set on an archived key, all or nothing: nothing is written.
      const live = await makeField({ type: "number" });
      const mixed = await put(world.wide.token, lead.id, {
        [live.key]: 1,
        [field.key]: 9
      });

      expect(mixed.body.error?.code).toBe("EXTENSION_FIELD_NOT_FOUND");
      expect(await valuesByKey(world.wide.token, lead.id)).toEqual({});
    });

    test("an open lead only, the tenant switch on; the answer and the audit row carry keys, never a value", async () => {
      const field = await makeField({ type: "number" });
      const lead = await newLead("Switch");
      const gone = await newLead("Anonymised");
      const secret = 424242.5;

      await call(anonymizeLead, {
        method: "POST",
        path: `${BASE}/leads/${gone.id}/anonymize`,
        params: { id: gone.id },
        token: world.owner.token
      });
      expect(
        (await put(world.wide.token, gone.id, { [field.key]: 1 })).body.error
          ?.code
      ).toBe("LEAD_NOT_OPEN");
      expect(
        (await put(world.wide.token, crypto.randomUUID(), { [field.key]: 1 }))
          .status
      ).toBe(404);

      const res = await put(world.wide.token, lead.id, { [field.key]: secret });

      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({
        leadId: lead.id,
        keys: [field.key],
        cleared: 0
      });
      expect(JSON.stringify(res.body)).not.toContain(String(secret));

      const audit = (await admin()`
        SELECT attributes::text AS attributes FROM awcms_audit_events
        WHERE action = 'crm_leads.lead_extensions.set' AND resource_id = ${lead.id}
      `) as { attributes: string }[];

      expect(JSON.parse(audit[0]!.attributes)).toEqual({
        keys: [field.key],
        cleared: 0
      });

      const off = await call(patchSettings, {
        method: "PATCH",
        path: `${BASE}/settings`,
        body: { enabled: false },
        token: world.owner.token
      });

      expect(off.status).toBe(200);

      try {
        const refused = await put(world.wide.token, lead.id, {
          [field.key]: 2
        });

        expect(refused.status).toBe(409);
        expect(refused.body.error?.code).toBe("CRM_LEADS_TENANT_DISABLED");
        expect((await get(world.wide.token, lead.id)).status).toBe(200);
      } finally {
        await call(patchSettings, {
          method: "PATCH",
          path: `${BASE}/settings`,
          body: { enabled: true },
          token: world.owner.token
        });
      }
    });

    test("a replay of the same Idempotency-Key answers the stored result", async () => {
      const lead = await newLead("Replay");
      const field = await makeField();
      const key = `ext-set-${crypto.randomUUID()}`;
      const first = await put(
        world.wide.token,
        lead.id,
        { [field.key]: 1 },
        key
      );
      const again = await put(
        world.wide.token,
        lead.id,
        { [field.key]: 1 },
        key
      );
      const clash = await put(
        world.wide.token,
        lead.id,
        { [field.key]: 2 },
        key
      );

      expect(first.status).toBe(200);
      expect(again.body.data).toEqual(first.body.data);
      expect(clash.body.error?.code).toBe("IDEMPOTENCY_CONFLICT");
      expect(await valuesByKey(world.wide.token, lead.id)).toEqual({
        [field.key]: 1
      });
    });
  });

  describe("anonymising the lead clears the values", () => {
    test("every value goes in the same transaction, leaving a row with no value", async () => {
      const lead = await newLead("Erase me");
      const en = await makeField({
        type: "enum",
        enumValues: ["gold", "silver"]
      });
      const num = await makeField({ type: "number" });

      await put(world.wide.token, lead.id, {
        [en.key]: "gold",
        [num.key]: 41
      });

      const res = await call(anonymizeLead, {
        method: "POST",
        path: `${BASE}/leads/${lead.id}/anonymize`,
        params: { id: lead.id },
        token: world.wide.token
      });

      expect(res.status).toBe(200);
      expect(res.body.data!.erasedExtensionValues).toBe(2);
      expect((await get(world.wide.token, lead.id)).body.data!.items).toEqual(
        []
      );

      const dump = (await admin()`
        SELECT to_jsonb(t)::text AS row FROM awcms_crm_lead_extensions t WHERE lead_id = ${lead.id}
      `) as { row: string }[];

      expect(dump).toHaveLength(2);
      expect(dump.map((r) => r.row).join("\n")).not.toContain("gold");
      expect(dump.every((r) => !/"value_number":\s*41/.test(r.row))).toBe(true);
    });
  });

  describe("business scope (ADR-0181)", () => {
    test("a caller confined to another scope gets the 404 of a lead that does not exist on both lead routes, and nothing is written", async () => {
      const field = await makeField();
      const inA = await newLead("In A", world.pipe.a);
      const inWide = await newLead("In wide", world.pipe.wide);
      const unknown = crypto.randomUUID();
      const routes = [
        (token: string, id: string) => get(token, id),
        (token: string, id: string) => put(token, id, { [field.key]: 1 })
      ];

      for (const [index, run] of routes.entries()) {
        const missing = shape(await run(world.confB.token, unknown));
        const other = shape(await run(world.confB.token, inA.id));
        const wide = shape(await run(world.confB.token, inWide.id));

        expect(other.status, `route ${index}`).toBe(404);
        expect(other, `route ${index}`).toEqual(missing);
        expect(wide, `route ${index}`).toEqual(missing);
      }

      expect(await valuesByKey(world.wide.token, inA.id)).toEqual({});
      expect(
        (await put(world.confA.token, inA.id, { [field.key]: 1 })).status
      ).toBe(200);
    });

    test("a replayed Idempotency-Key answers the 404, not the stored success, once the scope is gone", async () => {
      const field = await makeField();
      const lead = await newLead("Replay scope", world.pipe.a);
      const person = await world.mk("replay-conf", {
        tenantWideKeys: ALL_PERMISSIONS,
        assignments: [{ officeId: world.office.a }]
      });
      const key = `ext-scope-${crypto.randomUUID()}`;
      const first = await put(person.token, lead.id, { [field.key]: 1 }, key);

      expect(first.status).toBe(200);

      await admin()`
        UPDATE awcms_business_scope_assignments SET scope_id = ${world.office.b}
        WHERE tenant_id = ${world.tenantId} AND tenant_user_id = ${person.tenantUserId}
      `;

      const replay = await put(person.token, lead.id, { [field.key]: 1 }, key);
      const missing = await put(
        person.token,
        crypto.randomUUID(),
        { [field.key]: 1 },
        key
      );

      expect(replay.status).toBe(404);
      expect(shape(replay)).toEqual(shape(missing));
    });
  });

  // LAST: it fills the tenant's declarations, so no test after it may declare a field.
  describe("the bound of the declarations", () => {
    test("at most 50 per tenant (archived ones count)", async () => {
      const existing = (await admin()`
        SELECT count(*)::int AS n FROM awcms_crm_extension_fields WHERE tenant_id = ${world.tenantId}
      `) as { n: number }[];

      await admin()`
        INSERT INTO awcms_crm_extension_fields (tenant_id, key, label, field_type)
        SELECT ${world.tenantId}, 'cap_' || g, 'Cap ' || g, 'boolean'
        FROM generate_series(1, ${50 - existing[0]!.n}) AS g
      `;

      const full = await declare(world.owner.token, {
        key: "one_too_many",
        label: "x",
        type: "boolean",
        pii: false
      });

      expect(full.status).toBe(409);
      expect(full.body.error?.code).toBe("EXTENSION_FIELD_LIMIT_REACHED");
    });
  });
});
