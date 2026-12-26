/**
 * Revealing ONE contact point of ONE lead (Issue #2336, ADR-0153 addendum of
 * 26 December 2026), through the REAL route handler against a real PostgreSQL,
 * with real logins.
 *
 * What this proves:
 *
 *   * AC1: a holder of `leads.read` AND `contact_points.reveal` gets the value,
 *     and the audit row names the person, the contact point and the lead and
 *     never the value; without the audit row there is no value;
 *   * AC2: an unknown id, another tenant's lead, a lead outside the caller's
 *     scope, a deleted or anonymised lead, a revoked or erased contact point
 *     and a contact point of another lead are ONE answer: same bytes, same
 *     headers, same statements;
 *   * AC3: 30 attempts in 60 minutes per person really refuse the next one
 *     (`429`), also when they run at the same time, and the refusal is recorded;
 *   * what counts as an attempt and what does not, and the table's isolation.
 *
 * Gated on `DATABASE_URL` (harness section Gating).
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test
} from "bun:test";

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
import { resetRateLimitForTests } from "../../src/lib/security/rate-limit";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { setLogSink } from "../../src/lib/logging/logger";
import {
  resetMetricsPortForTests,
  setMetricsPort
} from "../../src/lib/observability/metrics-port";
import { crmLeadsModule } from "../../src/modules/crm-leads/module";
import {
  loadColumnTypes,
  loadUniqueColumns,
  runSubjectErasure
} from "../../src/modules/data-lifecycle/application/subject-data-executor";
import { resolveSubject } from "../../src/modules/data-lifecycle/application/subject-request-service";
import { buildSubjectPlan } from "../../src/modules/data-lifecycle/domain/subject-data-plan";
import { issueMachineCredential } from "../../src/modules/identity-access/application/machine-credential-directory";
import { POST as revealContact } from "../../src/pages/api/v1/crm-leads/leads/[id]/contact-points/[contactPointId]/reveal";
import {
  DELETE as deleteLead,
  PATCH as patchLead
} from "../../src/pages/api/v1/crm-leads/leads/[id]/index";
import { POST as anonymizeLead } from "../../src/pages/api/v1/crm-leads/leads/[id]/anonymize";
import { POST as convertLead } from "../../src/pages/api/v1/crm-leads/leads/[id]/conversions";
import { POST as moveLead } from "../../src/pages/api/v1/crm-leads/leads/[id]/move";
import { POST as createLead } from "../../src/pages/api/v1/crm-leads/leads/index";
import { POST as mergeLeads } from "../../src/pages/api/v1/crm-leads/leads/merge";

const fx = createCrmFixture("contact-reveal-2336");
const { call, shape, admin } = fx;

const LIMIT = 30;
const WINDOW_SECONDS = 3600;
const EMAIL = "reveal.me@example.com";
const PHONE = "+6281200002336";
const REVEAL_ACTION = "crm_leads.contact_point.reveal";
const REFUSED_ACTION = "crm_leads.contact_point.reveal_refused";
const REFUSED_METRIC = "crm_lead_contact_reveal_refused_total";
const READ = "crm_leads.leads.read";
const REVEAL = "crm_leads.contact_points.reveal";

type LeadRef = { id: string; version: number; points: string[] };

let world: Awaited<ReturnType<typeof fx.buildBase>>;
let person: Caller;
let userCount = 0;

const reveal = (token: string, leadId: string, contactPointId: string) =>
  call(revealContact, {
    method: "POST",
    path: `${BASE}/leads/${leadId}/contact-points/${contactPointId}/reveal`,
    params: { id: leadId, contactPointId },
    token,
    idempotencyKey: null
  });

/** A fresh person who may read and reveal, tenant-wide unless told otherwise. */
const newPerson = (
  spec: Parameters<typeof world.mk>[1] = { tenantWideKeys: [READ, REVEAL] }
) => world.mk(`reveal-${(userCount += 1)}`, spec);

async function makeLead(
  pipelineId: string,
  contactPoints: unknown[] = [{ kind: "email", value: EMAIL }],
  displayName = "Reveal Subject"
): Promise<LeadRef> {
  const res = await call(createLead, {
    method: "POST",
    path: `${BASE}/leads`,
    body: {
      pipelineId,
      displayName,
      contactPoints,
      source: { kind: "manual" }
    },
    token: world.owner.token
  });

  expect([200, 201], JSON.stringify(res.body)).toContain(res.status);

  const rows = (await admin()`
    SELECT id FROM awcms_crm_lead_contact_points
    WHERE lead_id = ${res.body.data.id} ORDER BY kind, id
  `) as { id: string }[];

  return {
    id: res.body.data.id,
    version: res.body.data.version,
    points: rows.map((row) => row.id)
  };
}

const budgetRow = async (caller: Caller) =>
  (
    (await admin()`
      SELECT COALESCE(cardinality(attempted_at), 0) AS attempts,
             refusal_audited_at
      FROM awcms_crm_lead_contact_reveal_budgets
      WHERE tenant_id = ${world.tenantId}
        AND tenant_user_id = ${caller.tenantUserId}
    `) as { attempts: number; refusal_audited_at: Date | null }[]
  )[0] ?? { attempts: 0, refusal_audited_at: null };

const attemptsOf = async (caller: Caller) => (await budgetRow(caller)).attempts;

/** `count` attempts, the oldest `oldestAgeSeconds` ago and the rest one second apart. */
async function fillBudget(
  caller: Caller,
  count: number,
  oldestAgeSeconds = 600
): Promise<void> {
  await admin()`
    INSERT INTO awcms_crm_lead_contact_reveal_budgets
      (tenant_id, tenant_user_id, attempted_at)
    SELECT ${world.tenantId}, ${caller.tenantUserId},
           array_agg(now() - make_interval(secs => ${oldestAgeSeconds}::int - n)
                     ORDER BY n)
    FROM generate_series(0, ${count}::int - 1) AS n
    ON CONFLICT (tenant_id, tenant_user_id)
      DO UPDATE SET attempted_at = excluded.attempted_at,
                    refusal_audited_at = NULL
  `;
}

const auditRows = async (action: string, caller: Caller) =>
  (await admin()`
    SELECT severity, resource_type, resource_id::text AS resource_id,
           attributes, message, to_jsonb(e)::text AS text
    FROM awcms_audit_events e
    WHERE action = ${action} AND actor_tenant_user_id = ${caller.tenantUserId}
    ORDER BY created_at
  `) as {
    severity: string;
    resource_type: string;
    resource_id: string | null;
    attributes: Record<string, unknown>;
    message: string;
    text: string;
  }[];

/** A change the runtime refuses to make, for a state only a fault could produce. */
const forge = (work: (tx: Bun.TransactionSQL) => Promise<unknown>) =>
  admin().begin(async (tx) => {
    await tx`SET LOCAL session_replication_role = replica`;
    await work(tx);
  });

/**
 * The statements one request EXECUTES, in order, as their SQL text without
 * values. The pool the route itself uses is wrapped for the duration, so nothing
 * the route does inside its transaction is out of sight.
 *
 * The stamp of the session's last use is left out: it is written at most once
 * per interval, so whether a request writes it depends on the clock and not on
 * the ids that were asked for.
 */
async function statementsOf(work: () => Promise<unknown>): Promise<string[]> {
  const pool = getHandlerDatabaseClient() as unknown as {
    begin: (...args: unknown[]) => unknown;
  };
  const original = pool.begin;
  const seen: string[] = [];
  const text = (args: unknown[]) =>
    ((args[0] as string[] | undefined) ?? []).join("?").replace(/\s+/g, " ");
  const recording = (tx: Bun.TransactionSQL) =>
    new Proxy(tx, {
      apply(target, thisArg, args) {
        const query = Reflect.apply(
          target as unknown as (...a: unknown[]) => unknown,
          thisArg,
          args
        ) as { then?: (...a: unknown[]) => unknown };

        if (typeof query?.then !== "function") return query;

        const then = query.then.bind(query);
        let counted = false;

        query.then = (...thenArgs: unknown[]) => {
          if (!counted) {
            counted = true;
            const statement = text(args);

            if (!statement.includes("SET last_seen_at = now()")) {
              seen.push(statement);
            }
          }

          return then(...thenArgs);
        };

        return query;
      }
    });

  pool.begin = (...args: unknown[]) => {
    const fn = args[args.length - 1] as (tx: Bun.TransactionSQL) => unknown;

    return original.call(pool, ...args.slice(0, -1), (tx: Bun.TransactionSQL) =>
      fn(recording(tx))
    );
  };

  try {
    await work();
  } finally {
    pool.begin = original;
  }

  return seen;
}

const suite = integrationEnabled ? describe : describe.skip;

suite("crm_leads contact reveal (Issue #2336)", () => {
  beforeAll(async () => {
    if (!(await ensureHandlerDatabaseReady())) return;

    useCrmEnv();
    await resetHandlerDatabase();
    world = await fx.buildBase("contact-reveal-2336");
  });

  beforeEach(async () => {
    // Every test logs a new person in, more often than one address may.
    resetRateLimitForTests();
    person = await newPerson();
  });

  afterEach(() => {
    setLogSink(null);
    resetMetricsPortForTests();
    useRings();
  });

  afterAll(async () => {
    restoreCrmEnv();
    await teardownHandlerDatabase();
  });

  let rings: string | undefined;

  function useRings(value?: string) {
    if (value === undefined) {
      if (rings !== undefined) process.env.CRM_LEADS_ENCRYPTION_KEYS = rings;
      rings = undefined;

      return;
    }

    rings ??= process.env.CRM_LEADS_ENCRYPTION_KEYS;
    process.env.CRM_LEADS_ENCRYPTION_KEYS = value;
  }

  describe("AC1: the value, for a holder, with its audit row", () => {
    test("every kind is answered with exactly the fields of the contract, and is not cacheable", async () => {
      const lead = await makeLead(world.pipe.wide, [
        { kind: "email", value: EMAIL },
        { kind: "phone", value: PHONE },
        { kind: "platform_id", platform: "telegram", value: "tg-2336" }
      ]);
      const expected = [
        { kind: "email", platform: null, value: EMAIL },
        { kind: "phone", platform: null, value: PHONE },
        { kind: "platform_id", platform: "telegram", value: "tg-2336" }
      ];

      for (const [index, point] of expected.entries()) {
        const res = await reveal(person.token, lead.id, lead.points[index]!);

        expect(res.status, JSON.stringify(res.body)).toBe(200);
        expect(res.body.data).toEqual({
          contactPointId: lead.points[index],
          leadId: lead.id,
          ...point
        });
        expect(res.response.headers.get("cache-control")).toBe("no-store");
        expect(res.response.headers.get("pragma")).toBe("no-cache");
      }
    });

    test("one warning audit row names the person, the contact point and the lead; the value is stored and logged nowhere", async () => {
      const logged: unknown[] = [];

      setLogSink((entry) => logged.push(entry));

      const lead = await makeLead(world.pipe.wide, [
        { kind: "email", value: "only.here@example.com" }
      ]);
      const res = await reveal(person.token, lead.id, lead.points[0]!);

      expect(res.body.data!.value).toBe("only.here@example.com");

      const rows = await auditRows(REVEAL_ACTION, person);

      expect(rows).toHaveLength(1);
      expect(rows[0]!.severity).toBe("warning");
      expect(rows[0]!.resource_id).toBe(lead.points[0]!);
      expect(rows[0]!.attributes).toEqual({ leadId: lead.id, kind: "email" });

      const decisions = (await admin()`
        SELECT to_jsonb(t)::text AS row FROM awcms_abac_decision_logs t
        UNION ALL
        SELECT to_jsonb(t)::text FROM awcms_crm_lead_contact_reveal_budgets t
      `) as { row: string }[];
      const everywhere = [
        await persistedText(),
        decisions.map((entry) => entry.row).join("\n"),
        JSON.stringify(logged)
      ].join("\n");

      expect(everywhere).not.toContain("only.here");
    });

    test("when the audit row cannot be written there is no value, and the attempt is rolled back", async () => {
      const lead = await makeLead(world.pipe.wide);

      await admin().unsafe(`
        CREATE FUNCTION crm_reveal_audit_fault_2336() RETURNS trigger
        LANGUAGE plpgsql AS $f$
        BEGIN
          IF NEW.action = '${REVEAL_ACTION}' THEN
            RAISE EXCEPTION 'audit fault for the test';
          END IF;
          RETURN NEW;
        END; $f$;
        CREATE TRIGGER crm_reveal_audit_fault_2336
          BEFORE INSERT ON awcms_audit_events
          FOR EACH ROW EXECUTE FUNCTION crm_reveal_audit_fault_2336();
      `);

      let answer = "";

      try {
        const res = await reveal(person.token, lead.id, lead.points[0]!);

        expect(res.status).toBeGreaterThanOrEqual(500);
        answer = JSON.stringify(res.body);
      } catch (error) {
        answer = String(error);
      } finally {
        await admin().unsafe(`
          DROP TRIGGER crm_reveal_audit_fault_2336 ON awcms_audit_events;
          DROP FUNCTION crm_reveal_audit_fault_2336();
        `);
      }

      expect(answer).not.toBe("");
      expect(answer).not.toContain(EMAIL);
      expect(await attemptsOf(person)).toBe(0);
    });

    test("a merged and a converted lead are still answered: their person can still be reached", async () => {
      const survivor = await makeLead(world.pipe.wide, [], "Survivor");
      const absorbed = await makeLead(world.pipe.wide, undefined, "Absorbed");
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

      expect(merged.status, JSON.stringify(merged.body)).toBe(201);
      expect(
        (await reveal(person.token, absorbed.id, absorbed.points[0]!)).body.data
      ).toMatchObject({ leadId: absorbed.id, value: EMAIL });

      const lead = await makeLead(world.pipe.wide, undefined, "Converted");
      const moved = await call(moveLead, {
        method: "POST",
        path: `${BASE}/leads/${lead.id}/move`,
        params: { id: lead.id },
        body: { expectedVersion: lead.version, toStageKey: "contacted" },
        token: world.owner.token
      });

      expect(moved.status, JSON.stringify(moved.body)).toBe(200);

      const converted = await call(convertLead, {
        method: "POST",
        path: `${BASE}/leads/${lead.id}/conversions`,
        params: { id: lead.id },
        body: {
          mode: "authority_confirmed",
          expectedVersion: moved.body.data.version,
          externalCustomerRef: "cust-2336",
          evidenceRef: "invoice-2336"
        },
        token: world.owner.token
      });

      expect(converted.status, JSON.stringify(converted.body)).toBe(201);
      expect(
        (await reveal(person.token, lead.id, lead.points[0]!)).body.data
      ).toMatchObject({ value: EMAIL });
    });
  });

  describe("who may", () => {
    test("without contact_points.reveal the answer is 403 and nothing is counted", async () => {
      const lead = await makeLead(world.pipe.wide);
      const reader = await newPerson({
        tenantWideKeys: ALL_PERMISSIONS.filter((key) => key !== REVEAL)
      });
      const res = await reveal(reader.token, lead.id, lead.points[0]!);

      expect(res.status).toBe(403);
      expect(res.body.error!.code).toBe("ACCESS_DENIED");
      expect(await attemptsOf(reader)).toBe(0);
    });

    // The rollback switch of ADR-0181 makes the scope decision answer yes for
    // everybody, so `leads.read` must be asked for on its own as well.
    describe.each([
      ["with the scope enforced", undefined],
      ["with the scope switched off", "false"]
    ])("%s", (_name, enforced) => {
      beforeEach(() => {
        if (enforced !== undefined) {
          process.env.CRM_LEADS_SCOPE_ENFORCED = enforced;
        }
      });

      afterEach(() => {
        delete process.env.CRM_LEADS_SCOPE_ENFORCED;
      });

      test("contact_points.reveal alone is 403, the same for every id, and nothing is counted", async () => {
        const lead = await makeLead(world.pipe.wide);
        const revealer = await newPerson({ tenantWideKeys: [REVEAL] });
        const res = await reveal(revealer.token, lead.id, lead.points[0]!);
        const unknown = await reveal(
          revealer.token,
          crypto.randomUUID(),
          crypto.randomUUID()
        );

        expect(res.status, JSON.stringify(res.body)).toBe(403);
        expect(res.body.error!.code).toBe("ACCESS_DENIED");
        expect(shape(unknown)).toEqual(shape(res));
        expect(await attemptsOf(revealer)).toBe(0);
        expect(await auditRows(REVEAL_ACTION, revealer)).toHaveLength(0);
      });

      test("a holder of both keys gets the value, counted and audited", async () => {
        const lead = await makeLead(world.pipe.wide);
        const res = await reveal(person.token, lead.id, lead.points[0]!);

        expect(res.status, JSON.stringify(res.body)).toBe(200);
        expect(res.body.data).toMatchObject({ value: EMAIL });
        expect(await attemptsOf(person)).toBe(1);
        expect(await auditRows(REVEAL_ACTION, person)).toHaveLength(1);
      });
    });

    test("either key held only for one office limits the reveal to that office", async () => {
      const inside = await makeLead(world.pipe.a);
      const outside = await makeLead(world.pipe.b);

      for (const [wide, activity, action] of [
        [REVEAL, "leads", "read"],
        [READ, "contact_points", "reveal"]
      ] as const) {
        const mixed = await newPerson({ tenantWideKeys: [wide] });
        const role = (await admin()`
          INSERT INTO awcms_roles (tenant_id, role_code, role_name)
          VALUES (${world.tenantId}, ${`one-office-${action}`}, 'One office')
          RETURNING id
        `) as { id: string }[];

        await admin()`
          INSERT INTO awcms_role_permissions (tenant_id, role_id, permission_id)
          SELECT ${world.tenantId}, ${role[0]!.id}, id FROM awcms_permissions
          WHERE module_key = 'crm_leads' AND activity_code = ${activity}
            AND action = ${action}
        `;
        await admin()`
          INSERT INTO awcms_access_policies
            (tenant_id, subject_type, tenant_user_id, role_id, scope_type,
             scope_id)
          VALUES (${world.tenantId}, 'tenant_user', ${mixed.tenantUserId},
                  ${role[0]!.id}, 'office', ${world.office.a})
        `;

        const seen = await reveal(mixed.token, inside.id, inside.points[0]!);
        const refused = await reveal(
          mixed.token,
          outside.id,
          outside.points[0]!
        );
        const unknown = await reveal(
          mixed.token,
          crypto.randomUUID(),
          crypto.randomUUID()
        );

        expect(seen.status, `${action}: ${JSON.stringify(seen.body)}`).toBe(
          200
        );
        expect(refused.status, action).toBe(404);
        expect(shape(refused)).toEqual(shape(unknown));
      }
    });

    test("a machine credential is refused by the guard, before anything is counted", async () => {
      const lead = await makeLead(world.pipe.wide);
      const issued = await withTenantOrThrow(
        getHandlerDatabaseClient(),
        world.tenantId,
        (tx) =>
          issueMachineCredential(
            tx,
            world.tenantId,
            world.owner.tenantUserId,
            {
              name: "reveal machine",
              tenantUserId: person.tenantUserId,
              allowedPermissionKeys: ["crm_leads.leads.create"],
              allowedWriteActions: ["create"],
              allowedIpCidrs: ["127.0.0.1/32"],
              expiresAt: new Date(Date.now() + 60 * 60 * 1000)
            },
            new Date()
          )
      );

      if (issued.outcome !== "issued") throw new Error(issued.outcome);

      const res = await reveal(issued.token, lead.id, lead.points[0]!);

      expect(res.status).toBe(403);
      expect(res.body.error!.code).toBe("ACCESS_DENIED");
      expect(await attemptsOf(person)).toBe(0);

      const denied = (await admin()`
        SELECT to_jsonb(t)::text AS row FROM awcms_abac_decision_logs t
        WHERE decision = 'deny' AND activity_code = 'contact_points'
      `) as { row: string }[];

      expect(denied.map((entry) => entry.row).join("\n")).toContain(
        "machine_credential_write_forbidden"
      );
    });
  });

  describe("AC2: every miss is one answer", () => {
    test("same status, bytes and headers whatever the reason, and each one is an attempt", async () => {
      const sql = admin();
      const lead = await makeLead(world.pipe.wide);
      const other = await makeLead(world.pipe.wide);
      const deleted = await makeLead(world.pipe.wide);
      const anonymised = await makeLead(world.pipe.wide);
      const revoked = await makeLead(world.pipe.wide);
      const erased = await makeLead(world.pipe.wide);
      const tombstone = await makeLead(world.pipe.wide);
      const moved = await makeLead(world.pipe.wide);

      const removed = await call(deleteLead, {
        method: "DELETE",
        path: `${BASE}/leads/${deleted.id}`,
        params: { id: deleted.id },
        headers: { "if-match": `"${deleted.version}"` },
        token: world.owner.token
      });
      const gone = await call(anonymizeLead, {
        method: "POST",
        path: `${BASE}/leads/${anonymised.id}/anonymize`,
        params: { id: anonymised.id },
        token: world.owner.token
      });
      const patched = await call(patchLead, {
        method: "PATCH",
        path: `${BASE}/leads/${revoked.id}`,
        params: { id: revoked.id },
        body: {
          expectedVersion: revoked.version,
          revokeContactPointIds: revoked.points
        },
        token: world.owner.token
      });

      expect(removed.status, JSON.stringify(removed.body)).toBe(200);
      expect(gone.status, JSON.stringify(gone.body)).toBe(200);
      expect(patched.status, JSON.stringify(patched.body)).toBe(200);

      // States the runtime never leaves behind; each reaches ONE condition alone.
      await forge(async (tx) => {
        await tx`
          UPDATE awcms_crm_lead_contact_points
          SET erased_at = now(), value_encrypted = NULL, value_hash = NULL,
              value_masked = NULL
          WHERE id = ${erased.points[0]!}
        `;
        await tx`
          UPDATE awcms_crm_leads
          SET status = 'anonymized', anonymized_at = now(), display_name = NULL
          WHERE id = ${tombstone.id}
        `;
      });

      const foreignTenant = crypto.randomUUID();

      await sql`
        INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
        VALUES (${foreignTenant}, 'reveal-foreign', 'Foreign')
      `;
      await forge(async (tx) => {
        await tx`
          UPDATE awcms_crm_leads SET tenant_id = ${foreignTenant}
          WHERE id = ${moved.id}
        `;
        await tx`
          UPDATE awcms_crm_lead_contact_points SET tenant_id = ${foreignTenant}
          WHERE lead_id = ${moved.id}
        `;
      });

      const cases: Record<string, [string, string]> = {
        "unknown lead": [crypto.randomUUID(), crypto.randomUUID()],
        "unknown contact point": [lead.id, crypto.randomUUID()],
        "contact point of another lead": [lead.id, other.points[0]!],
        "deleted lead": [deleted.id, deleted.points[0]!],
        "anonymised lead": [anonymised.id, anonymised.points[0]!],
        "anonymised lead whose contact point is still there": [
          tombstone.id,
          tombstone.points[0]!
        ],
        "revoked contact point": [revoked.id, revoked.points[0]!],
        "erased contact point": [erased.id, erased.points[0]!],
        "lead of another tenant": [moved.id, moved.points[0]!]
      };
      const answers: Record<string, unknown> = {};

      for (const [name, [leadId, contactPointId]] of Object.entries(cases)) {
        const res = await reveal(person.token, leadId, contactPointId);

        expect({ name, status: res.status }).toEqual({ name, status: 404 });
        expect(res.response.headers.get("cache-control")).toBe("no-store");
        answers[name] = shape(res);
      }

      for (const [name, answer] of Object.entries(answers)) {
        expect({ name, answer }).toEqual({
          name,
          answer: answers["unknown lead"]
        });
      }

      expect(await attemptsOf(person)).toBe(Object.keys(cases).length);
      expect(await auditRows(REVEAL_ACTION, person)).toHaveLength(0);
    });

    test("a confined caller gets the same answer for a lead outside the scope, for a tenant-wide pipeline and for no lead", async () => {
      const covered = await makeLead(world.pipe.a);
      const outside = await makeLead(world.pipe.b);
      const wide = await makeLead(world.pipe.wide);
      const confined = await newPerson({
        tenantWideKeys: [READ, REVEAL],
        assignments: [{ officeId: world.office.a }]
      });

      expect(
        (await reveal(confined.token, covered.id, covered.points[0]!)).status
      ).toBe(200);

      const unknown = shape(
        await reveal(confined.token, crypto.randomUUID(), crypto.randomUUID())
      );

      expect(unknown.status).toBe(404);

      for (const lead of [outside, wide]) {
        expect(
          shape(await reveal(confined.token, lead.id, lead.points[0]!))
        ).toEqual(unknown);
      }
    });

    test("the statements do not tell the misses apart: the same ones, in the same order", async () => {
      const outside = await makeLead(world.pipe.b);
      const wide = await makeLead(world.pipe.wide);
      const covered = await makeLead(world.pipe.a);
      const confined = await newPerson({
        tenantWideKeys: [READ, REVEAL],
        assignments: [{ officeId: world.office.a }]
      });
      const trace = (caller: Caller, leadId: string, contactPointId: string) =>
        statementsOf(() => reveal(caller.token, leadId, contactPointId));
      // The first request of a session warms nothing in the database, but let
      // it create the budget row, so every measured one takes the same path.
      await reveal(confined.token, covered.id, covered.points[0]!);
      await reveal(person.token, covered.id, covered.points[0]!);

      const confinedUnknown = await trace(
        confined,
        crypto.randomUUID(),
        crypto.randomUUID()
      );

      expect(confinedUnknown.length).toBeGreaterThan(5);
      expect(
        confinedUnknown.filter((text) =>
          text.includes("awcms_crm_lead_contact_points")
        )
      ).toHaveLength(1);
      expect(await trace(confined, outside.id, outside.points[0]!)).toEqual(
        confinedUnknown
      );
      expect(await trace(confined, wide.id, wide.points[0]!)).toEqual(
        confinedUnknown
      );

      // Both decisions looked the lead up, whatever the first one said.
      expect(
        confinedUnknown.filter((text) =>
          text.includes("SELECT p.scope_type, p.scope_id")
        )
      ).toHaveLength(2);

      const deleted = await makeLead(world.pipe.wide);
      const revoked = await makeLead(world.pipe.wide);
      const anonymised = await makeLead(world.pipe.wide);

      await forge(async (tx) => {
        await tx`
          UPDATE awcms_crm_leads SET deleted_at = now() WHERE id = ${deleted.id}
        `;
        await tx`
          UPDATE awcms_crm_lead_contact_points SET revoked_at = now()
          WHERE id = ${revoked.points[0]!}
        `;
        await tx`
          UPDATE awcms_crm_leads
          SET status = 'anonymized', anonymized_at = now(), display_name = NULL
          WHERE id = ${anonymised.id}
        `;
      });

      const wideUnknown = await trace(
        person,
        crypto.randomUUID(),
        crypto.randomUUID()
      );

      expect(wideUnknown.length).toBeGreaterThan(5);

      for (const lead of [deleted, revoked, anonymised]) {
        // The session's stamp falls due between two of the requests.
        await admin()`
          UPDATE awcms_sessions SET last_seen_at = now() - interval '10 minutes'
        `;
        expect(await trace(person, lead.id, lead.points[0]!)).toEqual(
          wideUnknown
        );
      }
    });
  });

  describe("AC3: 30 attempts per person in 60 minutes", () => {
    test("30 are answered, the 31st is refused and recorded once, the 32nd adds no second record", async () => {
      const counted: { name: string; labels: unknown }[] = [];

      setMetricsPort({
        incrementCounter: (name, labels) => counted.push({ name, labels }),
        observeHistogram() {},
        setGauge() {}
      });

      const lead = await makeLead(world.pipe.wide);

      for (let index = 0; index < LIMIT; index += 1) {
        const res = await reveal(person.token, lead.id, lead.points[0]!);

        expect({ index, status: res.status }).toEqual({ index, status: 200 });
      }

      for (let index = 0; index < 2; index += 1) {
        const res = await reveal(person.token, lead.id, lead.points[0]!);

        expect(res.status).toBe(429);
        expect(res.body.error!.code).toBe("RATE_LIMITED");
        expect(res.response.headers.get("cache-control")).toBe("no-store");
        expect(JSON.stringify(res.body)).not.toContain(EMAIL);
      }

      expect(await auditRows(REVEAL_ACTION, person)).toHaveLength(LIMIT);
      expect(await attemptsOf(person)).toBe(LIMIT);

      const refusals = await auditRows(REFUSED_ACTION, person);

      expect(refusals).toHaveLength(1);
      expect(refusals[0]!.severity).toBe("warning");
      expect(refusals[0]!.attributes).toEqual({
        limit: LIMIT,
        windowSec: WINDOW_SECONDS
      });
      // What was asked for is not a fact the refused person may plant.
      expect(refusals[0]!.text).not.toContain(lead.id);
      expect(refusals[0]!.text).not.toContain(lead.points[0]!);

      expect(
        counted.filter((entry) => entry.name === REFUSED_METRIC)
      ).toHaveLength(2);
    });

    test("at the limit an id that names nothing is refused like a real one", async () => {
      const lead = await makeLead(world.pipe.wide);

      await fillBudget(person, LIMIT);

      const real = await reveal(person.token, lead.id, lead.points[0]!);
      const unknown = await reveal(
        person.token,
        crypto.randomUUID(),
        crypto.randomUUID()
      );

      expect(real.status).toBe(429);
      expect(unknown.status).toBe(429);
      expect(unknown.body).toEqual(real.body);
    });

    test("a refusal of one person does not touch another", async () => {
      const lead = await makeLead(world.pipe.wide);
      const colleague = await newPerson();

      await fillBudget(person, LIMIT);

      expect(
        (await reveal(person.token, lead.id, lead.points[0]!)).status
      ).toBe(429);
      expect(
        (await reveal(colleague.token, lead.id, lead.points[0]!)).status
      ).toBe(200);
    });

    test("Retry-After is when the oldest attempt leaves the hour, and an attempt older than that no longer counts", async () => {
      const lead = await makeLead(world.pipe.wide);

      await fillBudget(person, LIMIT, 3000);

      const refused = await reveal(person.token, lead.id, lead.points[0]!);
      const retryAfter = Number(refused.response.headers.get("retry-after"));

      expect(refused.status).toBe(429);
      expect(retryAfter).toBeGreaterThan(WINDOW_SECONDS - 3000 - 30);
      expect(retryAfter).toBeLessThanOrEqual(WINDOW_SECONDS - 3000);

      // The two oldest are now past the hour: two attempts are free, no more.
      await fillBudget(person, LIMIT, WINDOW_SECONDS + 2);
      await admin()`
        UPDATE awcms_crm_lead_contact_reveal_budgets
        SET attempted_at = ARRAY(
          SELECT CASE WHEN n <= 2 THEN t ELSE t + interval '10 minutes' END
          FROM unnest(attempted_at) WITH ORDINALITY AS a(t, n) ORDER BY n)
        WHERE tenant_user_id = ${person.tenantUserId}
      `;

      const statuses: number[] = [];

      for (let index = 0; index < 3; index += 1) {
        statuses.push(
          (await reveal(person.token, lead.id, lead.points[0]!)).status
        );
      }

      expect(statuses).toEqual([200, 200, 429]);
    });

    test("40 requests at the same time give exactly 30 answers", async () => {
      const lead = await makeLead(world.pipe.wide);
      const statuses: number[] = [];
      let left = 40;

      // Five at a time: more could answer `503 DATABASE_BUSY`, which is not the
      // refusal under test.
      await Promise.all(
        Array.from({ length: 5 }, async () => {
          while (left > 0) {
            left -= 1;
            statuses.push(
              (await reveal(person.token, lead.id, lead.points[0]!)).status
            );
          }
        })
      );

      expect(statuses.filter((status) => status === 200)).toHaveLength(LIMIT);
      expect(statuses.filter((status) => status === 429)).toHaveLength(
        40 - LIMIT
      );
      expect(await auditRows(REVEAL_ACTION, person)).toHaveLength(LIMIT);
      expect(await auditRows(REFUSED_ACTION, person)).toHaveLength(1);
    });

    test("the next refusal is recorded again once an hour has passed", async () => {
      const lead = await makeLead(world.pipe.wide);

      await fillBudget(person, LIMIT);
      await reveal(person.token, lead.id, lead.points[0]!);
      await admin()`
        UPDATE awcms_crm_lead_contact_reveal_budgets
        SET refusal_audited_at = refusal_audited_at - interval '59 minutes'
        WHERE tenant_user_id = ${person.tenantUserId}
      `;
      await reveal(person.token, lead.id, lead.points[0]!);
      expect(await auditRows(REFUSED_ACTION, person)).toHaveLength(1);

      await admin()`
        UPDATE awcms_crm_lead_contact_reveal_budgets
        SET refusal_audited_at = refusal_audited_at - interval '2 minutes'
        WHERE tenant_user_id = ${person.tenantUserId}
      `;
      await reveal(person.token, lead.id, lead.points[0]!);
      expect(await auditRows(REFUSED_ACTION, person)).toHaveLength(2);
    });

    test("a request that is refused before the lookup is not an attempt: a switched-off deployment, missing keys, a malformed id", async () => {
      const lead = await makeLead(world.pipe.wide);

      process.env.CRM_LEADS_ENABLED = "false";

      const off = await reveal(person.token, "not-a-uuid", "not-a-uuid");

      process.env.CRM_LEADS_ENABLED = "true";
      useRings("");

      const noKeys = await reveal(person.token, "not-a-uuid", "not-a-uuid");

      useRings();

      const badLead = await reveal(person.token, "not-a-uuid", lead.points[0]!);
      const badPoint = await reveal(person.token, lead.id, "not-a-uuid");

      expect([off.status, off.body.error!.code]).toEqual([
        503,
        "CRM_LEADS_DISABLED"
      ]);
      expect([noKeys.status, noKeys.body.error!.code]).toEqual([
        503,
        "KEY_RING_UNAVAILABLE"
      ]);
      expect(badLead.status).toBe(400);
      expect(badPoint.status).toBe(400);
      expect(await attemptsOf(person)).toBe(0);
    });

    test("a value that cannot be decrypted is a 500 that keeps the attempt, records no disclosure and names no value", async () => {
      const logged: { event?: string; message?: string }[] = [];
      const lead = await makeLead(world.pipe.wide);
      const wrongKey = Buffer.from(
        Array.from({ length: 32 }, (_, index) => (index * 11 + 5) % 251)
      ).toString("base64");

      setLogSink((entry) => logged.push(entry as never));
      useRings(`k1:${wrongKey}`);

      const res = await reveal(person.token, lead.id, lead.points[0]!);

      expect(res.status).toBe(500);
      expect(res.body.error!.code).toBe("DECRYPTION_FAILED");
      expect(res.response.headers.get("cache-control")).toBe("no-store");
      expect(await attemptsOf(person)).toBe(1);
      expect(await auditRows(REVEAL_ACTION, person)).toHaveLength(0);

      const lines = logged
        .map((entry) => JSON.stringify(entry))
        .filter((line) => line.includes("reveal_decrypt_failed"));

      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain(lead.points[0]!);
      expect(lines[0]).not.toContain(EMAIL);
      expect(lines[0]).not.toContain(wrongKey);
    });
  });

  describe("the attempts table", () => {
    const TABLE = "awcms_crm_lead_contact_reveal_budgets";

    test("the runtime role reads, adds and changes rows and cannot remove one; the worker holds nothing", async () => {
      const rows = (await admin()`
        SELECT r.role, p.privilege,
               has_table_privilege(r.role, ${TABLE}, p.privilege) AS held
        FROM unnest(ARRAY['awcms_app', 'awcms_worker']) AS r(role)
        CROSS JOIN unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE',
                                'TRUNCATE']) AS p(privilege)
      `) as { role: string; privilege: string; held: boolean }[];

      expect(
        rows
          .filter((row) => row.held)
          .map((row) => `${row.role}:${row.privilege}`)
          .sort()
      ).toEqual(["awcms_app:INSERT", "awcms_app:SELECT", "awcms_app:UPDATE"]);
    });

    test("another tenant sees no row and cannot write one for this tenant", async () => {
      await fillBudget(person, 3);

      const other = crypto.randomUUID();
      const asApp = <T>(
        tenantId: string,
        work: (tx: Bun.TransactionSQL) => Promise<T>
      ) =>
        admin().begin(async (tx) => {
          await tx`SELECT set_config('app.current_tenant_id', ${tenantId}, true)`;
          await tx`SET LOCAL ROLE awcms_app`;

          return work(tx);
        });
      const count = async (tx: Bun.TransactionSQL) =>
        (
          (await tx`
            SELECT count(*)::int AS n FROM awcms_crm_lead_contact_reveal_budgets
            WHERE tenant_user_id = ${person.tenantUserId}
          `) as { n: number }[]
        )[0]!.n;

      expect(await asApp(world.tenantId, count)).toBe(1);
      expect(await asApp(other, count)).toBe(0);

      let refusal = "";

      try {
        await asApp(
          other,
          (tx) => tx`
            INSERT INTO awcms_crm_lead_contact_reveal_budgets
              (tenant_id, tenant_user_id)
            VALUES (${world.tenantId}, ${world.owner.tenantUserId})
          `
        );
      } catch (error) {
        refusal = String((error as Error).message);
      }

      expect(refusal).toContain("row-level security");
    });

    test("the erasure of the person empties both columns and keeps the row, and asking again still works", async () => {
      await fillBudget(person, 5);
      await admin()`
        UPDATE awcms_crm_lead_contact_reveal_budgets
        SET refusal_audited_at = now()
        WHERE tenant_user_id = ${person.tenantUserId}
      `;

      const { skippedColumns } = await withTenantOrThrow(
        getHandlerDatabaseClient(),
        world.tenantId,
        async (tx) => {
          const descriptors = (crmLeadsModule.subjectData ?? []).filter(
            (entry) =>
              entry.tableName === "awcms_crm_lead_contact_reveal_budgets"
          );
          const resolution = await resolveSubject(
            tx,
            world.tenantId,
            person.tenantUserId
          );

          expect(descriptors).toHaveLength(1);
          if (!resolution.resolved) throw new Error("subject did not resolve");

          const plan = buildSubjectPlan(descriptors, {
            ...resolution.subject,
            tenantId: world.tenantId
          });
          const tables = plan.entries.map((entry) => entry.tableName);

          return runSubjectErasure(
            tx,
            world.tenantId,
            plan,
            await loadColumnTypes(tx, tables),
            await loadUniqueColumns(tx, tables),
            { revokedByTenantUserId: world.owner.tenantUserId }
          );
        }
      );
      const rows = (await admin()`
        SELECT attempted_at, refusal_audited_at
        FROM awcms_crm_lead_contact_reveal_budgets
        WHERE tenant_user_id = ${person.tenantUserId}
      `) as Record<string, unknown>[];

      expect(skippedColumns).toEqual([]);
      expect(rows).toEqual([{ attempted_at: null, refusal_audited_at: null }]);

      const lead = await makeLead(world.pipe.wide);

      expect(
        (await reveal(person.token, lead.id, lead.points[0]!)).status
      ).toBe(200);
      expect(await attemptsOf(person)).toBe(1);
    });

    test("more than 30 attempts cannot be stored, whoever writes them", async () => {
      let refusal = "";

      try {
        await fillBudget(person, LIMIT + 1);
      } catch (error) {
        refusal = String((error as Error).message);
      }

      expect(refusal).toContain("attempted_at_check");
    });
  });
});
