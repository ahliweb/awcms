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
import { prepareErasureSession } from "./erasure-session";
import {
  GET as listRules,
  PUT as putRule
} from "../../src/pages/api/v1/crm-leads/intake-rules/index";

const fx = createCrmFixture("rules-1674");
const { call } = fx;
const SOURCE = "7a1d5c20-3b44-4e8f-9a0b-1c2d3e4f5a6b";
const OTHER_SOURCE = "7a1d5c20-3b44-4e8f-9a0b-1c2d3e4f5a6c";
const MFA_SOURCE = "7a1d5c20-3b44-4e8f-9a0b-1c2d3e4f5a71";
const RESTART_SOURCE = "7a1d5c20-3b44-4e8f-9a0b-1c2d3e4f5a72";
const FOREIGN_SOURCE = "7a1d5c20-3b44-4e8f-9a0b-1c2d3e4f5a6d";
const FOREIGN_TENANT = "7a1d5c20-3b44-4e8f-9a0b-1c2d3e4f5a99";
// Issue #1674: Telegram bots (channel account ids) for the `inbound_message` rules.
const BOT = "7a1d5c20-3b44-4e8f-9a0b-1c2d3e4f5b01";
const MFA_BOT = "7a1d5c20-3b44-4e8f-9a0b-1c2d3e4f5b02";
const REVOKED_BOT = "7a1d5c20-3b44-4e8f-9a0b-1c2d3e4f5b03";
const FOREIGN_BOT = "7a1d5c20-3b44-4e8f-9a0b-1c2d3e4f5b04";
const PENDING_BOT = "7a1d5c20-3b44-4e8f-9a0b-1c2d3e4f5b05";
const FAILED_BOT = "7a1d5c20-3b44-4e8f-9a0b-1c2d3e4f5b06";
const DELETED_BOT = "7a1d5c20-3b44-4e8f-9a0b-1c2d3e4f5b07";
const DISABLED_BOT = "7a1d5c20-3b44-4e8f-9a0b-1c2d3e4f5b08";
const UNKNOWN_BOT = "7a1d5c20-3b44-4e8f-9a0b-1c2d3e4f5bff";
let savedMfa: string | undefined;

type World = Awaited<ReturnType<typeof fx.buildBase>> & {
  reader: { token: string; tenantUserId: string };
  /** Holds `pipelines.configure` but NO enrolled MFA factor. */
  unenrolled: { token: string; tenantUserId: string };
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
    // Enrolment is only satisfiable with the feature on (ADR-0141 section 3).
    savedMfa = process.env.AUTH_MFA_ENABLED;
    process.env.AUTH_MFA_ENABLED = "true";
    await resetHandlerDatabase();

    const base = await fx.buildBase("rules-1674");

    world = {
      ...base,
      reader: await base.mk("reader", {
        tenantWideKeys: ["crm_leads.leads.read"]
      }),
      unenrolled: await base.mk("unenrolled", {
        tenantWideKeys: ["crm_leads.pipelines.configure"]
      })
    };

    // The owner enrols a factor; `unenrolled` deliberately does not.
    await prepareErasureSession(world.owner.token);

    await fx.admin()`
      INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
      VALUES (${FOREIGN_TENANT}, 'foreign-1943', 'foreign-1943')
    `;

    for (const [id, tenant, code] of [
      [SOURCE, world.tenantId, "web-a"],
      [OTHER_SOURCE, world.tenantId, "web-b"],
      [MFA_SOURCE, world.tenantId, "web-c"],
      [RESTART_SOURCE, world.tenantId, "web-d"],
      [FOREIGN_SOURCE, FOREIGN_TENANT, "web-x"]
    ] as const) {
      await fx.admin()`
        INSERT INTO awcms_engagement_sources
          (id, tenant_id, code, name, consent_copy_version, token_hash, token_prefix)
        VALUES (${id}, ${tenant}, ${code}, ${code}, 'v1', ${`h1:${"b".repeat(64)}`}, ${id.slice(0, 6)})
      `;
    }

    // Customer Telegram bots: a channel account and an endpoint per bot, written
    // past the FK and trigger checks (never past the tables' own CHECKs). A bot is
    // LIVE only with an `active` endpoint AND an account that is neither deleted
    // nor disabled nor revoked; the other rows are the negative cases.
    await fx.admin().begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;

      let serial = 0;

      for (const [account, tenant, endpoint, status] of [
        [BOT, world.tenantId, "active", "connected"],
        [MFA_BOT, world.tenantId, "active", "connected"],
        [REVOKED_BOT, world.tenantId, "revoked", "connected"],
        [FOREIGN_BOT, FOREIGN_TENANT, "active", "connected"],
        [PENDING_BOT, world.tenantId, "pending", "pending"],
        [FAILED_BOT, world.tenantId, "failed", "connected"],
        [DELETED_BOT, world.tenantId, "active", "deleted"],
        [DISABLED_BOT, world.tenantId, "active", "disabled"]
      ] as const) {
        serial += 1;
        await tx`
          INSERT INTO awcms_channel_accounts
            (id, tenant_id, provider, account_kind, external_id, display_name,
             auth_mode, status, claim_basis, deleted_at)
          VALUES (${account}, ${tenant}, 'telegram', 'bot', ${`100000${serial}`},
                  ${`Bot ${serial}`}, 'bot_token', ${status}, 'verification',
                  ${status === "deleted" ? new Date() : null})
        `;
        await tx`
          INSERT INTO awcms_telegram_engagement_endpoints
            (tenant_id, account_id, secret_id, callback_hash, state, revoked_at)
          VALUES (${tenant}, ${account},
                  ${endpoint === "revoked" ? null : crypto.randomUUID()},
                  ${`sha256:${account.replaceAll("-", "").padEnd(64, "0")}`}, ${endpoint},
                  ${endpoint === "revoked" ? new Date() : null})
        `;
      }
    });
  });

  afterAll(async () => {
    restoreCrmEnv();
    if (savedMfa === undefined) delete process.env.AUTH_MFA_ENABLED;
    else process.env.AUTH_MFA_ENABLED = savedMfa;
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
  test("an unknown source and another tenant's source are 422 WEBSITE_SOURCE_NOT_FOUND, indistinguishably, and nothing is stored (Issue #1943)", async () => {
    const unknown = "7a1d5c20-3b44-4e8f-9a0b-1c2d3e4f5aff";

    for (const sourceRef of [unknown, FOREIGN_SOURCE]) {
      const res = await put(world.owner.token, rule({ sourceRef }));

      expect(res.status, sourceRef).toBe(422);
      expect(res.body.error!.code).toBe("WEBSITE_SOURCE_NOT_FOUND");
      expect(
        (
          await fx.admin()`
            SELECT count(*)::int AS n FROM awcms_crm_lead_intake_rules
            WHERE source_ref = ${sourceRef}
          `
        )[0].n
      ).toBe(0);
    }
  });

  test("enabling needs an enrolled MFA factor; a holder without one is refused and the refusal is audited (Issue #1943)", async () => {
    const created = await put(
      world.unenrolled.token,
      rule({ sourceRef: MFA_SOURCE })
    );

    // A new rule that stays OFF changes nothing in force: no factor needed.
    expect(created.status, JSON.stringify(created.body)).toBe(201);

    const refused = await put(
      world.unenrolled.token,
      rule({ sourceRef: MFA_SOURCE, enabled: true, expectedVersion: 1 })
    );

    expect(refused.status, JSON.stringify(refused.body)).toBe(403);
    expect(refused.body.error!.code).toBe("MFA_ENROLMENT_REQUIRED");

    const stored = (await fx.admin()`
      SELECT enabled, version FROM awcms_crm_lead_intake_rules
      WHERE tenant_id = ${world.tenantId} AND source_ref = ${MFA_SOURCE}
    `) as { enabled: boolean; version: number }[];

    expect(stored[0]).toMatchObject({ enabled: false, version: 1 });

    const audit = (await fx.admin()`
      SELECT severity, attributes FROM awcms_audit_events
      WHERE action = 'crm_leads.intake_rule.mfa_refused'
    `) as { severity: string; attributes: Record<string, unknown> }[];

    expect(audit.length).toBeGreaterThan(0);
    expect(audit[0]!.severity).toBe("warning");
    expect(audit[0]!.attributes).toMatchObject({
      trigger: "enable",
      sourceRef: MFA_SOURCE
    });

    const enabled = await put(
      world.owner.token,
      rule({ sourceRef: MFA_SOURCE, enabled: true, expectedVersion: 1 })
    );

    expect(enabled.status, JSON.stringify(enabled.body)).toBe(200);
  });

  test("a legal basis change needs the factor, but other edits and switching OFF do not (Issue #1943)", async () => {
    // The rule is ON (the owner enabled it above), so these edits are the ones
    // a holder without a factor may still make, and the one it may not.
    const basis = await put(
      world.unenrolled.token,
      rule({
        sourceRef: MFA_SOURCE,
        legalBasis: "consent",
        enabled: true,
        expectedVersion: 2
      })
    );

    expect(basis.status).toBe(403);
    expect(basis.body.error!.code).toBe("MFA_ENROLMENT_REQUIRED");

    const kinds = await put(
      world.unenrolled.token,
      rule({
        sourceRef: MFA_SOURCE,
        kinds: ["lead", "contact"],
        enabled: true,
        expectedVersion: 2
      })
    );

    expect(kinds.status, JSON.stringify(kinds.body)).toBe(200);

    const off = await put(
      world.unenrolled.token,
      rule({
        sourceRef: MFA_SOURCE,
        kinds: ["lead", "contact"],
        enabled: false,
        expectedVersion: 3
      })
    );

    expect(off.status, JSON.stringify(off.body)).toBe(200);

    const enrolledBasis = await put(
      world.owner.token,
      rule({
        sourceRef: MFA_SOURCE,
        legalBasis: "consent",
        kinds: ["lead", "contact"],
        expectedVersion: 4
      })
    );

    expect(enrolledBasis.status, JSON.stringify(enrolledBasis.body)).toBe(200);
  });

  test("enabled_at restarts when the legal basis, the kinds or the pipeline of an ENABLED rule change, and only then (Issue #1943)", async () => {
    const enabledAt = async () =>
      (
        (await fx.admin()`
          SELECT enabled_at FROM awcms_crm_lead_intake_rules
          WHERE tenant_id = ${world.tenantId} AND source_ref = ${RESTART_SOURCE}
        `) as { enabled_at: Date }[]
      )[0]!.enabled_at.getTime();
    const version = async () =>
      Number(
        (
          (await fx.admin()`
            SELECT version FROM awcms_crm_lead_intake_rules
            WHERE tenant_id = ${world.tenantId} AND source_ref = ${RESTART_SOURCE}
          `) as { version: number }[]
        )[0]!.version
      );
    const write = async (patch: Record<string, unknown>) => {
      const res = await put(
        world.owner.token,
        rule({
          sourceRef: RESTART_SOURCE,
          legalBasis: "legitimate_interest",
          kinds: ["lead", "contact"],
          enabled: true,
          expectedVersion: await version(),
          ...patch
        })
      );

      expect(res.status, JSON.stringify(res.body)).toBe(200);
    };

    const created = await put(
      world.owner.token,
      rule({
        sourceRef: RESTART_SOURCE,
        legalBasis: "legitimate_interest",
        kinds: ["lead", "contact"]
      })
    );

    expect(created.status, JSON.stringify(created.body)).toBe(201);

    // OFF -> ON stamps `enabled_at` (the transition the trigger already handled).
    await write({});
    const first = await enabledAt();

    // Same values again: the stamp is kept.
    await new Promise((r) => setTimeout(r, 20));
    await write({});
    expect(await enabledAt()).toBe(first);

    // Kinds in another order are the same set: the stamp is kept.
    await write({ kinds: ["contact", "lead"] });
    expect(await enabledAt()).toBe(first);

    await new Promise((r) => setTimeout(r, 20));
    await write({ kinds: ["lead"] });
    const afterKinds = await enabledAt();
    expect(afterKinds).toBeGreaterThan(first);

    await new Promise((r) => setTimeout(r, 20));
    await write({ kinds: ["lead"], legalBasis: "consent" });
    const afterBasis = await enabledAt();
    expect(afterBasis).toBeGreaterThan(afterKinds);

    await new Promise((r) => setTimeout(r, 20));
    await write({
      kinds: ["lead"],
      legalBasis: "consent",
      pipelineId: world.pipe.a
    });
    expect(await enabledAt()).toBeGreaterThan(afterBasis);
  });

  describe("inbound_message rules (Issue #1674, sql/945)", () => {
    const inbound = (patch: Record<string, unknown> = {}) =>
      rule({
        sourceKind: "inbound_message",
        sourceRef: BOT,
        kinds: ["message"],
        ...patch
      });
    const stored = async (account: string) =>
      (await fx.admin()`
        SELECT source_kind, kinds, enabled, enabled_at, legal_basis, version
        FROM awcms_crm_lead_intake_rules
        WHERE tenant_id = ${world.tenantId} AND source_ref = ${account}
      `) as Record<string, any>[];

    test("a new rule for a Telegram bot is OFF by default, names exactly `message`, and the list shows it", async () => {
      const created = await put(world.owner.token, inbound(), "k-inbound-1");

      expect(created.status, JSON.stringify(created.body)).toBe(201);
      expect(created.body.data).toMatchObject({
        sourceKind: "inbound_message",
        sourceRef: BOT,
        kinds: ["message"],
        enabled: false,
        version: 1
      });
      expect((await stored(BOT))[0]).toMatchObject({
        source_kind: "inbound_message",
        enabled: false,
        enabled_at: null
      });

      const list = await call(listRules, {
        path: `${BASE}/intake-rules`,
        token: world.reader.token
      });

      expect(
        list.body.data.items.some(
          (item: { sourceKind: string }) =>
            item.sourceKind === "inbound_message"
        )
      ).toBe(true);
    });

    test("the kinds must match the source kind, and an enabled rule must state a legal basis", async () => {
      for (const body of [
        inbound({ sourceRef: MFA_BOT, kinds: ["lead"] }),
        inbound({ sourceRef: MFA_BOT, kinds: ["message", "lead"] }),
        inbound({ sourceRef: MFA_BOT, kinds: ["interaction"] }),
        inbound({ sourceRef: MFA_BOT, kinds: [] }),
        inbound({
          sourceRef: MFA_BOT,
          enabled: true,
          legalBasis: "not_stated"
        }),
        rule({ sourceRef: OTHER_SOURCE, kinds: ["message"] })
      ]) {
        const res = await put(world.owner.token, body);

        expect(res.status, JSON.stringify(body)).toBe(400);
      }

      expect(await stored(MFA_BOT)).toHaveLength(0);
    });

    test("an unknown bot, another tenant's bot and a bot that is not live (revoked, pending or failed endpoint; deleted, disabled or never-connected account) are 422 TELEGRAM_BOT_NOT_FOUND, indistinguishably, and nothing is stored", async () => {
      for (const sourceRef of [
        UNKNOWN_BOT,
        FOREIGN_BOT,
        REVOKED_BOT,
        PENDING_BOT,
        FAILED_BOT,
        DELETED_BOT,
        DISABLED_BOT
      ]) {
        const res = await put(world.owner.token, inbound({ sourceRef }));

        expect(res.status, sourceRef).toBe(422);
        expect(res.body.error!.code).toBe("TELEGRAM_BOT_NOT_FOUND");
        expect(await stored(sourceRef)).toHaveLength(0);
      }

      // A website source id is not a bot, and a bot id is not a website source.
      const crossed = await put(
        world.owner.token,
        inbound({ sourceRef: SOURCE })
      );

      expect(crossed.status).toBe(422);
      expect(crossed.body.error!.code).toBe("TELEGRAM_BOT_NOT_FOUND");

      const other = await put(world.owner.token, rule({ sourceRef: BOT }));

      expect(other.status).toBe(422);
      expect(other.body.error!.code).toBe("WEBSITE_SOURCE_NOT_FOUND");
    });

    test("enabling needs an enrolled MFA factor, exactly like a website rule; the refusal is audited with the source kind", async () => {
      const created = await put(
        world.unenrolled.token,
        inbound({ sourceRef: MFA_BOT })
      );

      expect(created.status, JSON.stringify(created.body)).toBe(201);

      const refused = await put(
        world.unenrolled.token,
        inbound({ sourceRef: MFA_BOT, enabled: true, expectedVersion: 1 })
      );

      expect(refused.status, JSON.stringify(refused.body)).toBe(403);
      expect(refused.body.error!.code).toBe("MFA_ENROLMENT_REQUIRED");
      expect((await stored(MFA_BOT))[0]).toMatchObject({
        enabled: false,
        version: 1
      });

      const audit = (await fx.admin()`
        SELECT severity, attributes FROM awcms_audit_events
        WHERE action = 'crm_leads.intake_rule.mfa_refused'
          AND attributes->>'sourceRef' = ${MFA_BOT}
      `) as { severity: string; attributes: Record<string, unknown> }[];

      expect(audit).toHaveLength(1);
      expect(audit[0]!.severity).toBe("warning");
      expect(audit[0]!.attributes).toMatchObject({
        sourceKind: "inbound_message",
        trigger: "enable"
      });

      const enabled = await put(
        world.owner.token,
        inbound({ sourceRef: MFA_BOT, enabled: true, expectedVersion: 1 })
      );

      expect(enabled.status, JSON.stringify(enabled.body)).toBe(200);
      expect((await stored(MFA_BOT))[0]).toMatchObject({ enabled: true });
      expect((await stored(MFA_BOT))[0]!.enabled_at).not.toBeNull();
    });

    test("enabled_at restarts when the legal basis of an ENABLED inbound rule changes, and only then; a legal basis change needs the factor", async () => {
      const enabledAt = async () =>
        new Date((await stored(MFA_BOT))[0]!.enabled_at).getTime();
      const version = async () => Number((await stored(MFA_BOT))[0]!.version);
      const first = await enabledAt();

      // Same values again: the stamp is kept.
      await new Promise((r) => setTimeout(r, 20));

      const same = await put(
        world.owner.token,
        inbound({
          sourceRef: MFA_BOT,
          enabled: true,
          expectedVersion: await version()
        })
      );

      expect(same.status, JSON.stringify(same.body)).toBe(200);
      expect(await enabledAt()).toBe(first);

      // Without the factor the basis cannot change.
      const refused = await put(
        world.unenrolled.token,
        inbound({
          sourceRef: MFA_BOT,
          legalBasis: "consent",
          enabled: true,
          expectedVersion: await version()
        })
      );

      expect(refused.status).toBe(403);

      const changed = await put(
        world.owner.token,
        inbound({
          sourceRef: MFA_BOT,
          legalBasis: "consent",
          enabled: true,
          expectedVersion: await version()
        })
      );

      expect(changed.status, JSON.stringify(changed.body)).toBe(200);
      expect(await enabledAt()).toBeGreaterThan(first);
    });

    test("a rule of a bot whose endpoint is revoked afterwards can still be switched OFF, never ON", async () => {
      await fx.admin().begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`
          UPDATE awcms_telegram_engagement_endpoints
          SET state = 'revoked', secret_id = NULL, revoked_at = now()
          WHERE tenant_id = ${world.tenantId} AND account_id = ${MFA_BOT}
        `;
      });

      const version = Number((await stored(MFA_BOT))[0]!.version);
      const off = await put(
        world.owner.token,
        inbound({
          sourceRef: MFA_BOT,
          legalBasis: "consent",
          enabled: false,
          expectedVersion: version
        })
      );

      expect(off.status, JSON.stringify(off.body)).toBe(200);

      const on = await put(
        world.owner.token,
        inbound({
          sourceRef: MFA_BOT,
          legalBasis: "consent",
          enabled: true,
          expectedVersion: version + 1
        })
      );

      expect(on.status).toBe(422);
      expect(on.body.error!.code).toBe("TELEGRAM_BOT_NOT_FOUND");
    });
  });
});
