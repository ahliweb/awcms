/**
 * `GET /api/v1/crm-leads/reports/funnel` through the REAL route handler against
 * a real PostgreSQL, with REAL logins (Issue #1681, ADR-0194, ADR-0181).
 *
 * What this proves:
 *
 *   * `reports.read` is seeded and ENFORCED: a person who may read leads but
 *     does not hold it is refused (`403`);
 *   * every response names its `definitionVersion` and `asOf` (`null` before the
 *     first refresh), and its figures are the ones of the projection;
 *   * CONFINEMENT (ADR-0181 section 5): a caller confined to one office is
 *     answered from that office's pipeline ONLY: never another office's figures,
 *     never a tenant-wide pipeline, never a tenant-wide total; the figures of
 *     the three scopes differ, so a leak could not hide;
 *   * a confined caller that covers nothing, names a pipeline it does not cover,
 *     names a tenant-wide pipeline or names one that does not exist gets ONE
 *     answer: the same `404`, body and headers; a tenant-wide caller naming a
 *     pipeline that does not exist gets an empty `200`;
 *   * the query is validated (dates, window, unknown parameters).
 *
 * Gated on `DATABASE_URL` (harness section Gating).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import {
  ensureHandlerDatabaseReady,
  getHandlerDatabaseClient,
  integrationEnabled,
  resetHandlerDatabase,
  teardownHandlerDatabase
} from "./harness";
import {
  BASE,
  createCrmFixture,
  restoreCrmEnv,
  useCrmEnv,
  type Caller
} from "./crm-leads-fixture";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { refreshLeadFunnel } from "../../src/modules/crm-leads/application/lead-funnel";
import { CRM_LEAD_FUNNEL_DEFINITION_VERSION } from "../../src/modules/crm-leads/domain/crm-lead-funnel";
import { GET as funnel } from "../../src/pages/api/v1/crm-leads/reports/funnel";
import { POST as moveLead } from "../../src/pages/api/v1/crm-leads/leads/[id]/move";

const fx = createCrmFixture("funnel-1681");
const { call, shape } = fx;

type World = Awaited<ReturnType<typeof fx.buildBase>> & {
  readerOnly: Caller;
  reporter: Caller;
  confC: Caller;
};

let world: World;
let ready = false;

const report = (token: string, query?: string) =>
  call(funnel, { path: `${BASE}/reports/funnel`, token, query });

const total = (data: any, kind: string, category: string): number =>
  data.totals.find((t: any) => t.kind === kind && t.toCategory === category)
    ?.transitions ?? 0;

const refresh = () =>
  withTenantOrThrow(
    getHandlerDatabaseClient(),
    world.tenantId,
    (tx) => refreshLeadFunnel(tx, world.tenantId, { rebuild: true }),
    { workClass: "maintenance" }
  );

const suite = integrationEnabled ? describe : describe.skip;

suite("crm_leads funnel report endpoint (#1681)", () => {
  beforeAll(async () => {
    ready = await ensureHandlerDatabaseReady();

    if (!ready) return;

    await resetHandlerDatabase();
    useCrmEnv();
    world = (await fx.buildBase("funnel1681")) as World;

    const reportKey = "crm_leads.reports.read";
    const read = "crm_leads.leads.read";

    world.readerOnly = await world.mk("reader-only", {
      tenantWideKeys: [read]
    });
    world.reporter = await world.mk("reporter", {
      tenantWideKeys: [reportKey]
    });
    world.confC = await world.mk("conf-c", {
      tenantWideKeys: [reportKey],
      assignments: [{ officeId: world.office.c }]
    });

    // Office A: three leads, one of them moved. Office B: one. Tenant-wide: two.
    const a = [] as any[];

    for (let i = 0; i < 3; i += 1) {
      a.push(await fx.lead(world.owner.token, world.pipe.a, `A ${i}`, null));
    }

    await fx.lead(world.owner.token, world.pipe.b, "B 0", null);
    await fx.lead(world.owner.token, world.pipe.wide, "W 0", null);
    await fx.lead(world.owner.token, world.pipe.wide, "W 1", null);

    const moved = await call(moveLead, {
      method: "POST",
      path: `${BASE}/leads/${a[0].id}/move`,
      params: { id: a[0].id },
      body: { expectedVersion: a[0].version, toStageKey: "contacted" },
      token: world.owner.token
    });

    expect(moved.status).toBe(200);
  });

  afterAll(async () => {
    if (!ready) return;

    restoreCrmEnv();
    await teardownHandlerDatabase();
  });

  test("before the first refresh the report is empty and says it was never built", async () => {
    if (!ready) return;

    const res = await report(world.wide.token);

    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      definitionVersion: CRM_LEAD_FUNNEL_DEFINITION_VERSION,
      dayZoneBasis: "pipeline_time_zone",
      asOf: null,
      totals: [],
      cells: [],
      truncated: false
    });

    await refresh();
  });

  test("reports.read is enforced: reading leads is not reading the report", async () => {
    if (!ready) return;

    const refused = await report(world.readerOnly.token);

    expect(refused.status).toBe(403);
    expect(refused.body.error?.code).toBe("ACCESS_DENIED");
    expect((await report(world.reporter.token)).status).toBe(200);
  });

  test("a tenant-wide caller gets every pipeline, with the definition version and the refresh instant", async () => {
    if (!ready) return;

    const res = await report(world.wide.token);

    expect(res.status).toBe(200);
    expect(res.body.data.definitionVersion).toBe(
      CRM_LEAD_FUNNEL_DEFINITION_VERSION
    );
    expect(typeof res.body.data.asOf).toBe("string");
    expect(total(res.body.data, "created", "new")).toBe(6);
    expect(total(res.body.data, "moved", "working")).toBe(1);
    expect(new Set(res.body.data.cells.map((c: any) => c.pipelineId))).toEqual(
      new Set([world.pipe.a, world.pipe.b, world.pipe.wide])
    );

    for (const cell of res.body.data.cells) {
      expect(cell.transitions).toBeGreaterThan(0);
      expect(cell.day).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
  });

  test("a caller confined to office A sees office A's pipeline only, never another scope or a tenant-wide total", async () => {
    if (!ready) return;

    const res = await report(world.confA.token);

    expect(res.status).toBe(200);
    expect(total(res.body.data, "created", "new")).toBe(3);
    expect(total(res.body.data, "moved", "working")).toBe(1);
    expect(new Set(res.body.data.cells.map((c: any) => c.pipelineId))).toEqual(
      new Set([world.pipe.a])
    );
    // The text of the whole answer holds no id of another scope's pipeline.
    const text = JSON.stringify(res.body);

    expect(text).not.toContain(world.pipe.b);
    expect(text).not.toContain(world.pipe.wide);
  });

  test("the confined callers' figures differ from each other and from the tenant total, so a leak could not hide", async () => {
    if (!ready) return;

    const b = await report(world.confB.token);
    const wide = await report(world.wide.token);

    expect(total(b.body.data, "created", "new")).toBe(1);
    expect(total(b.body.data, "moved", "working")).toBe(0);
    expect(total(wide.body.data, "created", "new")).toBe(6);
  });

  test("naming a pipeline outside the cover, a tenant-wide pipeline, an unknown one, or covering nothing is ONE answer", async () => {
    if (!ready) return;

    const unknown = "00000000-0000-4000-8000-00000000dead";
    const answers = [
      await report(world.confA.token, `pipelineId=${world.pipe.b}`),
      await report(world.confA.token, `pipelineId=${world.pipe.wide}`),
      await report(world.confA.token, `pipelineId=${unknown}`),
      // office C has no pipeline: this caller covers nothing
      await report(world.confC.token)
    ].map(shape);

    for (const answer of answers) {
      expect(answer.status).toBe(404);
      expect(answer.body).toEqual(answers[0]!.body);
      expect(answer.headers).toEqual(answers[0]!.headers);
    }
  });

  test("a tenant-wide caller naming a pipeline that does not exist gets an empty report, and one that exists gets only it", async () => {
    if (!ready) return;

    const empty = await report(
      world.wide.token,
      "pipelineId=00000000-0000-4000-8000-00000000dead"
    );

    expect(empty.status).toBe(200);
    expect(empty.body.data.cells).toEqual([]);

    const one = await report(world.wide.token, `pipelineId=${world.pipe.wide}`);

    expect(total(one.body.data, "created", "new")).toBe(2);
  });

  test("the window selects days: a past window is empty, and the bounds are validated", async () => {
    if (!ready) return;

    const past = await report(
      world.wide.token,
      "from=2000-01-01&to=2000-01-31"
    );

    expect(past.status).toBe(200);
    expect(past.body.data.cells).toEqual([]);
    expect(past.body.data.from).toBe("2000-01-01");

    for (const query of [
      "from=2026-02-31",
      "from=0000-01-01&to=0000-01-02",
      "from=2026-12-16&to=2026-12-01",
      "from=2026-01-01&to=2026-12-31",
      "pipelineId=not-a-uuid",
      "limit=5"
    ]) {
      const res = await report(world.wide.token, query);

      expect(res.status, query).toBe(400);
    }
  });

  test("no figure or id of a lead, person, reason or actor is in any response", async () => {
    if (!ready) return;

    const text = JSON.stringify((await report(world.wide.token)).body);

    for (const word of ["leadId", "displayName", "reason", "actor", "email"]) {
      expect(text).not.toContain(word);
    }
  });
});
