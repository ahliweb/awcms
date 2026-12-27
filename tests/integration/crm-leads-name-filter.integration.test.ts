/**
 * Finding a lead by part of its name (Issue #2339), through the REAL route
 * handlers and the list screen's loader against a real PostgreSQL.
 *
 * What this proves:
 *
 *   * the search covers every lead of the caller, not the newest 200: the oldest
 *     of 205 is found by the API and by the screen;
 *   * any part of the name, in any case; `%`, `_` and `\` are plain characters;
 *   * it combines with the other filters, and the cursor pages over the result;
 *   * a caller confined to one pipeline gets no item, no cursor and no count of
 *     a lead outside it, and another tenant's lead is in no answer;
 *   * an old name finds nothing after a rename or an anonymization;
 *   * a deleted lead is found only with `includeDeleted=true` and its permission.
 *
 * Gated on `DATABASE_URL` (harness section Gating).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import {
  ensureHandlerDatabaseReady,
  getHandlerAdminSql,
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
import {
  DELETE as deleteLead,
  PATCH as patchLead
} from "../../src/pages/api/v1/crm-leads/leads/[id]/index";
import { GET as exportLeads } from "../../src/pages/api/v1/crm-leads/leads/export";
import { GET as listLeads } from "../../src/pages/api/v1/crm-leads/leads/index";
import { GET as stageCounts } from "../../src/pages/api/v1/crm-leads/leads/stage-counts";

const fx = createCrmFixture("name-2339");
const { call } = fx;

type World = Awaited<ReturnType<typeof fx.buildBase>> & { reader: Caller };

let world: World;
const lead: Record<string, any> = {};

const make = (pipeline: string, name: string) =>
  fx.lead(world.owner.token, pipeline, name, null);
const params = (query: Record<string, string>) =>
  new URLSearchParams(query).toString();
const list = (caller: Caller, query: Record<string, string>) =>
  call(listLeads, {
    path: `${BASE}/leads`,
    query: params(query),
    token: caller.token
  });
const counts = (caller: Caller, query: Record<string, string>) =>
  call(stageCounts, {
    path: `${BASE}/leads/stage-counts`,
    query: params(query),
    token: caller.token
  });
const names = (res: { status: number; body: any }) => {
  expect(res.status, JSON.stringify(res.body)).toBe(200);

  return res.body.data.items.map((item: any) => item.displayName).sort();
};
const total = (res: { status: number; body: any }) => {
  expect(res.status, JSON.stringify(res.body)).toBe(200);

  return res.body.data.total;
};

async function screenAs(caller: Caller, filters: Record<string, string>) {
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

/** `count` leads of one tenant, newer than every lead made so far. */
async function bulk(
  tenantId: string,
  like: { id: string },
  count: number,
  name: string
) {
  await getHandlerAdminSql().begin(async (tx) => {
    await tx`SET LOCAL session_replication_role = replica`;
    await tx`
      INSERT INTO awcms_crm_leads
        (tenant_id, pipeline_id, revision_id, stage_key, stage_category,
         display_name, created_at, updated_at)
      SELECT ${tenantId}, l.pipeline_id, l.revision_id, l.stage_key,
             l.stage_category, ${name} || ' ' || n,
             now() + make_interval(secs => n), now()
      FROM awcms_crm_leads l, generate_series(1, ${count}) AS n
      WHERE l.id = ${like.id}
    `;
  });
}

const suite = integrationEnabled ? describe : describe.skip;

suite("crm_leads: find a lead by part of its name (Issue #2339)", () => {
  beforeAll(async () => {
    if (!(await ensureHandlerDatabaseReady())) return;

    useCrmEnv();
    await resetHandlerDatabase();

    const base = await fx.buildBase("name-2339");

    world = {
      ...base,
      reader: await base.mk("reader", {
        tenantWideKeys: ["crm_leads.leads.read"]
      })
    };

    lead.first = await make(world.pipe.a, "Marigold Fennimore");
    lead.other = await make(world.pipe.b, "Marigold Outside");
    lead.percent = await make(world.pipe.a, "Teal 50% off_list\\end");
    lead.plain = await make(world.pipe.a, "Teal 50 of offblist end");
    // Written with a combining accent, as some keyboards send it.
    await make(world.pipe.a, "Rene\u0301e Quillfeather");
    await make(world.pipe.a, "Ren\u00e9e Quillfeather");
    await bulk(world.tenantId, lead.first, 205, "Filler person");
  });

  afterAll(async () => {
    restoreCrmEnv();
    await teardownHandlerDatabase();
  });

  test("the oldest of more than 200 leads is found by the API and by the screen", async () => {
    const newest = await screenAs(world.wide, {});

    expect(newest.leads).toHaveLength(200);
    expect(newest.leads.map((l: any) => l.id)).not.toContain(lead.first.id);

    expect(names(await list(world.wide, { name: "Fennimore" }))).toEqual([
      "Marigold Fennimore"
    ]);

    const found = await screenAs(world.wide, { name: "Fennimore" });

    expect(found.leads.map((l: any) => l.id)).toEqual([lead.first.id]);
    expect(found.more).toBe(false);
    expect(found.stageCounts.total).toBe(1);
  });

  test("any part of the name, in any case, and an accent in either form", async () => {
    for (const name of ["Mari", "MARIGOLD FENN", "gold fen", "nimore"]) {
      expect(names(await list(world.wide, { name })), name).toContain(
        "Marigold Fennimore"
      );
    }

    for (const name of ["Ren\u00e9e", "Rene\u0301e"]) {
      expect(names(await list(world.wide, { name })), name).toHaveLength(2);
    }
    expect(names(await list(world.wide, { name: "REN\u00c9E" }))).toHaveLength(
      2
    );

    expect(names(await list(world.wide, { name: "Nobody here" }))).toEqual([]);
  });

  test("the wildcards of LIKE are plain characters", async () => {
    for (const name of ["50%", "off_", "off_list\\", "t\\end"]) {
      expect(names(await list(world.wide, { name })), name).toEqual([
        "Teal 50% off_list\\end"
      ]);
      expect(total(await counts(world.wide, { name })), name).toBe(1);
    }

    expect(names(await list(world.wide, { name: "%%%" }))).toEqual([]);
    expect(names(await list(world.wide, { name: "___" }))).toEqual([]);
  });

  test("it combines with the other filters, and the cursor pages over the result", async () => {
    expect(
      names(
        await list(world.wide, { name: "marigold", pipelineId: world.pipe.b })
      )
    ).toEqual(["Marigold Outside"]);
    expect(
      names(await list(world.wide, { name: "marigold", sourceKind: "import" }))
    ).toEqual([]);
    expect(
      names(await list(world.wide, { name: "marigold", unassigned: "true" }))
    ).toHaveLength(2);

    const seen: string[] = [];
    let cursor: string | null = null;

    do {
      const page: any = await list(world.wide, {
        name: "filler PERSON 1",
        limit: "50",
        ...(cursor ? { cursor } : {})
      });

      expect(page.status).toBe(200);
      seen.push(...page.body.data.items.map((l: any) => l.id));
      cursor = page.body.data.nextCursor;
    } while (cursor);

    // 1, 10-19 and 100-199.
    expect(new Set(seen).size).toBe(111);
    expect(seen).toHaveLength(111);
    expect(total(await counts(world.wide, { name: "filler PERSON 1" }))).toBe(
      111
    );
  });

  test("a caller confined to one pipeline learns nothing about a lead outside it", async () => {
    const inside = await list(world.confA, { name: "marigold", limit: "1" });

    expect(names(inside)).toEqual(["Marigold Fennimore"]);
    // No cursor either: it would say that there is one more.
    expect(inside.body.data!.nextCursor).toBeNull();
    expect(total(await counts(world.confA, { name: "marigold" }))).toBe(1);
    expect(total(await counts(world.wide, { name: "marigold" }))).toBe(2);
    expect(
      names(
        await list(world.confA, { name: "marigold", pipelineId: world.pipe.b })
      )
    ).toEqual([]);

    const screen = await screenAs(world.confA, { name: "marigold" });

    expect(screen.leads.map((l: any) => l.id)).toEqual([lead.first.id]);
    expect(screen.stageCounts.total).toBe(1);
  });

  test("another tenant's lead is in no answer", async () => {
    const [foreign] = (await getHandlerAdminSql()`
      INSERT INTO awcms_tenants (tenant_code, tenant_name)
      VALUES ('name-2339-other', 'Other') RETURNING id
    `) as { id: string }[];

    await bulk(foreign!.id, lead.first, 3, "Marigold Foreign");

    expect(names(await list(world.wide, { name: "Foreign" }))).toEqual([]);
    expect(total(await counts(world.wide, { name: "Foreign" }))).toBe(0);
  });

  test("an old name finds nothing after a rename, and no name after an anonymization", async () => {
    const renamed = await make(world.pipe.a, "Cosmo Before");
    const patched = await call(patchLead, {
      method: "PATCH",
      path: `${BASE}/leads/${renamed.id}`,
      params: { id: renamed.id },
      body: { expectedVersion: renamed.version, displayName: "Cosmo After" },
      token: world.owner.token
    });

    expect(patched.status, JSON.stringify(patched.body)).toBe(200);
    expect(names(await list(world.wide, { name: "Cosmo Before" }))).toEqual([]);
    expect(names(await list(world.wide, { name: "Cosmo After" }))).toEqual([
      "Cosmo After"
    ]);

    const erased = await call(anonymizeLead, {
      method: "POST",
      path: `${BASE}/leads/${renamed.id}/anonymize`,
      params: { id: renamed.id },
      token: world.owner.token
    });

    expect(erased.status, JSON.stringify(erased.body)).toBe(200);
    for (const name of ["Cosmo Before", "Cosmo After"]) {
      expect(names(await list(world.wide, { name })), name).toEqual([]);
      expect(total(await counts(world.wide, { name })), name).toBe(0);
    }
  });

  test("a deleted lead is found only with includeDeleted and its permission", async () => {
    const gone = await make(world.pipe.a, "Primrose Gone");
    const removed = await call(deleteLead, {
      method: "DELETE",
      path: `${BASE}/leads/${gone.id}`,
      params: { id: gone.id },
      headers: { "if-match": `"${gone.version}"` },
      token: world.owner.token
    });

    expect(removed.status, JSON.stringify(removed.body)).toBe(200);
    expect(names(await list(world.wide, { name: "Primrose" }))).toEqual([]);
    expect(
      names(
        await list(world.wide, { name: "Primrose", includeDeleted: "true" })
      )
    ).toEqual(["Primrose Gone"]);
    expect(
      (await list(world.reader, { name: "Primrose", includeDeleted: "true" }))
        .status
    ).toBe(403);
    // Confined to another pipeline, with every permission.
    expect(
      names(
        await list(world.confB, { name: "Primrose", includeDeleted: "true" })
      )
    ).toEqual([]);
  });

  test("a name outside the bounds is a 400 that does not repeat it, and the export has no such filter", async () => {
    for (const name of ["", "Zq", "Zq".repeat(61)]) {
      for (const read of [list, counts]) {
        const res = await read(world.wide, { name });

        expect(res.status, name).toBe(400);
        expect(res.body.error?.code).toBe("VALIDATION_ERROR");
        expect(JSON.stringify(res.body)).not.toContain("Zq");
      }
    }

    const file = await call(exportLeads, {
      path: `${BASE}/leads/export`,
      query: params({ name: "Marigold" }),
      token: world.wide.token
    });

    expect(file.status).toBe(400);
  });
});
