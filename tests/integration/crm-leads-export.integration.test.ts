/**
 * The lead CSV export (Issue #1675), through the REAL route handler against a
 * real PostgreSQL, with real logins.
 *
 * What this proves:
 *
 *   * the permission: a caller without `crm_leads.leads.export` is refused even
 *     with every other key, and a caller with the export key but without
 *     `crm_leads.leads.read` is refused too (default-deny, neither key implies
 *     the other);
 *   * the column set is closed and the contact points are the stored MASKED
 *     form: neither the display name nor the raw e-mail address or phone number
 *     appears anywhere in the file;
 *   * every cell is formula-neutralised, here through a hostile pipeline name;
 *   * ADR-0181: a caller confined to an office gets only the leads of the
 *     pipelines they cover (not another office's, not a tenant-wide pipeline's),
 *     naming an uncovered pipeline is a header-only file like an unknown one,
 *     and the filters narrow the file;
 *   * a soft-deleted lead is not exported; an unknown query parameter is a 400;
 *   * the audit row carries counts only.
 *
 * The row cap is its own file (`crm-leads-export-cap.integration.test.ts`).
 * Gated on `DATABASE_URL` (harness section Gating).
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test
} from "bun:test";

import {
  ensureHandlerDatabaseReady,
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
import { resetRateLimitForTests } from "../../src/lib/security/rate-limit";
import { EXPORT_RATE_LIMIT } from "../../src/modules/crm-leads/application/export-rate-limit";
import { LEAD_EXPORT_COLUMNS } from "../../src/modules/crm-leads/application/lead-export";
import { DELETE as deleteLead } from "../../src/pages/api/v1/crm-leads/leads/[id]/index";
import { GET as exportLeads } from "../../src/pages/api/v1/crm-leads/leads/export";

const fx = createCrmFixture("export-1675");
const { call } = fx;

const EXPORT_KEY = "crm_leads.leads.export";
const HEADER = LEAD_EXPORT_COLUMNS.join(",");
const HOSTILE_PIPELINE_NAME = '=HYPERLINK("http://evil.example","click")';

/** A minimal RFC 4180 reader: rows of cells, honouring quoted cells. */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;

  for (let i = 0; i < text.length; i += 1) {
    const char = text[i]!;

    if (quoted) {
      if (char === '"' && text[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else if (char === '"') {
        quoted = false;
      } else {
        cell += char;
      }
    } else if (char === '"') {
      quoted = true;
    } else if (char === ",") {
      row.push(cell);
      cell = "";
    } else if (char === "\r" && text[i + 1] === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
      i += 1;
    } else {
      cell += char;
    }
  }

  return rows;
}

type World = Awaited<ReturnType<typeof fx.buildBase>> & {
  exporter: Caller;
  noExport: Caller;
  exportOnly: Caller;
  exportConfA: Caller;
};

let world: World;
const lead: Record<string, any> = {};

const download = (token: string, query = "") =>
  call(exportLeads, { path: `${BASE}/leads/export`, query, token });
const csvOf = (res: { body: unknown }) => res.body as unknown as string;
const idsOf = (res: { body: unknown }) =>
  parseCsv(csvOf(res))
    .slice(1)
    .map((r) => r[0]!)
    .sort();

const suite = integrationEnabled ? describe : describe.skip;

suite("crm_leads CSV export (Issue #1675)", () => {
  beforeAll(async () => {
    if (!(await ensureHandlerDatabaseReady())) return;

    useCrmEnv();
    await resetHandlerDatabase();

    const base = await fx.buildBase("export-1675");
    const without = (key: string) => ALL_PERMISSIONS.filter((k) => k !== key);

    world = {
      ...base,
      exporter: await base.mk("exporter", { tenantWideKeys: ALL_PERMISSIONS }),
      noExport: await base.mk("no-export", {
        tenantWideKeys: without(EXPORT_KEY)
      }),
      exportOnly: await base.mk("export-only", {
        tenantWideKeys: [EXPORT_KEY]
      }),
      exportConfA: await base.mk("export-conf-a", {
        tenantWideKeys: ALL_PERMISSIONS,
        assignments: [{ officeId: base.office.a }]
      })
    };

    // The name is tenant-chosen text: make a hostile one on the wide pipeline.
    await fx.admin()`
      UPDATE awcms_crm_pipelines SET name = ${HOSTILE_PIPELINE_NAME}
      WHERE id = ${world.pipe.wide}
    `;

    lead.a1 = await fx.lead(
      world.owner.token,
      world.pipe.a,
      "Alice Secretname",
      "alice.secret@example.com"
    );
    lead.a2 = await fx.lead(world.owner.token, world.pipe.a, "Anon A", null, {
      kind: "import",
      externalEventId: "evt-a2"
    });
    lead.b1 = await fx.lead(
      world.owner.token,
      world.pipe.b,
      "Bob Secretname",
      "bob.secret@example.com"
    );
    lead.w1 = await fx.lead(
      world.owner.token,
      world.pipe.wide,
      "Wendy Secretname",
      "wendy.secret@example.com"
    );
    lead.gone = await fx.lead(
      world.owner.token,
      world.pipe.a,
      "Deleted Secretname",
      "gone.secret@example.com"
    );

    const removed = await call(deleteLead, {
      method: "DELETE",
      path: `${BASE}/leads/${lead.gone.id}`,
      params: { id: lead.gone.id },
      headers: { "if-match": `"${lead.gone.version}"` },
      token: world.owner.token
    });

    expect(removed.status, JSON.stringify(removed.body)).toBe(200);
  });

  // Each test starts with a full export budget.
  beforeEach(() => resetRateLimitForTests());

  afterAll(async () => {
    resetRateLimitForTests();
    restoreCrmEnv();
    await teardownHandlerDatabase();
  });

  describe("the permission", () => {
    test("every other key without leads.export is refused", async () => {
      const res = await download(world.noExport.token);

      expect(res.status).toBe(403);
      expect(res.response.headers.get("content-type")).toContain("json");
    });

    test("leads.export without leads.read is refused too", async () => {
      const res = await download(world.exportOnly.token);

      expect(res.status).toBe(403);
    });

    test("an unauthenticated request is a 401", async () => {
      const res = await call(exportLeads, {
        path: `${BASE}/leads/export`,
        token: "not-a-session"
      });

      expect(res.status).toBe(401);
    });
  });

  describe("the file", () => {
    test("a tenant-wide holder gets every live lead, as an attachment, with the closed columns", async () => {
      const res = await download(world.exporter.token);

      expect(res.status, csvOf(res)).toBe(200);
      expect(res.response.headers.get("content-type")).toBe(
        "text/csv; charset=utf-8"
      );
      expect(res.response.headers.get("content-disposition")).toContain(
        "attachment"
      );
      expect(res.response.headers.get("cache-control")).toBe("no-store");
      expect(csvOf(res).split("\r\n")[0]).toBe(HEADER);
      // The soft-deleted lead is not exported.
      expect(idsOf(res)).toEqual(
        [lead.a1.id, lead.a2.id, lead.b1.id, lead.w1.id].sort()
      );
    });

    test("only the stored masked contact point leaves: no name, no raw address", async () => {
      const text = csvOf(await download(world.exporter.token));
      const rows = parseCsv(text);
      const mine = rows.find((r) => r[0] === lead.a1.id)!;
      const stored = (await fx.admin()`
        SELECT value_masked FROM awcms_crm_lead_contact_points
        WHERE lead_id = ${lead.a1.id}
      `) as { value_masked: string }[];

      expect(stored[0]!.value_masked).toBeTruthy();
      expect(mine[10]).toBe(`email:${stored[0]!.value_masked}`);
      expect(mine[10]).not.toContain("alice.secret@example.com");
      for (const secret of [
        "Secretname",
        "alice.secret",
        "bob.secret",
        "wendy.secret",
        "gone.secret",
        "Alice",
        "Anon A"
      ]) {
        expect(text, secret).not.toContain(secret);
      }
      // A lead with no contact point has an empty cell, not a missing one.
      expect(rows.find((r) => r[0] === lead.a2.id)![10]).toBe("");
      expect(rows.every((r) => r.length === LEAD_EXPORT_COLUMNS.length)).toBe(
        true
      );
    });

    test("the first source kind, stage, status and pipeline are exported", async () => {
      const rows = parseCsv(csvOf(await download(world.exporter.token)));
      const manual = rows.find((r) => r[0] === lead.a1.id)!;
      const imported = rows.find((r) => r[0] === lead.a2.id)!;

      expect(manual.slice(1, 2)).toEqual([world.pipe.a]);
      expect(manual[3]).toBe("new");
      expect(manual[4]).toBe("new");
      expect(manual[5]).toBe("open");
      expect(manual[6]).toBe("");
      expect(manual[7]).toBe("manual");
      expect(imported[7]).toBe("import");
      expect(Number.isNaN(Date.parse(manual[8]!))).toBe(false);
    });

    test("a formula in a tenant-chosen value is neutralised in the cell", async () => {
      const text = csvOf(await download(world.exporter.token));
      const rows = parseCsv(text);
      const hostile = rows.find((r) => r[0] === lead.w1.id)!;

      expect(hostile[2]).toBe(`'${HOSTILE_PIPELINE_NAME}`);
      // No cell of the whole file starts like a formula.
      for (const row of rows) {
        for (const cell of row) expect(cell).not.toMatch(/^[=+\-@\t\r]/);
      }
    });

    test("the filters narrow the file, and an unknown parameter is a 400", async () => {
      const onlyA = await download(
        world.exporter.token,
        `pipelineId=${world.pipe.a}`
      );
      const imported = await download(
        world.exporter.token,
        "sourceKind=import"
      );
      const unknown = await download(
        world.exporter.token,
        "includeDeleted=true"
      );
      const bad = await download(world.exporter.token, "stageCategory=nope");

      expect(idsOf(onlyA)).toEqual([lead.a1.id, lead.a2.id].sort());
      expect(idsOf(imported)).toEqual([lead.a2.id]);
      expect(unknown.status).toBe(400);
      expect(bad.status).toBe(400);
    });
  });

  describe("business-scope confinement (ADR-0181)", () => {
    test("a caller confined to office A gets only office A's leads", async () => {
      const res = await download(world.exportConfA.token);

      expect(res.status).toBe(200);
      expect(idsOf(res)).toEqual([lead.a1.id, lead.a2.id].sort());
      expect(csvOf(res)).not.toContain(world.pipe.b);
      expect(csvOf(res)).not.toContain(world.pipe.wide);
    });

    test("naming an uncovered or a tenant-wide pipeline is a header-only file, like an unknown one", async () => {
      const other = await download(
        world.exportConfA.token,
        `pipelineId=${world.pipe.b}`
      );
      const wide = await download(
        world.exportConfA.token,
        `pipelineId=${world.pipe.wide}`
      );
      const unknown = await download(
        world.exportConfA.token,
        `pipelineId=${crypto.randomUUID()}`
      );

      for (const res of [other, wide, unknown]) {
        expect(res.status).toBe(200);
        expect(csvOf(res)).toBe(`${HEADER}\r\n`);
      }
    });

    test("a caller whose scope covers nothing gets only the header", async () => {
      const nothing = await world.mk("export-nothing", {
        tenantWideKeys: ALL_PERMISSIONS,
        assignments: [{ officeId: world.office.c }]
      });
      const res = await download(nothing.token);

      expect(res.status).toBe(200);
      expect(csvOf(res)).toBe(`${HEADER}\r\n`);
    });
  });

  describe("the request budget", () => {
    const auditCount = async () =>
      (
        (await fx.admin()`
          SELECT count(*)::int AS n FROM awcms_audit_events
          WHERE action = 'crm_leads.leads.export'
        `) as { n: number }[]
      )[0]!.n;

    test("one request over the budget is a 429 that reads and audits nothing", async () => {
      for (let i = 0; i < EXPORT_RATE_LIMIT.maxAttempts; i += 1) {
        expect((await download(world.exporter.token)).status).toBe(200);
      }

      const before = await auditCount();
      const res = await download(world.exporter.token, "sourceKind=import");

      expect(res.status).toBe(429);
      expect((res.body as any).error.code).toBe("RATE_LIMITED");
      expect(Number(res.response.headers.get("retry-after"))).toBeGreaterThan(
        0
      );
      expect(res.response.headers.get("content-type")).toContain("json");
      expect(await auditCount()).toBe(before);

      // The budget belongs to the person, not to the tenant.
      expect((await download(world.exportConfA.token)).status).toBe(200);
    });

    test("a refused caller stays a 403 and is never charged into a 429", async () => {
      for (let i = 0; i <= EXPORT_RATE_LIMIT.maxAttempts; i += 1) {
        expect((await download(world.exportOnly.token)).status).toBe(403);
      }
    });
  });

  describe("the audit trail", () => {
    test("one warning row per export, with counts only", async () => {
      const before = (await fx.admin()`
        SELECT count(*)::int AS n FROM awcms_audit_events
        WHERE action = 'crm_leads.leads.export'
      `) as { n: number }[];

      expect(
        (await download(world.exporter.token, "sourceKind=import")).status
      ).toBe(200);

      const rows = (await fx.admin()`
        SELECT severity, resource_id, attributes::text AS attributes, message
        FROM awcms_audit_events
        WHERE action = 'crm_leads.leads.export'
        ORDER BY created_at DESC
      `) as {
        severity: string;
        resource_id: string | null;
        attributes: string;
        message: string;
      }[];

      expect(rows.length).toBe(before[0]!.n + 1);

      const latest = rows[0]!;

      expect(latest.severity).toBe("warning");
      expect(JSON.parse(latest.attributes)).toEqual({
        rowCount: 1,
        contactPointCount: 0,
        filterCount: 1
      });
      for (const text of [latest.attributes, latest.message]) {
        expect(text).not.toMatch(/example\.com|Secretname|@/);
      }
    });
  });
});
