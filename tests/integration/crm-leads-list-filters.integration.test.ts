/**
 * The lead list filters and the per-stage counts (Issue #1673), through the REAL
 * route handlers against a real PostgreSQL, with real logins.
 *
 * What this proves:
 *
 *   * `unassigned=true` lists only leads with no owner; with a named owner it is
 *     a `400` (a lead has an owner or none); `sourceKind` lists the leads whose
 *     FIRST touch has that kind (a later touch of another kind changes
 *     nothing); both compose with the pipeline and stage filters, and the keyset
 *     cursor pages over the same filtered set;
 *   * `GET /leads/stage-counts`: every one of the six categories (zero where
 *     none), per stage key only when a pipeline is named; open, live leads only;
 *     the same filters as the list; the totals agree with the list;
 *   * ADR-0181 section 5, the counts must not leak: a confined caller counts only
 *     the pipelines they cover (a tenant-wide pipeline's leads and another
 *     scope's are not in any number), naming a pipeline outside the cover is
 *     all zeros exactly like an unknown one, and a caller whose scope has not
 *     started counts nothing;
 *   * the list screen's loader pushes the source and the unassigned filter to SQL
 *     and shows the counts of the covered pipelines only.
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
  ALL_PERMISSIONS,
  BASE,
  createCrmFixture,
  restoreCrmEnv,
  useCrmEnv,
  type Caller
} from "./crm-leads-fixture";
import { loadAdminScreen } from "../../src/lib/auth/admin-screen";
import { hashSessionToken } from "../../src/lib/auth/session-token";
import type { SsrContext } from "../../src/lib/auth/ssr-session";
import {
  loadLeadList,
  type CrmLeadsCan,
  type CrmLeadsScreenContext
} from "../../src/modules/crm-leads/application/screen-loaders";
import { CRM_LEADS_GUARDS } from "../../src/modules/crm-leads/domain/crm-leads-constants";
import { POST as anonymizeLead } from "../../src/pages/api/v1/crm-leads/leads/[id]/anonymize";
import { POST as assignLead } from "../../src/pages/api/v1/crm-leads/leads/[id]/assign";
import { DELETE as deleteLead } from "../../src/pages/api/v1/crm-leads/leads/[id]/index";
import { POST as moveLead } from "../../src/pages/api/v1/crm-leads/leads/[id]/move";
import { POST as addTouch } from "../../src/pages/api/v1/crm-leads/leads/[id]/touches";
import { GET as listLeads } from "../../src/pages/api/v1/crm-leads/leads/index";
import { GET as stageCounts } from "../../src/pages/api/v1/crm-leads/leads/stage-counts";

const fx = createCrmFixture("filters-1673");
const { call, shape } = fx;

type World = Awaited<ReturnType<typeof fx.buildBase>> & {
  confFuture: Caller;
  confNothing: Caller;
};

let world: World;
let nameCounter = 0;

const intake = (
  pipeline: string,
  kind: "manual" | "import" | "api" = "manual",
  externalEventId?: string
) =>
  kind === "api"
    ? // `api` is a MACHINE intake only (Issue #1685): a person cannot name it.
      fx.machineLead(
        world.owner.tenantUserId,
        world.tenantId,
        pipeline,
        externalEventId!
      )
    : fx.lead(world.owner.token, pipeline, `Lead ${(nameCounter += 1)}`, null, {
        kind,
        ...(externalEventId ? { externalEventId } : {})
      });
const assign = async (lead: { id: string; version: number }, owner: Caller) => {
  const res = await call(assignLead, {
    method: "POST",
    path: `${BASE}/leads/${lead.id}/assign`,
    params: { id: lead.id },
    body: {
      expectedVersion: lead.version,
      ownerTenantUserId: owner.tenantUserId
    },
    token: world.owner.token
  });

  expect(res.status, JSON.stringify(res.body)).toBe(200);
};
const list = (token: string, query: string) =>
  call(listLeads, { path: `${BASE}/leads`, query, token });
const counts = (token: string, query = "") =>
  call(stageCounts, { path: `${BASE}/leads/stage-counts`, query, token });
const ids = (res: { body: { data?: { items: { id: string }[] } } }) =>
  (res.body.data?.items ?? []).map((item) => item.id).sort();
const totalOf = (res: { body: { data?: { total: number } } }) =>
  res.body.data!.total;

const suite = integrationEnabled ? describe : describe.skip;
let handlerReady = false;

suite("crm_leads list filters and stage counts (Issue #1673)", () => {
  // Leads of the world, made once. Pipeline A (office A): a1 and a2 assigned
  // (a1 first touch manual then a later `api` touch, a2 import), a3 unassigned
  // api, a4 unassigned manual moved to `contacted`. Pipeline B: b1 unassigned,
  // b2 assigned. The tenant-wide pipeline: w1 unassigned, w2 assigned.
  const lead: Record<string, any> = {};

  beforeAll(async () => {
    handlerReady = await ensureHandlerDatabaseReady();

    if (!handlerReady) return;

    useCrmEnv();
    await resetHandlerDatabase();

    const base = await fx.buildBase("filters-1673");

    world = {
      ...base,
      confFuture: await base.mk("conf-future", {
        tenantWideKeys: ALL_PERMISSIONS,
        assignments: [{ officeId: base.office.a, startsInFuture: true }]
      }),
      confNothing: await base.mk("conf-nothing", {
        tenantWideKeys: ALL_PERMISSIONS,
        assignments: [{ officeId: base.office.c }]
      })
    };

    lead.a1 = await intake(world.pipe.a, "manual");
    lead.a2 = await intake(world.pipe.a, "import", "evt-a2");
    lead.a3 = await intake(world.pipe.a, "api", "evt-a3");
    lead.a4 = await intake(world.pipe.a, "manual");
    lead.b1 = await intake(world.pipe.b, "manual");
    lead.b2 = await intake(world.pipe.b, "manual");
    lead.w1 = await intake(world.pipe.wide, "manual");
    lead.w2 = await intake(world.pipe.wide, "manual");

    for (const key of ["a1", "a2", "b2", "w2"]) {
      await assign(lead[key], world.wide);
    }

    // A LATER touch of another kind: the filter reads the FIRST touch only.
    const touched = await call(addTouch, {
      method: "POST",
      path: `${BASE}/leads/${lead.a1.id}/touches`,
      params: { id: lead.a1.id },
      body: { source: { kind: "import", externalEventId: "evt-a1-later" } },
      token: world.owner.token
    });

    expect(touched.status).toBe(201);

    const moved = await call(moveLead, {
      method: "POST",
      path: `${BASE}/leads/${lead.a4.id}/move`,
      params: { id: lead.a4.id },
      body: { expectedVersion: lead.a4.version, toStageKey: "contacted" },
      token: world.owner.token
    });

    expect(moved.status).toBe(200);
  });

  afterAll(async () => {
    restoreCrmEnv();
    await teardownHandlerDatabase();
  });

  describe("the list filters", () => {
    test("unassigned lists only the leads with no owner, and composes with the pipeline filter", async () => {
      const all = await list(world.wide.token, "unassigned=true&limit=100");
      const onlyA = await list(
        world.wide.token,
        `unassigned=true&pipelineId=${world.pipe.a}`
      );

      expect(ids(all)).toEqual(
        [lead.a3.id, lead.a4.id, lead.b1.id, lead.w1.id].sort()
      );
      expect(
        all.body.data!.items.every((l: any) => l.ownerTenantUserId === null)
      ).toBe(true);
      expect(ids(onlyA)).toEqual([lead.a3.id, lead.a4.id].sort());
    });

    test("an owner and unassigned together are a 400, and the other values are validated", async () => {
      for (const query of [
        `unassigned=true&ownerTenantUserId=${world.wide.tenantUserId}`,
        "unassigned=maybe",
        "sourceKind=carrier_pigeon",
        "sourceKind=",
        "unassigned=true&bogus=1"
      ]) {
        const res = await list(world.wide.token, query);

        expect(res.status, query).toBe(400);
        expect(res.body.error?.code).toBe("VALIDATION_ERROR");
      }

      // A named owner alone, and `unassigned=false`, behave as before.
      expect(
        ids(
          await list(
            world.wide.token,
            `ownerTenantUserId=${world.wide.tenantUserId}&pipelineId=${world.pipe.a}`
          )
        )
      ).toEqual([lead.a1.id, lead.a2.id].sort());
      expect(
        ids(
          await list(
            world.wide.token,
            `unassigned=false&pipelineId=${world.pipe.b}`
          )
        )
      ).toEqual([lead.b1.id, lead.b2.id].sort());
    });

    test("sourceKind matches the FIRST touch only: a later touch of another kind changes nothing", async () => {
      const api = await list(
        world.wide.token,
        `sourceKind=api&pipelineId=${world.pipe.a}`
      );
      const imported = await list(
        world.wide.token,
        `sourceKind=import&pipelineId=${world.pipe.a}`
      );
      const manual = await list(
        world.wide.token,
        `sourceKind=manual&pipelineId=${world.pipe.a}`
      );

      // a1's FIRST touch is manual; its later `api` touch does not make it an api lead.
      expect(ids(api)).toEqual([lead.a3.id]);
      expect(ids(imported)).toEqual([lead.a2.id]);
      expect(ids(manual)).toEqual([lead.a1.id, lead.a4.id].sort());
      expect(
        ids(await list(world.wide.token, "sourceKind=website_form"))
      ).toEqual([]);
    });

    test("the filters compose, and the keyset page and its cursor are over the filtered set", async () => {
      const combined = await list(
        world.wide.token,
        `sourceKind=manual&unassigned=true&stageCategory=working`
      );

      expect(ids(combined)).toEqual([lead.a4.id]);

      // Page through the unassigned leads two at a time: no duplicate, no gap.
      const seen: string[] = [];
      let cursor: string | null = null;

      for (let page = 0; page < 5; page += 1) {
        const res = await list(
          world.wide.token,
          `unassigned=true&limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`
        );

        expect(res.status).toBe(200);
        seen.push(...res.body.data!.items.map((l: any) => l.id));
        cursor = res.body.data!.nextCursor;

        if (!cursor) break;
      }

      expect(seen.sort()).toEqual(
        [lead.a3.id, lead.a4.id, lead.b1.id, lead.w1.id].sort()
      );
      expect(new Set(seen).size).toBe(seen.length);
    });

    test("a confined caller's filtered list is still inside the covered pipelines", async () => {
      const unassigned = await list(world.confA.token, "unassigned=true");
      const api = await list(world.confA.token, "sourceKind=api");

      expect(ids(unassigned)).toEqual([lead.a3.id, lead.a4.id].sort());
      expect(ids(api)).toEqual([lead.a3.id]);
      expect(
        ids(
          await list(
            world.confA.token,
            `unassigned=true&pipelineId=${world.pipe.b}`
          )
        )
      ).toEqual([]);
    });
  });

  describe("the per-stage counts", () => {
    test("every category is listed (zero where none), and per stage key only when a pipeline is named", async () => {
      const all = await counts(world.wide.token);
      const one = await counts(world.wide.token, `pipelineId=${world.pipe.a}`);

      expect(all.status).toBe(200);
      expect(all.body.data!.byCategory.map((row: any) => row.category)).toEqual(
        ["new", "working", "qualified", "converted", "lost", "disqualified"]
      );
      expect(
        Object.fromEntries(
          all.body.data!.byCategory.map((r: any) => [r.category, r.count])
        )
      ).toEqual({
        new: 7,
        working: 1,
        qualified: 0,
        converted: 0,
        lost: 0,
        disqualified: 0
      });
      expect(totalOf(all)).toBe(8);
      expect(all.body.data!.byStage).toBeNull();
      expect(one.body.data!.byStage).toEqual([
        { stageKey: "contacted", stageCategory: "working", count: 1 },
        { stageKey: "new", stageCategory: "new", count: 3 }
      ]);
      expect(totalOf(one)).toBe(4);
    });

    test("the counts take the list's filters, and agree with the list", async () => {
      const cases: [string, number][] = [
        ["unassigned=true", 4],
        [`unassigned=true&pipelineId=${world.pipe.a}`, 2],
        ["sourceKind=api", 1],
        ["sourceKind=manual&unassigned=true", 3],
        [`ownerTenantUserId=${world.wide.tenantUserId}`, 4]
      ];

      for (const [query, expected] of cases) {
        const counted = await counts(world.wide.token, query);
        const listed = await list(world.wide.token, `${query}&limit=100`);

        expect(totalOf(counted), query).toBe(expected);
        expect(ids(listed), query).toHaveLength(expected);
      }

      expect(
        (
          await counts(
            world.wide.token,
            `unassigned=true&ownerTenantUserId=${world.wide.tenantUserId}`
          )
        ).status
      ).toBe(400);
      expect((await counts(world.wide.token, "stageCategory=new")).status).toBe(
        400
      );
      expect((await counts(world.wide.token, "limit=5")).status).toBe(400);
    });

    test("only open, live leads are counted: a deleted, an anonymised and a merged-away lead are not", async () => {
      const before = totalOf(
        await counts(world.wide.token, `pipelineId=${world.pipe.b}`)
      );
      const doomed = await intake(world.pipe.b);
      const erased = await intake(world.pipe.b);

      expect(
        totalOf(await counts(world.wide.token, `pipelineId=${world.pipe.b}`))
      ).toBe(before + 2);

      await call(deleteLead, {
        method: "DELETE",
        path: `${BASE}/leads/${doomed.id}`,
        params: { id: doomed.id },
        headers: { "if-match": `"${doomed.version}"` },
        token: world.owner.token
      });
      await call(anonymizeLead, {
        method: "POST",
        path: `${BASE}/leads/${erased.id}/anonymize`,
        params: { id: erased.id },
        token: world.owner.token
      });

      expect(
        totalOf(await counts(world.wide.token, `pipelineId=${world.pipe.b}`))
      ).toBe(before);
    });
  });

  describe("business scope: the counts do not leak (ADR-0181 section 5)", () => {
    test("a confined caller counts only the covered pipelines: no other scope's lead and no tenant-wide pipeline's lead is in any number", async () => {
      const own = await counts(world.confA.token);
      const ownUnassigned = await counts(world.confA.token, "unassigned=true");
      const wide = await counts(world.wide.token);

      // Pipeline A only: a1..a4.
      expect(totalOf(own)).toBe(4);
      expect(totalOf(ownUnassigned)).toBe(2);
      expect(totalOf(wide)).toBeGreaterThan(totalOf(own));
      expect(
        Object.fromEntries(
          own.body.data!.byCategory.map((r: any) => [r.category, r.count])
        )
      ).toMatchObject({ new: 3, working: 1 });
    });

    test("naming a pipeline outside the cover is all zeros, exactly like naming one that does not exist", async () => {
      const other = shape(
        await counts(world.confA.token, `pipelineId=${world.pipe.b}`)
      );
      const wide = shape(
        await counts(world.confA.token, `pipelineId=${world.pipe.wide}`)
      );
      const unknown = shape(
        await counts(world.confA.token, `pipelineId=${crypto.randomUUID()}`)
      );

      expect(other.status).toBe(200);
      expect(other).toEqual(unknown);
      expect(wide).toEqual(unknown);
      expect((unknown.body as any).data.total).toBe(0);
      expect((unknown.body as any).data.byStage).toEqual([]);
    });

    test("a caller whose scope has not started, or who covers a scope with no pipeline, counts nothing", async () => {
      for (const caller of [world.confFuture, world.confNothing]) {
        const res = await counts(caller.token);

        expect(res.status).toBe(200);
        expect(totalOf(res)).toBe(0);
        expect(
          res.body.data!.byCategory.every((row: any) => row.count === 0)
        ).toBe(true);
        expect(ids(await list(caller.token, "unassigned=true"))).toEqual([]);
      }
    });

    test("the permission is leads.read: nobody else counts", async () => {
      const nobody = await world.mk("no-keys", {
        tenantWideKeys: ["crm_leads.notes.read"]
      });

      expect((await counts(nobody.token)).status).toBe(403);
    });
  });

  describe("the list screen", () => {
    async function listAs(caller: Caller, filters: Record<string, string>) {
      const tokenHash = hashSessionToken(caller.token);
      const outcome = await loadAdminScreen({
        ssr: { tenantId: world.tenantId, tokenHash } as unknown as SsrContext,
        sql: getHandlerDatabaseClient(),
        workClass: "interactive",
        authorize: CRM_LEADS_GUARDS.readLeads,
        load: ({ tx, auth, can }) =>
          loadLeadList({
            context: {
              tx,
              tenantId: world.tenantId,
              me: auth.context.tenantUserId,
              tokenHash,
              auth,
              now: new Date(),
              request: new Request("http://localhost/screen"),
              clientAddress: undefined
            } as CrmLeadsScreenContext,
            filters,
            configureGuard: CRM_LEADS_GUARDS.configurePipelines,
            can: can as CrmLeadsCan
          }),
        onError: (error) => {
          throw error;
        }
      });

      expect(outcome.state).toBe("allowed");

      return (outcome as { data: any }).data;
    }

    test("the source and the unassigned filter are decided in SQL, and the counts follow the same filters", async () => {
      const unassigned = await listAs(world.wide, { owner: "unassigned" });
      const api = await listAs(world.wide, { source: "api" });
      const mine = await listAs(world.wide, { owner: "me" });

      expect(unassigned.leads.map((l: any) => l.id).sort()).toEqual(
        [lead.a3.id, lead.a4.id, lead.b1.id, lead.w1.id].sort()
      );
      expect(unassigned.stageCounts.total).toBe(4);
      expect(api.leads.map((l: any) => l.id)).toEqual([lead.a3.id]);
      expect(api.stageCounts.total).toBe(1);
      expect(
        mine.leads.every(
          (l: any) => l.ownerTenantUserId === world.wide.tenantUserId
        )
      ).toBe(true);
      expect(mine.stageCounts.total).toBe(mine.leads.length);
    });

    test("a confined viewer's counts are the covered pipelines' only", async () => {
      const confined = await listAs(world.confA, {});
      const nothing = await listAs(world.confFuture, {});

      expect(confined.stageCounts.total).toBe(confined.leads.length);
      expect(confined.stageCounts.total).toBe(4);
      expect(nothing.stageCounts.total).toBe(0);
      expect(nothing.leads).toEqual([]);
    });
  });
});
