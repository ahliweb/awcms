/**
 * Query and plan budget of the confined follow-up task list (Issue #1813,
 * ADR-0183 section 6): what confinement costs must follow the caller's held
 * scopes, not the number of tasks.
 *
 * ## What is measured
 *
 * - **Statement count.** `coveredPipelineIds` (through the follow-up scope
 *   port, the same one the route and the screen use) plus the page query for a
 *   confined caller, on a tenant with 15 tasks and on one with 3,000+ (same held
 *   scopes, same covered pipelines): the SAME number of statements. A
 *   post-filter, or one decision per task, would make the second larger.
 * - **Held offices N = 10, 30 and 60.** Past the cap (`MAX_COVERED_PIPELINES`)
 *   the cost stops growing with the offices held and the list is truncated,
 *   which only HIDES tasks. A per-scope full chokepoint call returning (the
 *   shape #1820 MEDIUM-2 fixed) reddens the ceilings.
 * - **The plan, of the statement the list really runs.** The real `listTasks`
 *   runs as the runtime role against a table where the covered pipelines'
 *   tasks are the OLDEST (the latest due) with `enable_seqscan` left ON, and
 *   the statistics collector says what it did: no sequential scan of the tasks
 *   table, and the index entries read stay within a small multiple of the
 *   covered rows, not of the tenant's.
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
import {
  MAX_COVERED_PIPELINES,
  type RouteActorContext
} from "../../src/modules/crm-leads/application/lead-scope";
import { createCrmLeadScopePort } from "../../src/modules/crm-leads/application/crm-lead-scope-port-adapter";
import { listTasks } from "../../src/modules/crm-follow-up/application/task-directory";
import { CRM_FOLLOW_UP_GUARDS } from "../../src/modules/crm-follow-up/domain/crm-follow-up-constants";

type Shape = {
  tenant: string;
  code: string;
  heldOffices: number;
  /** Tasks in each HELD pipeline (the latest due). */
  coveredEach: number;
  /** Tasks in each of the two pipelines the caller does not hold (the soonest due). */
  otherEach: number;
};

const SMALL: Shape = {
  tenant: "b1813000-0000-4000-8000-000000000001",
  code: "fu-budget-small",
  heldOffices: 3,
  coveredEach: 5,
  otherEach: 5
};
const LARGE: Shape = {
  tenant: "b1813000-0000-4000-8000-000000000002",
  code: "fu-budget-large",
  heldOffices: 3,
  coveredEach: 5,
  otherEach: 1_500
};
const WIDE: Shape = {
  tenant: "b1813000-0000-4000-8000-000000000004",
  code: "fu-budget-wide",
  heldOffices: 0,
  coveredEach: 5,
  otherEach: 1_500
};
/** The plan test: THREE covered pipelines of 30 latest-due tasks under 3,000 sooner-due ones. */
const PLAN: Shape = {
  tenant: "b1813000-0000-4000-8000-000000000005",
  code: "fu-budget-plan",
  heldOffices: 3,
  coveredEach: 30,
  otherEach: 15_000
};
const MANY = (n: number, id: number): Shape => ({
  tenant: `b1813000-0000-4000-8000-0000000001${String(id).padStart(2, "0")}`,
  code: `fu-budget-many-${n}`,
  heldOffices: n,
  coveredEach: 1,
  otherEach: 1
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
  const token = `fu-budget-${shape.code}-${Math.random().toString(36).slice(2)}`;

  await admin`
    INSERT INTO awcms_sessions
      (tenant_id, identity_id, token_hash, expires_at, assurance_level, last_authenticated_at)
    VALUES (${tenant}, ${identity[0]!.id}, ${hashSessionToken(token)},
            now() + interval '8 hours', 'aal1', now())
  `;
  tokens.set(tenant, { token, tenantUserId });

  // `crm_follow_up.tasks.read`, held TENANT-WIDE.
  const role = (await admin`
    INSERT INTO awcms_roles (tenant_id, role_code, role_name)
    VALUES (${tenant}, 'reader', 'Reader') RETURNING id
  `) as { id: string }[];

  await admin`
    INSERT INTO awcms_role_permissions (tenant_id, role_id, permission_id)
    SELECT ${tenant}, ${role[0]!.id}, id FROM awcms_permissions
    WHERE module_key = 'crm_follow_up' AND activity_code = 'tasks'
      AND action = 'read'
  `;
  await admin`
    INSERT INTO awcms_access_policies
      (tenant_id, subject_type, tenant_user_id, role_id, scope_type, scope_id)
    VALUES (${tenant}, 'tenant_user', ${tenantUserId}, ${role[0]!.id}, 'tenant', ${tenant})
  `;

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

  // Pipelines (one per held office, one in the office not held, one tenant-wide)
  // and their tasks, bulk-inserted with the triggers and foreign keys off (the
  // fixture owns the stamp). The covered pipelines' tasks are the LATEST due, so
  // the planner cannot get them by walking the tenant-wide due order from the
  // soonest end.
  await admin.begin(async (tx) => {
    await tx`SET LOCAL session_replication_role = replica`;

    async function pipeline(
      code: string,
      scope: string | null,
      tasks: number,
      dueOffsetDays: number
    ) {
      const created = (await tx`
        INSERT INTO awcms_crm_pipelines
          (tenant_id, code, name, scope_type, scope_id, current_revision_number)
        VALUES (${tenant}, ${code}, ${code},
                ${scope === null ? null : "office"}, ${scope}, 1)
        RETURNING id
      `) as { id: string }[];

      await tx`
        INSERT INTO awcms_crm_follow_up_tasks
          (tenant_id, lead_id, pipeline_id, rule_id, rule_revision_id,
           source_event_id, trigger_kind, title, status, assignee_mode, due_at)
        SELECT ${tenant}, gen_random_uuid(), ${created[0]!.id},
               gen_random_uuid(), gen_random_uuid(), gen_random_uuid(),
               'lead_created', 'Call the lead', 'open', 'lead_owner',
               now() + make_interval(days => ${dueOffsetDays}) + make_interval(secs => n)
        FROM generate_series(1, ${tasks}) AS n
      `;
    }

    for (let index = 0; index < shape.heldOffices; index += 1) {
      await pipeline(`held-${index}`, offices[index]!, shape.coveredEach, 400);
    }

    await pipeline(
      "other-scoped",
      offices[shape.heldOffices]!,
      shape.otherEach,
      0
    );
    await pipeline("other-wide", null, shape.otherEach, 0);
  });
}

type Counted = { queries: number; items: number; ids: string[] | null };

function portFor(
  tx: RouteActorContext["tx"],
  shape: Shape,
  token: string,
  tenantUserId: string
) {
  return createCrmLeadScopePort({
    tx,
    tenantId: shape.tenant,
    tokenHash: hashSessionToken(token),
    auth: { context: { tenantUserId } } as never,
    now: new Date(),
    request: new Request("http://localhost/fu-budget"),
    clientAddress: "127.0.0.1"
  });
}

const FILTER = {
  status: null,
  assignee: null,
  leadId: null,
  overdue: false,
  limit: 100,
  cursor: null
} as const;

async function listAsConfined(shape: Shape): Promise<Counted> {
  const { token, tenantUserId } = tokens.get(shape.tenant)!;
  const out = await withTenantOrThrow(getRuntimeSql(), shape.tenant, (tx) =>
    countExecutedQueries(tx, async (counting) => {
      const ids = await portFor(
        counting,
        shape,
        token,
        tenantUserId
      ).coveredPipelineIds(CRM_FOLLOW_UP_GUARDS.readTasks);
      const page = await listTasks(
        counting,
        shape.tenant,
        tenantUserId,
        FILTER,
        ids
      );

      return { items: page.items.length, ids };
    })
  );

  return { queries: out.queries, ...out.result };
}

const suite = integrationEnabled ? describe : describe.skip;

suite(
  "crm_follow_up confined task list: query and plan budget (Issue #1813, ADR-0183 section 6)",
  () => {
    beforeAll(async () => {
      await setupIntegrationDatabase();
      await resetDatabase();

      for (const shape of [SMALL, LARGE, WIDE, PLAN, ...PROBES]) {
        await seed(shape);
      }

      await getAdminSql()`ANALYZE awcms_crm_follow_up_tasks`;
    });

    afterAll(async () => {
      await teardownIntegrationDatabase();
    });

    test("a caller holding more offices than the cap pays for at most MAX_COVERED_PIPELINES decisions, at N = 10, 30 and 60", async () => {
      const ten = await listAsConfined(PROBES[0]!);
      const thirty = await listAsConfined(PROBES[1]!);
      const sixty = await listAsConfined(PROBES[2]!);

      // Under the cap every scope is covered; over it the list is truncated
      // (which only HIDES tasks).
      expect(ten.ids).toHaveLength(10);
      expect(thirty.ids).toHaveLength(MAX_COVERED_PIPELINES);
      expect(sixty.ids).toHaveLength(MAX_COVERED_PIPELINES);
      expect(sixty.queries).toBeLessThan(thirty.queries * 2.2);
      // The shared helper's own budget (crm-leads-scope-query-budget): a
      // per-scope full chokepoint call returning would exceed these.
      expect(ten.queries).toBeLessThanOrEqual(430);
      expect(thirty.queries).toBeLessThanOrEqual(2_650);
      expect(sixty.queries).toBeLessThanOrEqual(5_100);
    }, 120_000);

    test("the statement count of a confined list does not grow with the number of tasks (15 versus 3,015)", async () => {
      const small = await listAsConfined(SMALL);
      const large = await listAsConfined(LARGE);

      expect(small.items).toBe(15);
      expect(large.items).toBe(15);
      expect(large.queries).toBe(small.queries);
      expect(large.queries).toBeLessThanOrEqual(70);
    });

    test("a tenant-wide caller pays for the confinement probe and runs the page query unfiltered", async () => {
      const wide = await listAsConfined(WIDE);

      expect(wide.ids).toBeNull();
      expect(wide.items).toBe(100);
      expect(wide.queries).toBeLessThanOrEqual(5);
    });

    test("the real page statement does not scan the table and reads few index entries although the covered tasks are the latest due", async () => {
      const { token, tenantUserId } = tokens.get(PLAN.tenant)!;
      const admin = getAdminSql();
      const runtime = await getRuntimeSql().reserve();
      const observer = await admin.reserve();

      try {
        const ids = await withTenantOrThrow(runtime, PLAN.tenant, (tx) =>
          portFor(tx, PLAN, token, tenantUserId).coveredPipelineIds(
            CRM_FOLLOW_UP_GUARDS.readTasks
          )
        );

        expect(ids).toHaveLength(3);

        const stats = async () => {
          await observer`SELECT pg_stat_clear_snapshot()`;
          const rows = (await observer`
            SELECT
              (SELECT coalesce(sum(idx_tup_read), 0) FROM pg_stat_user_indexes
                WHERE relname = 'awcms_crm_follow_up_tasks')::bigint AS reads,
              (SELECT seq_scan FROM pg_stat_user_tables
                WHERE relname = 'awcms_crm_follow_up_tasks')::int AS seq_scans
          `) as { reads: string | number; seq_scans: number }[];

          return rows[0]!;
        };

        await runtime`SELECT pg_stat_force_next_flush()`;
        const before = await stats();
        const page = await withTenantOrThrow(runtime, PLAN.tenant, (tx) =>
          listTasks(tx, PLAN.tenant, tenantUserId, FILTER, ids)
        );

        await runtime`SELECT pg_stat_force_next_flush()`;
        const after = await stats();
        const reads = Number(after.reads) - Number(before.reads);

        expect(page.items).toHaveLength(3 * PLAN.coveredEach);
        expect(after.seq_scans - before.seq_scans).toBe(0);
        // The tenant holds 3,090 tasks; the covered ones are the latest due.
        // Walking the tenant-wide `(tenant_id, status, due_at, id)` queue index
        // from the soonest end would read ~3,000 entries before the first
        // covered one.
        expect(reads).toBeLessThan(3 * PLAN.coveredEach * 4 + 20);
      } finally {
        runtime.release();
        observer.release();
      }
    });
  }
);
