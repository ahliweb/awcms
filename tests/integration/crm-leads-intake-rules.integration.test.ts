/**
 * The website-form intake rules API (Issue #1674, O8), through the REAL route
 * handlers against a real PostgreSQL, with real logins: a rule is OFF by default,
 * an enabled rule states a legal basis, a change needs its version, only a
 * tenant-wide person holding `pipelines.configure` may write one, the write is
 * audited at warning and replays through its Idempotency-Key.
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
import {
  GET as listRules,
  PUT as putRule
} from "../../src/pages/api/v1/crm-leads/intake-rules/index";

const fx = createCrmFixture("rules-1674");
const { call } = fx;
const SOURCE = "7a1d5c20-3b44-4e8f-9a0b-1c2d3e4f5a6b";
const OTHER_SOURCE = "7a1d5c20-3b44-4e8f-9a0b-1c2d3e4f5a6c";

type World = Awaited<ReturnType<typeof fx.buildBase>> & {
  reader: { token: string; tenantUserId: string };
};

let world: World;
let ready = false;
const suite = integrationEnabled ? describe : describe.skip;
const put = (token: string, body: unknown, key?: string) =>
  call(putRule, {
    method: "PUT",
    path: `${BASE}/intake-rules`,
    body,
    token,
    ...(key ? { idempotencyKey: key } : {})
  });
const rule = (patch: Record<string, unknown> = {}) => ({
  sourceKind: "website_form",
  sourceRef: SOURCE,
  pipelineId: world.pipe.wide,
  kinds: ["lead"],
  legalBasis: "legitimate_interest",
  ...patch
});

suite("crm_leads intake rules API (Issue #1674)", () => {
  beforeAll(async () => {
    ready = await ensureHandlerDatabaseReady();

    if (!ready) return;

    useCrmEnv();
    await resetHandlerDatabase();

    const base = await fx.buildBase("rules-1674");

    world = {
      ...base,
      reader: await base.mk("reader", {
        tenantWideKeys: ["crm_leads.leads.read"]
      })
    };
  });

  afterAll(async () => {
    restoreCrmEnv();
    await teardownHandlerDatabase();
  });

  test("a new rule is OFF by default, and the list shows it", async () => {
    const created = await put(world.owner.token, rule(), "k-rule-1");

    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.data).toMatchObject({
      sourceRef: SOURCE,
      pipelineId: world.pipe.wide,
      kinds: ["lead"],
      legalBasis: "legitimate_interest",
      enabled: false,
      version: 1
    });

    const list = await call(listRules, {
      path: `${BASE}/intake-rules`,
      token: world.reader.token
    });

    expect(list.status).toBe(200);
    expect(list.body.data.items).toHaveLength(1);
  });

  test("an enabled rule must state a legal basis, and `interaction` is not a kind", async () => {
    for (const body of [
      rule({
        sourceRef: OTHER_SOURCE,
        enabled: true,
        legalBasis: "not_stated"
      }),
      rule({ sourceRef: OTHER_SOURCE, kinds: ["interaction"] }),
      rule({ sourceRef: OTHER_SOURCE, kinds: [] }),
      rule({ sourceRef: OTHER_SOURCE, sourceKind: "inbound_message" }),
      { ...rule({ sourceRef: OTHER_SOURCE }), extra: 1 }
    ]) {
      const res = await put(world.owner.token, body);

      expect(res.status, JSON.stringify(body)).toBe(400);
    }
  });

  test("changing a rule needs its version: enable it, then a stale write and a version on a new rule conflict", async () => {
    const enabled = await put(
      world.owner.token,
      rule({ enabled: true, expectedVersion: 1 })
    );

    expect(enabled.status, JSON.stringify(enabled.body)).toBe(200);
    expect(enabled.body.data).toMatchObject({ enabled: true, version: 2 });

    const stale = await put(
      world.owner.token,
      rule({ enabled: false, expectedVersion: 1 })
    );

    expect(stale.status).toBe(409);
    expect(stale.body.error!.code).toBe("VERSION_CONFLICT");

    const missing = await put(world.owner.token, rule({ enabled: false }));

    expect(missing.status).toBe(409);

    const unversioned = await put(
      world.owner.token,
      rule({ sourceRef: OTHER_SOURCE, expectedVersion: 1 })
    );

    expect(unversioned.status).toBe(409);
  });

  test("an unknown pipeline is 422", async () => {
    const res = await put(
      world.owner.token,
      rule({
        sourceRef: OTHER_SOURCE,
        pipelineId: "99999999-9999-4999-8999-999999999999"
      })
    );

    expect(res.status).toBe(422);
    expect(res.body.error!.code).toBe("PIPELINE_NOT_FOUND");
  });

  test("who may write: not a reader, not a caller confined by business scope; the answer is stored for replay and audited at warning", async () => {
    const readerRes = await put(
      world.reader.token,
      rule({ sourceRef: OTHER_SOURCE })
    );
    const confined = await put(
      world.confA.token,
      rule({ sourceRef: OTHER_SOURCE })
    );

    expect(readerRes.status).toBe(403);
    expect(confined.status).toBe(403);
    expect(
      (
        await fx.admin()`
          SELECT count(*)::int AS n FROM awcms_crm_lead_intake_rules
          WHERE tenant_id = ${world.tenantId} AND source_ref = ${OTHER_SOURCE}
        `
      )[0].n
    ).toBe(0);

    const first = await put(
      world.owner.token,
      rule({ sourceRef: OTHER_SOURCE, kinds: ["lead", "contact"] }),
      "k-rule-replay"
    );
    const replay = await put(
      world.owner.token,
      rule({ sourceRef: OTHER_SOURCE, kinds: ["lead", "contact"] }),
      "k-rule-replay"
    );
    const conflict = await put(
      world.owner.token,
      rule({ sourceRef: OTHER_SOURCE }),
      "k-rule-replay"
    );

    expect(first.status).toBe(201);
    expect(replay.status).toBe(201);
    expect(replay.body.data.id).toBe(first.body.data.id);
    expect(conflict.status).toBe(409);
    expect(conflict.body.error!.code).toBe("IDEMPOTENCY_CONFLICT");

    const audit = (await fx.admin()`
      SELECT severity, attributes FROM awcms_audit_events
      WHERE action = 'crm_leads.intake_rule.upsert' AND resource_id = ${first.body.data.id}
    `) as { severity: string; attributes: Record<string, unknown> }[];

    expect(audit).toHaveLength(1);
    expect(audit[0]!.severity).toBe("warning");
    expect(audit[0]!.attributes).toMatchObject({
      legalBasis: "legitimate_interest",
      enabled: false
    });
  });
});
