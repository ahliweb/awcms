/**
 * `crm_leads.leads.anonymize` through the REAL handlers and chokepoint against a
 * real PostgreSQL (Issue #1868, ADR-0141, ADR-0058, ADR-0181).
 *
 *  - a holder of `leads.delete` WITHOUT the new key is refused the erasure
 *    (`403 ACCESS_DENIED`), uniformly for a known, an unknown and a foreign id;
 *  - a holder of the new key with NO enrolled factor is refused
 *    `403 MFA_ENROLMENT_REQUIRED` before the id is looked up;
 *  - an enrolled holder on a fresh session erases; soft delete stays on `delete`;
 *  - sql/960 grants the key only to roles that already held `leads.delete`.
 *
 * Gated on `DATABASE_URL` (harness section Gating).
 */
import { readFileSync } from "node:fs";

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
import { prepareErasureSession, RAW_SESSION_HEADER } from "./erasure-session";
import { POST as anonymizeLead } from "../../src/pages/api/v1/crm-leads/leads/[id]/anonymize";
import { DELETE as deleteLead } from "../../src/pages/api/v1/crm-leads/leads/[id]/index";

const fx = createCrmFixture("anon-perm-1868");
const { call, shape, admin } = fx;
const WITHOUT_ANONYMIZE = ALL_PERMISSIONS.filter(
  (key) => key !== "crm_leads.leads.anonymize"
);
const WITHOUT_DELETE = ALL_PERMISSIONS.filter(
  (key) => key !== "crm_leads.leads.delete"
);

type World = Awaited<ReturnType<typeof fx.buildBase>> & {
  deleteOnly: Caller;
  unenrolled: Caller;
  eraser: Caller;
  eraserNoDelete: Caller;
};

let world: World;
let savedMfa: string | undefined;

const erase = (token: string, id: string, key?: string) =>
  call(anonymizeLead, {
    method: "POST",
    path: `${BASE}/leads/${id}/anonymize`,
    params: { id },
    token,
    headers: { [RAW_SESSION_HEADER]: "1" },
    ...(key ? { idempotencyKey: key } : {})
  });
const status = async (id: string) =>
  (
    (await admin()`SELECT status FROM awcms_crm_leads WHERE id = ${id}`) as {
      status: string;
    }[]
  )[0]!.status;
const newLead = (name: string, pipeline = world.pipe.a) =>
  fx.lead(world.owner.token, pipeline, name, null);

const suite = integrationEnabled ? describe : describe.skip;

suite("crm_leads.leads.anonymize (Issue #1868)", () => {
  beforeAll(async () => {
    if (!(await ensureHandlerDatabaseReady())) return;

    useCrmEnv();
    savedMfa = process.env.AUTH_MFA_ENABLED;
    process.env.AUTH_MFA_ENABLED = "true";
    await resetHandlerDatabase();

    const base = await fx.buildBase("anon-perm");

    world = {
      ...base,
      deleteOnly: await base.mk("delete-only", {
        tenantWideKeys: WITHOUT_ANONYMIZE
      }),
      unenrolled: await base.mk("unenrolled", {
        tenantWideKeys: ALL_PERMISSIONS
      }),
      eraser: await base.mk("eraser", { tenantWideKeys: ALL_PERMISSIONS }),
      eraserNoDelete: await base.mk("eraser-nodelete", {
        tenantWideKeys: WITHOUT_DELETE
      })
    };

    await prepareErasureSession(world.deleteOnly.token);
    await prepareErasureSession(world.eraser.token);
    await prepareErasureSession(world.eraserNoDelete.token);
  });

  afterAll(async () => {
    restoreCrmEnv();
    if (savedMfa === undefined) delete process.env.AUTH_MFA_ENABLED;
    else process.env.AUTH_MFA_ENABLED = savedMfa;
    await teardownHandlerDatabase();
  });

  test("an enrolled, fresh holder of leads.delete WITHOUT leads.anonymize is refused, uniformly for known, foreign-scope and unknown ids", async () => {
    const known = await newLead("Known");
    const wide = await newLead("Wide", world.pipe.wide);
    const key = `deny-${crypto.randomUUID()}`;
    const answers = [
      await erase(world.deleteOnly.token, known.id, key),
      await erase(world.deleteOnly.token, wide.id),
      await erase(world.deleteOnly.token, crypto.randomUUID())
    ];

    for (const answer of answers) {
      expect(answer.status).toBe(403);
      expect(answer.body.error?.code).toBe("ACCESS_DENIED");
    }

    expect(new Set(answers.map((a) => JSON.stringify(shape(a)))).size).toBe(1);
    expect(await status(known.id)).not.toBe("anonymized");

    const stored = (await admin()`
      SELECT 1 FROM awcms_idempotency_keys WHERE idempotency_key = ${key}
    `) as unknown[];

    expect(stored).toHaveLength(0);
  });

  test("an UNENROLLED holder of the new key is refused MFA_ENROLMENT_REQUIRED before the id matters", async () => {
    const known = await newLead("Unenrolled known");
    const answers = [
      await erase(world.unenrolled.token, known.id),
      await erase(world.unenrolled.token, crypto.randomUUID())
    ];

    for (const answer of answers) {
      expect(answer.status).toBe(403);
      expect(answer.body.error?.code).toBe("MFA_ENROLMENT_REQUIRED");
    }

    expect(new Set(answers.map((a) => JSON.stringify(shape(a)))).size).toBe(1);
    expect(await status(known.id)).not.toBe("anonymized");
  });

  test("an enrolled holder on a fresh session erases the lead", async () => {
    const lead = await newLead("Erase me");
    const res = await erase(world.eraser.token, lead.id);

    expect(res.status).toBe(200);
    expect(await status(lead.id)).toBe("anonymized");
  });

  test("the erasure does not need leads.delete, and the soft delete does not need leads.anonymize", async () => {
    const lead = await newLead("No delete key");

    expect((await erase(world.eraserNoDelete.token, lead.id)).status).toBe(200);

    const other = await newLead("Soft delete");
    const soft = await call(deleteLead, {
      method: "DELETE",
      path: `${BASE}/leads/${other.id}`,
      params: { id: other.id },
      token: world.deleteOnly.token,
      headers: { "if-match": `"${other.version}"` }
    });

    expect(soft.status).toBe(200);
    expect(await status(other.id)).not.toBe("anonymized");

    const third = await newLead("Soft delete denied");
    const refused = await call(deleteLead, {
      method: "DELETE",
      path: `${BASE}/leads/${third.id}`,
      params: { id: third.id },
      token: world.eraserNoDelete.token,
      headers: { "if-match": `"${third.version}"` }
    });

    expect(refused.status).toBe(403);
  });

  test("sql/960 grants the key only to live roles that already held leads.delete, and is idempotent", async () => {
    const sql = admin();
    const tenantId = world.tenantId;
    const perm = async (action: string) =>
      (
        (await sql`
          SELECT id FROM awcms_permissions
          WHERE module_key = 'crm_leads' AND activity_code = 'leads'
            AND action = ${action}
        `) as { id: string }[]
      )[0]!.id;
    const [del, read, anon] = [
      await perm("delete"),
      await perm("read"),
      await perm("anonymize")
    ];
    const mkRole = async (code: string, perms: string[], deleted = false) => {
      const role = (await sql`
        INSERT INTO awcms_roles (tenant_id, role_code, role_name, deleted_at)
        VALUES (${tenantId}, ${code}, ${code},
                ${deleted ? sql`now()` : null}) RETURNING id
      `) as { id: string }[];

      for (const p of perms) {
        await sql`
          INSERT INTO awcms_role_permissions (tenant_id, role_id, permission_id)
          VALUES (${tenantId}, ${role[0]!.id}, ${p})
        `;
      }

      return role[0]!.id;
    };
    const holdsDelete = await mkRole("seed-del", [del]);
    const readOnly = await mkRole("seed-read", [read]);
    const goneRole = await mkRole("seed-gone", [del], true);
    const migration = readFileSync(
      "sql/960_awcms_crm_leads_anonymize_permission.sql",
      "utf8"
    );
    const grants = async (role: string) =>
      (
        (await sql`
          SELECT count(*)::int AS n FROM awcms_role_permissions
          WHERE role_id = ${role} AND permission_id = ${anon}
        `) as { n: number }[]
      )[0]!.n;

    await sql.unsafe(migration);
    expect(await grants(holdsDelete)).toBe(1);
    expect(await grants(readOnly)).toBe(0);
    expect(await grants(goneRole)).toBe(0);

    const total = async () =>
      (
        (await sql`
          SELECT count(*)::int AS n FROM awcms_role_permissions
          WHERE permission_id = ${anon}
        `) as { n: number }[]
      )[0]!.n;
    const before = await total();

    await sql.unsafe(migration);
    expect(await total()).toBe(before);
  });
});
