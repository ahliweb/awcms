/**
 * Workflow retention, slice S1 (expand) — Issue #1818, ADR-0185 (`sql/755`
 * to `sql/759`), against a real PostgreSQL under the ephemeral-database harness.
 *
 * Nothing in this slice deletes anything. What it adds is the VOCABULARY of a
 * later purge, and each part is attacked here:
 *
 *   * the completion clock (`completed_at`): stamped by the database when an
 *     instance finishes, never supplied, never back-dated by the writer the floor
 *     protects against (`awcms_app` writes `updated_at` with the application's
 *     clock);
 *   * the per-resource floor table and the tombstone table: no application role
 *     can write the first or read it; nobody can change or remove a row of the
 *     second;
 *   * the two read-only functions that state WHEN an instance may go
 *     (`awcms_workflow_instance_purge_eligible`) and WHO still holds it
 *     (`awcms_workflow_instance_referenced`), driven as the role that will call
 *     them: the schema owner under FORCE ROW LEVEL SECURITY with the tenant
 *     context set.
 *
 * MUTATION PROOFS (run, not assumed: each mutation was applied to the migration,
 * the ephemeral database rebuilt from it and this file run, and the migration
 * restored; the tests that go RED are listed).
 *
 * - The clock trigger honours a supplied `completed_at` (`NEW.completed_at :=
 *   COALESCE(NEW.completed_at, clock_timestamp())`) -> "a value the caller
 *   supplies on the finishing UPDATE is overwritten" goes RED.
 * - The INSERT branch of the trigger removed -> "completed_at cannot be supplied
 *   on INSERT" goes RED.
 * - The "any other transition" branch removed -> "completed_at never changes
 *   once stamped, and a pending instance cannot carry one" goes RED (and the
 *   readiness pin of the trigger body).
 * - Eligibility reads `updated_at` alone -> "a back-dated updated_at written with
 *   the verdict does not make an instance eligible" and nine more go RED.
 * - Eligibility drops the `status IN (...)` test -> "a pending instance is never
 *   eligible, however old" goes RED.
 * - Eligibility drops the floor (the registry lookup replaced by NULL) -> "the
 *   floor of a resource type lengthens retention" goes RED.
 * - Eligibility drops `NOT ... referenced` -> the four "a ... reference holds the
 *   instance" tests go RED.
 * - Eligibility drops the hold window (`starts_at`, `ends_at`) -> "a hold that has
 *   expired, or has not started, does not hold" goes RED.
 * - Eligibility narrows `workflow.%` to one other key -> "a hold on a workflow
 *   descriptor holds it" goes RED.
 * - NOT proven by this file: `clock_timestamp()` replaced by `now()` (the two
 *   differ by microseconds in one statement), and the referenced function losing
 *   one branch (that is `tests/workflow-instance-reference-catalogue.test.ts`,
 *   RED on a synthetic migration, and the four referencer tests above, each
 *   driving its own branch through the eligibility function).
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
  appRoleActivated,
  assertRejected as assertRejectedByDatabase,
  getAdminSql,
  getOwnerSql,
  getRuntimeSql,
  getWorkerRoleSql,
  integrationEnabled,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase,
  workerRoleActivated
} from "./harness";
import { resetDatabaseCircuitBreakerForTests } from "../../src/lib/database/circuit-breaker";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";

const suite = integrationEnabled ? describe : describe.skip;

async function assertRejected(
  promise: Promise<unknown>,
  expected: RegExp
): Promise<void> {
  const error = await assertRejectedByDatabase(promise, String(expected));
  resetDatabaseCircuitBreakerForTests();
  expect(error.message).toMatch(expected);
}

const T1 = "e1818100-0000-4000-8000-00000000000a";
const T2 = "e1818100-0000-4000-8000-00000000000b";
const REQUESTER = "e1818100-0000-4000-8000-0000000000a1";
const APPROVER = "e1818100-0000-4000-8000-0000000000a2";

const APPROVAL_GRAPH = {
  startNodeId: "approval",
  nodes: [
    {
      id: "approval",
      type: "approval",
      name: "Approval",
      assigneeTenantUserIds: [APPROVER],
      quorumRule: "any",
      onApprove: "end_ok",
      onReject: "end_no"
    },
    { id: "end_ok", type: "end", outcome: "approved" },
    { id: "end_no", type: "end", outcome: "rejected" }
  ]
};

function inTenant<T>(
  tenant: string,
  fn: (tx: Bun.TransactionSQL) => Promise<T>
): Promise<T> {
  return withTenantOrThrow(getRuntimeSql(), tenant, fn);
}

/** The schema owner under FORCE RLS: the posture the S2 owner role will have. */
function asOwner<T>(
  tenant: string,
  fn: (tx: Bun.TransactionSQL) => Promise<T>
): Promise<T> {
  return withTenantOrThrow(getOwnerSql(), tenant, fn);
}

async function seedTenant(
  tenant: string,
  code: string,
  userId?: string
): Promise<string> {
  const sql = getAdminSql();

  await sql`
    INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
    VALUES (${tenant}, ${code}, ${code})
  `;

  const profile = (await sql`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${tenant}, 'person', 'approver') RETURNING id
  `) as { id: string }[];
  const identity = (await sql`
    INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${tenant}, ${profile[0]!.id}, ${`${code}@example.test`}, 'x') RETURNING id
  `) as { id: string }[];

  // The approver is a real, active user of the tenant (a seat requires one).
  await sql`
    INSERT INTO awcms_tenant_users (id, tenant_id, identity_id)
    VALUES (${userId ?? crypto.randomUUID()}, ${tenant}, ${identity[0]!.id})
  `;

  const definition = (await sql`
    INSERT INTO awcms_workflow_definitions
      (tenant_id, workflow_key, name, version, lifecycle_status, graph)
    VALUES (${tenant}, ${`wf.${crypto.randomUUID()}`}, 'Retention', 1, 'active',
            ${APPROVAL_GRAPH}::jsonb)
    RETURNING id
  `) as { id: string }[];

  return definition[0]!.id;
}

type Started = { instanceId: string; taskId: string };

/** A pending instance and one task, written by the RUNTIME role like the engine does. */
async function start(
  tenant: string,
  definitionId: string,
  resourceType = "doc"
): Promise<Started> {
  return inTenant(tenant, async (tx) => {
    const instance = (await tx`
      INSERT INTO awcms_workflow_instances
        (tenant_id, workflow_definition_id, resource_type, resource_id,
         requested_by_tenant_user_id, facts)
      VALUES (${tenant}, ${definitionId}, ${resourceType}, ${crypto.randomUUID()},
              ${REQUESTER}, ${{ amount: 10 }}::jsonb)
      RETURNING id
    `) as { id: string }[];
    const task = (await tx`
      INSERT INTO awcms_workflow_tasks (tenant_id, workflow_instance_id, node_id)
      VALUES (${tenant}, ${instance[0]!.id}, 'approval')
      RETURNING id
    `) as { id: string }[];

    return { instanceId: instance[0]!.id, taskId: task[0]!.id };
  });
}

/** The engine's path to a verdict: seat, decision, task completed, instance moved. */
async function settle(
  tenant: string,
  started: Started,
  status: "approved" | "rejected" | "cancelled",
  extra: { updatedAtSql?: "back_dated" } = {}
): Promise<void> {
  if (status === "cancelled") {
    await inTenant(
      tenant,
      (tx) => tx`
        UPDATE awcms_workflow_instances
        SET status = 'cancelled', updated_at = now()
        WHERE tenant_id = ${tenant} AND id = ${started.instanceId} AND status = 'pending'
      `
    );

    return;
  }

  const approver = (await getAdminSql()`
    SELECT id FROM awcms_tenant_users WHERE tenant_id = ${tenant} LIMIT 1
  `) as { id: string }[];

  await inTenant(tenant, async (tx) => {
    await tx`
      INSERT INTO awcms_workflow_task_assignments
        (tenant_id, workflow_task_id, tenant_user_id, status)
      VALUES (${tenant}, ${started.taskId}, ${approver[0]!.id}, 'pending')
    `;
    await tx`
      INSERT INTO awcms_workflow_decisions
        (tenant_id, workflow_task_id, decision, decided_by_tenant_user_id)
      VALUES (${tenant}, ${started.taskId},
              ${status === "approved" ? "approve" : "reject"}, ${approver[0]!.id})
    `;
    await tx`UPDATE awcms_workflow_tasks SET status = 'completed' WHERE id = ${started.taskId}`;

    if (extra.updatedAtSql === "back_dated") {
      await tx`
        UPDATE awcms_workflow_instances
        SET status = ${status}, updated_at = now() - interval '30 months'
        WHERE id = ${started.instanceId} AND status = 'pending'
      `;
    } else {
      await tx`
        UPDATE awcms_workflow_instances
        SET status = ${status}, updated_at = now()
        WHERE id = ${started.instanceId} AND status = 'pending'
      `;
    }
  });
}

/**
 * Move the clock of a finished instance on the DATABASE (the guards are off for
 * the fixture; every assertion runs with them ON). `legacy` clears
 * `completed_at`, which is the state of an instance that finished before sql/755:
 * its clock is then `updated_at`.
 */
async function age(
  instanceId: string,
  months: number,
  legacy = false
): Promise<void> {
  await getAdminSql().begin(async (tx) => {
    await tx`SET LOCAL session_replication_role = replica`;

    if (legacy) {
      await tx`
        UPDATE awcms_workflow_instances
        SET completed_at = NULL,
            updated_at = now() - make_interval(months => ${months})
        WHERE id = ${instanceId}
      `;
    } else {
      await tx`
        UPDATE awcms_workflow_instances
        SET completed_at = now() - make_interval(months => ${months})
        WHERE id = ${instanceId}
      `;
    }
  });
}

async function eligible(tenant: string, instanceId: string): Promise<boolean> {
  const rows = (await asOwner(
    tenant,
    (tx) =>
      tx`SELECT awcms_workflow_instance_purge_eligible(${tenant}, ${instanceId}) AS ok`
  )) as { ok: boolean }[];

  return rows[0]!.ok;
}

async function referenced(
  tenant: string,
  instanceId: string
): Promise<boolean> {
  const rows = (await asOwner(
    tenant,
    (tx) =>
      tx`SELECT awcms_workflow_instance_referenced(${tenant}, ${instanceId}) AS ok`
  )) as { ok: boolean }[];

  return rows[0]!.ok;
}

async function completedAt(instanceId: string): Promise<Date | null> {
  const rows = (await getAdminSql()`
    SELECT completed_at FROM awcms_workflow_instances WHERE id = ${instanceId}
  `) as { completed_at: Date | null }[];

  return rows[0]!.completed_at;
}

async function dbNow(): Promise<Date> {
  const rows = (await getAdminSql()`SELECT clock_timestamp() AS now`) as {
    now: Date;
  }[];

  return rows[0]!.now;
}

/** A hold, written as the lifecycle module does: status, window, descriptor. */
async function placeHold(
  tenant: string,
  spec: {
    descriptorKey: string | null;
    status?: "active" | "released";
    startsAtSql?: "future";
    endsAtSql?: "lapsed29" | "lapsed31" | "future";
  }
): Promise<string> {
  const sql = getAdminSql();
  const released = spec.status === "released";
  const rows = (await sql`
    INSERT INTO awcms_data_lifecycle_legal_holds
      (tenant_id, descriptor_key, scope_description, reason, authority_reference,
       status, starts_at, ends_at, requested_by, released_at, released_by, release_reason)
    VALUES (
      ${tenant}, ${spec.descriptorKey}, 'scope', 'reason', 'ref',
      ${released ? "released" : "active"},
      ${spec.startsAtSql === "future" ? sql`now() + interval '1 day'` : spec.endsAtSql === "lapsed29" || spec.endsAtSql === "lapsed31" ? sql`now() - interval '200 days'` : sql`now() - interval '2 days'`},
      ${spec.endsAtSql === "lapsed31" ? sql`now() - interval '31 days'` : spec.endsAtSql === "lapsed29" ? sql`now() - interval '29 days'` : spec.endsAtSql === "future" ? sql`now() + interval '30 days'` : null},
      ${REQUESTER},
      ${released ? sql`now()` : null},
      ${released ? REQUESTER : null},
      ${released ? "done" : null}
    )
    RETURNING id
  `) as { id: string }[];

  return rows[0]!.id;
}

/**
 * `released_at` is stamped by the database and a released hold is final
 * (sql/710), so a test that needs a hold released DAYS ago writes it with
 * triggers off, as the fixture does.
 */
async function backdateRelease(holdId: string, days: number): Promise<void> {
  await getAdminSql().begin(async (tx) => {
    await tx`SET LOCAL session_replication_role = replica`;
    await tx`
      UPDATE awcms_data_lifecycle_legal_holds
      SET released_at = clock_timestamp() - make_interval(days => ${days})
      WHERE id = ${holdId}
    `;
  });
}

suite("workflow retention expand (Issue #1818, ADR-0185 S1)", () => {
  let def1 = "";

  beforeAll(async () => {
    await setupIntegrationDatabase();
  });

  afterAll(async () => {
    await teardownIntegrationDatabase();
  });

  beforeEach(async () => {
    await resetDatabase();
    def1 = await seedTenant(T1, "wf-ret-one", APPROVER);
    await seedTenant(T2, "wf-ret-two");
  });

  describe("the completion clock (sql/755)", () => {
    test("the database stamps completed_at when an instance finishes, for every terminal status", async () => {
      for (const status of ["approved", "rejected", "cancelled"] as const) {
        const started = await start(T1, def1);

        expect(await completedAt(started.instanceId)).toBeNull();

        const before = await dbNow();

        await settle(T1, started, status);

        const stamp = await completedAt(started.instanceId);
        const after = await dbNow();

        expect(stamp).not.toBeNull();
        expect(stamp!.getTime()).toBeGreaterThanOrEqual(before.getTime() - 5);
        expect(stamp!.getTime()).toBeLessThanOrEqual(after.getTime() + 5);
      }
    });

    test("a value the caller supplies on the finishing UPDATE is overwritten", async () => {
      const started = await start(T1, def1);
      const before = await dbNow();

      await inTenant(T1, async (tx) => {
        await tx`
          INSERT INTO awcms_workflow_task_assignments
            (tenant_id, workflow_task_id, tenant_user_id, status)
          SELECT ${T1}, ${started.taskId}, id, 'pending'
          FROM awcms_tenant_users WHERE tenant_id = ${T1} LIMIT 1
        `;
        await tx`
          INSERT INTO awcms_workflow_decisions
            (tenant_id, workflow_task_id, decision, decided_by_tenant_user_id)
          SELECT ${T1}, ${started.taskId}, 'approve', id
          FROM awcms_tenant_users WHERE tenant_id = ${T1} LIMIT 1
        `;
        await tx`UPDATE awcms_workflow_tasks SET status = 'completed' WHERE id = ${started.taskId}`;
        await tx`
          UPDATE awcms_workflow_instances
          SET status = 'approved', updated_at = now(),
              completed_at = now() - interval '40 months'
          WHERE id = ${started.instanceId} AND status = 'pending'
        `;
      });

      const stamp = await completedAt(started.instanceId);

      expect(stamp!.getTime()).toBeGreaterThanOrEqual(before.getTime() - 5);
    });

    test("a back-dated updated_at written with the verdict does not make an instance eligible", async () => {
      const started = await start(T1, def1);

      await settle(T1, started, "approved", { updatedAtSql: "back_dated" });

      const rows = (await getAdminSql()`
        SELECT updated_at < now() - interval '29 months' AS back_dated
        FROM awcms_workflow_instances WHERE id = ${started.instanceId}
      `) as { back_dated: boolean }[];

      expect(rows[0]!.back_dated).toBe(true);
      expect(await eligible(T1, started.instanceId)).toBe(false);
    });

    test("completed_at cannot be supplied on INSERT", async () => {
      await assertRejected(
        inTenant(
          T1,
          (tx) => tx`
            INSERT INTO awcms_workflow_instances
              (tenant_id, workflow_definition_id, resource_type, resource_id,
               requested_by_tenant_user_id, completed_at)
            VALUES (${T1}, ${def1}, 'doc', ${crypto.randomUUID()}, ${REQUESTER}, now())
          `
        ),
        /WORKFLOW_INSTANCE_COMPLETED_AT/
      );
    });

    test("completed_at never changes once stamped, and a pending instance cannot carry one", async () => {
      const pending = await start(T1, def1);

      await assertRejected(
        inTenant(
          T1,
          (tx) =>
            tx`UPDATE awcms_workflow_instances SET completed_at = now() WHERE id = ${pending.instanceId}`
        ),
        /WORKFLOW_INSTANCE_COMPLETED_AT/
      );

      const done = await start(T1, def1);

      await settle(T1, done, "cancelled");

      // The owner holds every privilege: the trigger (and the terminal guard)
      // refuse, not a missing grant.
      await assertRejected(
        asOwner(
          T1,
          (tx) =>
            tx`UPDATE awcms_workflow_instances SET completed_at = now() - interval '60 months' WHERE id = ${done.instanceId}`
        ),
        /WORKFLOW_INSTANCE_COMPLETED_AT|WORKFLOW_INSTANCE_TERMINAL/
      );
    });

    test("even with the trigger off, only a finished instance can carry a value (CHECK)", async () => {
      const pending = await start(T1, def1);

      await assertRejected(
        getAdminSql().begin(async (tx) => {
          await tx`SET LOCAL session_replication_role = replica`;
          await tx`UPDATE awcms_workflow_instances SET completed_at = now() WHERE id = ${pending.instanceId}`;
        }),
        /awcms_workflow_instances_completed_at_status_check/
      );
    });

    test("the engine's own moves keep working (pending -> terminal with no completed_at in the statement)", async () => {
      const started = await start(T1, def1);

      await settle(T1, started, "approved");

      const rows = (await getAdminSql()`
        SELECT status FROM awcms_workflow_instances WHERE id = ${started.instanceId}
      `) as { status: string }[];

      expect(rows[0]!.status).toBe("approved");
    });
  });

  describe("the floor table (sql/756)", () => {
    test("holds exactly the four reviewed rows", async () => {
      const rows = (await getAdminSql()`
        SELECT resource_type, min_retention_months
        FROM awcms_workflow_resource_retention ORDER BY resource_type
      `) as { resource_type: string; min_retention_months: number }[];

      expect(rows).toEqual([
        {
          resource_type: "hr_attendance_correction",
          min_retention_months: 120
        },
        { resource_type: "omes_ai_egress_approval", min_retention_months: 24 },
        { resource_type: "omes_operation_request", min_retention_months: 24 },
        { resource_type: "procurement_document", min_retention_months: 120 }
      ]);
    });

    test("a floor can only lengthen: below 24 months, or an odd type name, is refused", async () => {
      await assertRejected(
        getAdminSql()`
          INSERT INTO awcms_workflow_resource_retention (resource_type, min_retention_months, basis)
          VALUES ('x_type', 23, 'too short')
        `,
        /months_check/
      );
      await assertRejected(
        getAdminSql()`
          INSERT INTO awcms_workflow_resource_retention (resource_type, min_retention_months, basis)
          VALUES ('Bad Type', 24, 'bad name')
        `,
        /type_check/
      );
    });

    test("no application role holds any privilege on it", async () => {
      if (appRoleActivated) {
        for (const verb of ["SELECT", "INSERT", "UPDATE", "DELETE"]) {
          const rows = (await getAdminSql()`
            SELECT has_table_privilege('awcms_app', 'awcms_workflow_resource_retention', ${verb}) AS held
          `) as { held: boolean }[];

          expect(rows[0]!.held).toBe(false);
        }

        await assertRejected(
          inTenant(
            T1,
            (tx) =>
              tx`UPDATE awcms_workflow_resource_retention SET min_retention_months = 24`
          ),
          /permission denied/i
        );
      }

      if (workerRoleActivated) {
        await assertRejected(
          getWorkerRoleSql()`SELECT * FROM awcms_workflow_resource_retention`,
          /permission denied/i
        );
      }
    });
  });

  describe("the tombstone table (sql/757)", () => {
    async function insertTombstone(tenant: string): Promise<string> {
      const rows = (await getAdminSql()`
        INSERT INTO awcms_workflow_purge_tombstones
          (tenant_id, instance_id, resource_type, resource_id, final_status,
           completed_at, completed_at_legacy, decisions_count, assignments_count,
           join_arrivals_count, tasks_count, decisions_digest)
        VALUES (${tenant}, ${crypto.randomUUID()}, 'doc', 'r-1', 'approved',
                now() - interval '30 months', false, 1, 1, 0, 1, ${"a".repeat(64)})
        RETURNING id
      `) as { id: string }[];

      return rows[0]!.id;
    }

    test("is append-only for every role: UPDATE and DELETE are refused even to the owner", async () => {
      const id = await insertTombstone(T1);

      await assertRejected(
        asOwner(
          T1,
          (tx) =>
            tx`UPDATE awcms_workflow_purge_tombstones SET resource_id = 'x' WHERE id = ${id}`
        ),
        /append-only/
      );
      await assertRejected(
        asOwner(
          T1,
          (tx) =>
            tx`DELETE FROM awcms_workflow_purge_tombstones WHERE id = ${id}`
        ),
        /append-only/
      );
    });

    test("the runtime role may read its own tenant's tombstones and write none", async () => {
      if (!appRoleActivated) return;

      const id = await insertTombstone(T1);

      const seen = (await inTenant(
        T1,
        (tx) => tx`SELECT id FROM awcms_workflow_purge_tombstones`
      )) as { id: string }[];

      expect(seen.map((row) => row.id)).toEqual([id]);

      const other = (await inTenant(
        T2,
        (tx) => tx`SELECT id FROM awcms_workflow_purge_tombstones`
      )) as { id: string }[];

      expect(other).toHaveLength(0);

      for (const statement of [
        (tx: Bun.TransactionSQL) =>
          tx`INSERT INTO awcms_workflow_purge_tombstones
               (tenant_id, instance_id, resource_type, resource_id, final_status,
                completed_at, completed_at_legacy, decisions_count, assignments_count,
                join_arrivals_count, tasks_count, decisions_digest)
             VALUES (${T1}, ${crypto.randomUUID()}, 'doc', 'r', 'approved', now(), false,
                     0, 0, 0, 0, ${"b".repeat(64)})`,
        (tx: Bun.TransactionSQL) =>
          tx`UPDATE awcms_workflow_purge_tombstones SET resource_id = 'x'`,
        (tx: Bun.TransactionSQL) =>
          tx`DELETE FROM awcms_workflow_purge_tombstones`,
        (tx: Bun.TransactionSQL) => tx`TRUNCATE awcms_workflow_purge_tombstones`
      ]) {
        await assertRejected(inTenant(T1, statement), /permission denied/i);
      }
    });

    test("a digest that is not 64 hex characters, or an unknown final status, is refused", async () => {
      await assertRejected(
        getAdminSql()`
          INSERT INTO awcms_workflow_purge_tombstones
            (tenant_id, instance_id, resource_type, resource_id, final_status,
             completed_at, completed_at_legacy, decisions_count, assignments_count,
             join_arrivals_count, tasks_count, decisions_digest)
          VALUES (${T1}, ${crypto.randomUUID()}, 'doc', 'r', 'approved', now(), false,
                  0, 0, 0, 0, 'abc')
        `,
        /digest_check/
      );
      await assertRejected(
        getAdminSql()`
          INSERT INTO awcms_workflow_purge_tombstones
            (tenant_id, instance_id, resource_type, resource_id, final_status,
             completed_at, completed_at_legacy, decisions_count, assignments_count,
             join_arrivals_count, tasks_count, decisions_digest)
          VALUES (${T1}, ${crypto.randomUUID()}, 'doc', 'r', 'pending', now(), false,
                  0, 0, 0, 0, ${"c".repeat(64)})
        `,
        /status_check/
      );
    });

    test("an instance is tombstoned once", async () => {
      const instance = crypto.randomUUID();
      const insert = () =>
        getAdminSql()`
          INSERT INTO awcms_workflow_purge_tombstones
            (tenant_id, instance_id, resource_type, resource_id, final_status,
             completed_at, completed_at_legacy, decisions_count, assignments_count,
             join_arrivals_count, tasks_count, decisions_digest)
          VALUES (${T1}, ${instance}, 'doc', 'r', 'approved', now(), false,
                  0, 0, 0, 0, ${"d".repeat(64)})
        `;

      await insert();
      await assertRejected(insert(), /instance_key/);
    });
  });

  describe("eligibility (sql/759)", () => {
    test("a pending instance is never eligible, however old", async () => {
      const started = await start(T1, def1);

      await getAdminSql().begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`UPDATE awcms_workflow_instances SET created_at = now() - interval '99 months', updated_at = now() - interval '99 months' WHERE id = ${started.instanceId}`;
      });

      expect(await eligible(T1, started.instanceId)).toBe(false);
    });

    test("a finished instance is eligible after 24 months and not before (completed_at), for each terminal status", async () => {
      for (const status of ["approved", "rejected", "cancelled"] as const) {
        const young = await start(T1, def1);
        const old = await start(T1, def1);

        await settle(T1, young, status);
        await settle(T1, old, status);
        await age(young.instanceId, 23);
        await age(old.instanceId, 25);

        expect(await eligible(T1, young.instanceId)).toBe(false);
        expect(await eligible(T1, old.instanceId)).toBe(true);
      }
    });

    test("an instance that finished before sql/755 falls back to updated_at", async () => {
      const young = await start(T1, def1);
      const old = await start(T1, def1);

      await settle(T1, young, "cancelled");
      await settle(T1, old, "cancelled");
      await age(young.instanceId, 23, true);
      await age(old.instanceId, 25, true);

      expect(await completedAt(old.instanceId)).toBeNull();
      expect(await eligible(T1, young.instanceId)).toBe(false);
      expect(await eligible(T1, old.instanceId)).toBe(true);
    });

    test("an unknown instance, another tenant's instance and a NULL argument are not eligible, all the same way", async () => {
      const started = await start(T1, def1);

      await settle(T1, started, "cancelled");
      await age(started.instanceId, 30);

      expect(await eligible(T1, started.instanceId)).toBe(true);
      expect(await eligible(T2, started.instanceId)).toBe(false);
      expect(await eligible(T1, crypto.randomUUID())).toBe(false);

      const nulls = (await asOwner(
        T1,
        (tx) => tx`
          SELECT awcms_workflow_instance_purge_eligible(NULL, ${started.instanceId}::uuid) AS a,
                 awcms_workflow_instance_purge_eligible(${T1}::uuid, NULL) AS b
        `
      )) as { a: boolean; b: boolean }[];

      expect(nulls[0]).toEqual({ a: false, b: false });
    });

    test("the floor of a resource type lengthens retention, and an unregistered type gets 24 months", async () => {
      const hr = await start(T1, def1, "hr_attendance_correction");
      const other = await start(T1, def1, "something_unregistered");

      await settle(T1, hr, "cancelled");
      await settle(T1, other, "cancelled");
      await age(hr.instanceId, 30);
      await age(other.instanceId, 30);

      expect(await eligible(T1, hr.instanceId)).toBe(false);
      expect(await eligible(T1, other.instanceId)).toBe(true);

      await age(hr.instanceId, 119);
      expect(await eligible(T1, hr.instanceId)).toBe(false);

      await age(hr.instanceId, 121);
      expect(await eligible(T1, hr.instanceId)).toBe(true);
    });

    test("a floor registered by a migration shorter than the default cannot exist: the default is the lower bound", async () => {
      // The CHECK refuses < 24 and the function takes GREATEST(24, floor): the
      // two layers a later edit of either cannot silently undo.
      const started = await start(T1, def1, "omes_operation_request");

      await settle(T1, started, "cancelled");
      await age(started.instanceId, 23);

      expect(await eligible(T1, started.instanceId)).toBe(false);

      await age(started.instanceId, 25);

      expect(await eligible(T1, started.instanceId)).toBe(true);
    });
  });

  describe("referencers (sql/758, sql/759)", () => {
    /** One old finished instance, plus a row of the given table that points at it. */
    async function referencedBy(
      table: "hr" | "procurement" | "omes_request" | "omes_egress"
    ): Promise<string> {
      const started = await start(T1, def1, "unregistered_type");

      await settle(T1, started, "cancelled");
      await age(started.instanceId, 200);

      const id = started.instanceId;

      await getAdminSql().begin(async (tx) => {
        // FKs and triggers off for the fixture only: the point is the lookup.
        await tx`SET LOCAL session_replication_role = replica`;

        if (table === "hr") {
          await tx`
            INSERT INTO awcms_hr_attendance_corrections
              (tenant_id, employment_id, kind, proposed_kind, proposed_occurred_at,
               reason, workflow_instance_id, requested_by)
            VALUES (${T1}, ${crypto.randomUUID()}, 'add', 'clock_in', now(), 'r',
                    ${id}, ${REQUESTER})
          `;
        } else if (table === "procurement") {
          await tx`
            INSERT INTO awcms_procurement_documents
              (tenant_id, document_no, mode, location_id, supplier_id,
               approval_status, approval_instance_id)
            VALUES (${T1}, 'PD-1', 'receive', ${crypto.randomUUID()},
                    ${crypto.randomUUID()}, 'pending', ${id})
          `;
        } else if (table === "omes_request") {
          await tx`
            INSERT INTO awcms_omes_operation_requests
              (tenant_id, request_id, server_id, operation, workflow_instance_id)
            VALUES (${T1}, 'req-1', 'srv', 'stop', ${id})
          `;
        } else {
          await tx`
            INSERT INTO awcms_omes_ai_egress_approvals
              (tenant_id, correlation_id, idempotency_key, server_id, policy_version,
               classification, destination, reason_code, requested_approve,
               workflow_instance_id)
            VALUES (${T1}, 'c-1', 'k-1', 'srv', 'p1', 'CONFIDENTIAL', 'private_endpoint',
                    'AI_EGRESS_APPROVAL_REQUIRED_CONFIDENTIAL_PRIVATE_ENDPOINT', true, ${id})
          `;
        }
      });

      return id;
    }

    test("an instance nothing points at is not referenced (the positive control of the four tests below)", async () => {
      const started = await start(T1, def1, "unregistered_type");

      await settle(T1, started, "cancelled");
      await age(started.instanceId, 200);

      expect(await referenced(T1, started.instanceId)).toBe(false);
      expect(await eligible(T1, started.instanceId)).toBe(true);
    });

    for (const [label, table] of [
      ["an HR attendance correction", "hr"],
      [
        "a procurement document (no foreign key: the case no constraint catches)",
        "procurement"
      ],
      ["an OMES operation request", "omes_request"],
      ["an OMES AI egress approval", "omes_egress"]
    ] as const) {
      test(`${label} reference holds the instance: referenced, not eligible, however old`, async () => {
        const id = await referencedBy(table);

        expect(await referenced(T1, id)).toBe(true);
        expect(await eligible(T1, id)).toBe(false);
      });
    }

    test("a NULL argument is referenced (fail closed)", async () => {
      const rows = (await asOwner(
        T1,
        (tx) => tx`
          SELECT awcms_workflow_instance_referenced(NULL, ${crypto.randomUUID()}::uuid) AS a,
                 awcms_workflow_instance_referenced(${T1}::uuid, NULL) AS b
        `
      )) as { a: boolean; b: boolean }[];

      expect(rows[0]).toEqual({ a: true, b: true });
    });

    test("a reference in another tenant does not hold this tenant's instance (the lookup is tenant-bound)", async () => {
      const id = await referencedBy("omes_request");

      expect(await referenced(T2, id)).toBe(false);
    });
  });

  describe("legal holds", () => {
    async function oldInstance(): Promise<string> {
      const started = await start(T1, def1, "unregistered_type");

      await settle(T1, started, "cancelled");
      await age(started.instanceId, 30);

      return started.instanceId;
    }

    test("a tenant-wide active hold holds it; releasing the hold frees it", async () => {
      const id = await oldInstance();

      expect(await eligible(T1, id)).toBe(true);

      const hold = await placeHold(T1, { descriptorKey: null });

      expect(await eligible(T1, id)).toBe(false);

      await getAdminSql()`
        UPDATE awcms_data_lifecycle_legal_holds
        SET status = 'released', released_at = now(), released_by = ${REQUESTER},
            release_reason = 'done'
        WHERE id = ${hold}
      `;

      // 30-day grace after the release (sql/956), on the database-stamped clock.
      expect(await eligible(T1, id)).toBe(false);
      await backdateRelease(hold, 29);
      expect(await eligible(T1, id)).toBe(false);
      await backdateRelease(hold, 31);
      expect(await eligible(T1, id)).toBe(true);
    });

    test("a hold on a workflow descriptor holds it; a hold on another descriptor does not", async () => {
      const id = await oldInstance();

      await placeHold(T1, { descriptorKey: "crm_leads.leads" });
      expect(await eligible(T1, id)).toBe(true);

      await placeHold(T1, { descriptorKey: "workflow.workflow_instances" });
      expect(await eligible(T1, id)).toBe(false);
    });

    test("a hold that expired more than 30 days ago, or has not started, does not hold; one that lapsed 29 days ago still does (same 30-day grace as a release)", async () => {
      const id = await oldInstance();

      await placeHold(T1, { descriptorKey: null, endsAtSql: "lapsed31" });
      await placeHold(T1, { descriptorKey: null, startsAtSql: "future" });
      expect(await eligible(T1, id)).toBe(true);

      await placeHold(T1, { descriptorKey: null, endsAtSql: "lapsed29" });
      expect(await eligible(T1, id)).toBe(false);

      await placeHold(T1, { descriptorKey: null, endsAtSql: "future" });
      expect(await eligible(T1, id)).toBe(false);
    });

    test("another tenant's hold does not hold this tenant's instance", async () => {
      const id = await oldInstance();

      await placeHold(T2, { descriptorKey: null });
      expect(await eligible(T1, id)).toBe(true);
    });
  });

  describe("who may call the functions", () => {
    test("neither the runtime role nor the worker (nor PUBLIC) holds EXECUTE", async () => {
      for (const fn of [
        "awcms_workflow_instance_referenced(uuid,uuid)",
        "awcms_workflow_instance_purge_eligible(uuid,uuid)"
      ]) {
        const rows = (await getAdminSql()`
          SELECT has_function_privilege('awcms_app', ${fn}, 'EXECUTE') AS app,
                 has_function_privilege('awcms_worker', ${fn}, 'EXECUTE') AS worker,
                 has_function_privilege('public', ${fn}, 'EXECUTE') AS pub
        `) as { app: boolean; worker: boolean; pub: boolean }[];

        expect(rows[0]).toEqual({ app: false, worker: false, pub: false });
      }

      if (appRoleActivated) {
        await assertRejected(
          inTenant(
            T1,
            (tx) =>
              tx`SELECT awcms_workflow_instance_purge_eligible(${T1}, ${crypto.randomUUID()})`
          ),
          /permission denied/i
        );
      }
    });

    test("the functions are read-only SECURITY INVOKER with a pinned search path", async () => {
      const rows = (await getAdminSql()`
        SELECT p.proname, p.prosecdef, p.provolatile::text AS volatility,
               COALESCE(p.proconfig, ARRAY[]::text[]) AS config
        FROM pg_proc p
        WHERE p.proname IN ('awcms_workflow_instance_referenced',
                            'awcms_workflow_instance_purge_eligible')
        ORDER BY p.proname
      `) as {
        proname: string;
        prosecdef: boolean;
        volatility: string;
        config: string[];
      }[];

      expect(rows).toHaveLength(2);

      for (const row of rows) {
        expect(row.prosecdef).toBe(false);
        expect(row.volatility).toBe("s");
        expect(row.config).toEqual(["search_path=pg_catalog, public, pg_temp"]);
      }
    });
  });
});
