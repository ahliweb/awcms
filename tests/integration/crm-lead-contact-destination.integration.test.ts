/**
 * `CrmLeadPort.resolveContactDestination` (Issue #2336, AC4; ADR-0153 addendum
 * of 26 December 2026) against a real PostgreSQL: a product module that sends a
 * message asks for the destination inside its OWN transaction.
 *
 * What this proves: every outcome; two live contact points are never decided
 * for the caller; the answer holds until the caller's transaction ends (an
 * anonymisation started meanwhile waits); nothing is recorded by the port
 * itself; and the background role cannot use it at all.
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
  restoreCrmEnv,
  useCrmEnv
} from "./crm-leads-fixture";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { setLogSink } from "../../src/lib/logging/logger";
import { createCrmLeadContactPortAdapter } from "../../src/modules/crm-leads/application/crm-lead-contact-port-adapter";
import { createCrmLeadPortAdapter } from "../../src/modules/crm-leads/application/crm-lead-port-adapter";
import {
  DELETE as deleteLead,
  PATCH as patchLead
} from "../../src/pages/api/v1/crm-leads/leads/[id]/index";
import { POST as anonymizeLead } from "../../src/pages/api/v1/crm-leads/leads/[id]/anonymize";
import { POST as convertLead } from "../../src/pages/api/v1/crm-leads/leads/[id]/conversions";
import { POST as moveLead } from "../../src/pages/api/v1/crm-leads/leads/[id]/move";
import { POST as createLead } from "../../src/pages/api/v1/crm-leads/leads/index";
import { POST as mergeLeads } from "../../src/pages/api/v1/crm-leads/leads/merge";

const fx = createCrmFixture("contact-destination-2336");
const { call, admin } = fx;
const EMAIL = "send.to@example.com";
const PHONE = "+6281200012336";
const SECOND_PHONE = "+6281200022336";

let world: Awaited<ReturnType<typeof fx.buildBase>>;

async function makeLead(contactPoints: unknown[]) {
  const res = await call(createLead, {
    method: "POST",
    path: `${BASE}/leads`,
    body: {
      pipelineId: world.pipe.wide,
      displayName: "Destination Subject",
      contactPoints,
      source: { kind: "manual" }
    },
    token: world.owner.token
  });

  expect([200, 201], JSON.stringify(res.body)).toContain(res.status);

  return { id: res.body.data.id as string, version: res.body.data.version };
}

const pointsOf = async (leadId: string, kind: string) =>
  (
    (await admin()`
      SELECT id FROM awcms_crm_lead_contact_points
      WHERE lead_id = ${leadId} AND kind = ${kind}
      ORDER BY created_at DESC, id DESC
    `) as { id: string }[]
  ).map((row) => row.id);

const resolve = (
  request: { leadId: string; kind: string; contactPointId?: string },
  adapter = createCrmLeadContactPortAdapter()
) =>
  withTenantOrThrow(getHandlerDatabaseClient(), world.tenantId, (tx) =>
    adapter.resolveContactDestination(tx, world.tenantId, request as never)
  );

const anonymize = (id: string) =>
  call(anonymizeLead, {
    method: "POST",
    path: `${BASE}/leads/${id}/anonymize`,
    params: { id },
    token: world.owner.token
  });

const suite = integrationEnabled ? describe : describe.skip;

suite("crm_lead port: the destination of a send (Issue #2336, AC4)", () => {
  beforeAll(async () => {
    if (!(await ensureHandlerDatabaseReady())) return;

    useCrmEnv();
    await resetHandlerDatabase();
    world = await fx.buildBase("contact-destination-2336");
  });

  afterAll(async () => {
    restoreCrmEnv();
    await teardownHandlerDatabase();
  });

  test("the one live contact point of the asked kind is resolved to its value and its id", async () => {
    const lead = await makeLead([
      { kind: "email", value: EMAIL },
      { kind: "phone", value: PHONE }
    ]);
    const [email] = await pointsOf(lead.id, "email");
    const [phone] = await pointsOf(lead.id, "phone");

    expect(await resolve({ leadId: lead.id, kind: "email" })).toEqual({
      outcome: "resolved",
      contactPointId: email!,
      kind: "email",
      value: EMAIL
    });
    expect(
      await resolve({
        leadId: lead.id.toUpperCase(),
        kind: "phone",
        contactPointId: phone!
      })
    ).toEqual({
      outcome: "resolved",
      contactPointId: phone!,
      kind: "phone",
      value: PHONE
    });
  });

  test("two live contact points of one kind are not decided for the caller: ids only, newest first", async () => {
    const lead = await makeLead([
      { kind: "phone", value: PHONE },
      { kind: "phone", value: SECOND_PHONE }
    ]);

    // Make the one that sorts first by id the OLDER one, so only the time can
    // put the other in front.
    const [older] = await pointsOf(lead.id, "phone");

    await admin().begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`
        UPDATE awcms_crm_lead_contact_points
        SET created_at = created_at - interval '1 day' WHERE id = ${older!}
      `;
    });

    const ids = await pointsOf(lead.id, "phone");
    const answer = await resolve({ leadId: lead.id, kind: "phone" });

    expect(ids[1]).toBe(older!);

    expect(answer).toEqual({ outcome: "ambiguous", contactPointIds: ids });
    expect(ids).toHaveLength(2);
    expect(JSON.stringify(answer)).not.toContain("+62");

    for (const id of ids) {
      expect(
        await resolve({ leadId: lead.id, kind: "phone", contactPointId: id })
      ).toMatchObject({ outcome: "resolved", contactPointId: id });
    }
  });

  test("a revoked contact point, one of another kind, one of another lead and an unknown one are no_contact", async () => {
    const lead = await makeLead([
      { kind: "phone", value: PHONE },
      { kind: "email", value: EMAIL }
    ]);
    const other = await makeLead([{ kind: "phone", value: SECOND_PHONE }]);
    const [phone] = await pointsOf(lead.id, "phone");
    const [foreign] = await pointsOf(other.id, "phone");
    const patched = await call(patchLead, {
      method: "PATCH",
      path: `${BASE}/leads/${lead.id}`,
      params: { id: lead.id },
      body: { expectedVersion: lead.version, revokeContactPointIds: [phone] },
      token: world.owner.token
    });

    expect(patched.status, JSON.stringify(patched.body)).toBe(200);

    const [email] = await pointsOf(lead.id, "email");

    for (const contactPointId of [
      undefined,
      phone,
      foreign,
      email,
      crypto.randomUUID()
    ]) {
      expect({
        contactPointId,
        answer: await resolve({
          leadId: lead.id,
          kind: "phone",
          ...(contactPointId ? { contactPointId } : {})
        })
      }).toEqual({ contactPointId, answer: { outcome: "no_contact" } });
    }
  });

  test("an erased contact point is no_contact", async () => {
    const lead = await makeLead([{ kind: "phone", value: PHONE }]);
    const [phone] = await pointsOf(lead.id, "phone");

    // An erasure of the module empties the whole lead; this is the one condition
    // alone, on a lead that is still open.
    await admin().begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`
        UPDATE awcms_crm_lead_contact_points
        SET erased_at = now(), value_encrypted = NULL, value_hash = NULL,
            value_masked = NULL
        WHERE id = ${phone!}
      `;
    });

    for (const contactPointId of [undefined, phone!]) {
      expect(
        await resolve({
          leadId: lead.id,
          kind: "phone",
          ...(contactPointId ? { contactPointId } : {})
        })
      ).toEqual({ outcome: "no_contact" });
    }
  });

  test("a converted lead is still a destination", async () => {
    const lead = await makeLead([{ kind: "phone", value: PHONE }]);
    const moved = await call(moveLead, {
      method: "POST",
      path: `${BASE}/leads/${lead.id}/move`,
      params: { id: lead.id },
      body: { expectedVersion: lead.version, toStageKey: "contacted" },
      token: world.owner.token
    });
    const converted = await call(convertLead, {
      method: "POST",
      path: `${BASE}/leads/${lead.id}/conversions`,
      params: { id: lead.id },
      body: {
        mode: "authority_confirmed",
        expectedVersion: moved.body.data.version,
        externalCustomerRef: "cust-destination-2336",
        evidenceRef: "invoice-destination-2336"
      },
      token: world.owner.token
    });

    expect(converted.status, JSON.stringify(converted.body)).toBe(201);
    expect(await resolve({ leadId: lead.id, kind: "phone" })).toMatchObject({
      outcome: "resolved",
      value: PHONE
    });
  });

  test("unknown and deleted leads are not_found; merged and anonymised ones are not_open", async () => {
    const deleted = await makeLead([{ kind: "phone", value: PHONE }]);
    const survivor = await makeLead([]);
    const absorbed = await makeLead([{ kind: "phone", value: PHONE }]);
    const erased = await makeLead([{ kind: "phone", value: PHONE }]);
    const removed = await call(deleteLead, {
      method: "DELETE",
      path: `${BASE}/leads/${deleted.id}`,
      params: { id: deleted.id },
      headers: { "if-match": `"${deleted.version}"` },
      token: world.owner.token
    });
    const merged = await call(mergeLeads, {
      method: "POST",
      path: `${BASE}/leads/merge`,
      body: {
        survivorLeadId: survivor.id,
        absorbedLeadId: absorbed.id,
        survivorVersion: survivor.version,
        absorbedVersion: absorbed.version,
        note: "the same person"
      },
      token: world.owner.token
    });

    expect(removed.status).toBe(200);
    expect(merged.status, JSON.stringify(merged.body)).toBe(201);
    expect((await anonymize(erased.id)).status).toBe(200);

    const outcome = async (leadId: string) =>
      (await resolve({ leadId, kind: "phone" })).outcome;

    expect(await outcome(crypto.randomUUID())).toBe("not_found");
    expect(await outcome(deleted.id)).toBe("not_found");
    expect(await outcome(absorbed.id)).toBe("not_open");
    expect(await outcome(erased.id)).toBe("not_open");
  });

  test("a lead of another tenant is not_found: by the tenant argument alone, and by the transaction's tenant alone", async () => {
    const lead = await makeLead([{ kind: "phone", value: PHONE }]);
    const other = crypto.randomUUID();
    // As the request role: the role the tests connect with is above row level
    // security, which is the half that the second case is about.
    const ask = (transaction: string, argument: string) =>
      withTenantOrThrow(getHandlerDatabaseClient(), transaction, async (tx) => {
        await tx`SET LOCAL ROLE awcms_app`;

        return createCrmLeadContactPortAdapter().resolveContactDestination(
          tx,
          argument,
          { leadId: lead.id, kind: "phone" }
        );
      });

    expect((await ask(world.tenantId, world.tenantId)).outcome).toBe(
      "resolved"
    );
    expect(await ask(world.tenantId, other)).toEqual({ outcome: "not_found" });
    expect(await ask(other, world.tenantId)).toEqual({ outcome: "not_found" });
  });

  test("a malformed request is input_invalid, and an adapter without a key ring or with another one never answers a value", async () => {
    const lead = await makeLead([{ kind: "phone", value: PHONE }]);

    for (const request of [
      { leadId: "nope", kind: "phone" },
      { leadId: lead.id, kind: "platform_id" },
      { leadId: lead.id, kind: "phone", contactPointId: "nope" }
    ]) {
      expect(await resolve(request)).toEqual({ outcome: "input_invalid" });
    }

    expect(
      await resolve(
        { leadId: lead.id, kind: "phone" },
        createCrmLeadPortAdapter()
      )
    ).toEqual({ outcome: "keys_unavailable" });

    const configured = process.env.CRM_LEADS_ENCRYPTION_KEYS;
    const other = Buffer.from(
      Array.from({ length: 32 }, (_, index) => (index * 11 + 5) % 251)
    ).toString("base64");

    try {
      process.env.CRM_LEADS_ENCRYPTION_KEYS = `k1:${other}`;
      expect(await resolve({ leadId: lead.id, kind: "phone" })).toEqual({
        outcome: "undecryptable"
      });
      delete process.env.CRM_LEADS_ENCRYPTION_KEYS;
      expect(await resolve({ leadId: lead.id, kind: "phone" })).toEqual({
        outcome: "keys_unavailable"
      });
    } finally {
      process.env.CRM_LEADS_ENCRYPTION_KEYS = configured;
    }
  });

  test("the port records nothing: no audit row, no event, no decision, no log, no attempt", async () => {
    const lead = await makeLead([{ kind: "phone", value: PHONE }]);
    const counts = async () =>
      (
        (await admin()`
          SELECT (SELECT count(*)::int FROM awcms_audit_events) AS audit,
                 (SELECT count(*)::int FROM awcms_domain_events) AS events,
                 (SELECT count(*)::int FROM awcms_abac_decision_logs) AS decisions,
                 (SELECT count(*)::int
                  FROM awcms_crm_lead_contact_reveal_budgets) AS budgets
        `) as Record<string, number>[]
      )[0]!;
    const before = await counts();
    const logged: unknown[] = [];

    setLogSink((entry) => logged.push(entry));

    try {
      expect((await resolve({ leadId: lead.id, kind: "phone" })).outcome).toBe(
        "resolved"
      );
    } finally {
      setLogSink(null);
    }

    expect(await counts()).toEqual(before);
    expect(logged).toEqual([]);
  });

  test("an anonymisation started after the answer waits until the caller's transaction ends", async () => {
    const lead = await makeLead([{ kind: "phone", value: PHONE }]);
    let finished = false;
    let erasing: ReturnType<typeof anonymize> | undefined;
    let waited = false;

    await withTenantOrThrow(
      getHandlerDatabaseClient(),
      world.tenantId,
      async (tx) => {
        const answer =
          await createCrmLeadContactPortAdapter().resolveContactDestination(
            tx,
            world.tenantId,
            { leadId: lead.id, kind: "phone" }
          );

        expect(answer.outcome).toBe("resolved");

        const [self] = (await tx`SELECT pg_backend_pid() AS pid`) as {
          pid: number;
        }[];

        erasing = anonymize(lead.id);
        void erasing.then(() => (finished = true));

        for (let tries = 0; tries < 200 && !finished && !waited; tries += 1) {
          const blocked = (await admin()`
            SELECT 1 FROM pg_stat_activity
            WHERE ${self!.pid}::int = ANY (pg_blocking_pids(pid))
          `) as unknown[];

          waited = blocked.length > 0;
          if (!waited) await Bun.sleep(50);
        }
      }
    );

    expect({ waited, finishedWhileOpen: finished && !waited }).toEqual({
      waited: true,
      finishedWhileOpen: false
    });
    expect((await erasing!).status).toBe(200);
    expect(await resolve({ leadId: lead.id, kind: "phone" })).toEqual({
      outcome: "not_open"
    });
  });

  test("the background role is refused by the database", async () => {
    const lead = await makeLead([{ kind: "phone", value: PHONE }]);
    let refusal = "";

    try {
      await admin().begin(async (tx) => {
        await tx`
          SELECT set_config('app.current_tenant_id', ${world.tenantId}, true)
        `;
        await tx`SET LOCAL ROLE awcms_worker`;

        return createCrmLeadContactPortAdapter().resolveContactDestination(
          tx,
          world.tenantId,
          { leadId: lead.id, kind: "phone" }
        );
      });
    } catch (error) {
      refusal = String((error as Error).message);
    }

    expect(refusal).toContain("permission denied");
  });
});
