/**
 * Workflow retention, slice S2: the purge roles, the definer functions, the
 * delete exemptions and the RESTRICTIVE floors — Issue #1818, ADR-0185
 * (`sql/792` to `sql/795`), against a real PostgreSQL under the
 * ephemeral-database harness.
 *
 * Every role under test LOGS IN as itself (the harness flips the NOLOGIN roles
 * to LOGIN with a fixture password for the duration of the file, like
 * `email-senders-verify-role`): the delete exemption keys on `current_user`, and
 * a `SET ROLE` from a superuser would prove nothing about who can reach it. The
 * two layers that stand behind the function (the trigger and the floors) are
 * attacked ALONE in a rolled-back transaction as the owner role, with the other
 * layer removed, so a mutation of either is a RED test of its own.
 *
 * What a purge is allowed to be: ONE finished instance, whole, 1,825 days after
 * the database stamped its completion (more under a resource floor), never while
 * a referencer or an active legal hold holds it; the decision log and the
 * terminal instance stay append-only and final for everybody else, and no role,
 * the purge owner included, can UPDATE either.
 *
 * MUTATION PROOFS (run, not assumed: each mutation was applied to the migration,
 * the ephemeral database rebuilt from it and this file run, and the migration
 * restored; the tests that go RED are listed; the exact bodies, floors and
 * privileges are ALSO pinned by `workflow-retention-readiness`).
 *
 * - The decisions trigger's role test replaced by `true` -> "awcms_app is refused
 *   DELETE on a 66-month-old ... by the trigger" and "a setting is not a key".
 * - The decisions trigger's eligibility call replaced by `true` -> "the TRIGGER
 *   alone ... the owner's DELETE of a 59-month instance's row raises".
 * - The instances guard's eligibility call replaced by `true`, and the shared
 *   delete guard's (tasks, seats, join arrivals) likewise -> the same test.
 * - The instances floor opened (`USING (true)`) -> "the FLOOR alone ... invisible
 *   to the owner's DELETE".
 * - The tombstone floor opened (`true OR ...`) -> "the tombstone floor".
 * - The purge function without its eligibility test -> "pending, 59 months,
 *   another tenant's ...", and the two "what holds an instance" tests that call it.
 * - The purge function without its tenant guard -> "a tenant argument that is not
 *   the transaction tenant RAISES".
 * - The purge function without its last referencer look -> "a reference that
 *   appears between the eligibility test and the delete".
 * - The digest separator changed -> "writes the tombstone ... digest".
 * - The advisory lock removed -> "two concurrent purges of one instance".
 * - The candidate list without its eligibility filter -> "returns ids and their
 *   completion instant only", "250 eligible instances ..." and the held-instance
 *   test.
 * - A column UPDATE granted to the owner role -> "the owner role can neither
 *   INSERT nor UPDATE any workflow table"; SELECT granted to the job role ->
 *   "the job role holds NO table privilege".
 * - NOT proven here: the lock-order of the advisory key against a row lock (the
 *   function takes no row lock by design: that needs UPDATE).
 *
 * Gated on `DATABASE_URL` (harness section Gating).
 */
import { createHash } from "node:crypto";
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
  getAppRoleSql,
  getWorkerRoleSql,
  integrationEnabled,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase,
  workerRoleActivated
} from "./harness";
import { resetDatabaseCircuitBreakerForTests } from "../../src/lib/database/circuit-breaker";

const suite = integrationEnabled ? describe : describe.skip;

async function assertRejected(
  promise: Promise<unknown>,
  expected: RegExp
): Promise<void> {
  const error = await assertRejectedByDatabase(promise, String(expected));
  resetDatabaseCircuitBreakerForTests();
  expect(error.message).toMatch(expected);
}

const OWNER = "awcms_workflow_purge_owner";
const JOB = "awcms_workflow_purge";
const PASSWORD = "integration_workflow_purge_password";

const T1 = "e1818200-0000-4000-8000-00000000000a";
const T2 = "e1818200-0000-4000-8000-00000000000b";
const APPROVER = "e1818200-0000-4000-8000-0000000000a2";
const DELEGATE = "e1818200-0000-4000-8000-0000000000a3";
const REQUESTER = "e1818200-0000-4000-8000-0000000000a1";

let ownerSql: Bun.SQL | undefined;
let jobSql: Bun.SQL | undefined;

class Rollback extends Error {}

/** Run `work` as `sql` in the tenant, in a transaction that is committed. */
function inTenant<T>(
  sql: Bun.SQL,
  tenant: string,
  work: (tx: Bun.TransactionSQL) => Promise<T>
): Promise<T> {
  return sql.begin(async (tx) => {
    await tx`SELECT set_config('app.current_tenant_id', ${tenant}, true)`;

    return work(tx);
  }) as Promise<T>;
}

type Tree = {
  instanceId: string;
  taskIds: string[];
  decisionIds: string[];
  /** The canonical text the tombstone digest is made of, computed here. */
  digest: string;
  decisions: number;
  assignments: number;
  joins: number;
  tasks: number;
};

type TreeSpec = {
  tenant?: string;
  status?: "approved" | "rejected" | "cancelled" | "pending";
  /** Months since completion; `legacy` clears `completed_at` and ages `updated_at`. */
  months: number;
  legacy?: boolean;
  resourceType?: string;
  resourceId?: string;
  tasks?: number;
  decisionsPerTask?: number;
  onBehalf?: boolean;
  joins?: number;
};

const definitions: Record<string, string> = {};

async function seedTenant(tenant: string, code: string): Promise<void> {
  const sql = getAdminSql();

  await sql`
    INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
    VALUES (${tenant}, ${code}, ${code})
  `;

  const definition = (await sql`
    INSERT INTO awcms_workflow_definitions
      (tenant_id, workflow_key, name, version, lifecycle_status, graph)
    VALUES (${tenant}, ${`wf.${crypto.randomUUID()}`}, 'Purge', 1, 'active',
            ${{ startNodeId: "end", nodes: [{ id: "end", type: "end", outcome: "approved" }] }}::jsonb)
    RETURNING id
  `) as { id: string }[];

  definitions[tenant] = definition[0]!.id;
}

/**
 * A finished instance with its whole tree, written with the guards OFF (the
 * fixture only); every assertion runs with them ON. Decision timestamps are
 * explicit microsecond literals so the digest can be recomputed here.
 */
async function seedTree(spec: TreeSpec): Promise<Tree> {
  const tenant = spec.tenant ?? T1;
  const status = spec.status ?? "approved";
  const taskCount = spec.tasks ?? 2;
  const perTask = spec.decisionsPerTask ?? 2;

  return getAdminSql().begin(async (tx) => {
    await tx`SET LOCAL session_replication_role = replica`;

    const instance = (await tx`
      INSERT INTO awcms_workflow_instances
        (tenant_id, workflow_definition_id, resource_type, resource_id, status,
         requested_by_tenant_user_id, completed_at, updated_at, facts)
      VALUES (${tenant}, ${definitions[tenant]!}, ${spec.resourceType ?? "doc"},
              ${spec.resourceId ?? crypto.randomUUID()}, ${status}, ${REQUESTER},
              ${
                status === "pending" || spec.legacy
                  ? null
                  : tx`now() - make_interval(months => ${spec.months})`
              },
              ${
                spec.legacy
                  ? tx`now() - make_interval(months => ${spec.months})`
                  : tx`now()`
              },
              ${{ amount: 10 }}::jsonb)
      RETURNING id
    `) as { id: string }[];
    const instanceId = instance[0]!.id;
    const taskIds: string[] = [];
    const decisionIds: string[] = [];
    const lines: { id: string; line: string }[] = [];
    let assignments = 0;

    for (let t = 0; t < taskCount; t += 1) {
      const task = (await tx`
        INSERT INTO awcms_workflow_tasks (tenant_id, workflow_instance_id, node_id, status)
        VALUES (${tenant}, ${instanceId}, ${`node-${t}`}, 'completed')
        RETURNING id
      `) as { id: string }[];

      taskIds.push(task[0]!.id);

      await tx`
        INSERT INTO awcms_workflow_task_assignments (tenant_id, workflow_task_id, tenant_user_id, status)
        VALUES (${tenant}, ${task[0]!.id}, ${APPROVER}, 'decided')
      `;
      assignments += 1;

      for (let d = 0; d < perTask; d += 1) {
        const stamp = `2026-01-0${(d % 8) + 1} 03:04:05.${String(123456 + t * 10 + d)}+00`;
        const onBehalf = spec.onBehalf && d === 1 ? REQUESTER : null;
        // One ordinary decision per seat (sql/301): a distinct decider each.
        const decider =
          d === 0 ? APPROVER : d === 1 ? DELEGATE : crypto.randomUUID();
        const decision = d % 2 === 0 ? "approve" : "reject";
        const row = (await tx`
          INSERT INTO awcms_workflow_decisions
            (tenant_id, workflow_task_id, decision, decided_by_tenant_user_id,
             on_behalf_of_tenant_user_id, created_at, reason)
          VALUES (${tenant}, ${task[0]!.id}, ${decision}, ${decider},
                  ${onBehalf}, ${stamp}::timestamptz, 'free text that must never reach the tombstone')
          RETURNING id
        `) as { id: string }[];

        decisionIds.push(row[0]!.id);
        lines.push({
          id: row[0]!.id,
          line: `${decision}|${decider}|${onBehalf ?? ""}|${stamp.slice(0, 10)}T${stamp.slice(11, 26)}Z`
        });
      }
    }

    for (let j = 0; j < (spec.joins ?? 1); j += 1) {
      await tx`
        INSERT INTO awcms_workflow_join_arrivals
          (tenant_id, workflow_instance_id, join_node_id, branch_node_id)
        VALUES (${tenant}, ${instanceId}, 'join', ${`branch-${j}`})
      `;
    }

    const digest = createHash("sha256")
      .update(
        lines
          .sort((a, b) => (a.id < b.id ? -1 : 1))
          .map((l) => l.line)
          .join("\n"),
        "utf8"
      )
      .digest("hex");

    return {
      instanceId,
      taskIds,
      decisionIds,
      digest,
      decisions: taskCount * perTask,
      assignments,
      joins: spec.joins ?? 1,
      tasks: taskCount
    };
  }) as Promise<Tree>;
}

async function rowCounts(instanceId: string): Promise<Record<string, number>> {
  const rows = (await getAdminSql()`
    SELECT
      (SELECT count(*) FROM awcms_workflow_instances WHERE id = ${instanceId})::int AS instances,
      (SELECT count(*) FROM awcms_workflow_tasks WHERE workflow_instance_id = ${instanceId})::int AS tasks,
      (SELECT count(*) FROM awcms_workflow_task_assignments a
        JOIN awcms_workflow_tasks t ON t.id = a.workflow_task_id
        WHERE t.workflow_instance_id = ${instanceId})::int AS assignments,
      (SELECT count(*) FROM awcms_workflow_decisions d
        JOIN awcms_workflow_tasks t ON t.id = d.workflow_task_id
        WHERE t.workflow_instance_id = ${instanceId})::int AS decisions,
      (SELECT count(*) FROM awcms_workflow_join_arrivals WHERE workflow_instance_id = ${instanceId})::int AS joins
  `) as Record<string, number>[];

  return rows[0]!;
}

async function purge(
  tenant: string,
  instanceId: string,
  sql: Bun.SQL = jobSql!
): Promise<{
  purged: boolean;
  decisions_deleted: number;
  assignments_deleted: number;
  join_arrivals_deleted: number;
  tasks_deleted: number;
}> {
  const rows = (await inTenant(
    sql,
    tenant,
    (tx) =>
      tx`SELECT * FROM awcms_workflow_purge_instance(${tenant}, ${instanceId})`
  )) as {
    purged: boolean;
    decisions_deleted: number;
    assignments_deleted: number;
    join_arrivals_deleted: number;
    tasks_deleted: number;
  }[];

  return rows[0]!;
}

const NOT_PURGED = {
  purged: false,
  decisions_deleted: 0,
  assignments_deleted: 0,
  join_arrivals_deleted: 0,
  tasks_deleted: 0
};

async function connectAs(role: string): Promise<Bun.SQL> {
  const database = (
    (await getAdminSql()`SELECT current_database() AS name`) as {
      name: string;
    }[]
  )[0]!.name;
  const url = new URL(process.env.DATABASE_URL!);

  url.username = role;
  url.password = PASSWORD;
  url.pathname = `/${database}`;

  await getAdminSql().unsafe(`ALTER ROLE ${role} LOGIN PASSWORD '${PASSWORD}'`);

  return new Bun.SQL(url.toString(), { max: 2 });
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

suite("workflow retention purge (Issue #1818, ADR-0185 S2)", () => {
  beforeAll(async () => {
    await setupIntegrationDatabase();
    ownerSql = await connectAs(OWNER);
    jobSql = await connectAs(JOB);
  });

  afterAll(async () => {
    await ownerSql?.close({ timeout: 1 });
    await jobSql?.close({ timeout: 1 });
    ownerSql = undefined;
    jobSql = undefined;
    // Back to the shipped state (sql/792: NOLOGIN, passwordless).
    for (const role of [OWNER, JOB]) {
      await getAdminSql().unsafe(`ALTER ROLE ${role} NOLOGIN PASSWORD NULL`);
    }
    await teardownIntegrationDatabase();
  });

  beforeEach(async () => {
    await resetDatabase();
    await seedTenant(T1, "wf-purge-one");
    await seedTenant(T2, "wf-purge-two");
  });

  describe("who the roles are, and what they hold", () => {
    test("the connections ARE the roles, and neither is a superuser or bypasses RLS", async () => {
      for (const [sql, role] of [
        [ownerSql!, OWNER],
        [jobSql!, JOB]
      ] as const) {
        const rows = (await sql`
          SELECT current_user AS who, r.rolsuper, r.rolbypassrls, r.rolcreaterole
          FROM pg_roles r WHERE r.rolname = current_user
        `) as {
          who: string;
          rolsuper: boolean;
          rolbypassrls: boolean;
          rolcreaterole: boolean;
        }[];

        expect(rows[0]).toEqual({
          who: role,
          rolsuper: false,
          rolbypassrls: false,
          rolcreaterole: false
        });
      }
    });

    test("neither role is a member of any role, and nobody is a member of either", async () => {
      const rows = (await getAdminSql()`
        SELECT count(*)::int AS n FROM pg_auth_members m
        WHERE m.roleid IN (SELECT oid FROM pg_roles WHERE rolname IN (${OWNER}, ${JOB}))
           OR m.member IN (SELECT oid FROM pg_roles WHERE rolname IN (${OWNER}, ${JOB}))
      `) as { n: number }[];

      expect(rows[0]!.n).toBe(0);
    });

    test("the job role holds no workflow table privilege at all (only the tenant ids and its own audit INSERT, sql/947), and cannot read or delete a workflow table", async () => {
      const rows = (await getAdminSql()`
        SELECT count(*)::int AS n FROM information_schema.role_table_grants
        WHERE grantee = ${JOB} AND table_schema = 'public'
      `) as { n: number }[];
      const columns = (await getAdminSql()`
        SELECT DISTINCT table_name FROM information_schema.column_privileges
        WHERE grantee = ${JOB} AND table_schema = 'public'
        ORDER BY 1
      `) as { table_name: string }[];

      expect(rows[0]!.n).toBe(0);
      expect(columns.map((row) => row.table_name)).toEqual([
        "awcms_audit_events",
        "awcms_tenants"
      ]);

      const tree = await seedTree({ months: 66 });

      for (const statement of [
        (tx: Bun.TransactionSQL) => tx`SELECT * FROM awcms_workflow_instances`,
        (tx: Bun.TransactionSQL) => tx`SELECT id FROM awcms_workflow_decisions`,
        (tx: Bun.TransactionSQL) =>
          tx`DELETE FROM awcms_workflow_decisions WHERE id = ${tree.decisionIds[0]!}`,
        (tx: Bun.TransactionSQL) =>
          tx`DELETE FROM awcms_workflow_instances WHERE id = ${tree.instanceId}`,
        (tx: Bun.TransactionSQL) =>
          tx`SELECT * FROM awcms_workflow_purge_tombstones`
      ]) {
        await assertRejected(
          inTenant(jobSql!, T1, statement),
          /permission denied/i
        );
      }
    });

    test("the owner role can neither INSERT nor UPDATE any workflow table, nor TRUNCATE, nor read a definition", async () => {
      const tree = await seedTree({ months: 66 });

      for (const statement of [
        (tx: Bun.TransactionSQL) =>
          tx`UPDATE awcms_workflow_decisions SET decision = 'approve' WHERE id = ${tree.decisionIds[0]!}`,
        (tx: Bun.TransactionSQL) =>
          tx`UPDATE awcms_workflow_instances SET updated_at = now() WHERE id = ${tree.instanceId}`,
        (tx: Bun.TransactionSQL) =>
          tx`SELECT id FROM awcms_workflow_instances WHERE id = ${tree.instanceId} FOR UPDATE`,
        (tx: Bun.TransactionSQL) =>
          tx`INSERT INTO awcms_workflow_decisions (tenant_id, workflow_task_id, decision, decided_by_tenant_user_id)
             VALUES (${T1}, ${tree.taskIds[0]!}, 'approve', ${APPROVER})`,
        (tx: Bun.TransactionSQL) => tx`TRUNCATE awcms_workflow_decisions`,
        (tx: Bun.TransactionSQL) =>
          tx`SELECT id FROM awcms_workflow_definitions`,
        (tx: Bun.TransactionSQL) =>
          tx`UPDATE awcms_workflow_purge_tombstones SET resource_id = 'x'`,
        (tx: Bun.TransactionSQL) =>
          tx`UPDATE awcms_data_lifecycle_legal_holds SET status = 'released'`,
        (tx: Bun.TransactionSQL) =>
          tx`UPDATE awcms_workflow_resource_retention SET min_retention_months = 24`
      ]) {
        await assertRejected(
          inTenant(ownerSql!, T1, statement),
          /permission denied/i
        );
      }
    });

    test("only the job role (and the owner) may execute the two functions; the runtime role, the worker and PUBLIC may not", async () => {
      for (const fn of [
        "awcms_workflow_purge_candidates(uuid,integer,timestamp with time zone,uuid)",
        "awcms_workflow_purge_instance(uuid,uuid)"
      ]) {
        const rows = (await getAdminSql()`
          SELECT has_function_privilege(${JOB}, ${fn}, 'EXECUTE') AS job,
                 has_function_privilege('awcms_app', ${fn}, 'EXECUTE') AS app,
                 has_function_privilege('awcms_worker', ${fn}, 'EXECUTE') AS worker,
                 has_function_privilege('public', ${fn}, 'EXECUTE') AS pub
        `) as { job: boolean; app: boolean; worker: boolean; pub: boolean }[];

        expect(rows[0]).toEqual({
          job: true,
          app: false,
          worker: false,
          pub: false
        });
      }

      const tree = await seedTree({ months: 66 });

      if (appRoleActivated) {
        await assertRejected(
          inTenant(
            getAppRoleSql(),
            T1,
            (tx) =>
              tx`SELECT * FROM awcms_workflow_purge_instance(${T1}, ${tree.instanceId})`
          ),
          /permission denied/i
        );
      }

      if (workerRoleActivated) {
        await assertRejected(
          inTenant(
            getWorkerRoleSql(),
            T1,
            (tx) => tx`SELECT * FROM awcms_workflow_purge_candidates(${T1}, 10)`
          ),
          /permission denied/i
        );
      }

      expect((await rowCounts(tree.instanceId)).instances).toBe(1);
    });
  });

  describe("the decision log and the terminal instance stay closed to everybody else", () => {
    test("awcms_app is refused DELETE on a 66-month-old decision, task, seat and instance, by privilege AND, with the privilege re-granted, by the trigger", async () => {
      if (!appRoleActivated) return;

      const tree = await seedTree({ months: 66 });
      const app = getAppRoleSql();
      const statements = [
        (tx: Bun.TransactionSQL) =>
          tx`DELETE FROM awcms_workflow_decisions WHERE id = ${tree.decisionIds[0]!}`,
        (tx: Bun.TransactionSQL) =>
          tx`DELETE FROM awcms_workflow_task_assignments WHERE workflow_task_id = ${tree.taskIds[0]!}`,
        (tx: Bun.TransactionSQL) =>
          tx`DELETE FROM awcms_workflow_tasks WHERE id = ${tree.taskIds[0]!}`,
        (tx: Bun.TransactionSQL) =>
          tx`DELETE FROM awcms_workflow_join_arrivals WHERE workflow_instance_id = ${tree.instanceId}`,
        (tx: Bun.TransactionSQL) =>
          tx`DELETE FROM awcms_workflow_instances WHERE id = ${tree.instanceId}`
      ];

      for (const statement of statements) {
        await assertRejected(
          inTenant(app, T1, statement),
          /permission denied/i
        );
      }

      // Layer 2 alone: the privilege put back, in a transaction rolled back.
      for (const [table, statement] of [
        ["awcms_workflow_decisions", statements[0]!],
        ["awcms_workflow_task_assignments", statements[1]!],
        ["awcms_workflow_tasks", statements[2]!],
        ["awcms_workflow_join_arrivals", statements[3]!],
        ["awcms_workflow_instances", statements[4]!]
      ] as const) {
        await assertRejected(
          getAdminSql().begin(async (tx) => {
            await tx.unsafe(`GRANT DELETE ON ${table} TO awcms_app`);
            await tx.unsafe(`SET LOCAL ROLE awcms_app`);
            await tx`SELECT set_config('app.current_tenant_id', ${T1}, true)`;
            await statement(tx);
            throw new Rollback();
          }),
          /append-only|never deleted/i
        );
      }

      expect((await rowCounts(tree.instanceId)).decisions).toBe(tree.decisions);
    });

    test("a setting is not a key: awcms_app cannot open the delete by setting anything first", async () => {
      if (!appRoleActivated) return;

      const tree = await seedTree({ months: 66 });

      await assertRejected(
        getAdminSql().begin(async (tx) => {
          await tx.unsafe(
            `GRANT DELETE ON awcms_workflow_decisions TO awcms_app`
          );
          await tx.unsafe(`SET LOCAL ROLE awcms_app`);
          await tx`SELECT set_config('app.workflow_purge', 'on', true)`;
          await tx`SELECT set_config('app.current_tenant_id', ${T1}, true)`;
          await tx`DELETE FROM awcms_workflow_decisions WHERE id = ${tree.decisionIds[0]!}`;
        }),
        /append-only/i
      );
    });

    test("nobody can UPDATE a decision or a terminal instance, the table owner and the purge owner included", async () => {
      const tree = await seedTree({ months: 66 });

      await assertRejected(
        getAdminSql().begin(async (tx) => {
          await tx.unsafe(
            `GRANT UPDATE ON awcms_workflow_decisions TO ${OWNER}`
          );
          await tx.unsafe(`SET LOCAL ROLE ${OWNER}`);
          await tx`SELECT set_config('app.current_tenant_id', ${T1}, true)`;
          await tx`UPDATE awcms_workflow_decisions SET decision = 'reject' WHERE id = ${tree.decisionIds[0]!}`;
        }),
        /append-only/i
      );
      await assertRejected(
        getAdminSql().begin(async (tx) => {
          await tx.unsafe(
            `GRANT UPDATE ON awcms_workflow_instances TO ${OWNER}`
          );
          await tx.unsafe(`SET LOCAL ROLE ${OWNER}`);
          await tx`SELECT set_config('app.current_tenant_id', ${T1}, true)`;
          await tx`UPDATE awcms_workflow_instances SET updated_at = now() WHERE id = ${tree.instanceId}`;
        }),
        /WORKFLOW_INSTANCE_TERMINAL/
      );
    });
  });

  describe("the owner role's two layers, each attacked alone", () => {
    /** As the owner role, in the tenant, with `setup` run first as the superuser; rolled back. */
    async function asOwnerAlone<T>(
      setup: string[],
      work: (tx: Bun.TransactionSQL) => Promise<T>
    ): Promise<T> {
      let out: T | undefined;

      try {
        await getAdminSql().begin(async (tx) => {
          for (const statement of setup) await tx.unsafe(statement);

          await tx.unsafe(`SET LOCAL ROLE ${OWNER}`);
          await tx`SELECT set_config('app.current_tenant_id', ${T1}, true)`;
          out = await work(tx);
          throw new Rollback();
        });
      } catch (error) {
        if (!(error instanceof Rollback)) throw error;
      }

      return out as T;
    }

    const FLOORED = [
      ["awcms_workflow_decisions", "awcms_workflow_decisions_purge_floor"],
      [
        "awcms_workflow_task_assignments",
        "awcms_workflow_task_assignments_purge_floor"
      ],
      [
        "awcms_workflow_join_arrivals",
        "awcms_workflow_join_arrivals_purge_floor"
      ],
      ["awcms_workflow_tasks", "awcms_workflow_tasks_purge_floor"],
      ["awcms_workflow_instances", "awcms_workflow_instances_purge_floor"]
    ] as const;

    /** Remove, as the superuser with the guards off, the rows that would hold `table`'s rows by foreign key. */
    function withoutChildren(table: string, tree: Tree): string[] {
      const tasks = `(SELECT id FROM awcms_workflow_tasks WHERE workflow_instance_id = '${tree.instanceId}')`;
      const decisions = `DELETE FROM awcms_workflow_decisions WHERE workflow_task_id IN ${tasks}`;
      const seats = `DELETE FROM awcms_workflow_task_assignments WHERE workflow_task_id IN ${tasks}`;
      const joins = `DELETE FROM awcms_workflow_join_arrivals WHERE workflow_instance_id = '${tree.instanceId}'`;
      const deleteTasks = `DELETE FROM awcms_workflow_tasks WHERE workflow_instance_id = '${tree.instanceId}'`;
      const guardsOff = "SET LOCAL session_replication_role = replica";
      const guardsOn = "SET LOCAL session_replication_role = origin";

      if (table === "awcms_workflow_tasks") {
        return [guardsOff, decisions, seats, guardsOn];
      }

      if (table === "awcms_workflow_instances") {
        return [guardsOff, decisions, seats, joins, deleteTasks, guardsOn];
      }

      return [];
    }

    function whereOf(table: string, tree: Tree): string {
      switch (table) {
        case "awcms_workflow_decisions":
          return `workflow_task_id = '${tree.taskIds[0]}'`;
        case "awcms_workflow_task_assignments":
          return `workflow_task_id = '${tree.taskIds[0]}'`;
        case "awcms_workflow_instances":
          return `id = '${tree.instanceId}'`;
        default:
          return `workflow_instance_id = '${tree.instanceId}'`;
      }
    }

    test("the FLOOR alone (the triggers off): a row of a 59-month instance is invisible to the owner's DELETE; of a 61-month one it is not", async () => {
      const young = await seedTree({ months: 59 });
      const old = await seedTree({ months: 61 });

      for (const [table] of FLOORED) {
        const noTriggers = (tree: Tree) => [
          ...withoutChildren(table, tree),
          `ALTER TABLE ${table} DISABLE TRIGGER USER`
        ];
        const youngCount = await asOwnerAlone(noTriggers(young), async (tx) => {
          const rows = (await tx.unsafe(
            `DELETE FROM ${table} WHERE ${whereOf(table, young)} RETURNING 1`
          )) as unknown[];

          return rows.length;
        });
        const oldCount = await asOwnerAlone(noTriggers(old), async (tx) => {
          const rows = (await tx.unsafe(
            `DELETE FROM ${table} WHERE ${whereOf(table, old)} RETURNING 1`
          )) as unknown[];

          return rows.length;
        });

        expect([table, youngCount]).toEqual([table, 0]);
        expect(oldCount).toBeGreaterThan(0);
      }
    });

    test("the TRIGGER alone (the floors dropped): the owner's DELETE of a 59-month instance's row raises; of a 61-month one it passes", async () => {
      const young = await seedTree({ months: 59 });
      const old = await seedTree({ months: 61 });

      for (const [table, policy] of FLOORED) {
        const noFloor = (tree: Tree) => [
          ...withoutChildren(table, tree),
          `DROP POLICY ${policy} ON ${table}`
        ];

        await assertRejected(
          asOwnerAlone(noFloor(young), (tx) =>
            tx.unsafe(`DELETE FROM ${table} WHERE ${whereOf(table, young)}`)
          ),
          /append-only|never deleted/i
        );

        const deleted = await asOwnerAlone(noFloor(old), async (tx) => {
          const rows = (await tx.unsafe(
            `DELETE FROM ${table} WHERE ${whereOf(table, old)} RETURNING 1`
          )) as unknown[];

          return rows.length;
        });

        expect(deleted).toBeGreaterThan(0);
      }
    });

    test("a direct DELETE by the owner of a task whose instance is held (floor of 120 months, a legal hold) removes nothing", async () => {
      const regulated = await seedTree({
        months: 66,
        resourceType: "hr_attendance_correction"
      });
      const held = await seedTree({ months: 66 });

      await getAdminSql()`
        INSERT INTO awcms_data_lifecycle_legal_holds
          (tenant_id, descriptor_key, scope_description, reason, authority_reference, requested_by)
        VALUES (${T1}, 'workflow.workflow_tasks', 's', 'r', 'a', ${REQUESTER})
      `;

      for (const tree of [regulated, held]) {
        const rows = await inTenant(
          ownerSql!,
          T1,
          async (tx) =>
            tx`DELETE FROM awcms_workflow_decisions
             WHERE workflow_task_id = ${tree.taskIds[0]!} RETURNING id`
        );

        expect(rows).toHaveLength(0);
        expect((await rowCounts(tree.instanceId)).decisions).toBe(
          tree.decisions
        );
      }
    });

    test("the owner cannot reach another tenant's rows either", async () => {
      const foreign = await seedTree({ tenant: T2, months: 66 });
      const rows = await inTenant(
        ownerSql!,
        T1,
        async (tx) =>
          tx`DELETE FROM awcms_workflow_decisions
           WHERE workflow_task_id = ${foreign.taskIds[0]!} RETURNING id`
      );

      expect(rows).toHaveLength(0);
    });

    test("the tombstone floor: the owner can write a tombstone only for an instance that no longer exists", async () => {
      const alive = await seedTree({ months: 66 });
      const insert = (instanceId: string) =>
        inTenant(
          ownerSql!,
          T1,
          (tx) => tx`
            INSERT INTO awcms_workflow_purge_tombstones
              (tenant_id, instance_id, resource_type, resource_id, final_status,
               completed_at, completed_at_legacy, decisions_count, assignments_count,
               join_arrivals_count, tasks_count, decisions_digest)
            VALUES (${T1}, ${instanceId}, 'doc', 'r', 'approved', now(), false, 0, 0, 0, 0,
                    ${"e".repeat(64)})
          `
        );

      await assertRejected(insert(alive.instanceId), /row-level security/i);
      await insert(crypto.randomUUID());
    });

    test("the owner cannot write a dated tombstone or choose its id", async () => {
      for (const column of ["purged_at", "id"]) {
        await assertRejected(
          inTenant(
            ownerSql!,
            T1,
            (tx) =>
              tx.unsafe(
                `INSERT INTO awcms_workflow_purge_tombstones
                   (tenant_id, instance_id, resource_type, resource_id, final_status,
                    completed_at, completed_at_legacy, decisions_count, assignments_count,
                    join_arrivals_count, tasks_count, decisions_digest, ${column})
                 VALUES ('${T1}', '${crypto.randomUUID()}', 'doc', 'r', 'approved', now(), false,
                         0, 0, 0, 0, '${"f".repeat(64)}',
                         ${column === "id" ? `'${crypto.randomUUID()}'` : "now() - interval '99 days'"})`
              ) as Promise<unknown>
          ),
          /permission denied/i
        );
      }
    });
  });

  describe("awcms_workflow_purge_instance", () => {
    test("purges one finished tree whole, in the tenant, and says how many rows went", async () => {
      const tree = await seedTree({ months: 66, onBehalf: true });
      const other = await seedTree({ months: 66 });

      const result = await purge(T1, tree.instanceId);

      expect(result).toEqual({
        purged: true,
        decisions_deleted: tree.decisions,
        assignments_deleted: tree.assignments,
        join_arrivals_deleted: tree.joins,
        tasks_deleted: tree.tasks
      });
      expect(await rowCounts(tree.instanceId)).toEqual({
        instances: 0,
        tasks: 0,
        assignments: 0,
        decisions: 0,
        joins: 0
      });
      // Another finished tree of the same tenant is untouched.
      expect((await rowCounts(other.instanceId)).instances).toBe(1);
    });

    test("every terminal status, and an instance whose clock is the legacy updated_at", async () => {
      for (const status of ["approved", "rejected", "cancelled"] as const) {
        const tree = await seedTree({ months: 61, status });

        expect((await purge(T1, tree.instanceId)).purged).toBe(true);
      }

      const legacy = await seedTree({ months: 61, legacy: true });

      expect((await purge(T1, legacy.instanceId)).purged).toBe(true);

      const tombstone = (await getAdminSql()`
        SELECT completed_at_legacy FROM awcms_workflow_purge_tombstones
        WHERE instance_id = ${legacy.instanceId}
      `) as { completed_at_legacy: boolean }[];

      expect(tombstone[0]!.completed_at_legacy).toBe(true);
    });

    test("writes the tombstone: binding, status, clock, counts and the SHA-256 digest of the decision rows, and nothing a person typed", async () => {
      const tree = await seedTree({ months: 66, onBehalf: true, tasks: 3 });

      await purge(T1, tree.instanceId);

      const rows = (await getAdminSql()`
        SELECT * FROM awcms_workflow_purge_tombstones WHERE instance_id = ${tree.instanceId}
      `) as Record<string, unknown>[];

      expect(rows).toHaveLength(1);

      const row = rows[0]!;

      expect(row.tenant_id).toBe(T1);
      expect(row.final_status).toBe("approved");
      expect(row.resource_type).toBe("doc");
      expect(row.completed_at_legacy).toBe(false);
      expect(row.decisions_count).toBe(tree.decisions);
      expect(row.assignments_count).toBe(tree.assignments);
      expect(row.join_arrivals_count).toBe(tree.joins);
      expect(row.tasks_count).toBe(tree.tasks);
      expect(row.decisions_digest).toBe(tree.digest);
      expect(JSON.stringify(row)).not.toContain("free text");
      expect(JSON.stringify(row)).not.toContain(APPROVER);
      expect(JSON.stringify(row)).not.toContain(DELEGATE);
    });

    test("pending, 59 months, another tenant's, unknown and NULL all answer the same way and delete nothing", async () => {
      const pending = await seedTree({ months: 99, status: "pending" });
      const young = await seedTree({ months: 59 });
      const foreign = await seedTree({ tenant: T2, months: 66 });

      for (const id of [
        pending.instanceId,
        young.instanceId,
        foreign.instanceId,
        crypto.randomUUID()
      ]) {
        expect(await purge(T1, id)).toEqual(NOT_PURGED);
      }

      const nullId = (await inTenant(
        jobSql!,
        T1,
        (tx) => tx`SELECT * FROM awcms_workflow_purge_instance(${T1}, NULL)`
      )) as unknown[];

      expect(nullId[0]).toEqual(NOT_PURGED);

      for (const tree of [pending, young, foreign]) {
        expect((await rowCounts(tree.instanceId)).instances).toBe(1);
        expect((await rowCounts(tree.instanceId)).decisions).toBe(
          tree.decisions
        );
      }

      const tombstones = (await getAdminSql()`
        SELECT count(*)::int AS n FROM awcms_workflow_purge_tombstones
      `) as { n: number }[];

      expect(tombstones[0]!.n).toBe(0);
    });

    test("a tenant argument that is not the transaction tenant RAISES, and nothing is deleted", async () => {
      const tree = await seedTree({ months: 66 });

      await assertRejected(
        inTenant(
          jobSql!,
          T2,
          (tx) =>
            tx`SELECT * FROM awcms_workflow_purge_instance(${T1}, ${tree.instanceId})`
        ),
        /transaction tenant/i
      );
      await assertRejected(
        jobSql!.begin(
          (tx) =>
            tx`SELECT * FROM awcms_workflow_purge_instance(${T1}, ${tree.instanceId})`
        ),
        /transaction tenant/i
      );
      expect((await rowCounts(tree.instanceId)).instances).toBe(1);
    });

    test("a failure after the first delete rolls the whole tree back", async () => {
      const tree = await seedTree({ months: 66 });

      // A trigger that only the test installs: the delete of the TASKS fails,
      // after the decisions and the seats have already been deleted.
      await getAdminSql().unsafe(`
        CREATE OR REPLACE FUNCTION awcms_probe_fail_tasks() RETURNS trigger
        LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp
        AS $$ BEGIN RAISE EXCEPTION 'injected failure' USING ERRCODE = 'P0001'; END; $$;
        CREATE TRIGGER aaa_probe_fail BEFORE DELETE ON awcms_workflow_tasks
          FOR EACH ROW EXECUTE FUNCTION awcms_probe_fail_tasks();
      `);

      try {
        await assertRejected(purge(T1, tree.instanceId), /injected failure/);
      } finally {
        await getAdminSql().unsafe(`
          DROP TRIGGER aaa_probe_fail ON awcms_workflow_tasks;
          DROP FUNCTION awcms_probe_fail_tasks();
        `);
      }

      expect(await rowCounts(tree.instanceId)).toEqual({
        instances: 1,
        tasks: tree.tasks,
        assignments: tree.assignments,
        decisions: tree.decisions,
        joins: tree.joins
      });
    });

    test("a floor that hides a row makes the purge raise and roll back, never leaves a half tree", async () => {
      const tree = await seedTree({ months: 66 });

      // Widen nothing: drop the assignments' tenant-isolation reach for the owner
      // by making its floor `false`, as a drifted migration would.
      await getAdminSql().unsafe(`
        DROP POLICY awcms_workflow_task_assignments_purge_floor ON awcms_workflow_task_assignments;
        CREATE POLICY awcms_workflow_task_assignments_purge_floor
          ON awcms_workflow_task_assignments AS RESTRICTIVE FOR DELETE
          TO ${OWNER} USING (false);
      `);

      try {
        await assertRejected(purge(T1, tree.instanceId), /.*/);
      } finally {
        await getAdminSql().unsafe(`
          DROP POLICY awcms_workflow_task_assignments_purge_floor ON awcms_workflow_task_assignments;
          CREATE POLICY awcms_workflow_task_assignments_purge_floor
            ON awcms_workflow_task_assignments AS RESTRICTIVE FOR DELETE
            TO ${OWNER}
            USING (awcms_workflow_instance_purge_eligible(
              tenant_id,
              (SELECT t.workflow_instance_id FROM awcms_workflow_tasks t
               WHERE t.id = awcms_workflow_task_assignments.workflow_task_id
                 AND t.tenant_id = awcms_workflow_task_assignments.tenant_id)));
        `);
      }

      expect((await rowCounts(tree.instanceId)).instances).toBe(1);
      expect((await rowCounts(tree.instanceId)).decisions).toBe(tree.decisions);
    });

    test("a second call for the same instance answers purged = false (idempotent), and the tombstone stays single", async () => {
      const tree = await seedTree({ months: 66 });

      expect((await purge(T1, tree.instanceId)).purged).toBe(true);
      expect(await purge(T1, tree.instanceId)).toEqual(NOT_PURGED);

      const tombstones = (await getAdminSql()`
        SELECT count(*)::int AS n FROM awcms_workflow_purge_tombstones
        WHERE instance_id = ${tree.instanceId}
      `) as { n: number }[];

      expect(tombstones[0]!.n).toBe(1);
    });

    test("two concurrent purges of one instance: one purges, the other answers purged = false", async () => {
      const tree = await seedTree({ months: 66 });
      const [a, b] = await Promise.all([
        purge(T1, tree.instanceId),
        purge(T1, tree.instanceId)
      ]);

      expect([a.purged, b.purged].sort()).toEqual([false, true]);
      expect((await rowCounts(tree.instanceId)).instances).toBe(0);
    });

    test("a purge writes no audit row and no domain event (the tombstone is the record)", async () => {
      const tree = await seedTree({ months: 66 });
      const before = (await getAdminSql()`
        SELECT (SELECT count(*) FROM awcms_audit_events)::int AS audit,
               (SELECT count(*) FROM awcms_domain_events)::int AS events
      `) as { audit: number; events: number }[];

      await purge(T1, tree.instanceId);

      const after = (await getAdminSql()`
        SELECT (SELECT count(*) FROM awcms_audit_events)::int AS audit,
               (SELECT count(*) FROM awcms_domain_events)::int AS events
      `) as { audit: number; events: number }[];

      expect(after[0]).toEqual(before[0]!);
    });
  });

  describe("what holds an instance", () => {
    async function oldTree(resourceType = "unregistered_type"): Promise<Tree> {
      return seedTree({ months: 200, resourceType });
    }

    test("an HR correction, a procurement document and an OMES request or egress approval each hold it: no purge, no 23503, the batch continues, the OMES column is NOT nulled", async () => {
      const held = {
        hr: await oldTree(),
        procurement: await oldTree(),
        omesRequest: await oldTree(),
        omesEgress: await oldTree()
      };
      const free = await oldTree();

      await getAdminSql().begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`
          INSERT INTO awcms_hr_attendance_corrections
            (tenant_id, employment_id, kind, proposed_kind, proposed_occurred_at,
             reason, workflow_instance_id, requested_by)
          VALUES (${T1}, ${crypto.randomUUID()}, 'add', 'clock_in', now(), 'r',
                  ${held.hr.instanceId}, ${REQUESTER})
        `;
        await tx`
          INSERT INTO awcms_procurement_documents
            (tenant_id, document_no, mode, location_id, supplier_id,
             approval_status, approval_instance_id)
          VALUES (${T1}, 'PD-1', 'receive', ${crypto.randomUUID()},
                  ${crypto.randomUUID()}, 'pending', ${held.procurement.instanceId})
        `;
        await tx`
          INSERT INTO awcms_omes_operation_requests
            (tenant_id, request_id, server_id, operation, workflow_instance_id)
          VALUES (${T1}, 'req-1', 'srv', 'stop', ${held.omesRequest.instanceId})
        `;
        await tx`
          INSERT INTO awcms_omes_ai_egress_approvals
            (tenant_id, correlation_id, idempotency_key, server_id, policy_version,
             classification, destination, reason_code, requested_approve,
             workflow_instance_id)
          VALUES (${T1}, 'c-1', 'k-1', 'srv', 'p1', 'CONFIDENTIAL', 'private_endpoint',
                  'AI_EGRESS_APPROVAL_REQUIRED_CONFIDENTIAL_PRIVATE_ENDPOINT', true,
                  ${held.omesEgress.instanceId})
        `;
      });

      const candidates = (await inTenant(
        jobSql!,
        T1,
        (tx) => tx`SELECT * FROM awcms_workflow_purge_candidates(${T1}, 100)`
      )) as { instance_id: string }[];

      // The batch holds the free instance and none of the four held ones.
      expect(candidates.map((row) => row.instance_id)).toEqual([
        free.instanceId
      ]);

      for (const tree of Object.values(held)) {
        expect(await purge(T1, tree.instanceId)).toEqual(NOT_PURGED);
        expect((await rowCounts(tree.instanceId)).instances).toBe(1);
      }

      expect((await purge(T1, free.instanceId)).purged).toBe(true);

      const omes = (await getAdminSql()`
        SELECT (SELECT workflow_instance_id FROM awcms_omes_operation_requests) AS a,
               (SELECT workflow_instance_id FROM awcms_omes_ai_egress_approvals) AS b
      `) as { a: string; b: string }[];

      expect(omes[0]).toEqual({
        a: held.omesRequest.instanceId,
        b: held.omesEgress.instanceId
      });
    });

    test("a reference that appears between the eligibility test and the delete aborts the purge with nothing deleted and the OMES column intact", async () => {
      const tree = await oldTree();

      // A trigger the test installs: while the tasks are being deleted, a
      // referencing OMES row appears (as a concurrent writer would have made it).
      await getAdminSql().unsafe(`
        CREATE OR REPLACE FUNCTION awcms_probe_late_reference() RETURNS trigger
        LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp
        AS $$ BEGIN
          INSERT INTO public.awcms_omes_operation_requests
            (tenant_id, request_id, server_id, operation, workflow_instance_id)
          VALUES ('${T1}', 'late-' || gen_random_uuid()::text, 'srv', 'stop', OLD.workflow_instance_id);
          RETURN OLD;
        END; $$;
        CREATE TRIGGER aaa_probe_late AFTER DELETE ON awcms_workflow_tasks
          FOR EACH ROW EXECUTE FUNCTION awcms_probe_late_reference();
        ALTER FUNCTION awcms_probe_late_reference() SECURITY DEFINER;
      `);

      try {
        await assertRejected(
          purge(T1, tree.instanceId),
          /began to be referenced/
        );
      } finally {
        await getAdminSql().unsafe(`
          DROP TRIGGER aaa_probe_late ON awcms_workflow_tasks;
          DROP FUNCTION awcms_probe_late_reference();
        `);
      }

      expect((await rowCounts(tree.instanceId)).instances).toBe(1);
      expect((await rowCounts(tree.instanceId)).decisions).toBe(tree.decisions);
    });

    /**
     * Two connections, the case the single-transaction test above cannot reach:
     * session A (the runtime role) INSERTs an OMES row that points at a 30-month
     * instance and does NOT commit; session B (the job role) purges that
     * instance and blocks on the row lock A's foreign-key check took; A commits.
     * B must end in an error with nothing deleted and the OMES column intact.
     *
     * Two layers close it, each proven ALONE: the BEFORE DELETE guard of the
     * instance re-evaluates eligibility on a fresh snapshot after the lock wait
     * (sql/793), and the OMES keys are NO ACTION so the foreign key refuses
     * (sql/796). `mode` removes the other layer inside the test and restores it.
     */
    async function lateReferenceFromAnotherSession(
      mode: "both" | "guard-only" | "key-only"
    ): Promise<{
      failed: boolean;
      message: string;
      tree: Tree;
      omes: unknown[];
    }> {
      const admin = getAdminSql();
      const keyNames = [
        "awcms_omes_operation_requests_workflow_instance_id_fkey",
        "awcms_omes_operation_requests_instance_tenant_fk"
      ];
      // The definitions AS THEY ARE, so the restore puts back exactly what the
      // migrations made (a mutated migration included), not what this test expects.
      const original = (await admin`
        SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint
        WHERE conname = ANY (${keyNames})
          AND conrelid = 'awcms_omes_operation_requests'::regclass
      `) as { conname: string; def: string }[];
      const rebuild = (change: (def: string) => string) =>
        original
          .map(
            (key) =>
              `ALTER TABLE awcms_omes_operation_requests DROP CONSTRAINT ${key.conname}; ALTER TABLE awcms_omes_operation_requests ADD CONSTRAINT ${key.conname} ${change(key.def)};`
          )
          .join("\n");

      expect(original).toHaveLength(2);

      if (mode === "guard-only") {
        await admin.unsafe(
          rebuild(
            (def) =>
              `${def.replace(/ ON DELETE SET NULL( \([^)]*\))?/i, "")} ON DELETE SET NULL${def.includes("(tenant_id") ? " (workflow_instance_id)" : ""}`
          )
        );
      }
      if (mode === "key-only") {
        await admin.unsafe(
          "ALTER TABLE awcms_workflow_instances DISABLE TRIGGER awcms_workflow_instances_guard"
        );
      }

      const tree = await seedTree({
        months: 66,
        resourceType: "unregistered_type"
      });
      let result = { failed: false, message: "" };

      try {
        let inserted!: () => void;
        let release!: () => void;
        const insertedP = new Promise<void>((resolve) => (inserted = resolve));
        const gate = new Promise<void>((resolve) => (release = resolve));
        const sessionA = getAppRoleSql().begin(async (tx) => {
          await tx`SELECT set_config('app.current_tenant_id', ${T1}, true)`;
          await tx`
            INSERT INTO awcms_omes_operation_requests
              (tenant_id, request_id, server_id, operation, workflow_instance_id)
            VALUES (${T1}, 'late-session', 'srv', 'stop', ${tree.instanceId})
          `;
          inserted();
          await gate;
        });

        await insertedP;

        const sessionB = purge(T1, tree.instanceId).then(
          () => ({ failed: false, message: "" }),
          (error: unknown) => ({
            failed: true,
            message: error instanceof Error ? error.message : String(error)
          })
        );

        // B must be WAITING on A's lock when A commits, or the test proves nothing.
        let waiting = false;

        for (let attempt = 0; attempt < 100 && !waiting; attempt += 1) {
          const rows = (await admin`
            SELECT count(*)::int AS n FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock'
              AND query LIKE '%awcms_workflow_purge_instance%'
          `) as { n: number }[];

          waiting = rows[0]!.n > 0;

          if (!waiting)
            await new Promise((resolve) => setTimeout(resolve, 100));
        }

        expect(waiting).toBe(true);
        release();
        await sessionA;
        result = await sessionB;
      } finally {
        resetDatabaseCircuitBreakerForTests();

        if (mode === "guard-only") await admin.unsafe(rebuild((def) => def));
        if (mode === "key-only") {
          await admin.unsafe(
            "ALTER TABLE awcms_workflow_instances ENABLE TRIGGER awcms_workflow_instances_guard"
          );
        }
      }

      const omes = (await admin`
        SELECT workflow_instance_id FROM awcms_omes_operation_requests
        WHERE request_id = 'late-session'
      `) as unknown[];

      return { ...result, tree, omes };
    }

    for (const [mode, pattern] of [
      ["both", /never deleted|violates foreign key/],
      ["guard-only", /never deleted/],
      ["key-only", /violates foreign key/]
    ] as const) {
      test(`a row another session commits while the purge waits for the instance lock aborts the purge: ${mode}`, async () => {
        if (!appRoleActivated) return;

        const out = await lateReferenceFromAnotherSession(mode);

        expect(out.failed).toBe(true);
        expect(out.message).toMatch(pattern);
        // Nothing deleted, and the OMES row still points at its instance.
        expect(out.omes).toEqual([
          { workflow_instance_id: out.tree.instanceId }
        ]);
        expect(await rowCounts(out.tree.instanceId)).toEqual({
          instances: 1,
          tasks: out.tree.tasks,
          assignments: out.tree.assignments,
          decisions: out.tree.decisions,
          joins: out.tree.joins
        });

        const tombstones = (await getAdminSql()`
          SELECT count(*)::int AS n FROM awcms_workflow_purge_tombstones
        `) as { n: number }[];

        expect(tombstones[0]!.n).toBe(0);
      }, 60000);
    }

    test("the four OMES keys to an instance are NO ACTION and validated (an instance delete is refused, never nulls a column)", async () => {
      const rows = (await getAdminSql()`
        SELECT c.conrelid::regclass::text AS tbl, c.conname, c.confdeltype::text AS action,
               c.convalidated AS validated, pg_get_constraintdef(c.oid) AS def
        FROM pg_constraint c
        WHERE c.confrelid = 'awcms_workflow_instances'::regclass
          AND c.conrelid::regclass::text LIKE 'awcms_omes%'
        ORDER BY 1, 2
      `) as {
        tbl: string;
        conname: string;
        action: string;
        validated: boolean;
        def: string;
      }[];

      expect(rows).toHaveLength(4);

      for (const row of rows) {
        expect([row.conname, row.action, row.validated]).toEqual([
          row.conname,
          "a",
          true
        ]);
        expect(row.def).not.toMatch(/SET NULL/i);
      }
    });

    test("an instance whose resource binding is too long for its tombstone is never proposed, and a direct purge of it raises and deletes nothing", async () => {
      const poison = await seedTree({
        months: 76,
        resourceId: "x".repeat(201)
      });
      const normal = await seedTree({ months: 66 });
      const batch = (await inTenant(
        jobSql!,
        T1,
        (tx) => tx`SELECT * FROM awcms_workflow_purge_candidates(${T1}, 1)`
      )) as { instance_id: string }[];

      // The poison one is the OLDEST: were it proposed it would be the whole batch of 1.
      expect(batch.map((row) => row.instance_id)).toEqual([normal.instanceId]);

      await assertRejected(
        purge(T1, poison.instanceId),
        /tombstones_resource_check/
      );
      expect(await rowCounts(poison.instanceId)).toEqual({
        instances: 1,
        tasks: poison.tasks,
        assignments: poison.assignments,
        decisions: poison.decisions,
        joins: poison.joins
      });

      expect((await purge(T1, normal.instanceId)).purged).toBe(true);
    });

    test("the definer functions carry the exact pin X3 demands of every SECURITY DEFINER function, pg_temp last", async () => {
      const rows = (await getAdminSql()`
        SELECT p.proname, COALESCE(p.proconfig, ARRAY[]::text[]) AS config
        FROM pg_proc p
        WHERE p.proname IN ('awcms_workflow_purge_candidates', 'awcms_workflow_purge_instance')
        ORDER BY 1
      `) as { proname: string; config: string[] }[];

      expect(rows.map((row) => row.config)).toEqual([
        ["search_path=public, pg_temp"],
        ["search_path=public, pg_temp"]
      ]);
    });

    test("the floor of a registered type and a legal hold keep a 30-month tree; releasing the hold frees it", async () => {
      const regulated = await seedTree({
        months: 66,
        resourceType: "procurement_document"
      });
      const plain = await seedTree({ months: 66 });

      expect(await purge(T1, regulated.instanceId)).toEqual(NOT_PURGED);

      const hold = (await getAdminSql()`
        INSERT INTO awcms_data_lifecycle_legal_holds
          (tenant_id, descriptor_key, scope_description, reason, authority_reference, requested_by)
        VALUES (${T1}, NULL, 's', 'r', 'a', ${REQUESTER}) RETURNING id
      `) as { id: string }[];

      expect(await purge(T1, plain.instanceId)).toEqual(NOT_PURGED);

      await getAdminSql()`
        UPDATE awcms_data_lifecycle_legal_holds
        SET status = 'released', released_at = now(), released_by = ${REQUESTER},
            release_reason = 'done'
        WHERE id = ${hold[0]!.id}
      `;

      // Released a moment ago, and 29 days ago: still held (30-day grace).
      expect(await purge(T1, plain.instanceId)).toEqual(NOT_PURGED);
      await backdateRelease(hold[0]!.id, 29);
      expect(await purge(T1, plain.instanceId)).toEqual(NOT_PURGED);

      await backdateRelease(hold[0]!.id, 31);

      expect((await purge(T1, plain.instanceId)).purged).toBe(true);
    });
  });

  describe("awcms_workflow_purge_candidates", () => {
    test("returns ids and their completion instant only, oldest completion first, never a held or young or pending instance, bounded by the limit", async () => {
      const a = await seedTree({ months: 76 });
      const b = await seedTree({ months: 66 });
      const c = await seedTree({ months: 62 });

      await seedTree({ months: 59 });
      await seedTree({ months: 99, status: "pending" });
      await seedTree({
        months: 200,
        resourceType: "hr_attendance_correction"
      }).then((held) =>
        getAdminSql().begin(async (tx) => {
          await tx`SET LOCAL session_replication_role = replica`;
          await tx`
              INSERT INTO awcms_omes_operation_requests
                (tenant_id, request_id, server_id, operation, workflow_instance_id)
              VALUES (${T1}, 'req-x', 'srv', 'stop', ${held.instanceId})
            `;
        })
      );

      const all = (await inTenant(
        jobSql!,
        T1,
        (tx) => tx`SELECT * FROM awcms_workflow_purge_candidates(${T1}, 100)`
      )) as Record<string, string>[];

      expect(all.map((row) => row.instance_id)).toEqual([
        a.instanceId,
        b.instanceId,
        c.instanceId
      ]);
      expect(Object.keys(all[0]!)).toEqual(["instance_id", "completed_at"]);

      const two = (await inTenant(
        jobSql!,
        T1,
        (tx) => tx`SELECT * FROM awcms_workflow_purge_candidates(${T1}, 2)`
      )) as { instance_id: string }[];

      expect(two.map((row) => row.instance_id)).toEqual([
        a.instanceId,
        b.instanceId
      ]);
    });

    test("refuses a tenant other than the transaction tenant", async () => {
      await assertRejected(
        inTenant(
          jobSql!,
          T2,
          (tx) => tx`SELECT * FROM awcms_workflow_purge_candidates(${T1}, 10)`
        ),
        /transaction tenant/i
      );
    });

    test("250 eligible instances with a batch of 100, in front of them 150 older HELD ones: three runs reach all of them, oldest first, and the held ones never take a batch slot", async () => {
      const sql = getAdminSql();

      await sql.begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        // 150 HELD instances: oldest of all (300 months), under a 120-month floor... no:
        // 300 months clears even the floor, so they are held by a reference.
        await tx`
          INSERT INTO awcms_workflow_instances
            (tenant_id, workflow_definition_id, resource_type, resource_id, status,
             requested_by_tenant_user_id, completed_at, updated_at)
          SELECT ${T1}, ${definitions[T1]!}, 'unregistered_type', 'held-' || g, 'cancelled', ${REQUESTER},
                 now() - interval '300 months' + g * interval '1 minute', now()
          FROM generate_series(1, 150) g
        `;
        await tx`
          INSERT INTO awcms_omes_operation_requests
            (tenant_id, request_id, server_id, operation, workflow_instance_id)
          SELECT ${T1}, 'req-' || i.resource_id, 'srv', 'stop', i.id
          FROM awcms_workflow_instances i WHERE i.resource_id LIKE 'held-%'
        `;
        await tx`
          INSERT INTO awcms_workflow_instances
            (tenant_id, workflow_definition_id, resource_type, resource_id, status,
             requested_by_tenant_user_id, completed_at, updated_at)
          SELECT ${T1}, ${definitions[T1]!}, 'unregistered_type', 'free-' || g, 'cancelled', ${REQUESTER},
                 now() - interval '100 months' + g * interval '1 minute', now()
          FROM generate_series(1, 250) g
        `;
      });

      const purged: string[] = [];

      for (let run = 1; run <= 3; run += 1) {
        const batch = (await inTenant(
          jobSql!,
          T1,
          (tx) => tx`SELECT * FROM awcms_workflow_purge_candidates(${T1}, 100)`
        )) as { instance_id: string }[];

        expect(batch.length).toBe(run < 3 ? 100 : 50);

        for (const row of batch) {
          expect((await purge(T1, row.instance_id)).purged).toBe(true);
          purged.push(row.instance_id);
        }
      }

      const rows = (await sql`
        SELECT resource_id FROM awcms_workflow_instances WHERE id = ANY (${purged}::uuid[])
      `) as unknown[];
      const left = (await sql`
        SELECT count(*) FILTER (WHERE resource_id LIKE 'free-%')::int AS free,
               count(*) FILTER (WHERE resource_id LIKE 'held-%')::int AS held
        FROM awcms_workflow_instances
      `) as { free: number; held: number }[];

      expect(rows).toHaveLength(0);
      expect(left[0]).toEqual({ free: 0, held: 150 });

      const tombstones = (await sql`
        SELECT resource_id FROM awcms_workflow_purge_tombstones ORDER BY completed_at, id
      `) as { resource_id: string }[];

      expect(tombstones.map((row) => row.resource_id)).toEqual(
        Array.from({ length: 250 }, (_, i) => `free-${i + 1}`)
      );
    }, 120000);

    test("the candidate query uses the partial index and no sequential scan over a table of many ineligible rows", async () => {
      const sql = getAdminSql();

      await sql.begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`
          INSERT INTO awcms_workflow_instances
            (tenant_id, workflow_definition_id, resource_type, resource_id, status,
             requested_by_tenant_user_id, completed_at, updated_at)
          SELECT ${T1}, ${definitions[T1]!}, 'doc', 'young-' || g, 'cancelled', ${REQUESTER},
                 now() - interval '2 months' - g * interval '1 second', now()
          FROM generate_series(1, 20000) g
        `;
        await tx`
          INSERT INTO awcms_workflow_instances
            (tenant_id, workflow_definition_id, resource_type, resource_id, status,
             requested_by_tenant_user_id, updated_at, created_at)
          SELECT ${T1}, ${definitions[T1]!}, 'doc', 'open-' || g, 'pending', ${REQUESTER},
                 now(), now()
          FROM generate_series(1, 20000) g
        `;
      });
      await sql`ANALYZE awcms_workflow_instances`;

      const plan = await sql.begin(async (tx) => {
        // The caller's own binding: a generic plan with the parameters bound, as
        // the plpgsql function caches it.
        await tx`SET LOCAL plan_cache_mode = force_generic_plan`;
        await tx.unsafe(`
          PREPARE awcms_probe_candidates (uuid, integer) AS
          SELECT i.id FROM awcms_workflow_instances i
          WHERE i.tenant_id = $1
            AND i.status IN ('approved', 'rejected', 'cancelled')
            AND COALESCE(i.completed_at, i.updated_at) < now() - interval '1825 days'
            AND awcms_workflow_instance_purge_eligible(i.tenant_id, i.id)
          ORDER BY COALESCE(i.completed_at, i.updated_at), i.id
          LIMIT $2
        `);

        const rows = (await tx.unsafe(
          `EXPLAIN (COSTS OFF) EXECUTE awcms_probe_candidates('${T1}', 100)`
        )) as { "QUERY PLAN": string }[];

        return rows.map((row) => row["QUERY PLAN"]).join("\n");
      });

      expect(plan).toContain("awcms_workflow_instances_purge_scan_idx");
      expect(plan).not.toMatch(/Seq Scan on awcms_workflow_instances/);
    }, 120000);
  });

  describe("the delete exemptions of the shared guards", () => {
    test("the owner's DELETE of the seats of an eligible instance is allowed only through a task of that instance", async () => {
      const old = await seedTree({ months: 66 });
      const young = await seedTree({ months: 20 });

      const oldRows = await inTenant(
        ownerSql!,
        T1,
        (tx) =>
          tx`DELETE FROM awcms_workflow_task_assignments WHERE workflow_task_id = ${old.taskIds[0]!} RETURNING id`
      );
      const youngRows = await inTenant(
        ownerSql!,
        T1,
        (tx) =>
          tx`DELETE FROM awcms_workflow_task_assignments WHERE workflow_task_id = ${young.taskIds[0]!} RETURNING id`
      );

      expect(oldRows).toHaveLength(1);
      expect(youngRows).toHaveLength(0);
    });
  });
});
