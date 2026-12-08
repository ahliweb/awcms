/**
 * Conditional step-up on `POST /leads/{id}/anonymize` (Issue #1761, ADR-0058,
 * ADR-0141 section 4), through the REAL route handler against a real PostgreSQL.
 *
 * Anonymising erasure is irreversible, so a person who HAS an MFA factor needs a
 * FRESH step-up; a person with none is not locked out (an unconditional
 * `requireStepUp` would refuse everyone who has not enrolled, forever). The
 * refusal is decided BEFORE the lead id is looked up and before the idempotent
 * runner, so:
 *
 *   * a stale session gets the same `403 STEP_UP_REQUIRED` for a lead it may
 *     reach, a lead of another scope and an id that does not exist (the uniform
 *     `404` of ADR-0181 stays uniform: no oracle behind the step-up);
 *   * a replay of an `Idempotency-Key` that once succeeded is refused for a
 *     session that is no longer fresh (a stored success is never handed to it).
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
  useCrmEnv,
  ALL_PERMISSIONS,
  type Caller
} from "./crm-leads-fixture";
import { hashSessionToken } from "../../src/lib/auth/session-token";
import { issueMachineCredential } from "../../src/modules/identity-access/application/machine-credential-directory";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { getHandlerDatabaseClient } from "./harness";
import { linkIdentityToPrincipal } from "../../src/modules/identity-access/application/principal-store";
import { RAW_SESSION_HEADER } from "./erasure-session";
import { POST as anonymizeLead } from "../../src/pages/api/v1/crm-leads/leads/[id]/anonymize";

const fx = createCrmFixture("stepup-1761");
const { call, shape, admin } = fx;

type World = Awaited<ReturnType<typeof fx.buildBase>> & {
  noFactor: Caller;
  stale: Caller;
  fresh: Caller;
  confStale: Caller;
};

let world: World;
let savedMfaEnabled: string | undefined;

/** Gives the caller's person an ACTIVE TOTP factor (what `getMfaStatus` reads). */
async function enrol(caller: Caller): Promise<void> {
  const sql = admin();
  const row = (await sql`
    SELECT tu.identity_id, i.login_identifier
    FROM awcms_tenant_users tu
    JOIN awcms_identities i ON i.id = tu.identity_id
    WHERE tu.id = ${caller.tenantUserId}
  `) as { identity_id: string; login_identifier: string }[];
  const principalId = await linkIdentityToPrincipal(
    sql,
    row[0]!.identity_id,
    row[0]!.login_identifier
  );

  await sql`
    INSERT INTO awcms_principal_mfa_factors
      (principal_id, factor_type, secret_ciphertext, status, last_used_step,
       activated_at)
    VALUES (${principalId}, 'totp', 'ciphertext-not-read', 'active', -1, now())
  `;
}

/** `steppedUpAgoSec: null` is a plain `aal1` session; a number is an `aal2` session stepped up that long ago. */
async function setSession(
  caller: Caller,
  steppedUpAgoSec: number | null
): Promise<void> {
  const hash = hashSessionToken(caller.token);

  if (steppedUpAgoSec === null) {
    await admin()`
      UPDATE awcms_sessions
      SET assurance_level = 'aal1', stepped_up_at = NULL, stepped_up_method = NULL
      WHERE token_hash = ${hash}
    `;

    return;
  }

  await admin()`
    UPDATE awcms_sessions
    SET assurance_level = 'aal2',
        stepped_up_at = now() - make_interval(secs => ${steppedUpAgoSec}),
        stepped_up_method = 'totp'
    WHERE token_hash = ${hash}
  `;
}

const anonymize = (
  token: string,
  leadId: string,
  idempotencyKey?: string | null
) =>
  call(anonymizeLead, {
    method: "POST",
    path: `${BASE}/leads/${leadId}/anonymize`,
    params: { id: leadId },
    token,
    // This suite arranges its own sessions: the harness must not enrol or freshen them.
    headers: { [RAW_SESSION_HEADER]: "1" },
    ...(idempotencyKey !== undefined ? { idempotencyKey } : {})
  });
const newLead = (name: string, pipeline = world.pipe.a) =>
  fx.lead(world.owner.token, pipeline, name, null);
const status = async (leadId: string) =>
  (
    (await admin()`
      SELECT status FROM awcms_crm_leads WHERE id = ${leadId}
    `) as { status: string }[]
  )[0]!.status;
const auditCount = async (leadId: string) =>
  (
    (await admin()`
      SELECT count(*)::int AS n FROM awcms_audit_events
      WHERE action = 'crm_leads.lead.anonymize' AND resource_id = ${leadId}
    `) as { n: number }[]
  )[0]!.n;

const suite = integrationEnabled ? describe : describe.skip;
let handlerReady = false;

suite("crm_leads anonymize: conditional step-up (Issue #1761)", () => {
  beforeAll(async () => {
    handlerReady = await ensureHandlerDatabaseReady();

    if (!handlerReady) return;

    useCrmEnv();
    // Enrolment is only satisfiable with the feature on (ADR-0141 section 3).
    savedMfaEnabled = process.env.AUTH_MFA_ENABLED;
    process.env.AUTH_MFA_ENABLED = "true";
    await resetHandlerDatabase();

    const base = await fx.buildBase("stepup-1761");

    world = {
      ...base,
      noFactor: await base.mk("no-factor", { tenantWideKeys: ALL_PERMISSIONS }),
      stale: await base.mk("stale", { tenantWideKeys: ALL_PERMISSIONS }),
      fresh: await base.mk("fresh", { tenantWideKeys: ALL_PERMISSIONS }),
      confStale: await base.mk("conf-stale", {
        tenantWideKeys: ALL_PERMISSIONS,
        assignments: [{ officeId: base.office.a }]
      })
    };

    await enrol(world.stale);
    await enrol(world.fresh);
    await enrol(world.confStale);
    await setSession(world.stale, null);
    await setSession(world.fresh, 5);
    await setSession(world.confStale, null);
  });

  afterAll(async () => {
    restoreCrmEnv();
    if (savedMfaEnabled === undefined) delete process.env.AUTH_MFA_ENABLED;
    else process.env.AUTH_MFA_ENABLED = savedMfaEnabled;
    await teardownHandlerDatabase();
  });

  test("a person with NO MFA factor is refused by the chokepoint (the permission requires enrolment, Issue #1868); nothing is erased, audited or stored", async () => {
    const lead = await newLead("No factor");
    const key = `nofactor-${crypto.randomUUID()}`;
    const res = await anonymize(world.noFactor.token, lead.id, key);

    expect(res.status).toBe(403);
    expect(res.body.error?.code).toBe("MFA_ENROLMENT_REQUIRED");
    expect(res.body.error?.details?.reason).toBe("not_enrolled");
    expect(await status(lead.id)).not.toBe("anonymized");
    expect(await auditCount(lead.id)).toBe(0);

    const stored = (await admin()`
      SELECT 1 FROM awcms_idempotency_keys
      WHERE idempotency_key = ${key}
    `) as unknown[];

    expect(stored).toHaveLength(0);
  });

  test("an enrolled person on an ordinary (aal1) session is refused with STEP_UP_REQUIRED; nothing is erased, audited or stored", async () => {
    const lead = await newLead("Stale aal1");
    const key = `stepup-${crypto.randomUUID()}`;
    const res = await anonymize(world.stale.token, lead.id, key);

    expect(res.status).toBe(403);
    expect(res.body.error?.code).toBe("STEP_UP_REQUIRED");
    expect(await status(lead.id)).not.toBe("anonymized");
    expect(await auditCount(lead.id)).toBe(0);

    const stored = (await admin()`
      SELECT 1 FROM awcms_idempotency_keys
      WHERE idempotency_key = ${key}
    `) as unknown[];

    expect(stored).toHaveLength(0);
  });

  test("a step-up that is past its window is refused too (aal2 but stale)", async () => {
    const lead = await newLead("Stale ttl");
    const sticky = await fx.seedCaller(
      world.tenantId,
      world.owner.tenantUserId,
      "ttl",
      { tenantWideKeys: ALL_PERMISSIONS }
    );

    await enrol(sticky);
    await setSession(sticky, 24 * 3600);

    const res = await anonymize(sticky.token, lead.id);

    expect(res.status).toBe(403);
    expect(res.body.error?.code).toBe("STEP_UP_REQUIRED");
    expect(await status(lead.id)).not.toBe("anonymized");
  });

  test("an enrolled person with a FRESH step-up erases the lead", async () => {
    const lead = await newLead("Fresh");
    const res = await anonymize(world.fresh.token, lead.id);

    expect(res.status).toBe(200);
    expect(await status(lead.id)).toBe("anonymized");
    expect(await auditCount(lead.id)).toBe(1);
  });

  test("the refusal does not depend on the id: a lead in scope, a lead of another scope and an unknown id answer alike, and a bad id is still 400", async () => {
    const own = await newLead("Own scope", world.pipe.a);
    const foreign = await newLead("Other scope", world.pipe.b);
    const wide = await newLead("Tenant-wide", world.pipe.wide);
    const answers = [
      await anonymize(world.confStale.token, own.id),
      await anonymize(world.confStale.token, foreign.id),
      await anonymize(world.confStale.token, wide.id),
      await anonymize(world.confStale.token, crypto.randomUUID())
    ];

    for (const answer of answers) {
      expect(answer.status).toBe(403);
      expect(answer.body.error?.code).toBe("STEP_UP_REQUIRED");
    }

    expect(new Set(answers.map((a) => JSON.stringify(shape(a)))).size).toBe(1);
    expect((await anonymize(world.confStale.token, "not-a-uuid")).status).toBe(
      400
    );
    expect(await status(own.id)).not.toBe("anonymized");
  });

  test("a replayed Idempotency-Key is not answered with the stored success once the session is no longer fresh", async () => {
    const lead = await newLead("Replay");
    const key = `stepup-replay-${crypto.randomUUID()}`;
    const first = await anonymize(world.fresh.token, lead.id, key);

    expect(first.status).toBe(200);

    await setSession(world.fresh, null);

    try {
      const replay = await anonymize(world.fresh.token, lead.id, key);

      expect(replay.status).toBe(403);
      expect(replay.body.error?.code).toBe("STEP_UP_REQUIRED");
    } finally {
      await setSession(world.fresh, 5);
    }

    // Fresh again: the same key replays the STORED success (same answer, the
    // lead is not erased a second time, and the audit row is not duplicated).
    const again = await anonymize(world.fresh.token, lead.id, key);

    expect(again.status).toBe(200);
    expect(again.body).toEqual(first.body);
    expect(await auditCount(lead.id)).toBe(1);
  });

  test("a machine credential of an ENROLLED person is refused, is never asked for a step-up, and erases nothing", async () => {
    const lead = await newLead("Machine");
    const holder = await fx.seedCaller(
      world.tenantId,
      world.owner.tenantUserId,
      "machine-holder",
      { tenantWideKeys: ALL_PERMISSIONS }
    );

    await enrol(holder);
    await setSession(holder, null);

    const issued = await withTenantOrThrow(
      getHandlerDatabaseClient(),
      world.tenantId,
      (tx) =>
        issueMachineCredential(
          tx,
          world.tenantId,
          world.owner.tenantUserId,
          {
            name: "anonymize-bot",
            tenantUserId: holder.tenantUserId,
            allowedPermissionKeys: ["crm_leads.leads.anonymize"],
            allowedWriteActions: ["anonymize"],
            allowedIpCidrs: ["127.0.0.0/8"],
            expiresAt: new Date(Date.now() + 3600_000)
          },
          new Date()
        )
    );

    if (issued.outcome !== "issued") {
      throw new Error(`credential fixture failed: ${issued.outcome}`);
    }

    const res = await anonymize(issued.token, lead.id);

    // `anonymize` is not a write action a machine credential may hold, so the
    // chokepoint refuses it first (`machine_credential_write_forbidden`); the
    // handler's own `INTERACTIVE_SESSION_REQUIRED` is the second line behind it,
    // pinned by order in `crm-leads-anonymize-step-up.test.ts`. Either way a
    // credential is never asked for a second factor and never erases.
    expect(res.status).toBe(403);
    expect(res.body.error?.code).not.toBe("STEP_UP_REQUIRED");
    expect(await status(lead.id)).not.toBe("anonymized");
  });
});
