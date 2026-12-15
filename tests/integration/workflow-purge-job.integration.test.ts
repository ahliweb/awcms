/**
 * The `workflow:purge` job against a real PostgreSQL (Issue #1818, ADR-0185
 * slice S3, and Issue #2107 for the workflow part).
 *
 * Every connection that exercises the job logs in AS `awcms_workflow_purge` (the
 * dedicated role of the job), never `SET ROLE` from a superuser: the delete
 * exemptions read `current_user`, the audit policy is per role, and the role's
 * grants are the point. The fixture writes with the guards OFF; every assertion
 * runs with them ON.
 *
 * What each test would catch if a control were broken (shown red in the PR):
 *
 * - `h.starts_at <= clock_timestamp()` put back to `now()` (sql/947) -> "a hold
 *   committed after the purge transaction began, but before it took the lock, is
 *   honoured (Issue #2107)".
 * - `lockTenantRetentionShared` removed from `purgeWorkflowInstance` -> "a hold
 *   creator waits for the batch in flight" (the creator does not wait).
 * - the eligibility call dropped from the candidate scan, or the keyset
 *   comparison from the cursor branch -> "the cursor ...".
 * - the audit policy widened (or removed) -> "the job's audit insert is bound".
 * - the job deleting by its own statement -> "the job role cannot delete".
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
  assertRejected as assertRejectedByDatabase,
  getAdminSql,
  integrationEnabled,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase
} from "./harness";
import { resetDatabaseCircuitBreakerForTests } from "../../src/lib/database/circuit-breaker";
import { lockTenantRetentionExclusive } from "../../src/lib/database/tenant-retention-lock";
import {
  purgeWorkflowInstance,
  runWorkflowPurge,
  runWorkflowPurgeDryRun
} from "../../src/modules/workflow-approval/application/workflow-retention-purge";

const suite = integrationEnabled ? describe : describe.skip;

const JOB = "awcms_workflow_purge";
const PASSWORD = "integration_workflow_purge_job_password";

const T1 = "e1818300-0000-4000-8000-00000000000a";
const T2 = "e1818300-0000-4000-8000-00000000000b";
const APPROVER = "e1818300-0000-4000-8000-0000000000a2";
const DELEGATE = "e1818300-0000-4000-8000-0000000000a3";
const REQUESTER = "e1818300-0000-4000-8000-0000000000a1";

let jobSql: Bun.SQL | undefined;
let jobUrl = "";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function assertRejected(
  promise: Promise<unknown>,
  expected: RegExp
): Promise<void> {
  const error = await assertRejectedByDatabase(promise, String(expected));

  resetDatabaseCircuitBreakerForTests();
  expect(error.message).toMatch(expected);
}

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

const definitions: Record<string, string> = {};

async function seedTenant(
  tenant: string,
  code: string,
  status = "active"
): Promise<void> {
  const sql = getAdminSql();

  await sql`
    INSERT INTO awcms_tenants (id, tenant_code, tenant_name, status)
    VALUES (${tenant}, ${code}, ${code}, ${status})
  `;

  const definition = (await sql`
    INSERT INTO awcms_workflow_definitions
      (tenant_id, workflow_key, name, version, lifecycle_status, graph)
    VALUES (${tenant}, ${`wf.${crypto.randomUUID()}`}, 'Purge job', 1, 'active',
            ${{ startNodeId: "end", nodes: [{ id: "end", type: "end", outcome: "approved" }] }}::jsonb)
    RETURNING id
  `) as { id: string }[];

  definitions[tenant] = definition[0]!.id;
}

type Seeded = { instanceId: string };

/**
 * A finished instance with a small tree, written with the guards OFF.
 * `months` is how long ago it completed; `daysAfter` shifts it by whole days so a
 * test can order instances exactly.
 */
async function seedInstance(spec: {
  tenant?: string;
  months: number;
  days?: number;
  status?: "approved" | "rejected" | "cancelled" | "pending";
  resourceType?: string;
}): Promise<Seeded> {
  const tenant = spec.tenant ?? T1;
  const status = spec.status ?? "approved";

  return getAdminSql().begin(async (tx) => {
    await tx`SET LOCAL session_replication_role = replica`;

    const instance = (await tx`
      INSERT INTO awcms_workflow_instances
        (tenant_id, workflow_definition_id, resource_type, resource_id, status,
         requested_by_tenant_user_id, completed_at, updated_at, facts)
      VALUES (${tenant}, ${definitions[tenant]!}, ${spec.resourceType ?? "doc"},
              ${crypto.randomUUID()}, ${status}, ${REQUESTER},
              ${
                status === "pending"
                  ? null
                  : tx`now() - make_interval(months => ${spec.months}, days => ${spec.days ?? 0})`
              },
              now(), ${{ amount: 10 }}::jsonb)
      RETURNING id
    `) as { id: string }[];
    const instanceId = instance[0]!.id;
    const task = (await tx`
      INSERT INTO awcms_workflow_tasks (tenant_id, workflow_instance_id, node_id, status)
      VALUES (${tenant}, ${instanceId}, 'node-0', 'completed')
      RETURNING id
    `) as { id: string }[];

    await tx`
      INSERT INTO awcms_workflow_task_assignments (tenant_id, workflow_task_id, tenant_user_id, status)
      VALUES (${tenant}, ${task[0]!.id}, ${APPROVER}, 'decided')
    `;
    await tx`
      INSERT INTO awcms_workflow_decisions
        (tenant_id, workflow_task_id, decision, decided_by_tenant_user_id, reason)
      VALUES (${tenant}, ${task[0]!.id}, 'approve', ${APPROVER}, 'free text'),
             (${tenant}, ${task[0]!.id}, 'reject', ${DELEGATE}, 'free text')
    `;
    await tx`
      INSERT INTO awcms_workflow_join_arrivals
        (tenant_id, workflow_instance_id, join_node_id, branch_node_id)
      VALUES (${tenant}, ${instanceId}, 'join', 'branch-0')
    `;

    return { instanceId };
  }) as Promise<Seeded>;
}

async function exists(instanceId: string): Promise<boolean> {
  const rows = (await getAdminSql()`
    SELECT
      (SELECT count(*) FROM awcms_workflow_instances WHERE id = ${instanceId})::int
      + (SELECT count(*) FROM awcms_workflow_tasks WHERE workflow_instance_id = ${instanceId})::int
      + (SELECT count(*) FROM awcms_workflow_decisions d
          JOIN awcms_workflow_tasks t ON t.id = d.workflow_task_id
          WHERE t.workflow_instance_id = ${instanceId})::int AS n
  `) as { n: number }[];

  return rows[0]!.n > 0;
}

async function tombstones(tenant?: string): Promise<number> {
  const rows = (await getAdminSql()`
    SELECT count(*)::int AS n FROM awcms_workflow_purge_tombstones
    WHERE (${tenant ?? null}::uuid IS NULL OR tenant_id = ${tenant ?? null}::uuid)
  `) as { n: number }[];

  return rows[0]!.n;
}

async function auditRows(tenant: string) {
  return (await getAdminSql()`
    SELECT module_key, action, resource_type, resource_id, severity, message,
           actor_tenant_user_id, actor_tenant_id, delegated_grant_id, attributes,
           correlation_id
    FROM awcms_audit_events
    WHERE tenant_id = ${tenant} AND resource_type = 'workflow_purge'
    ORDER BY created_at, id
  `) as {
    module_key: string;
    action: string;
    resource_type: string;
    resource_id: string | null;
    severity: string;
    message: string;
    actor_tenant_user_id: string | null;
    actor_tenant_id: string | null;
    delegated_grant_id: string | null;
    attributes: Record<string, number>;
    correlation_id: string | null;
  }[];
}

async function insertHold(
  tenant: string,
  descriptorKey: string | null = null
): Promise<string> {
  const rows = (await getAdminSql()`
    INSERT INTO awcms_data_lifecycle_legal_holds
      (tenant_id, descriptor_key, scope_description, reason, authority_reference, requested_by)
    VALUES (${tenant}, ${descriptorKey}, 's', 'r', 'a', ${REQUESTER}) RETURNING id
  `) as { id: string }[];

  return rows[0]!.id;
}

async function connectAs(role: string): Promise<{ sql: Bun.SQL; url: string }> {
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

  return { sql: new Bun.SQL(url.toString(), { max: 4 }), url: url.toString() };
}

/** Runs the real entrypoint as a subprocess with ONLY the job's own login in its environment. */
async function runScript(
  args: string[],
  env: Record<string, string> = {}
): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(
    [process.execPath, "scripts/workflow-purge.ts", ...args],
    {
      cwd: process.cwd(),
      env: {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? "",
        WORKFLOW_PURGE_DATABASE_URL: jobUrl,
        ...env
      },
      stdout: "pipe",
      stderr: "pipe"
    }
  );
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text()
  ]);
  const code = await proc.exited;

  return { code, stdout, stderr };
}

suite("workflow:purge job (Issue #1818, ADR-0185 S3)", () => {
  beforeAll(async () => {
    await setupIntegrationDatabase();

    const job = await connectAs(JOB);

    jobSql = job.sql;
    jobUrl = job.url;
  });

  afterAll(async () => {
    await jobSql?.close({ timeout: 1 });
    jobSql = undefined;
    // Back to the shipped state (sql/792: NOLOGIN, passwordless).
    await getAdminSql().unsafe(`ALTER ROLE ${JOB} NOLOGIN PASSWORD NULL`);
    await teardownIntegrationDatabase();
  });

  beforeEach(async () => {
    await resetDatabase();
    await seedTenant(T1, "wf-job-one");
    await seedTenant(T2, "wf-job-two", "suspended");
  });

  describe("what a run removes", () => {
    test("only finished instances past their window go, whole; young, pending and floored ones stay; nothing else is touched", async () => {
      const old = await seedInstance({ months: 30 });
      const older = await seedInstance({ months: 40, status: "rejected" });
      const cancelled = await seedInstance({ months: 26, status: "cancelled" });
      const young = await seedInstance({ months: 23 });
      const pending = await seedInstance({ months: 40, status: "pending" });
      const floored = await seedInstance({
        months: 30,
        resourceType: "hr_attendance_correction"
      });

      const result = await runWorkflowPurge(jobSql!, {});

      expect(result.failed).toEqual([]);
      expect(result.auditFailures).toEqual([]);
      expect(result.totals.instancesPurged).toBe(3);
      expect(result.totals.decisionsDeleted).toBe(6);
      expect(result.totals.assignmentsDeleted).toBe(3);
      expect(result.totals.joinArrivalsDeleted).toBe(3);
      expect(result.totals.tasksDeleted).toBe(3);

      for (const gone of [old, older, cancelled]) {
        expect(await exists(gone.instanceId)).toBe(false);
      }
      for (const kept of [young, pending, floored]) {
        expect(await exists(kept.instanceId)).toBe(true);
      }

      expect(await tombstones(T1)).toBe(3);
    });

    test("every tenant is walked, whatever its status; --tenant restricts a run to one", async () => {
      const one = await seedInstance({ months: 30, tenant: T1 });
      const two = await seedInstance({ months: 30, tenant: T2 });

      const restricted = await runWorkflowPurge(
        jobSql!,
        {},
        { onlyTenantId: T1 }
      );

      expect(restricted.tenantsChecked).toBe(1);
      expect(await exists(one.instanceId)).toBe(false);
      // Another tenant, here a SUSPENDED one, is untouched by a restricted run.
      expect(await exists(two.instanceId)).toBe(true);
      expect(await tombstones(T2)).toBe(0);

      const all = await runWorkflowPurge(jobSql!, {});

      expect(all.tenantsChecked).toBe(2);
      expect(await exists(two.instanceId)).toBe(false);
      expect(await tombstones(T2)).toBe(1);
    });

    test("a rerun is idempotent: nothing more is deleted, no second audit row, the tombstones stay", async () => {
      await seedInstance({ months: 30 });
      await seedInstance({ months: 31 });

      const first = await runWorkflowPurge(jobSql!, {});
      const second = await runWorkflowPurge(jobSql!, {});

      expect(first.totals.instancesPurged).toBe(2);
      expect(second.totals.instancesPurged).toBe(0);
      expect(second.totals.instancesSkipped).toBe(0);
      expect(await tombstones()).toBe(2);
      expect(await auditRows(T1)).toHaveLength(1);
    });

    test("the dry run counts what a run would reach and deletes, tombstones and audits nothing", async () => {
      const a = await seedInstance({ months: 30 });
      const b = await seedInstance({ months: 31 });

      await seedInstance({ months: 5 });

      const dry = await runWorkflowPurgeDryRun(jobSql!, {});

      expect(dry.failed).toEqual([]);
      expect(dry.eligible).toBe(2);
      expect(dry.cappedTenants).toEqual([]);
      expect(dry.oldestCompletedAt).not.toBeNull();
      expect(await exists(a.instanceId)).toBe(true);
      expect(await exists(b.instanceId)).toBe(true);
      expect(await tombstones()).toBe(0);
      expect(await auditRows(T1)).toEqual([]);

      // The count is the same set a real run then removes.
      expect((await runWorkflowPurge(jobSql!, {})).totals.instancesPurged).toBe(
        dry.eligible
      );
    });
  });

  describe("legal holds", () => {
    test("a held instance survives, for a tenant-wide hold and for a workflow descriptor hold; a hold on another descriptor does not hold it; a released hold lets it go", async () => {
      const kept = await seedInstance({ months: 30 });
      const tenantWide = await insertHold(T1);

      const held = await runWorkflowPurge(jobSql!, {});

      expect(held.totals.instancesPurged).toBe(0);
      expect(await exists(kept.instanceId)).toBe(true);

      await getAdminSql()`
        UPDATE awcms_data_lifecycle_legal_holds
        SET status = 'released', released_at = now(), released_by = ${REQUESTER},
            release_reason = 'done'
        WHERE id = ${tenantWide}
      `;
      await insertHold(T1, "workflow.workflow_instances");

      expect((await runWorkflowPurge(jobSql!, {})).totals.instancesPurged).toBe(
        0
      );
      expect(await exists(kept.instanceId)).toBe(true);

      await getAdminSql()`
        UPDATE awcms_data_lifecycle_legal_holds
        SET status = 'released', released_at = now(), released_by = ${REQUESTER},
            release_reason = 'done'
        WHERE tenant_id = ${T1} AND status = 'active'
      `;
      await insertHold(T1, "logging.audit_events");

      expect((await runWorkflowPurge(jobSql!, {})).totals.instancesPurged).toBe(
        1
      );
      expect(await exists(kept.instanceId)).toBe(false);
    });

    test("a hold on one tenant does not hold another tenant's instances", async () => {
      const one = await seedInstance({ months: 30, tenant: T1 });
      const two = await seedInstance({ months: 30, tenant: T2 });

      await insertHold(T1);
      await runWorkflowPurge(jobSql!, {});

      expect(await exists(one.instanceId)).toBe(true);
      expect(await exists(two.instanceId)).toBe(false);
    });

    test("a hold committed after the purge transaction began, but before it took the lock, is honoured (Issue #2107)", async () => {
      const target = await seedInstance({ months: 30 });

      // The purge transaction BEGINs first: its `now()` is fixed here.
      const outcome = await inTenant(jobSql!, T1, async (tx) => {
        await tx`SELECT 1`;
        await sleep(30);

        // Another session creates and COMMITS a hold now: its `starts_at`
        // (the creator's transaction start) is later than this transaction's.
        await getAdminSql().begin(async (creator) => {
          await lockTenantRetentionExclusive(creator, T1);
          await creator`
            INSERT INTO awcms_data_lifecycle_legal_holds
              (tenant_id, descriptor_key, scope_description, reason, authority_reference, requested_by)
            VALUES (${T1}, NULL, 's', 'r', 'a', ${REQUESTER})
          `;
        });

        // Only now does the purge take the lock (granted at once: the creator
        // has committed) and run.
        return purgeWorkflowInstance(tx, T1, target.instanceId);
      });

      expect(outcome.purged).toBe(false);
      expect(await exists(target.instanceId)).toBe(true);
      expect(await tombstones()).toBe(0);
    });

    test("a hold creator waits for the batch in flight, and the purge that follows the hold sees it", async () => {
      const first = await seedInstance({ months: 30 });
      const second = await seedInstance({ months: 31 });

      // A purge batch in flight: it holds the shared lock and has deleted `first`.
      let finishBatch!: () => void;
      const batchGate = new Promise<void>((resolve) => {
        finishBatch = resolve;
      });
      let batchLocked!: () => void;
      const locked = new Promise<void>((resolve) => {
        batchLocked = resolve;
      });
      const batch = inTenant(jobSql!, T1, async (tx) => {
        const result = await purgeWorkflowInstance(tx, T1, first.instanceId);

        batchLocked();
        await batchGate;

        return result;
      });

      await locked;

      // The hold creator takes the EXCLUSIVE lock: it must wait for the batch.
      let holdCommitted = false;
      const creator = getAdminSql()
        .begin(async (tx) => {
          await lockTenantRetentionExclusive(tx, T1);
          await tx`
            INSERT INTO awcms_data_lifecycle_legal_holds
              (tenant_id, descriptor_key, scope_description, reason, authority_reference, requested_by)
            VALUES (${T1}, NULL, 's', 'r', 'a', ${REQUESTER})
          `;
        })
        .then(() => {
          holdCommitted = true;
        });

      await sleep(400);
      expect(holdCommitted).toBe(false);

      finishBatch();

      expect((await batch).purged).toBe(true);
      await creator;
      expect(holdCommitted).toBe(true);

      // The batch deleted `first` BEFORE the hold existed; `second` is held.
      expect(await exists(first.instanceId)).toBe(false);

      const after = await runWorkflowPurge(jobSql!, {});

      expect(after.totals.instancesPurged).toBe(0);
      expect(await exists(second.instanceId)).toBe(true);
    });

    test("a pass that is waiting for the lock behind a hold creator sees the hold when the creator commits", async () => {
      const target = await seedInstance({ months: 30 });
      let commit!: () => void;
      const gate = new Promise<void>((resolve) => {
        commit = resolve;
      });
      let holding!: () => void;
      const holdingLock = new Promise<void>((resolve) => {
        holding = resolve;
      });
      const creator = getAdminSql().begin(async (tx) => {
        await lockTenantRetentionExclusive(tx, T1);
        await tx`
          INSERT INTO awcms_data_lifecycle_legal_holds
            (tenant_id, descriptor_key, scope_description, reason, authority_reference, requested_by)
          VALUES (${T1}, NULL, 's', 'r', 'a', ${REQUESTER})
        `;
        holding();
        await gate;
      });

      await holdingLock;

      let finished = false;
      const run = runWorkflowPurge(jobSql!, {}, { onlyTenantId: T1 }).then(
        (result) => {
          finished = true;

          return result;
        }
      );

      await sleep(400);
      expect(finished).toBe(false);

      commit();
      await creator;

      const result = await run;

      expect(result.totals.instancesPurged).toBe(0);
      expect(await exists(target.instanceId)).toBe(true);
    });
  });

  describe("batches, the cursor and failure isolation", () => {
    test("250 eligible instances with a batch of 100 are all reached, oldest first, in three bounded passes", async () => {
      // 250 instances completed 25 months and 1..250 days ago: the oldest has the
      // largest day count.
      await getAdminSql().begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`
          INSERT INTO awcms_workflow_instances
            (tenant_id, workflow_definition_id, resource_type, resource_id, status,
             requested_by_tenant_user_id, completed_at, updated_at)
          SELECT ${T1}, ${definitions[T1]!}, 'doc', gen_random_uuid()::text, 'approved',
                 ${REQUESTER}, now() - make_interval(months => 25, days => n), now()
          FROM generate_series(1, 250) AS n
        `;
      });

      const oldestFirst = async (): Promise<string[]> =>
        (
          (await getAdminSql()`
          SELECT id FROM awcms_workflow_instances
          ORDER BY completed_at, id LIMIT 3
        `) as { id: string }[]
        ).map((row) => row.id);

      const survivors = async (): Promise<number> =>
        (
          (await getAdminSql()`SELECT count(*)::int AS n FROM awcms_workflow_instances`) as {
            n: number;
          }[]
        )[0]!.n;

      const before = await oldestFirst();
      const one = await runWorkflowPurge(
        jobSql!,
        {},
        { batchLimit: 100, maxPasses: 1 }
      );

      expect(one.totals.instancesPurged).toBe(100);
      expect(one.tenantsWithBacklog).toEqual([T1]);
      expect(await survivors()).toBe(150);
      // The oldest went first.
      for (const id of before) {
        expect(await exists(id)).toBe(false);
      }

      const two = await runWorkflowPurge(
        jobSql!,
        {},
        { batchLimit: 100, maxPasses: 1 }
      );
      const three = await runWorkflowPurge(
        jobSql!,
        {},
        { batchLimit: 100, maxPasses: 1 }
      );

      expect(two.totals.instancesPurged).toBe(100);
      expect(three.totals.instancesPurged).toBe(50);
      expect(three.tenantsWithBacklog).toEqual([]);
      expect(await survivors()).toBe(0);
      expect(await tombstones(T1)).toBe(250);
    });

    test("one run with several passes drains the backlog and writes one audit row per pass", async () => {
      for (let n = 1; n <= 5; n += 1) {
        await seedInstance({ months: 25, days: n });
      }

      const result = await runWorkflowPurge(
        jobSql!,
        { correlationId: "11111111-2222-4333-8444-555555555555" },
        { batchLimit: 2, maxPasses: 10 }
      );

      expect(result.totals.instancesPurged).toBe(5);
      expect(result.tenantsWithBacklog).toEqual([]);

      const rows = await auditRows(T1);

      expect(rows.map((row) => row.attributes.instancesPurged)).toEqual([
        2, 2, 1
      ]);
      expect(rows.map((row) => row.attributes.passes)).toEqual([1, 2, 3]);
      expect(rows[0]!.correlation_id).toBe(
        "11111111-2222-4333-8444-555555555555"
      );
    });

    test("the candidate cursor is strict, both halves or neither, and an unfinished one is refused", async () => {
      const a = await seedInstance({ months: 40 });
      const b = await seedInstance({ months: 35 });
      const c = await seedInstance({ months: 30 });
      const page = (after: string | null, id: string | null) =>
        inTenant(jobSql!, T1, async (tx) => {
          return (await tx`
            SELECT instance_id, completed_at::text AS completed_at
            FROM awcms_workflow_purge_candidates(
              ${T1}::uuid, 10, ${after}::timestamptz, ${id}::uuid)
          `) as { instance_id: string; completed_at: string }[];
        });

      const all = await page(null, null);

      expect(all.map((row) => row.instance_id)).toEqual([
        a.instanceId,
        b.instanceId,
        c.instanceId
      ]);

      // Strictly after the first: the second and third, never the first.
      const rest = await page(all[0]!.completed_at, all[0]!.instance_id);

      expect(rest.map((row) => row.instance_id)).toEqual([
        b.instanceId,
        c.instanceId
      ]);
      expect(
        (await page(all[2]!.completed_at, all[2]!.instance_id)).length
      ).toBe(0);

      // The same instant with a smaller id is NOT after; with a larger id it is.
      const same = await inTenant(
        jobSql!,
        T1,
        (tx) =>
          tx`SELECT instance_id FROM awcms_workflow_purge_candidates(
               ${T1}::uuid, 10, ${all[0]!.completed_at}::timestamptz,
               '00000000-0000-0000-0000-000000000000'::uuid)`
      );

      expect((same as unknown[]).length).toBe(3);

      await assertRejected(
        page(all[0]!.completed_at, null),
        /cursor is a completion instant and an id together/
      );
      await assertRejected(
        page(null, all[0]!.instance_id),
        /cursor is a completion instant and an id together/
      );
    });

    test("one tenant's unexpected failure does not stop the others, rolls back its own instance whole, and is retried by the next run", async () => {
      const one = await seedInstance({ months: 30, tenant: T1 });
      const two = await seedInstance({ months: 30, tenant: T2 });

      // A trigger that makes ONLY tenant T1's tombstone insert fail with an
      // error the job must NOT treat as a skip.
      await getAdminSql().unsafe(`
        CREATE FUNCTION wf_fail_fn() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW.tenant_id = '${T1}' THEN
            RAISE EXCEPTION 'injected failure' USING ERRCODE = 'P0001';
          END IF;
          RETURN NEW;
        END $$;
      `);
      await getAdminSql().unsafe(
        `CREATE TRIGGER wf_fail BEFORE INSERT ON awcms_workflow_purge_tombstones
         FOR EACH ROW EXECUTE FUNCTION wf_fail_fn()`
      );

      try {
        const result = await runWorkflowPurge(jobSql!, {});

        expect(result.failed.map((failure) => failure.tenantId)).toEqual([T1]);
        // The error CLASS is reported, never its message.
        expect(JSON.stringify(result.failed)).not.toContain("injected");
        expect(result.totals.instancesPurged).toBe(1);
        // T1's purge rolled back whole (the failure is inside its transaction).
        expect(await exists(one.instanceId)).toBe(true);
        expect(await exists(two.instanceId)).toBe(false);
      } finally {
        await getAdminSql().unsafe(
          `DROP TRIGGER wf_fail ON awcms_workflow_purge_tombstones`
        );
        await getAdminSql().unsafe(`DROP FUNCTION wf_fail_fn()`);
      }

      // The next run, with the fault gone, finishes the tenant.
      const retry = await runWorkflowPurge(jobSql!, {});

      expect(retry.failed).toEqual([]);
      expect(await exists(one.instanceId)).toBe(false);
    });
  });

  describe("the audit row of a batch", () => {
    test("one row per batch: counts only, no person, no resource id, in the job's own vocabulary", async () => {
      await seedInstance({ months: 30 });
      await seedInstance({ months: 31 });

      await runWorkflowPurge(jobSql!, {});

      const rows = await auditRows(T1);

      expect(rows).toHaveLength(1);

      const row = rows[0]!;

      expect(row).toMatchObject({
        module_key: "workflow",
        action: "purge",
        resource_type: "workflow_purge",
        resource_id: null,
        severity: "info",
        message: "Workflow retention purge of a tenant batch.",
        actor_tenant_user_id: null,
        actor_tenant_id: null,
        delegated_grant_id: null
      });
      expect(row.attributes).toEqual({
        instancesPurged: 2,
        decisionsDeleted: 4,
        assignmentsDeleted: 2,
        joinArrivalsDeleted: 2,
        tasksDeleted: 2,
        instancesSkipped: 0,
        passes: 1
      });
      // Nothing that names a person survives in the row.
      expect(JSON.stringify(row)).not.toContain(APPROVER);
      expect(JSON.stringify(row)).not.toContain(REQUESTER);
      expect(JSON.stringify(row)).not.toContain("free text");
    });

    test("a batch that purged nothing writes no audit row", async () => {
      await seedInstance({ months: 5 });
      await runWorkflowPurge(jobSql!, {});

      expect(await auditRows(T1)).toEqual([]);
    });

    test("the job's audit insert is bound: another module, another action, an actor, a free attribute or another tenant is refused", async () => {
      const base = {
        module_key: "workflow",
        action: "purge",
        resource_type: "workflow_purge",
        severity: "info",
        message: "Workflow retention purge of a tenant batch."
      };
      const insert = (
        override: Partial<typeof base> & {
          actor?: string | null;
          attributes?: Record<string, unknown>;
          tenant?: string;
        }
      ) =>
        inTenant(
          jobSql!,
          T1,
          (tx) => tx`
            INSERT INTO awcms_audit_events
              (tenant_id, actor_tenant_user_id, module_key, action, resource_type,
               severity, message, attributes)
            VALUES (${override.tenant ?? T1}, ${override.actor ?? null},
                    ${override.module_key ?? base.module_key},
                    ${override.action ?? base.action},
                    ${override.resource_type ?? base.resource_type},
                    ${override.severity ?? base.severity},
                    ${override.message ?? base.message},
                    ${override.attributes ?? { instancesPurged: 1 }}::jsonb)
          `
        );

      // The control: the vocabulary itself is accepted.
      await insert({});
      expect(await auditRows(T1)).toHaveLength(1);

      for (const bad of [
        { module_key: "logging" },
        { action: "delete" },
        { resource_type: "audit_event" },
        { severity: "critical" },
        { message: "something else" },
        { actor: APPROVER },
        { attributes: { userId: APPROVER } },
        { attributes: { instancesPurged: 1, note: "x" } },
        { tenant: T2 }
      ]) {
        await assertRejected(insert(bad), /row-level security/i);
      }
    });

    test("the job role can neither read nor change an audit row, nor read a tenant beyond its id", async () => {
      for (const statement of [
        (tx: Bun.TransactionSQL) => tx`SELECT id FROM awcms_audit_events`,
        (tx: Bun.TransactionSQL) =>
          tx`UPDATE awcms_audit_events SET message = 'x'`,
        (tx: Bun.TransactionSQL) => tx`DELETE FROM awcms_audit_events`,
        (tx: Bun.TransactionSQL) => tx`SELECT tenant_name FROM awcms_tenants`,
        (tx: Bun.TransactionSQL) =>
          tx`UPDATE awcms_tenants SET status = 'active'`
      ]) {
        await assertRejected(
          inTenant(jobSql!, T1, statement),
          /permission denied/i
        );
      }
    });

    test("the job role cannot delete a workflow row itself: only the function can", async () => {
      const kept = await seedInstance({ months: 30 });

      for (const statement of [
        (tx: Bun.TransactionSQL) =>
          tx`DELETE FROM awcms_workflow_instances WHERE id = ${kept.instanceId}`,
        (tx: Bun.TransactionSQL) => tx`DELETE FROM awcms_workflow_decisions`,
        (tx: Bun.TransactionSQL) => tx`SELECT id FROM awcms_workflow_instances`
      ]) {
        await assertRejected(
          inTenant(jobSql!, T1, statement),
          /permission denied/i
        );
      }

      expect(await exists(kept.instanceId)).toBe(true);
    });
  });

  describe("the entrypoint, as its own process with only its own login", () => {
    test("a dry run (the default) reports, deletes nothing and exits 0", async () => {
      const kept = await seedInstance({ months: 30 });
      const run = await runScript(["--dry-run"]);

      expect(run.stderr).not.toContain("REFUSED");
      expect(run.code).toBe(0);
      expect(run.stdout).toContain("workflow:purge DRY RUN");
      expect(run.stdout).toContain("eligible=1");
      expect(await exists(kept.instanceId)).toBe(true);

      // No flag at all is the same dry run.
      const bare = await runScript([]);

      expect(bare.code).toBe(0);
      expect(bare.stdout).toContain("DRY RUN");
      expect(await exists(kept.instanceId)).toBe(true);
    });

    test("--commit without WORKFLOW_PURGE_ENABLED is refused with exit 1 and deletes nothing", async () => {
      const kept = await seedInstance({ months: 30 });
      const run = await runScript(["--commit"]);

      expect(run.code).toBe(1);
      expect(run.stderr).toContain("WORKFLOW_PURGE_ENABLED");
      expect(await exists(kept.instanceId)).toBe(true);
    });

    test("--commit with the gate deletes, and --tenant limits it to one tenant", async () => {
      const one = await seedInstance({ months: 30, tenant: T1 });
      const two = await seedInstance({ months: 30, tenant: T2 });
      const run = await runScript(["--commit", `--tenant=${T1}`], {
        WORKFLOW_PURGE_ENABLED: "true"
      });

      expect(run.code).toBe(0);
      expect(run.stdout).toContain("workflow:purge complete");
      expect(run.stdout).toContain("instancesPurged=1");
      expect(await exists(one.instanceId)).toBe(false);
      expect(await exists(two.instanceId)).toBe(true);
    });

    test("a shared login in the environment refuses the job before it connects", async () => {
      const kept = await seedInstance({ months: 30 });
      const run = await runScript(["--dry-run"], {
        WORKER_DATABASE_URL: "postgres://awcms_worker:x@127.0.0.1:1/none"
      });

      expect(run.code).toBe(1);
      expect(run.stderr).toContain("shared database login");
      expect(await exists(kept.instanceId)).toBe(true);
    });

    test("a login that is not the purge role is refused", async () => {
      const adminUrl = new URL(jobUrl);

      adminUrl.username = new URL(process.env.DATABASE_URL!).username;
      adminUrl.password = new URL(process.env.DATABASE_URL!).password;

      const kept = await seedInstance({ months: 30 });
      const run = await runScript(["--commit"], {
        WORKFLOW_PURGE_ENABLED: "true",
        WORKFLOW_PURGE_DATABASE_URL: adminUrl.toString()
      });

      expect(run.code).toBe(1);
      expect(run.stderr).toContain("REFUSED");
      expect(await exists(kept.instanceId)).toBe(true);
    });
  });
});
