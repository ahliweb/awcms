/**
 * Query and plan budget of the lead list filters and the per-stage counts
 * (Issue #1673): the `unassigned` owner filter, the first-source filter and the
 * counts must be decided IN the statement, by an index, and cost what they
 * return, not what the tenant holds.
 *
 * ## What is measured
 *
 * The REAL statements (`listLeads`, `countLeadsByStage`) run as the runtime role
 * against a tenant of 10,040 leads, with `enable_seqscan` left ON, and the
 * statistics collector says what each did:
 *
 * - **no sequential scan** of the leads or the touches table, and
 * - **the index entries read stay within a small multiple of the rows
 *   returned**, although the rows asked for are the OLDEST leads of the biggest
 *   pipeline (so a walk of the created-at index from the newest end, or a scan
 *   of the pipeline's leads that filters afterwards, would read thousands).
 *
 * Before `sql/820` the `unassigned` statements read about the whole pipeline
 * (`awcms_crm_leads_owner_idx` only holds leads that HAVE an owner), which is
 * why the partial index exists; the source filter and the counts needed none.
 * A confined caller's count reads only the covered pipeline's rows (ADR-0181
 * section 5), and a caller who covers nothing runs no statement at all.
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
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import {
  countLeadsByStage,
  listLeads
} from "../../src/modules/crm-leads/application/lead-directory";

const TENANT = "b1673000-0000-4000-8000-000000000001";
const BIG = 6_000;
/** The oldest leads of the big pipeline have no owner; another run of them has a rare first source. */
const UNASSIGNED = 30;
/** Newer unassigned leads of ANOTHER pipeline: a confined caller must not pay for them. */
const UNASSIGNED_OTHER = 300;
const RARE_SOURCE_FROM = 3_001;
const RARE_SOURCE_COUNT = 30;
const SMALL = 40;

let bigPipeline = "";
let smallPipeline = "";
let userId = "";

async function seed(): Promise<void> {
  const admin = getAdminSql();

  await admin`
    INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
    VALUES (${TENANT}, 'filters-budget', 'filters-budget')
  `;
  const profile = (await admin`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${TENANT}, 'person', 'Budget person') RETURNING id
  `) as { id: string }[];
  const identity = (await admin`
    INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${TENANT}, ${profile[0]!.id}, 'filters-budget@example.test', 'x')
    RETURNING id
  `) as { id: string }[];
  const user = (await admin`
    INSERT INTO awcms_tenant_users (tenant_id, identity_id)
    VALUES (${TENANT}, ${identity[0]!.id}) RETURNING id
  `) as { id: string }[];

  userId = user[0]!.id;

  await admin.begin(async (tx) => {
    await tx`SET LOCAL session_replication_role = replica`;

    async function pipeline(code: string) {
      const created = (await tx`
        INSERT INTO awcms_crm_pipelines (tenant_id, code, name, current_revision_number)
        VALUES (${TENANT}, ${code}, ${code}, 1) RETURNING id
      `) as { id: string }[];
      const revision = (await tx`
        INSERT INTO awcms_crm_pipeline_revisions
          (tenant_id, pipeline_id, revision_number, initial_stage_key,
           definition_hash, published_by)
        VALUES (${TENANT}, ${created[0]!.id}, 1, 'new_lead', ${"0".repeat(64)}, ${userId})
        RETURNING id
      `) as { id: string }[];

      await tx`
        INSERT INTO awcms_crm_pipeline_stages
          (tenant_id, revision_id, stage_key, name, position, category)
        VALUES (${TENANT}, ${revision[0]!.id}, 'new_lead', 'New', 1, 'new')
      `;

      return { id: created[0]!.id, revision: revision[0]!.id };
    }

    const big = await pipeline("big");
    const other = await pipeline("other");
    const small = await pipeline("small");

    bigPipeline = big.id;
    smallPipeline = small.id;

    // `n` orders the leads in time, so the oldest ones are n = 1..30 (no owner).
    for (const [p, count, unassignedCount] of [
      [big, BIG, UNASSIGNED],
      [other, 3_000, UNASSIGNED_OTHER],
      [small, SMALL, 0]
    ] as const) {
      await tx`
        INSERT INTO awcms_crm_leads
          (tenant_id, pipeline_id, revision_id, stage_key, stage_category,
           display_name, owner_tenant_user_id, created_at, updated_at)
        SELECT ${TENANT}, ${p.id}, ${p.revision}, 'new_lead', 'new',
               'Budget lead ' || n,
               CASE WHEN n <= ${unassignedCount} THEN NULL ELSE ${userId}::uuid END,
               now() - make_interval(secs => ${count} - n), now()
        FROM generate_series(1, ${count}) AS n
      `;
    }

    // One FIRST touch per lead: `api`, except a run of the big pipeline that
    // came from a website form (a rare first source).
    await tx`
      INSERT INTO awcms_crm_lead_source_touches
        (tenant_id, lead_id, touch_number, source_kind, occurred_at)
      SELECT l.tenant_id, l.id, 1,
             CASE WHEN l.pipeline_id = ${big.id}
                   AND l.display_name IN (
                     SELECT 'Budget lead ' || g
                     FROM generate_series(${RARE_SOURCE_FROM}, ${RARE_SOURCE_FROM + RARE_SOURCE_COUNT - 1}) AS g
                   )
                  THEN 'website_form' ELSE 'api' END,
             l.created_at
      FROM awcms_crm_leads l
      WHERE l.tenant_id = ${TENANT}
    `;
  });
}

/** Index entries read and sequential scans of the two lead tables, around one piece of work. */
async function measured<T>(work: (tx: Bun.TransactionSQL) => Promise<T>) {
  const runtime = await getRuntimeSql().reserve();
  const observer = await getAdminSql().reserve();

  try {
    const stats = async () => {
      await observer`SELECT pg_stat_clear_snapshot()`;
      const rows = (await observer`
        SELECT
          (SELECT coalesce(sum(idx_tup_read), 0) FROM pg_stat_user_indexes
            WHERE relname IN ('awcms_crm_leads', 'awcms_crm_lead_source_touches'))::bigint AS reads,
          (SELECT coalesce(sum(seq_scan), 0) FROM pg_stat_user_tables
            WHERE relname IN ('awcms_crm_leads', 'awcms_crm_lead_source_touches'))::int AS seq_scans
      `) as { reads: string | number; seq_scans: number }[];

      return rows[0]!;
    };

    await runtime`SELECT pg_stat_force_next_flush()`;
    const before = await stats();
    const result = await withTenantOrThrow(runtime, TENANT, work);

    await runtime`SELECT pg_stat_force_next_flush()`;
    const after = await stats();

    return {
      result,
      reads: Number(after.reads) - Number(before.reads),
      seqScans: after.seq_scans - before.seq_scans
    };
  } finally {
    runtime.release();
    observer.release();
  }
}

const baseFilter = {
  pipelineId: null,
  stageCategory: null,
  ownerTenantUserId: null,
  includeDeleted: false,
  cursor: null,
  limit: 100
} as const;

const suite = integrationEnabled ? describe : describe.skip;

suite(
  "crm_leads list filters and stage counts: plan budget (Issue #1673)",
  () => {
    beforeAll(async () => {
      await setupIntegrationDatabase();
      await resetDatabase();
      await seed();
      await getAdminSql()`ANALYZE awcms_crm_leads`;
      await getAdminSql()`ANALYZE awcms_crm_lead_source_touches`;
    });

    afterAll(async () => {
      await teardownIntegrationDatabase();
    });

    test("the unassigned list (a tenant-wide caller, one page) does not scan the table and reads a few times the page, not the tenant", async () => {
      const out = await measured((tx) =>
        listLeads(tx, TENANT, { ...baseFilter, unassigned: true })
      );

      // 330 are unassigned; the page is the newest 100, all of them the other
      // pipeline's (the big pipeline's 30 are the oldest of the tenant).
      expect(out.result.items).toHaveLength(100);
      expect(out.result.items.every((l) => l.ownerTenantUserId === null)).toBe(
        true
      );
      expect(out.result.nextCursor).not.toBeNull();
      expect(out.seqScans).toBe(0);
      expect(out.reads).toBeLessThan(100 * 4 + 40);
    });

    test("the unassigned list of one pipeline (the confined shape) reads its 30, not the other pipeline's newer 300", async () => {
      const out = await measured((tx) =>
        listLeads(tx, TENANT, {
          ...baseFilter,
          unassigned: true,
          pipelineIds: [bigPipeline]
        })
      );

      expect(out.result.items).toHaveLength(UNASSIGNED);
      expect(out.seqScans).toBe(0);
      expect(out.reads).toBeLessThan(UNASSIGNED * 4 + 40);
    });

    test("the first-source filter is a semi-join decided in SQL: a rare source reads about what it returns", async () => {
      const out = await measured((tx) =>
        listLeads(tx, TENANT, { ...baseFilter, sourceKind: "website_form" })
      );

      expect(out.result.items).toHaveLength(RARE_SOURCE_COUNT);
      expect(out.seqScans).toBe(0);
      expect(out.reads).toBeLessThan(RARE_SOURCE_COUNT * 8 + 60);
    });

    test("the unassigned count and the rare-source count read about what they count", async () => {
      const unassigned = await measured((tx) =>
        countLeadsByStage(tx, TENANT, {
          pipelineId: null,
          ownerTenantUserId: null,
          unassigned: true,
          pipelineIds: null
        })
      );
      const unassignedOfOne = await measured((tx) =>
        countLeadsByStage(tx, TENANT, {
          pipelineId: bigPipeline,
          ownerTenantUserId: null,
          unassigned: true,
          pipelineIds: null
        })
      );
      const rare = await measured((tx) =>
        countLeadsByStage(tx, TENANT, {
          pipelineId: null,
          ownerTenantUserId: null,
          sourceKind: "website_form",
          pipelineIds: null
        })
      );

      expect(unassigned.result.total).toBe(UNASSIGNED + UNASSIGNED_OTHER);
      expect(unassigned.seqScans).toBe(0);
      expect(unassigned.reads).toBeLessThan(
        (UNASSIGNED + UNASSIGNED_OTHER) * 4 + 40
      );
      expect(unassignedOfOne.result.total).toBe(UNASSIGNED);
      expect(unassignedOfOne.seqScans).toBe(0);
      expect(unassignedOfOne.reads).toBeLessThan(UNASSIGNED * 4 + 40);
      expect(rare.result.total).toBe(RARE_SOURCE_COUNT);
      expect(rare.seqScans).toBe(0);
      expect(rare.reads).toBeLessThan(RARE_SOURCE_COUNT * 8 + 60);
    });

    test("a confined caller's count reads only the covered pipeline, not the tenant's 10,000 other leads (ADR-0181 section 5)", async () => {
      const out = await measured((tx) =>
        countLeadsByStage(tx, TENANT, {
          pipelineId: null,
          ownerTenantUserId: null,
          pipelineIds: [smallPipeline]
        })
      );

      expect(out.result.total).toBe(SMALL);
      expect(out.seqScans).toBe(0);
      expect(out.reads).toBeLessThan(SMALL * 4 + 40);
    });

    test("a confined caller's name search and its count read only the covered pipeline (Issue #2339)", async () => {
      const listed = await measured((tx) =>
        listLeads(tx, TENANT, {
          ...baseFilter,
          name: "lead 40",
          pipelineIds: [smallPipeline]
        })
      );
      const counted = await measured((tx) =>
        countLeadsByStage(tx, TENANT, {
          pipelineId: null,
          ownerTenantUserId: null,
          name: "lead 40",
          pipelineIds: [smallPipeline]
        })
      );

      expect(listed.result.items.map((l) => l.displayName)).toEqual([
        "Budget lead 40"
      ]);
      expect(counted.result.total).toBe(1);
      for (const out of [listed, counted]) {
        expect(out.seqScans).toBe(0);
        expect(out.reads).toBeLessThan(SMALL * 4 + 40);
      }
    });

    test("why the name search has no index: under RLS an index cannot serve ILIKE (Issue #2339)", async () => {
      // `texticlike` is not leakproof, so PostgreSQL runs it only after the
      // tenant policy, and an index condition would run before it. If a later
      // PostgreSQL version changes this, a trigram index is worth measuring.
      const [row] = (await getAdminSql()`
        SELECT proleakproof FROM pg_proc WHERE oid = 'texticlike(text, text)'::regprocedure
      `) as { proleakproof: boolean }[];

      expect(row!.proleakproof).toBe(false);
    });

    test("a caller who covers nothing runs no statement and gets zeros", async () => {
      const runtime = await getRuntimeSql().reserve();

      try {
        const counted = await withTenantOrThrow(runtime, TENANT, (tx) =>
          countExecutedQueries(tx, (counting) =>
            countLeadsByStage(counting, TENANT, {
              pipelineId: bigPipeline,
              ownerTenantUserId: null,
              pipelineIds: []
            })
          )
        );

        expect(counted.queries).toBe(0);
        expect(counted.result.total).toBe(0);
        expect(counted.result.byCategory.every((row) => row.count === 0)).toBe(
          true
        );
        expect(counted.result.byStage).toEqual([]);
      } finally {
        runtime.release();
      }
    });

    test("the counts cost a constant number of statements, whatever the number of leads (and one more with a named pipeline)", async () => {
      const runtime = await getRuntimeSql().reserve();

      try {
        const run = (pipelineId: string | null) =>
          withTenantOrThrow(runtime, TENANT, (tx) =>
            countExecutedQueries(tx, (counting) =>
              countLeadsByStage(counting, TENANT, {
                pipelineId,
                ownerTenantUserId: null,
                pipelineIds: null
              })
            )
          );
        const all = await run(null);
        const big = await run(bigPipeline);
        const small = await run(smallPipeline);

        // EXECUTED statements (Issue #1830), not composed template literals: the
        // earlier ceiling of 12 counted the SQL fragments the statements are
        // built from, which are never sent. Measured: one statement for every
        // lead of the tenant and two with a named pipeline (the second reads the
        // pipeline's stage catalogue). It depends on the code, never on the
        // data: 6,000 leads and 40 leads cost the same, and a per-stage or
        // per-lead query would break the exact numbers.
        expect(big.queries).toBe(small.queries);
        expect(all.queries).toBe(1);
        expect(big.queries).toBe(2);
        expect(all.result.total).toBe(BIG + 3_000 + SMALL);
        expect(big.result.total).toBe(BIG);
        expect(small.result.total).toBe(SMALL);
        expect(big.result.byStage).toEqual([
          { stageKey: "new_lead", stageCategory: "new", count: BIG }
        ]);
      } finally {
        runtime.release();
      }
    });
  }
);
