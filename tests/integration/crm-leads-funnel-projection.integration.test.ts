/**
 * The lead funnel reporting projection (Issue #1681, ADR-0153 test T-R1,
 * ADR-0194; sql/953) against a real PostgreSQL, as the real roles.
 *
 * What this proves:
 *
 *   * REBUILD PARITY: after incremental passes (including a transition recorded
 *     late for an old day) the projection equals what a forced rebuild writes,
 *     and both equal an independent recount of the transition table done here in
 *     plain SQL. A tampered projection is repaired by a rebuild.
 *   * THE ZONE BUCKET: a transition belongs to the day of its pipeline's IANA
 *     zone, at both sides of local midnight, for a zone east and a zone west of
 *     UTC; a zone PostgreSQL does not know is bucketed in UTC.
 *   * THE DEFINITION VERSION: every row carries it; a refresh under a different
 *     version rebuilds the tenant and leaves no row of the old one.
 *   * IDEMPOTENCE: refreshing twice never doubles a count (an overwrite, not a
 *     delta).
 *   * THE BOUNDARY: the request role reads and cannot write the projection, the
 *     worker cannot touch the tables and can only EXECUTE the function, the
 *     function refuses another tenant, and tenant B's rows are untouched by a
 *     refresh of tenant A. `security:readiness` pins the function and the role.
 *   * THE JOB: a dry run reports what it would do and writes nothing.
 *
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
  assertRejected,
  getAdminSql,
  getAppRoleSql,
  getWorkerRoleSql,
  integrationEnabled,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase,
  workerRoleActivated
} from "./harness";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import {
  refreshLeadFunnel,
  runLeadFunnelRefresh
} from "../../src/modules/crm-leads/application/lead-funnel";
import { CRM_LEAD_FUNNEL_DEFINITION_VERSION } from "../../src/modules/crm-leads/domain/crm-lead-funnel";
import {
  CRM_LEAD_FUNNEL_REFRESH_FUNCTION,
  checkCrmLeadFunnelBuilderPrivileges,
  pinDefinerFunction
} from "../../scripts/security-readiness";

const T1 = "e1681000-0000-4000-8000-0000000000a1";
const T2 = "e1681000-0000-4000-8000-0000000000b1";

type World = {
  user: string;
  pipelines: Record<string, { id: string; revision: string; lead: string }>;
};

const worlds: Record<string, World> = {};
let sequence = 0;

function workerReady(): boolean {
  if (workerRoleActivated) return true;

  if (process.env.CI) {
    throw new Error(
      "awcms_worker is not activated in the CI integration database; the funnel tests would silently pass."
    );
  }

  return false;
}

async function seedTenant(
  tenant: string,
  code: string,
  zones: Record<string, string>
): Promise<void> {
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
  const world: World = { user: user[0]!.id, pipelines: {} };

  await admin.begin(async (tx) => {
    // The fixture is written with the triggers off; every assertion runs as the
    // role under test with them ON.
    await tx`SET LOCAL session_replication_role = replica`;

    for (const [name, zone] of Object.entries(zones)) {
      const pipeline = (await tx`
        INSERT INTO awcms_crm_pipelines
          (tenant_id, code, name, time_zone, current_revision_number)
        VALUES (${tenant}, ${name}, ${name}, ${zone}, 1) RETURNING id
      `) as { id: string }[];
      const revision = (await tx`
        INSERT INTO awcms_crm_pipeline_revisions
          (tenant_id, pipeline_id, revision_number, initial_stage_key,
           definition_hash, published_by)
        VALUES (${tenant}, ${pipeline[0]!.id}, 1, 'new', ${"0".repeat(64)}, ${world.user})
        RETURNING id
      `) as { id: string }[];

      let position = 0;

      for (const category of ["new", "working", "converted"]) {
        position += 1;
        await tx`
          INSERT INTO awcms_crm_pipeline_stages
            (tenant_id, revision_id, stage_key, name, position, category)
          VALUES (${tenant}, ${revision[0]!.id}, ${category}, ${category}, ${position}, ${category})
        `;
      }

      const lead = (await tx`
        INSERT INTO awcms_crm_leads
          (tenant_id, pipeline_id, revision_id, stage_key, stage_category, display_name)
        VALUES (${tenant}, ${pipeline[0]!.id}, ${revision[0]!.id}, 'new', 'new', 'Anchor')
        RETURNING id
      `) as { id: string }[];

      world.pipelines[name] = {
        id: pipeline[0]!.id,
        revision: revision[0]!.id,
        lead: lead[0]!.id
      };
    }
  });

  worlds[tenant] = world;
}

type Kind = "created" | "moved" | "converted";

const CATEGORY: Record<Kind, string> = {
  created: "new",
  moved: "working",
  converted: "converted"
};

/** One transition of the pipeline's anchor lead: `occurredAt` is an ISO instant, `recordedAt` defaults to it. */
async function transition(
  tenant: string,
  pipeline: string,
  kind: Kind,
  occurredAt: string,
  recordedAt: string = occurredAt
): Promise<void> {
  const world = worlds[tenant]!;
  const p = world.pipelines[pipeline]!;

  sequence += 1;

  await getAdminSql().begin(async (tx) => {
    await tx`SET LOCAL session_replication_role = replica`;
    await tx`
      INSERT INTO awcms_crm_lead_transitions
        (tenant_id, lead_id, sequence, kind, pipeline_id, revision_id,
         from_stage_key, from_category, to_stage_key, to_category,
         actor_tenant_user_id, occurred_at, recorded_at)
      VALUES (${tenant}, ${p.lead}, ${sequence}, ${kind}, ${p.id}, ${p.revision},
              ${kind === "created" ? null : "new"},
              ${kind === "created" ? null : "new"},
              ${CATEGORY[kind]}, ${CATEGORY[kind]},
              ${world.user}, ${occurredAt}::timestamptz, ${recordedAt}::timestamptz)
    `;
  });
}

type Cell = {
  pipeline: string;
  day: string;
  kind: string;
  category: string;
  n: number;
  version: number;
};

/** The projection, by pipeline NAME, sorted. */
async function projection(tenant: string): Promise<Cell[]> {
  const rows = (await getAdminSql()`
    SELECT p.code AS pipeline, f.bucket_day::text AS day, f.kind,
           f.to_category AS category, f.transitions::int AS n,
           f.definition_version AS version
    FROM awcms_crm_lead_funnel_daily f
    JOIN awcms_crm_pipelines p ON p.tenant_id = f.tenant_id AND p.id = f.pipeline_id
    WHERE f.tenant_id = ${tenant}
    ORDER BY p.code, f.bucket_day, f.kind, f.to_category, f.definition_version
  `) as Cell[];

  return rows;
}

/** What the transition table says, recounted here in plain SQL with the zone applied by the test, not by the function. */
async function recount(tenant: string): Promise<Cell[]> {
  const rows = (await getAdminSql()`
    SELECT p.code AS pipeline,
           (t.occurred_at AT TIME ZONE
              CASE WHEN EXISTS (SELECT 1 FROM pg_timezone_names n WHERE n.name = p.time_zone)
                   THEN p.time_zone ELSE 'UTC' END)::date::text AS day,
           t.kind, t.to_category AS category, count(*)::int AS n,
           ${CRM_LEAD_FUNNEL_DEFINITION_VERSION}::int AS version
    FROM awcms_crm_lead_transitions t
    JOIN awcms_crm_pipelines p ON p.tenant_id = t.tenant_id AND p.id = t.pipeline_id
    WHERE t.tenant_id = ${tenant}
    GROUP BY 1, 2, 3, 4
    ORDER BY 1, 2, 3, 4
  `) as Cell[];

  return rows;
}

function refresh(tenant: string, rebuild = false) {
  return withTenantOrThrow(
    getWorkerRoleSql(),
    tenant,
    (tx) => refreshLeadFunnel(tx, tenant, { rebuild }),
    { workClass: "maintenance" }
  );
}

const suite = integrationEnabled ? describe : describe.skip;

suite("crm_leads funnel projection (#1681)", () => {
  beforeAll(async () => {
    await setupIntegrationDatabase();
  });

  afterAll(async () => {
    await teardownIntegrationDatabase();
  });

  beforeEach(async () => {
    await resetDatabase();
    sequence = 0;
    await seedTenant(T1, "funnel-one", {
      jakarta: "Asia/Jakarta",
      la: "America/Los_Angeles",
      utc: "UTC",
      unknown: "Mars/Olympus"
    });
    await seedTenant(T2, "funnel-two", { jakarta: "Asia/Jakarta" });
  });

  describe("the business-zone day bucket", () => {
    test("a transition belongs to the day of its pipeline's zone, either side of local midnight", async () => {
      if (!workerReady()) return;

      // Asia/Jakarta is UTC+7: 17:30Z on the 15th is 00:30 on the 16th, 16:59Z is 23:59 on the 15th.
      await transition(T1, "jakarta", "created", "2026-12-15T16:59:00Z");
      await transition(T1, "jakarta", "created", "2026-12-15T17:00:00Z");
      await transition(T1, "jakarta", "created", "2026-12-15T17:30:00Z");
      // America/Los_Angeles is UTC-8 in December: 07:59Z on the 16th is 23:59 on the 15th.
      await transition(T1, "la", "created", "2026-12-16T07:59:00Z");
      await transition(T1, "la", "created", "2026-12-16T08:00:00Z");
      // UTC is the control.
      await transition(T1, "utc", "created", "2026-12-15T23:59:00Z");
      await transition(T1, "utc", "created", "2026-12-16T00:00:00Z");

      await refresh(T1);

      const cells = (await projection(T1)).map(
        (c) => `${c.pipeline} ${c.day} ${c.n}`
      );

      expect(cells).toEqual([
        "jakarta 2026-12-15 1",
        "jakarta 2026-12-16 2",
        "la 2026-12-15 1",
        "la 2026-12-16 1",
        "utc 2026-12-15 1",
        "utc 2026-12-16 1"
      ]);
    });

    test("a zone name PostgreSQL does not know is bucketed in UTC and does not fail the refresh", async () => {
      if (!workerReady()) return;

      await transition(T1, "unknown", "created", "2026-12-15T23:30:00Z");
      await transition(T1, "unknown", "created", "2026-12-16T00:30:00Z");

      const outcome = await refresh(T1);

      expect(outcome.mode).toBe("rebuild");
      expect((await projection(T1)).map((c) => `${c.day} ${c.n}`)).toEqual([
        "2026-12-15 1",
        "2026-12-16 1"
      ]);
    });

    test("an incremental pass buckets in the zone too (the range form agrees with the date form)", async () => {
      if (!workerReady()) return;

      await transition(T1, "jakarta", "created", "2026-12-10T05:00:00Z");
      await refresh(T1);
      // Recorded after the watermark, on the 15th/16th boundary in Jakarta.
      await transition(
        T1,
        "jakarta",
        "converted",
        "2026-12-15T17:30:00Z",
        "2026-12-15T18:00:00Z"
      );
      await transition(
        T1,
        "jakarta",
        "converted",
        "2026-12-15T16:30:00Z",
        "2026-12-15T18:00:00Z"
      );

      const outcome = await refresh(T1);

      expect(outcome.mode).toBe("incremental");
      expect(await projection(T1)).toEqual(await recount(T1));
    });
  });

  describe("rebuild parity and idempotence", () => {
    test("incremental passes, a late transition for an old day, and a rebuild all give the recount", async () => {
      if (!workerReady()) return;

      await transition(T1, "jakarta", "created", "2026-12-01T03:00:00Z");
      await transition(T1, "jakarta", "moved", "2026-12-02T03:00:00Z");
      await transition(T1, "la", "created", "2026-12-03T12:00:00Z");

      expect((await refresh(T1)).mode).toBe("rebuild");
      expect(await projection(T1)).toEqual(await recount(T1));

      // New work, and a transition that was RECORDED now but OCCURRED on day one.
      await transition(
        T1,
        "jakarta",
        "converted",
        "2026-12-10T03:00:00Z",
        "2026-12-10T03:00:00Z"
      );
      await transition(
        T1,
        "jakarta",
        "created",
        "2026-12-01T05:00:00Z",
        "2026-12-10T04:00:00Z"
      );

      expect((await refresh(T1)).mode).toBe("incremental");

      const incremental = await projection(T1);

      expect(incremental).toEqual(await recount(T1));
      // The late one went into the day it OCCURRED on.
      expect(
        incremental.find(
          (c) =>
            c.pipeline === "jakarta" &&
            c.day === "2026-12-01" &&
            c.kind === "created"
        )?.n
      ).toBe(2);

      expect((await refresh(T1, true)).mode).toBe("rebuild");
      expect(await projection(T1)).toEqual(incremental);
    });

    test("refreshing again never doubles a count", async () => {
      if (!workerReady()) return;

      await transition(T1, "utc", "created", "2026-12-01T03:00:00Z");
      await transition(T1, "utc", "created", "2026-12-01T04:00:00Z");
      await refresh(T1);
      await refresh(T1);
      await refresh(T1);

      expect((await projection(T1)).map((c) => c.n)).toEqual([2]);
    });

    test("a tampered projection is repaired by a rebuild, and an unchanged pass leaves the watermark alone", async () => {
      if (!workerReady()) return;

      await transition(T1, "utc", "created", "2026-12-01T03:00:00Z");
      const first = await refresh(T1);

      await getAdminSql()`
        UPDATE awcms_crm_lead_funnel_daily SET transitions = 99 WHERE tenant_id = ${T1}
      `;
      await getAdminSql()`
        INSERT INTO awcms_crm_lead_funnel_daily
          (tenant_id, pipeline_id, revision_id, bucket_day, kind, to_category,
           definition_version, transitions)
        SELECT tenant_id, pipeline_id, revision_id, '2020-01-01', 'created', 'new',
               ${CRM_LEAD_FUNNEL_DEFINITION_VERSION}, 5
        FROM awcms_crm_lead_funnel_daily WHERE tenant_id = ${T1} LIMIT 1
      `;

      const idle = await refresh(T1);

      expect(idle.mode).toBe("incremental");
      expect(idle.watermark).toBe(first.watermark);

      await refresh(T1, true);
      expect(await projection(T1)).toEqual(await recount(T1));
    });
  });

  describe("the definition version", () => {
    test("every row carries it, and a refresh under another version rebuilds and leaves no old row", async () => {
      if (!workerReady()) return;

      await transition(T1, "utc", "created", "2026-12-01T03:00:00Z");
      await transition(T1, "utc", "moved", "2026-12-02T03:00:00Z");
      await refresh(T1);

      expect(new Set((await projection(T1)).map((c) => c.version))).toEqual(
        new Set([CRM_LEAD_FUNNEL_DEFINITION_VERSION])
      );

      const next = CRM_LEAD_FUNNEL_DEFINITION_VERSION + 1;
      const rows = await withTenantOrThrow(
        getWorkerRoleSql(),
        T1,
        (tx) =>
          tx`SELECT mode, buckets FROM awcms_crm_lead_funnel_refresh(${T1}::uuid, ${next}::integer, false)`,
        { workClass: "maintenance" }
      );

      expect(rows[0]).toMatchObject({ mode: "rebuild", buckets: 2 });
      expect(new Set((await projection(T1)).map((c) => c.version))).toEqual(
        new Set([next])
      );
      expect(await projection(T1)).toHaveLength(2);

      const state = (await getAdminSql()`
        SELECT definition_version FROM awcms_crm_lead_funnel_state WHERE tenant_id = ${T1}
      `) as { definition_version: number }[];

      expect(state[0]!.definition_version).toBe(next);
    });

    test("the function refuses a version outside 1..32767", async () => {
      if (!workerReady()) return;

      for (const bad of [0, 40000]) {
        const error = await assertRejected(
          withTenantOrThrow(
            getWorkerRoleSql(),
            T1,
            (tx) =>
              tx`SELECT * FROM awcms_crm_lead_funnel_refresh(${T1}::uuid, ${bad}::integer, false)`,
            { workClass: "maintenance" }
          ),
          `version ${bad}`
        );

        expect(String((error as { errno?: string }).errno)).toBe("22023");
      }
    });
  });

  describe("the database boundary", () => {
    test("the request role reads the projection and cannot write it", async () => {
      if (!workerReady()) return;

      await transition(T1, "utc", "created", "2026-12-01T03:00:00Z");
      await refresh(T1);

      const app = getAppRoleSql();
      const read = await withTenantOrThrow(
        app,
        T1,
        (tx) => tx`SELECT count(*)::int AS n FROM awcms_crm_lead_funnel_daily`
      );

      expect(read[0]!.n).toBe(1);

      for (const statement of [
        (tx: Bun.TransactionSQL) =>
          tx`UPDATE awcms_crm_lead_funnel_daily SET transitions = 5`,
        (tx: Bun.TransactionSQL) => tx`DELETE FROM awcms_crm_lead_funnel_daily`,
        (tx: Bun.TransactionSQL) =>
          tx`UPDATE awcms_crm_lead_funnel_state SET definition_version = 9`,
        (tx: Bun.TransactionSQL) => tx`DELETE FROM awcms_crm_lead_funnel_state`,
        (tx: Bun.TransactionSQL) =>
          tx`SELECT * FROM awcms_crm_lead_funnel_refresh(${T1}::uuid, 1::integer, false)`
      ]) {
        const error = await assertRejected(
          withTenantOrThrow(app, T1, async (tx) => {
            await statement(tx);
          }),
          "a write by the request role"
        );

        expect(String((error as { errno?: string }).errno)).toBe("42501");
      }
    });

    test("the worker holds no privilege on the tables and cannot write through the function for another tenant", async () => {
      if (!workerReady()) return;

      const worker = getWorkerRoleSql();

      for (const table of [
        "awcms_crm_lead_funnel_daily",
        "awcms_crm_lead_funnel_state"
      ]) {
        const error = await assertRejected(
          withTenantOrThrow(worker, T1, (tx) =>
            tx.unsafe(`SELECT count(*) FROM ${table}`)
          ),
          `a worker read of ${table}`
        );

        expect(String((error as { errno?: string }).errno)).toBe("42501");
      }

      const wrongTenant = await assertRejected(
        withTenantOrThrow(
          worker,
          T1,
          (tx) =>
            tx`SELECT * FROM awcms_crm_lead_funnel_refresh(${T2}::uuid, 1::integer, false)`
        ),
        "a refresh of another tenant"
      );

      expect(String((wrongTenant as { errno?: string }).errno)).toBe("42501");
    });

    test("a refresh of tenant one leaves tenant two's rows alone, and the request role of one tenant sees none of the other", async () => {
      if (!workerReady()) return;

      await transition(T1, "utc", "created", "2026-12-01T03:00:00Z");
      await transition(T2, "jakarta", "created", "2026-12-01T03:00:00Z");
      await refresh(T1);

      expect((await projection(T2)).length).toBe(0);

      await refresh(T2);

      const seenByOne = await withTenantOrThrow(
        getAppRoleSql(),
        T1,
        (tx) => tx`SELECT tenant_id FROM awcms_crm_lead_funnel_daily`
      );

      expect(seenByOne.map((r: { tenant_id: string }) => r.tenant_id)).toEqual([
        T1
      ]);
      expect((await projection(T2)).length).toBe(1);
    });

    test("security:readiness pins the function and the owner role's privileges", async () => {
      expect(
        await pinDefinerFunction(
          getAdminSql(),
          CRM_LEAD_FUNNEL_REFRESH_FUNCTION
        )
      ).toBeNull();
      expect(await checkCrmLeadFunnelBuilderPrivileges(getAdminSql())).toEqual(
        []
      );
    });

    test("the pin goes red when the owner role gains a privilege it was not reviewed for", async () => {
      const admin = getAdminSql();

      await admin`GRANT SELECT (lead_id) ON awcms_crm_lead_transitions TO awcms_crm_lead_funnel_builder`;

      try {
        expect(await checkCrmLeadFunnelBuilderPrivileges(admin)).toContainEqual(
          expect.stringContaining(
            "SELECT awcms_crm_lead_transitions.lead_id, which is not a reviewed privilege"
          )
        );
      } finally {
        await admin`REVOKE SELECT (lead_id) ON awcms_crm_lead_transitions FROM awcms_crm_lead_funnel_builder`;
      }
    });
  });

  describe("the job", () => {
    test("a dry run reports the work and writes nothing; a real run writes it", async () => {
      if (!workerReady()) return;

      await transition(T1, "utc", "created", "2026-12-01T03:00:00Z");
      await transition(T2, "jakarta", "created", "2026-12-01T03:00:00Z");

      const controller = new AbortController();
      const dry = await runLeadFunnelRefresh(getWorkerRoleSql(), {
        dryRun: true,
        signal: controller.signal
      } as never);

      expect(dry).toMatchObject({
        tenantsChecked: 2,
        rebuilt: 2,
        buckets: 2,
        failedTenants: []
      });
      expect((await projection(T1)).length).toBe(0);
      expect((await projection(T2)).length).toBe(0);

      const real = await runLeadFunnelRefresh(getWorkerRoleSql(), {
        dryRun: false,
        signal: controller.signal
      } as never);

      expect(real).toMatchObject({ tenantsChecked: 2, rebuilt: 2, buckets: 2 });
      expect(await projection(T1)).toEqual(await recount(T1));
      expect(await projection(T2)).toEqual(await recount(T2));

      // Second run: both tenants are incremental, nothing changes.
      const again = await runLeadFunnelRefresh(getWorkerRoleSql(), {
        dryRun: false,
        signal: controller.signal
      } as never);

      expect(again).toMatchObject({ rebuilt: 0, incremental: 2 });
      expect(await projection(T1)).toEqual(await recount(T1));
    });

    test("a suspended tenant is not refreshed", async () => {
      if (!workerReady()) return;

      await transition(T1, "utc", "created", "2026-12-01T03:00:00Z");
      await getAdminSql()`UPDATE awcms_tenants SET status = 'suspended' WHERE id = ${T1}`;

      const result = await runLeadFunnelRefresh(getWorkerRoleSql(), {
        dryRun: false,
        signal: new AbortController().signal
      } as never);

      expect(result.tenantsChecked).toBe(1);
      expect((await projection(T1)).length).toBe(0);
    });
  });
});
