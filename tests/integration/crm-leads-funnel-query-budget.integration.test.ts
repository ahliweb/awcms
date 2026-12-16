/**
 * Query and plan budget of the lead funnel projection (Issue #1681, ADR-0194):
 * the report READ and the incremental REFRESH must cost what they return or
 * change, not what the tenant holds.
 *
 * What is measured:
 *
 *   * the read runs exactly `FUNNEL_READ_STATEMENTS` statements, at ten rows of
 *     projection and at eighteen thousand (an N+1 over cells or pipelines would
 *     grow);
 *   * the read, as the runtime role against 18,000 projection rows with
 *     `enable_seqscan` left ON, reads the projection through its index (no
 *     sequential scan) and touches a few times the rows it returns, although
 *     the table holds years of days and two other pipelines;
 *   * an INCREMENTAL refresh after five new transitions of a tenant with 30,000
 *     of them reads the transition table through its indexes (no sequential
 *     scan) and a small fraction of the table, where a rebuild would read all.
 *
 * Gated on `DATABASE_URL` (harness section Gating).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import {
  getAdminSql,
  getRuntimeSql,
  getWorkerRoleSql,
  integrationEnabled,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase,
  workerRoleActivated
} from "./harness";
import { countExecutedQueries } from "./query-budget";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import {
  FUNNEL_READ_STATEMENTS,
  readLeadFunnel,
  refreshLeadFunnel
} from "../../src/modules/crm-leads/application/lead-funnel";
import { CRM_LEAD_FUNNEL_DEFINITION_VERSION } from "../../src/modules/crm-leads/domain/crm-lead-funnel";

const SMALL = "e1681000-0000-4000-8000-0000000000c1";
const BIG = "e1681000-0000-4000-8000-0000000000c2";
const DAYS = 2_000;
const TRANSITIONS = 30_000;

const pipelines: Record<
  string,
  { id: string; revision: string; lead: string }
> = {};
let userId = "";

async function seedTenant(tenant: string, code: string): Promise<void> {
  const admin = getAdminSql();

  await admin`
    INSERT INTO awcms_tenants (id, tenant_code, tenant_name, status)
    VALUES (${tenant}, ${code}, ${code}, 'active')
  `;
  const profile = (await admin`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${tenant}, 'person', 'Staff') RETURNING id
  `) as { id: string }[];
  const identity = (await admin`
    INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${tenant}, ${profile[0]!.id}, ${`${code}@example.test`}, 'x')
    RETURNING id
  `) as { id: string }[];
  const user = (await admin`
    INSERT INTO awcms_tenant_users (tenant_id, identity_id)
    VALUES (${tenant}, ${identity[0]!.id}) RETURNING id
  `) as { id: string }[];

  userId = user[0]!.id;

  await admin.begin(async (tx) => {
    await tx`SET LOCAL session_replication_role = replica`;

    for (const name of ["one", "two", "three"]) {
      const pipeline = (await tx`
        INSERT INTO awcms_crm_pipelines
          (tenant_id, code, name, time_zone, current_revision_number)
        VALUES (${tenant}, ${`${code}-${name}`}, ${name}, 'Asia/Jakarta', 1)
        RETURNING id
      `) as { id: string }[];
      const revision = (await tx`
        INSERT INTO awcms_crm_pipeline_revisions
          (tenant_id, pipeline_id, revision_number, initial_stage_key,
           definition_hash, published_by)
        VALUES (${tenant}, ${pipeline[0]!.id}, 1, 'new', ${"0".repeat(64)}, ${userId})
        RETURNING id
      `) as { id: string }[];

      for (const [position, category] of [
        "new",
        "working",
        "converted"
      ].entries()) {
        await tx`
          INSERT INTO awcms_crm_pipeline_stages
            (tenant_id, revision_id, stage_key, name, position, category)
          VALUES (${tenant}, ${revision[0]!.id}, ${category}, ${category}, ${position + 1}, ${category})
        `;
      }

      const lead = (await tx`
        INSERT INTO awcms_crm_leads
          (tenant_id, pipeline_id, revision_id, stage_key, stage_category, display_name)
        VALUES (${tenant}, ${pipeline[0]!.id}, ${revision[0]!.id}, 'new', 'new', 'Anchor')
        RETURNING id
      `) as { id: string }[];

      pipelines[`${tenant}:${name}`] = {
        id: pipeline[0]!.id,
        revision: revision[0]!.id,
        lead: lead[0]!.id
      };
    }
  });
}

async function seedProjection(
  tenant: string,
  pipelineNames: string[],
  days: number
) {
  for (const name of pipelineNames) {
    const p = pipelines[`${tenant}:${name}`]!;

    await getAdminSql()`
      INSERT INTO awcms_crm_lead_funnel_daily
        (tenant_id, pipeline_id, revision_id, bucket_day, kind, to_category,
         definition_version, transitions)
      SELECT ${tenant}, ${p.id}, ${p.revision}, date '2026-12-16' - d, k.kind, k.category,
             ${CRM_LEAD_FUNNEL_DEFINITION_VERSION}, 1 + (d % 7)
      FROM generate_series(0, ${days - 1}) AS d,
           (VALUES ('created', 'new'), ('moved', 'working'), ('converted', 'converted'))
             AS k(kind, category)
    `;
  }
}

/**
 * Index entries read and sequential scans of one table, around one piece of
 * work run on a RESERVED connection of `client`: PostgreSQL reports a backend's
 * counters only when that backend flushes them, so the flush must be issued on
 * the connection that did the work.
 */
async function measured<T>(
  table: string,
  client: Bun.SQL,
  work: (connection: Bun.SQL) => Promise<T>
): Promise<{ result: T; reads: number; seqScans: number }> {
  const connection = await client.reserve();
  const observer = await getAdminSql().reserve();

  try {
    const stats = async () => {
      await observer`SELECT pg_stat_clear_snapshot()`;
      const rows = (await observer`
        SELECT
          (SELECT coalesce(sum(idx_tup_read), 0) FROM pg_stat_user_indexes
            WHERE relname = ${table})::bigint AS reads,
          (SELECT coalesce(sum(seq_scan), 0) FROM pg_stat_user_tables
            WHERE relname = ${table})::int AS seq_scans
      `) as { reads: string | number; seq_scans: number }[];

      return rows[0]!;
    };

    await connection`SELECT pg_stat_force_next_flush()`;
    const before = await stats();
    const result = await work(connection);

    await connection`SELECT pg_stat_force_next_flush()`;
    const after = await stats();

    return {
      result,
      reads: Number(after.reads) - Number(before.reads),
      seqScans: after.seq_scans - before.seq_scans
    };
  } finally {
    connection.release();
    observer.release();
  }
}

const window = { from: "2026-11-17", to: "2026-12-16", pipelineId: null };

const suite = integrationEnabled ? describe : describe.skip;

suite("crm_leads funnel projection: query and plan budget (#1681)", () => {
  beforeAll(async () => {
    await setupIntegrationDatabase();
    await resetDatabase();
    await seedTenant(SMALL, "budget-small");
    await seedTenant(BIG, "budget-big");
    await seedProjection(SMALL, ["one"], 1);
    await seedProjection(BIG, ["one", "two", "three"], DAYS);

    const lead = pipelines[`${BIG}:one`]!;

    await getAdminSql().begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`
        INSERT INTO awcms_crm_lead_transitions
          (tenant_id, lead_id, sequence, kind, pipeline_id, revision_id,
           from_stage_key, from_category, to_stage_key, to_category,
           actor_tenant_user_id, occurred_at, recorded_at)
        SELECT ${BIG}, ${lead.lead}, n, 'moved', ${lead.id}, ${lead.revision},
               'new', 'new', 'working', 'working', ${userId},
               timestamptz '2026-12-16 00:00+00' - make_interval(secs => n * 60),
               timestamptz '2026-12-16 00:00+00' - make_interval(secs => n * 60)
        FROM generate_series(1, ${TRANSITIONS}) AS n
      `;
    });

    await getAdminSql()`ANALYZE awcms_crm_lead_funnel_daily`;
    await getAdminSql()`ANALYZE awcms_crm_lead_transitions`;
  });

  afterAll(async () => {
    await teardownIntegrationDatabase();
  });

  test("the read runs a fixed number of statements whatever the projection holds, for one pipeline or all", async () => {
    const counts: number[] = [];

    for (const [tenant, pipelineIds] of [
      [SMALL, null],
      [BIG, null],
      [BIG, [pipelines[`${BIG}:one`]!.id]],
      [BIG, [pipelines[`${BIG}:one`]!.id, pipelines[`${BIG}:two`]!.id]]
    ] as const) {
      const out = await withTenantOrThrow(getRuntimeSql(), tenant, (tx) =>
        countExecutedQueries(tx, (counting) =>
          readLeadFunnel(counting, tenant, window, pipelineIds)
        )
      );

      counts.push(out.queries);
      expect(out.result.definitionVersion).toBe(
        CRM_LEAD_FUNNEL_DEFINITION_VERSION
      );
    }

    expect(counts).toEqual([
      FUNNEL_READ_STATEMENTS,
      FUNNEL_READ_STATEMENTS,
      FUNNEL_READ_STATEMENTS,
      FUNNEL_READ_STATEMENTS
    ]);
  });

  test("a confined read of one pipeline's month reads its index entries, not the 18,000 rows of the table", async () => {
    const one = [pipelines[`${BIG}:one`]!.id];
    const out = await measured(
      "awcms_crm_lead_funnel_daily",
      getRuntimeSql(),
      (db) =>
        withTenantOrThrow(db, BIG, (tx) => readLeadFunnel(tx, BIG, window, one))
    );

    // 30 days x 3 kind/category pairs of one pipeline.
    expect(out.result.cells).toHaveLength(90);
    expect(out.seqScans).toBe(0);
    // The counters are alive (a measurement that reads nothing proves nothing).
    expect(out.reads).toBeGreaterThan(0);
    // Two statements read the same entries (the totals and the cells).
    expect(out.reads).toBeLessThan(90 * 2 * 3 + 200);
  });

  test("an incremental refresh reads the new transitions through the indexes, not the 30,000", async () => {
    if (!workerRoleActivated) {
      if (process.env.CI) throw new Error("awcms_worker is not activated");

      return;
    }

    // The rebuild runs through `measured` as well: its counters are flushed on
    // ITS connection before the incremental pass is measured, so they cannot
    // land inside that window.
    const rebuild = await measured(
      "awcms_crm_lead_transitions",
      getWorkerRoleSql(),
      (db) =>
        withTenantOrThrow(
          db,
          BIG,
          (tx) => refreshLeadFunnel(tx, BIG, { rebuild: true }),
          { workClass: "maintenance" }
        )
    );

    expect(rebuild.result.mode).toBe("rebuild");
    // The contrast the next assertions mean something against: a rebuild reads
    // the whole table (a sequential scan, or every index entry).
    expect(rebuild.seqScans > 0 || rebuild.reads >= TRANSITIONS / 2).toBe(true);

    const p = pipelines[`${BIG}:one`]!;

    await getAdminSql().begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`
        INSERT INTO awcms_crm_lead_transitions
          (tenant_id, lead_id, sequence, kind, pipeline_id, revision_id,
           from_stage_key, from_category, to_stage_key, to_category,
           actor_tenant_user_id, occurred_at, recorded_at)
        SELECT ${BIG}, ${p.lead}, ${TRANSITIONS} + n, 'moved', ${p.id}, ${p.revision},
               'new', 'new', 'working', 'working', ${userId},
               timestamptz '2026-12-16 00:30+00', timestamptz '2026-12-16 00:30+00'
        FROM generate_series(1, 5) AS n
      `;
    });

    const out = await measured(
      "awcms_crm_lead_transitions",
      getWorkerRoleSql(),
      (db) =>
        withTenantOrThrow(db, BIG, (tx) => refreshLeadFunnel(tx, BIG, {}), {
          workClass: "maintenance"
        })
    );

    expect(out.result.mode).toBe("incremental");
    expect(out.result.buckets).toBeGreaterThan(0);
    expect(out.seqScans).toBe(0);
    expect(out.reads).toBeGreaterThan(0);
    // A rebuild reads all 30,005; the pass reads the bucket(s) the new rows are
    // in (one day of the 30,000: about 1,440 of them) plus the newest-first probes.
    expect(out.reads).toBeLessThan(TRANSITIONS / 4);

    const total = (await getAdminSql()`
      SELECT sum(transitions)::int AS n FROM awcms_crm_lead_funnel_daily
      WHERE tenant_id = ${BIG} AND pipeline_id = ${p.id}
        AND kind = 'moved' AND to_category = 'working'
        AND definition_version = ${CRM_LEAD_FUNNEL_DEFINITION_VERSION}
    `) as { n: number }[];

    expect(total[0]!.n).toBe(TRANSITIONS + 5);
  });
});
