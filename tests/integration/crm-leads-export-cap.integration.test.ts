/**
 * The row cap of the lead CSV export (Issue #1675): at most 5,000 rows, and a
 * longer result is REFUSED, never silently cut.
 *
 * Own file because it seeds 5,001 leads with one set-based statement (the
 * budget-test pattern of `crm-leads-list-filters-budget`), which the behaviour
 * file does not need.
 *
 *   * 5,001 matching leads -> `422 EXPORT_TOO_LARGE` with `details.maxRows`, a
 *     JSON error and no CSV, and NO audit row (nothing left the system);
 *   * a filter that narrows the result under the cap -> `200`;
 *   * exactly 5,000 matching leads -> `200` with 5,000 data rows.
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
import { LEAD_EXPORT_MAX_ROWS } from "../../src/modules/crm-leads/application/lead-export";
import { GET as exportLeads } from "../../src/pages/api/v1/crm-leads/leads/export";

const fx = createCrmFixture("export-cap-1675");
const { call } = fx;

type World = Awaited<ReturnType<typeof fx.buildBase>>;

let world: World;

const download = (query = "") =>
  call(exportLeads, {
    path: `${BASE}/leads/export`,
    query,
    token: world.owner.token
  });
const auditRows = async () =>
  (
    (await fx.admin()`
    SELECT count(*)::int AS n FROM awcms_audit_events
    WHERE action = 'crm_leads.leads.export'
  `) as { n: number }[]
  )[0]!.n;

const suite = integrationEnabled ? describe : describe.skip;

suite("crm_leads CSV export cap (Issue #1675)", () => {
  beforeAll(async () => {
    if (!(await ensureHandlerDatabaseReady())) return;

    useCrmEnv();
    await resetHandlerDatabase();
    world = await fx.buildBase("export-cap-1675");

    const revision = (await fx.admin()`
      SELECT r.id FROM awcms_crm_pipeline_revisions r
      WHERE r.tenant_id = ${world.tenantId} AND r.pipeline_id = ${world.pipe.wide}
      ORDER BY r.revision_number DESC LIMIT 1
    `) as { id: string }[];

    // 5,000 leads in the wide pipeline, 1 more (through the API) in office A's.
    // Set-based rows are written with the integrity triggers off, as the budget
    // tests do; the export only reads them.
    await fx.admin().begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`
        INSERT INTO awcms_crm_leads
          (tenant_id, pipeline_id, revision_id, stage_key, stage_category,
           display_name, created_at, updated_at)
        SELECT ${world.tenantId}, ${world.pipe.wide}, ${revision[0]!.id},
               'new', 'new', 'Cap lead ' || n,
               now() - make_interval(secs => 6000 - n), now()
        FROM generate_series(1, ${LEAD_EXPORT_MAX_ROWS}) AS n
      `;
    });
    await fx.lead(world.owner.token, world.pipe.a, "The 5,001st", null);
  });

  afterAll(async () => {
    restoreCrmEnv();
    await teardownHandlerDatabase();
  });

  test("more than 5,000 leads is refused as too large, not truncated, and not audited", async () => {
    const before = await auditRows();
    const res = await download();

    expect(res.status).toBe(422);
    expect(res.response.headers.get("content-type")).toContain("json");
    expect((res.body as any).error.code).toBe("EXPORT_TOO_LARGE");
    expect((res.body as any).error.details).toEqual({
      maxRows: LEAD_EXPORT_MAX_ROWS
    });
    expect(await auditRows()).toBe(before);
  });

  test("a filter that brings the result under the cap is served", async () => {
    const res = await download(`pipelineId=${world.pipe.a}`);

    expect(res.status).toBe(200);
    expect((res.body as unknown as string).split("\r\n")).toHaveLength(3);
  });

  test("exactly 5,000 leads is served in full", async () => {
    const res = await download(`pipelineId=${world.pipe.wide}`);

    expect(res.status).toBe(200);

    const lines = (res.body as unknown as string).split("\r\n");

    // header + 5,000 rows + the empty tail after the final CRLF
    expect(lines).toHaveLength(LEAD_EXPORT_MAX_ROWS + 2);
    expect(await auditRows()).toBeGreaterThan(0);
  });
});
