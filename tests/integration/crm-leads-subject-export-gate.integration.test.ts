/**
 * The gates of `POST /leads/{id}/subject-export` (Issue #1684, ADR-0141,
 * ADR-0058, ADR-0181), through the REAL handler and chokepoint against a real
 * PostgreSQL. The content, audit and replay are
 * `crm-leads-subject-export.integration.test.ts`.
 *
 *  - a holder of every other key (the read, the bulk export, the erasure) but
 *    NOT `leads.subject_export` is refused `403 ACCESS_DENIED`, uniformly for a
 *    known, a foreign-scope and an unknown id, and nothing is stored;
 *  - a holder of the key with NO enrolled factor is refused
 *    `403 MFA_ENROLMENT_REQUIRED` before the id is looked up;
 *  - an enrolled holder whose session is not fresh is refused
 *    `403 STEP_UP_REQUIRED`, again the same for every id, and a stored success
 *    is never handed to a stale session;
 *  - a machine credential is refused;
 *  - sql/955 seeds the key and grants it to nobody.
 *
 * Gated on `DATABASE_URL` (harness section Gating).
 */
import { readFileSync } from "node:fs";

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
  restoreCrmEnv,
  useCrmEnv,
  type Caller
} from "./crm-leads-fixture";
import { prepareErasureSession, RAW_SESSION_HEADER } from "./erasure-session";
import { hashSessionToken } from "../../src/lib/auth/session-token";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { issueMachineCredential } from "../../src/modules/identity-access/application/machine-credential-directory";
import { POST as exportSubject } from "../../src/pages/api/v1/crm-leads/leads/[id]/subject-export";

const fx = createCrmFixture("subject-export-gate-1684");
const { call, shape, admin } = fx;
const REASON = "Subject access request received by post";
const KEY = "crm_leads.leads.subject_export";

type World = Awaited<ReturnType<typeof fx.buildBase>> & {
  withoutKey: Caller;
  unenrolled: Caller;
  stale: Caller;
  fresh: Caller;
  confStale: Caller;
};

let world: World;
let savedMfa: string | undefined;

const exportAs = (token: string, id: string, key?: string | null, raw = true) =>
  call(exportSubject, {
    method: "POST",
    path: `${BASE}/leads/${id}/subject-export`,
    params: { id },
    body: { reasonCode: "data_subject_access_request", reason: REASON },
    token,
    // These tests arrange their own sessions: the harness must not enrol or
    // freshen them.
    ...(raw ? { headers: { [RAW_SESSION_HEADER]: "1" } } : {}),
    ...(key !== undefined ? { idempotencyKey: key } : {})
  });
const newLead = (name: string, pipeline = world.pipe.a) =>
  fx.lead(world.owner.token, pipeline, name, null);
const auditCount = async () =>
  (
    (await admin()`
      SELECT count(*)::int AS n FROM awcms_audit_events
      WHERE action = 'crm_leads.lead.subject_export'
    `) as { n: number }[]
  )[0]!.n;
const storedKeys = async (key: string) =>
  (await admin()`
    SELECT 1 FROM awcms_idempotency_keys WHERE idempotency_key = ${key}
  `) as unknown[];

/** `null` is a plain `aal1` session; a number is an `aal2` session stepped up that long ago. */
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

const suite = integrationEnabled ? describe : describe.skip;

suite("crm_leads subject export: the gates (Issue #1684)", () => {
  beforeAll(async () => {
    if (!(await ensureHandlerDatabaseReady())) return;

    useCrmEnv();
    savedMfa = process.env.AUTH_MFA_ENABLED;
    process.env.AUTH_MFA_ENABLED = "true";
    await resetHandlerDatabase();

    const base = await fx.buildBase("subject-export-gate");

    world = {
      ...base,
      withoutKey: await base.mk("without-key", {
        tenantWideKeys: ALL_PERMISSIONS.filter((key) => key !== KEY)
      }),
      unenrolled: await base.mk("unenrolled", {
        tenantWideKeys: ALL_PERMISSIONS
      }),
      stale: await base.mk("stale", { tenantWideKeys: ALL_PERMISSIONS }),
      fresh: await base.mk("fresh", { tenantWideKeys: ALL_PERMISSIONS }),
      confStale: await base.mk("conf-stale", {
        tenantWideKeys: ALL_PERMISSIONS,
        assignments: [{ officeId: base.office.a }]
      })
    };

    // `prepareErasureSession` enrols the person and freshens the session.
    await prepareErasureSession(world.withoutKey.token);
    await prepareErasureSession(world.stale.token);
    await prepareErasureSession(world.fresh.token);
    await prepareErasureSession(world.confStale.token);
    await setSession(world.stale, null);
    await setSession(world.fresh, 5);
    await setSession(world.confStale, null);
  });

  afterAll(async () => {
    restoreCrmEnv();
    if (savedMfa === undefined) delete process.env.AUTH_MFA_ENABLED;
    else process.env.AUTH_MFA_ENABLED = savedMfa;
    await teardownHandlerDatabase();
  });

  test("a holder of the read, the bulk export and the erasure WITHOUT leads.subject_export is refused, uniformly", async () => {
    const known = await newLead("Known");
    const wide = await newLead("Wide", world.pipe.wide);
    const key = `deny-${crypto.randomUUID()}`;
    const answers = [
      await exportAs(world.withoutKey.token, known.id, key),
      await exportAs(world.withoutKey.token, wide.id),
      await exportAs(world.withoutKey.token, crypto.randomUUID())
    ];

    for (const answer of answers) {
      expect(answer.status).toBe(403);
      expect(answer.body.error?.code).toBe("ACCESS_DENIED");
    }

    expect(new Set(answers.map((a) => JSON.stringify(shape(a)))).size).toBe(1);
    expect(await storedKeys(key)).toHaveLength(0);
    expect(await auditCount()).toBe(0);
  });

  test("an UNENROLLED holder of the key is refused MFA_ENROLMENT_REQUIRED before the id matters", async () => {
    const known = await newLead("Unenrolled known");
    const answers = [
      await exportAs(world.unenrolled.token, known.id),
      await exportAs(world.unenrolled.token, crypto.randomUUID())
    ];

    for (const answer of answers) {
      expect(answer.status).toBe(403);
      expect(answer.body.error?.code).toBe("MFA_ENROLMENT_REQUIRED");
    }

    expect(new Set(answers.map((a) => JSON.stringify(shape(a)))).size).toBe(1);
    expect(await auditCount()).toBe(0);
  });

  test("an enrolled holder with a STALE session is refused STEP_UP_REQUIRED, the same for every id and scope", async () => {
    const inScope = await newLead("Stale in scope");
    const otherScope = await newLead("Stale other scope", world.pipe.b);
    const key = `stale-${crypto.randomUUID()}`;
    const answers = [
      await exportAs(world.stale.token, inScope.id, key),
      await exportAs(world.stale.token, crypto.randomUUID()),
      await exportAs(world.confStale.token, otherScope.id),
      await exportAs(world.confStale.token, crypto.randomUUID())
    ];

    for (const answer of answers) {
      expect(answer.status).toBe(403);
      expect(answer.body.error?.code).toBe("STEP_UP_REQUIRED");
    }

    expect(new Set(answers.map((a) => JSON.stringify(shape(a)))).size).toBe(1);
    expect(await storedKeys(key)).toHaveLength(0);
    expect(await auditCount()).toBe(0);
  });

  test("a stored success is never handed to a session that is no longer fresh", async () => {
    const subject = await newLead("Replay gate");
    const key = `fresh-then-stale-${crypto.randomUUID()}`;
    const first = await exportAs(world.fresh.token, subject.id, key);

    expect(first.status, JSON.stringify(first.body)).toBe(200);

    await setSession(world.fresh, null);

    const replay = await exportAs(world.fresh.token, subject.id, key);

    expect(replay.status).toBe(403);
    expect(replay.body.error?.code).toBe("STEP_UP_REQUIRED");
    expect(await auditCount()).toBe(1);

    await setSession(world.fresh, 5);
  });

  test("an enrolled holder with a fresh session is served, and the route needs no leads.read to be the gate", async () => {
    const subject = await newLead("Fresh");
    const res = await exportAs(world.fresh.token, subject.id);

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data!.lead.id).toBe(subject.id);
  });

  test("a machine credential is refused", async () => {
    const subject = await newLead("Credential Subjectname");
    const svc = await world.mk("svc-machine", {
      tenantWideKeys: [KEY]
    });
    const issued = await withTenantOrThrow(
      getHandlerDatabaseClient(),
      world.tenantId,
      (tx) =>
        issueMachineCredential(
          tx,
          world.tenantId,
          world.owner.tenantUserId,
          {
            name: "fixture machine export",
            tenantUserId: svc.tenantUserId,
            allowedPermissionKeys: [KEY],
            allowedWriteActions: [],
            allowedIpCidrs: ["127.0.0.1/32"],
            expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000)
          },
          new Date()
        )
    );

    expect(issued.outcome).toBe("issued");

    if (issued.outcome !== "issued") return;

    const before = await auditCount();
    const res = await exportAs(issued.token, subject.id, undefined, false);

    expect(res.status).toBe(403);
    expect(["INTERACTIVE_SESSION_REQUIRED", "ACCESS_DENIED"]).toContain(
      res.body.error?.code ?? ""
    );
    expect(JSON.stringify(res.body)).not.toContain("Subjectname");
    expect(await auditCount()).toBe(before);
  });

  test("sql/955 seeds the key once, and running it again changes nothing", async () => {
    const sql = admin();
    const migration = readFileSync(
      "sql/955_awcms_crm_leads_subject_export_permission.sql",
      "utf8"
    );
    const rows = async () =>
      (await sql`
        SELECT id FROM awcms_permissions
        WHERE module_key = 'crm_leads' AND activity_code = 'leads'
          AND action = 'subject_export'
      `) as { id: string }[];
    expect(await rows()).toHaveLength(1);
    await sql.unsafe(migration);
    expect(await rows()).toHaveLength(1);
  });
});
