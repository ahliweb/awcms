/**
 * Query and plan budget of the confined lead list (Issue #1739, ADR-0181
 * section 6): what confinement costs must follow the caller's held scopes, not
 * the number of leads.
 *
 * ## What is measured
 *
 * - **Statement count.** `coveredPipelineIds` plus the page query for a
 *   confined caller, on a tenant with 25 leads and on one with 3,000+ (same
 *   held scopes, same covered pipelines): the SAME number of statements. A
 *   post-filter, or one decision per lead, would make the second larger.
 * - **It grows only with held scopes.** One held scope costs less than three,
 *   and the difference is the per-scope price, not a function of the leads.
 * - **A tenant-wide caller adds one confinement probe and nothing else.**
 * - **The plan, of the statement the list really runs.** The real
 *   `listLeads` runs as the runtime role against a table where the covered
 *   pipeline's leads are the OLDEST (so a walk of the tenant-wide created-at
 *   index would have to read every newer lead of other scopes first) with
 *   `enable_seqscan` left ON, and the statistics collector says what it did:
 *   no sequential scan of the leads table, and the index entries read stay
 *   within a small multiple of the covered rows, not of the tenant's.
 *
 * Gated on `DATABASE_URL` (harness section Gating).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import {
  getAdminSql,
  getRuntimeSql,
  integrationEnabled,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase
} from "./harness";
import { countExecutedQueries } from "./query-budget";
import { hashSessionToken } from "../../src/lib/auth/session-token";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { listLeads } from "../../src/modules/crm-leads/application/lead-directory";
import {
  coveredPipelineIds,
  leadScopeActorFor,
  MAX_COVERED_PIPELINES
} from "../../src/modules/crm-leads/application/lead-scope";
import { CRM_LEADS_GUARDS } from "../../src/modules/crm-leads/domain/crm-leads-constants";

type Shape = {
  tenant: string;
  code: string;
  heldOffices: number;
  /** Leads in each HELD pipeline (the oldest ones). */
  coveredLeadsEach: number;
  /** Leads in each of the two pipelines the caller does not hold (the newest). */
  otherLeadsEach: number;
};

const SMALL: Shape = {
  tenant: "b1739000-0000-4000-8000-000000000001",
  code: "budget-small",
  heldOffices: 3,
  coveredLeadsEach: 5,
  otherLeadsEach: 5
};
const LARGE: Shape = {
  tenant: "b1739000-0000-4000-8000-000000000002",
  code: "budget-large",
  heldOffices: 3,
  coveredLeadsEach: 5,
  otherLeadsEach: 1_500
};
const ONE_HELD: Shape = {
  tenant: "b1739000-0000-4000-8000-000000000003",
  code: "budget-one",
  heldOffices: 1,
  coveredLeadsEach: 5,
  otherLeadsEach: 1_500
};
const WIDE: Shape = {
  tenant: "b1739000-0000-4000-8000-000000000004",
  code: "budget-wide",
  heldOffices: 0,
  coveredLeadsEach: 5,
  otherLeadsEach: 1_500
};
/** The plan test: THREE covered pipelines of 30 old leads each under 3,000 newer ones. */
const PLAN: Shape = {
  tenant: "b1739000-0000-4000-8000-000000000005",
  code: "budget-plan",
  heldOffices: 3,
  coveredLeadsEach: 30,
  otherLeadsEach: 1_500
};

const MANY = (n: number, id: number): Shape => ({
  tenant: `b1739000-0000-4000-8000-0000000001${String(id).padStart(2, "0")}`,
  code: `budget-many-${n}`,
  heldOffices: n,
  coveredLeadsEach: 1,
  otherLeadsEach: 1
});
const PROBES = [MANY(10, 10), MANY(30, 30), MANY(60, 60)];

const tokens = new Map<string, { token: string; tenantUserId: string }>();

async function seed(shape: Shape): Promise<void> {
  const admin = getAdminSql();
  const { tenant } = shape;

  await admin`
    INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
    VALUES (${tenant}, ${shape.code}, ${shape.code})
  `;
  const profile = (await admin`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${tenant}, 'person', 'Budget person') RETURNING id
  `) as { id: string }[];
  const identity = (await admin`
    INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${tenant}, ${profile[0]!.id}, ${`${shape.code}@example.test`}, 'x')
    RETURNING id
  `) as { id: string }[];
  const tenantUser = (await admin`
    INSERT INTO awcms_tenant_users (tenant_id, identity_id)
    VALUES (${tenant}, ${identity[0]!.id}) RETURNING id
  `) as { id: string }[];
  const tenantUserId = tenantUser[0]!.id;
  const token = `budget-${shape.code}-${Math.random().toString(36).slice(2)}`;

  await admin`
    INSERT INTO awcms_sessions
      (tenant_id, identity_id, token_hash, expires_at, assurance_level, last_authenticated_at)
    VALUES (${tenant}, ${identity[0]!.id}, ${hashSessionToken(token)},
            now() + interval '8 hours', 'aal1', now())
  `;
  tokens.set(tenant, { token, tenantUserId });

  // `crm_leads.leads.read`, held TENANT-WIDE.
  const role = (await admin`
    INSERT INTO awcms_roles (tenant_id, role_code, role_name)
    VALUES (${tenant}, 'reader', 'Reader') RETURNING id
  `) as { id: string }[];
  const permission = (await admin`
    SELECT id FROM awcms_permissions
    WHERE module_key = 'crm_leads' AND activity_code = 'leads' AND action = 'read'
  `) as { id: string }[];

  await admin`
    INSERT INTO awcms_role_permissions (tenant_id, role_id, permission_id)
    VALUES (${tenant}, ${role[0]!.id}, ${permission[0]!.id})
  `;
  await admin`
    INSERT INTO awcms_access_policies
      (tenant_id, subject_type, tenant_user_id, role_id, scope_type, scope_id)
    VALUES (${tenant}, 'tenant_user', ${tenantUserId}, ${role[0]!.id}, 'tenant', ${tenant})
  `;

  // Offices: the held ones, one the caller does not hold, one for the wide pipeline.
  const offices: string[] = [];

  for (let index = 0; index < shape.heldOffices + 1; index += 1) {
    const office = (await admin`
      INSERT INTO awcms_offices (tenant_id, office_code, office_name)
      VALUES (${tenant}, ${`o${index}`}, ${`Office ${index}`}) RETURNING id
    `) as { id: string }[];

    offices.push(office[0]!.id);
  }

  for (let index = 0; index < shape.heldOffices; index += 1) {
    await admin`
      INSERT INTO awcms_business_scope_assignments
        (tenant_id, tenant_user_id, scope_type, scope_id,
         granted_by_tenant_user_id, effective_from)
      VALUES (${tenant}, ${tenantUserId}, 'office', ${offices[index]!},
              ${tenantUserId}, now() - interval '1 minute')
    `;
  }

  // Pipelines: one per held office (covered), one in the office not held, one
  // with no scope. Leads are bulk-inserted, with the older ones in the covered
  // pipelines, so the planner cannot get the covered ones by walking the
  // tenant-wide created-at order from the newest end.
  await admin.begin(async (tx) => {
    await tx`SET LOCAL session_replication_role = replica`;

    const pipelines: {
      id: string;
      revision: string;
      leads: number;
      age: number;
    }[] = [];

    async function pipeline(
      code: string,
      scope: string | null,
      leads: number,
      age: number
    ) {
      const created = (await tx`
        INSERT INTO awcms_crm_pipelines
          (tenant_id, code, name, scope_type, scope_id, current_revision_number)
        VALUES (${tenant}, ${code}, ${code},
                ${scope === null ? null : "office"}, ${scope}, 1)
        RETURNING id
      `) as { id: string }[];
      const revision = (await tx`
        INSERT INTO awcms_crm_pipeline_revisions
          (tenant_id, pipeline_id, revision_number, initial_stage_key,
           definition_hash, published_by)
        VALUES (${tenant}, ${created[0]!.id}, 1, 'new_lead', ${"0".repeat(64)}, ${tenantUserId})
        RETURNING id
      `) as { id: string }[];

      await tx`
        INSERT INTO awcms_crm_pipeline_stages
          (tenant_id, revision_id, stage_key, name, position, category)
        VALUES (${tenant}, ${revision[0]!.id}, 'new_lead', 'New', 1, 'new')
      `;
      pipelines.push({
        id: created[0]!.id,
        revision: revision[0]!.id,
        leads,
        age
      });
    }

    for (let index = 0; index < shape.heldOffices; index += 1) {
      await pipeline(
        `held-${index}`,
        offices[index]!,
        shape.coveredLeadsEach,
        2_000
      );
    }

    await pipeline(
      "other-scoped",
      offices[shape.heldOffices]!,
      shape.otherLeadsEach,
      0
    );
    await pipeline("other-wide", null, shape.otherLeadsEach, 0);

    for (const p of pipelines) {
      await tx`
        INSERT INTO awcms_crm_leads
          (tenant_id, pipeline_id, revision_id, stage_key, stage_category,
           display_name, created_at, updated_at)
        SELECT ${tenant}, ${p.id}, ${p.revision}, 'new_lead', 'new',
               'Budget lead ' || n,
               now() - make_interval(secs => ${p.age} + (${p.leads} - n)),
               now()
        FROM generate_series(1, ${p.leads}) AS n
      `;
    }
  });
}

type Counted = { queries: number; items: number; ids: string[] | null };

async function listAsConfined(shape: Shape): Promise<Counted> {
  const { token, tenantUserId } = tokens.get(shape.tenant)!;
  const now = new Date();
  const out = await withTenantOrThrow(getRuntimeSql(), shape.tenant, (tx) =>
    countExecutedQueries(tx, async (counting) => {
      const actor = leadScopeActorFor({
        tx: counting,
        tenantId: shape.tenant,
        tokenHash: hashSessionToken(token),
        auth: { context: { tenantUserId } } as never,
        now,
        request: new Request("http://localhost/budget"),
        clientAddress: "127.0.0.1"
      });
      const pipelineIds = await coveredPipelineIds(
        actor,
        CRM_LEADS_GUARDS.readLeads
      );
      const page = await listLeads(counting, shape.tenant, {
        pipelineId: null,
        stageCategory: null,
        ownerTenantUserId: null,
        includeDeleted: false,
        pipelineIds,
        cursor: null,
        limit: 100
      });

      return { items: page.items.length, ids: pipelineIds };
    })
  );

  return { queries: out.queries, ...out.result };
}

const suite = integrationEnabled ? describe : describe.skip;

suite(
  "crm_leads confined list: query and plan budget (Issue #1739, ADR-0181 section 6)",
  () => {
    beforeAll(async () => {
      await setupIntegrationDatabase();
      await resetDatabase();

      for (const shape of [SMALL, LARGE, ONE_HELD, WIDE, PLAN, ...PROBES]) {
        await seed(shape);
      }

      await getAdminSql()`ANALYZE awcms_crm_leads`;
    });

    afterAll(async () => {
      await teardownIntegrationDatabase();
    });

    test("a caller holding more scopes than the cap pays for at most MAX_COVERED_PIPELINES decisions (Issue #1820 M2)", async () => {
      const ten = await listAsConfined(PROBES[0]!);
      const thirty = await listAsConfined(PROBES[1]!);
      const sixty = await listAsConfined(PROBES[2]!);

      // Under the cap every scope is covered; over it the list is truncated.
      expect(ten.ids).toHaveLength(10);
      expect(thirty.ids).toHaveLength(MAX_COVERED_PIPELINES);
      expect(sixty.ids).toHaveLength(MAX_COVERED_PIPELINES);
      // Measured as EXECUTED statements: 401, 2,501 and 4,841 (the composed
      // counts quoted in `MAX_COVERED_PIPELINES` are 420, 2,535 and 4,875). The
      // decisions stop at the cap, so the 60-scope caller costs the same number
      // of DECISIONS as the 30-scope one (each decision still re-resolves every
      // held scope: about twice the statements, never twice-plus-quadratic).
      expect(ten.queries).toBeLessThanOrEqual(430);
      expect(thirty.queries).toBeLessThanOrEqual(2_650);
      expect(sixty.queries).toBeLessThanOrEqual(5_100);
      expect(sixty.queries).toBeLessThan(thirty.queries * 2.2);
    }, 120_000);

    test("the statement count of a confined list does not grow with the number of leads", async () => {
      const small = await listAsConfined(SMALL);
      const large = await listAsConfined(LARGE);

      // Same covered pipelines, same rows on the page; the large tenant holds
      // 120x the leads.
      expect(small.items).toBe(15);
      expect(large.items).toBe(15);
      expect(large.queries).toBe(small.queries);
      // Measured as EXECUTED statements (Issue #1830; the earlier figure, 75,
      // counted composed template literals, fragments included): 65 for three
      // held scopes (each scope's decision is a full chokepoint call and
      // re-resolves the caller's facts). A ceiling, not a target: it moves only
      // with the held scopes.
      expect(large.queries).toBeLessThanOrEqual(70);
    });

    test("it grows only with the held scopes: one costs less than three, by a per-scope price", async () => {
      const one = await listAsConfined(ONE_HELD);
      const three = await listAsConfined(LARGE);

      expect(one.items).toBe(5);
      expect(three.queries).toBeGreaterThan(one.queries);
      // Measured (executed): 23 -> 65. Two more scopes cost two more decisions
      // (each of which also re-resolves one more fact: the price of keeping
      // every scope question at the chokepoint), and nothing that depends on the
      // leads.
      expect(three.queries - one.queries).toBeLessThanOrEqual(2 * 22);
    });

    test("a tenant-wide caller pays for the confinement probe and runs the page query unfiltered", async () => {
      const wide = await listAsConfined(WIDE);

      // No held scope: tenant-wide (the key is held tenant-wide), so `null`
      // means no predicate and the page is full.
      expect(wide.ids).toBeNull();
      expect(wide.items).toBe(100);
      // Probe, grant check, page query, contact-point read: measured 4 EXECUTED
      // statements. The earlier ceiling (10) counted the fragments the page
      // statement is composed of, which Issue #1673 added so a partial index can
      // see the predicates as literals; they are never sent (Issue #1830). It
      // depends on the code and not on the 100 rows of the page: an N+1 would
      // blow through it.
      expect(wide.queries).toBeLessThanOrEqual(5);
    });

    test("the real page statement does not scan the table and reads few index entries although the covered leads are the oldest", async () => {
      const { token, tenantUserId } = tokens.get(PLAN.tenant)!;
      const admin = getAdminSql();
      const runtime = await getRuntimeSql().reserve();
      const observer = await admin.reserve();

      try {
        // The covered ids are resolved first (their own cost is the test above).
        const pipelineIds = await withTenantOrThrow(
          runtime,
          PLAN.tenant,
          (tx) =>
            coveredPipelineIds(
              leadScopeActorFor({
                tx,
                tenantId: PLAN.tenant,
                tokenHash: hashSessionToken(token),
                auth: { context: { tenantUserId } } as never,
                now: new Date(),
                request: new Request("http://localhost/plan"),
                clientAddress: "127.0.0.1"
              }),
              CRM_LEADS_GUARDS.readLeads
            )
        );

        expect(pipelineIds).toHaveLength(3);

        const stats = async () => {
          await observer`SELECT pg_stat_clear_snapshot()`;
          const rows = (await observer`
          SELECT
            (SELECT coalesce(sum(idx_tup_read), 0) FROM pg_stat_user_indexes
              WHERE relname = 'awcms_crm_leads')::bigint AS reads,
            (SELECT seq_scan FROM pg_stat_user_tables
              WHERE relname = 'awcms_crm_leads')::int AS seq_scans
        `) as { reads: string | number; seq_scans: number }[];

          return rows[0]!;
        };

        await runtime`SELECT pg_stat_force_next_flush()`;
        const before = await stats();
        const page = await withTenantOrThrow(runtime, PLAN.tenant, (tx) =>
          listLeads(tx, PLAN.tenant, {
            pipelineId: null,
            stageCategory: null,
            ownerTenantUserId: null,
            includeDeleted: false,
            pipelineIds,
            cursor: null,
            limit: 100
          })
        );

        await runtime`SELECT pg_stat_force_next_flush()`;
        const after = await stats();
        const reads = Number(after.reads) - Number(before.reads);

        // Every covered lead, and only those, are on the page.
        expect(page.items).toHaveLength(3 * PLAN.coveredLeadsEach);
        expect(after.seq_scans - before.seq_scans).toBe(0);
        // The tenant holds 3,090 leads; the covered ones are the oldest. Walking
        // the tenant-wide created-at index from the newest end would read ~3,000
        // entries before the first covered one. The leading `(tenant_id,
        // pipeline_id, ...)` of the existing `awcms_crm_leads_pipeline_category_idx`
        // serves `pipeline_id = ANY(...)`, so no new index is needed (ADR-0181
        // section 6: add one ONLY if this test shows the need).
        expect(reads).toBeLessThan(3 * PLAN.coveredLeadsEach * 4 + 20);
      } finally {
        runtime.release();
        observer.release();
      }
    });
  }
);
