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
  appRoleActivated,
  getAdminSql,
  getAppRoleSql,
  integrationEnabled,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase
} from "./harness";
import { resetDatabaseCircuitBreakerForTests } from "../../src/lib/database/circuit-breaker";
import { lockTenantRetentionExclusive } from "../../src/lib/database/tenant-retention-lock";
import { WORKFLOW_PURGE_LEGAL_HOLD_RELEASE_GRACE_DAYS } from "../../src/modules/workflow-approval/domain/workflow-purge-config";
import {
  runWorkflowDelegationDryRun,
  runWorkflowDelegationPurge
} from "../../src/modules/workflow-approval/application/workflow-delegation-purge";
import {
  readWorkflowPurgeBreakdown,
  runWorkflowPurgeBreakdown
} from "../../src/modules/workflow-approval/application/workflow-purge-breakdown";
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

/**
 * `released_at` is stamped by the database and a released hold is final
 * (sql/710), so a test that needs a hold released DAYS ago writes it with
 * triggers off, as the seed fixtures do.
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
      const old = await seedInstance({ months: 66 });
      const older = await seedInstance({ months: 76, status: "rejected" });
      const cancelled = await seedInstance({ months: 62, status: "cancelled" });
      const young = await seedInstance({ months: 59 });
      const pending = await seedInstance({ months: 76, status: "pending" });
      const floored = await seedInstance({
        months: 66,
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
      const one = await seedInstance({ months: 66, tenant: T1 });
      const two = await seedInstance({ months: 66, tenant: T2 });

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
      await seedInstance({ months: 66 });
      await seedInstance({ months: 67 });

      const first = await runWorkflowPurge(jobSql!, {});
      const second = await runWorkflowPurge(jobSql!, {});

      expect(first.totals.instancesPurged).toBe(2);
      expect(second.totals.instancesPurged).toBe(0);
      expect(second.totals.instancesSkipped).toBe(0);
      expect(await tombstones()).toBe(2);
      expect(await auditRows(T1)).toHaveLength(1);
    });

    test("the dry run counts what a run would reach and deletes, tombstones and audits nothing", async () => {
      const a = await seedInstance({ months: 66 });
      const b = await seedInstance({ months: 67 });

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

  describe("the window and the floors, at their boundaries", () => {
    test("the default 1,825 days: kept just short of the window, purged just past it", async () => {
      const short = await seedInstance({ months: 0, days: 1824 });
      const past = await seedInstance({ months: 0, days: 1826 });

      const result = await runWorkflowPurge(jobSql!, {});

      expect(result.totals.instancesPurged).toBe(1);
      expect(await exists(short.instanceId)).toBe(true);
      expect(await exists(past.instanceId)).toBe(false);
    });

    for (const resourceType of [
      "procurement_document",
      "hr_attendance_correction"
    ]) {
      test(`${resourceType} has a 120-month floor: kept at 119 months and 27 days, purged just past 120 months`, async () => {
        const short = await seedInstance({
          months: 119,
          days: 27,
          resourceType
        });
        const past = await seedInstance({
          months: 120,
          days: 1,
          resourceType
        });
        // The 1,825-day default still applies to a type with no floor row, at the
        // same age that the floor holds.
        const unregistered = await seedInstance({
          months: 119,
          days: 27,
          resourceType: "doc"
        });

        const result = await runWorkflowPurge(jobSql!, {});

        expect(result.failed).toEqual([]);
        expect(result.totals.instancesPurged).toBe(2);
        expect(await exists(short.instanceId)).toBe(true);
        expect(await exists(past.instanceId)).toBe(false);
        expect(await exists(unregistered.instanceId)).toBe(false);
        // The dry run counts the same set.
        await seedInstance({ months: 119, days: 27, resourceType });
        expect((await runWorkflowPurgeDryRun(jobSql!, {})).eligible).toBe(0);
      });
    }

    test("the floor of a floored type also applies in the candidate list the job reads", async () => {
      await seedInstance({
        months: 96,
        resourceType: "procurement_document"
      });

      const dry = await runWorkflowPurgeDryRun(jobSql!, {});

      expect(dry.eligible).toBe(0);
      expect((await runWorkflowPurge(jobSql!, {})).totals.instancesPurged).toBe(
        0
      );
    });
  });

  describe("what holds an instance, run AS the job role", () => {
    test("an HR correction or a procurement document keeps its instance; the free one goes; no 23503 surfaces and nothing is nulled", async () => {
      const hr = await seedInstance({ months: 200 });
      const procurement = await seedInstance({ months: 200 });
      const free = await seedInstance({ months: 200 });

      await getAdminSql().begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`
          INSERT INTO awcms_hr_attendance_corrections
            (tenant_id, employment_id, kind, proposed_kind, proposed_occurred_at,
             reason, workflow_instance_id, requested_by)
          VALUES (${T1}, ${crypto.randomUUID()}, 'add', 'clock_in', now(), 'r',
                  ${hr.instanceId}, ${REQUESTER})
        `;
        await tx`
          INSERT INTO awcms_procurement_documents
            (tenant_id, document_no, mode, location_id, supplier_id,
             approval_status, approval_instance_id)
          VALUES (${T1}, 'PD-1', 'receive', ${crypto.randomUUID()},
                  ${crypto.randomUUID()}, 'pending', ${procurement.instanceId})
        `;
      });

      const dry = await runWorkflowPurgeDryRun(jobSql!, {});

      expect(dry.eligible).toBe(1);

      const result = await runWorkflowPurge(jobSql!, {});

      expect(result.failed).toEqual([]);
      expect(result.totals.instancesPurged).toBe(1);
      expect(result.totals.instancesSkipped).toBe(0);
      expect(await exists(hr.instanceId)).toBe(true);
      expect(await exists(procurement.instanceId)).toBe(true);
      expect(await exists(free.instanceId)).toBe(false);

      const refs = (await getAdminSql()`
        SELECT (SELECT workflow_instance_id FROM awcms_hr_attendance_corrections) AS hr,
               (SELECT approval_instance_id FROM awcms_procurement_documents) AS procurement
      `) as { hr: string; procurement: string }[];

      expect(refs[0]).toEqual({
        hr: hr.instanceId,
        procurement: procurement.instanceId
      });

      // The direct call, as the job role, answers the same for a held instance.
      const direct = await inTenant(jobSql!, T1, (tx) =>
        purgeWorkflowInstance(tx, T1, hr.instanceId)
      );

      expect(direct.purged).toBe(false);
      expect(await tombstones(T1)).toBe(1);
    });
  });

  describe("legal holds", () => {
    test("a held instance survives, for a tenant-wide hold and for a workflow descriptor hold; a hold on another descriptor does not hold it; a released hold lets it go", async () => {
      const kept = await seedInstance({ months: 66 });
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
      const scoped = await insertHold(T1, "workflow.workflow_instances");

      // The tenant-wide hold was released a moment ago: the grace still holds.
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

      // Both holds are released now, but a moment ago: still held (30-day grace).
      expect((await runWorkflowPurge(jobSql!, {})).totals.instancesPurged).toBe(
        0
      );
      await backdateRelease(tenantWide, 40);
      await backdateRelease(scoped, 29);
      expect((await runWorkflowPurge(jobSql!, {})).totals.instancesPurged).toBe(
        0
      );
      expect(await exists(kept.instanceId)).toBe(true);

      await backdateRelease(scoped, 31);

      expect((await runWorkflowPurge(jobSql!, {})).totals.instancesPurged).toBe(
        1
      );
      expect(await exists(kept.instanceId)).toBe(false);
    });

    test("the 30-day grace after a release (owner decision of 17 December 2026): released 29 days ago still holds, 31 days ago does not; the dry run agrees", async () => {
      const kept = await seedInstance({ months: 66 });
      const hold = await insertHold(T1);

      await getAdminSql()`
        UPDATE awcms_data_lifecycle_legal_holds
        SET status = 'released', released_by = ${REQUESTER}, release_reason = 'done'
        WHERE id = ${hold}
      `;

      // (a) released 29 days ago: still blocks, for the real run and the dry run.
      await backdateRelease(hold, 29);

      expect((await runWorkflowPurgeDryRun(jobSql!, {})).eligible).toBe(0);
      expect((await runWorkflowPurge(jobSql!, {})).totals.instancesPurged).toBe(
        0
      );
      expect(await exists(kept.instanceId)).toBe(true);

      // (b) released 31 days ago: no longer blocks.
      await backdateRelease(hold, 31);

      expect((await runWorkflowPurgeDryRun(jobSql!, {})).eligible).toBe(1);
      expect((await runWorkflowPurge(jobSql!, {})).totals.instancesPurged).toBe(
        1
      );
      expect(await exists(kept.instanceId)).toBe(false);
    });

    test("the grace period constant is the literal both eligibility functions carry", async () => {
      const rows = (await getAdminSql()`
        SELECT p.proname, p.prosrc FROM pg_proc p
        WHERE p.proname IN ('awcms_workflow_instance_purge_eligible',
                            'awcms_workflow_delegation_purge_eligible')
      `) as { proname: string; prosrc: string }[];

      expect(rows).toHaveLength(2);
      for (const row of rows) {
        expect(row.prosrc).toContain(
          `interval '${WORKFLOW_PURGE_LEGAL_HOLD_RELEASE_GRACE_DAYS} days'`
        );
      }
    });

    test("a hold on one tenant does not hold another tenant's instances", async () => {
      const one = await seedInstance({ months: 66, tenant: T1 });
      const two = await seedInstance({ months: 66, tenant: T2 });

      await insertHold(T1);
      await runWorkflowPurge(jobSql!, {});

      expect(await exists(one.instanceId)).toBe(true);
      expect(await exists(two.instanceId)).toBe(false);
    });

    test("a hold committed after the purge transaction began, but before it took the lock, is honoured (Issue #2107)", async () => {
      const target = await seedInstance({ months: 66 });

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
      const first = await seedInstance({ months: 66 });
      const second = await seedInstance({ months: 67 });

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
      const target = await seedInstance({ months: 66 });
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
      // 250 instances completed 61 months and 1..250 days ago: the oldest has the
      // largest day count.
      await getAdminSql().begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`
          INSERT INTO awcms_workflow_instances
            (tenant_id, workflow_definition_id, resource_type, resource_id, status,
             requested_by_tenant_user_id, completed_at, updated_at)
          SELECT ${T1}, ${definitions[T1]!}, 'doc', gen_random_uuid()::text, 'approved',
                 ${REQUESTER}, now() - make_interval(months => 61, days => n), now()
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
        await seedInstance({ months: 61, days: n });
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
      const a = await seedInstance({ months: 76 });
      const b = await seedInstance({ months: 71 });
      const c = await seedInstance({ months: 66 });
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
      const one = await seedInstance({ months: 66, tenant: T1 });
      const two = await seedInstance({ months: 66, tenant: T2 });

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
      await seedInstance({ months: 66 });
      await seedInstance({ months: 67 });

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

    test("the job's audit insert is bound by the RESTRICTIVE policy of sql/947: vocabulary, ids, correlation id and attribute shape", async () => {
      const GOOD =
        '{"instancesPurged":1,"decisionsDeleted":2,"assignmentsDeleted":1,"joinArrivalsDeleted":1,"tasksDeleted":1,"instancesSkipped":0,"passes":1}';
      const base = {
        module_key: "workflow",
        action: "purge",
        resource_type: "workflow_purge",
        severity: "info",
        message: "Workflow retention purge of a tenant batch."
      };
      type Insert = Partial<typeof base> & {
        actor?: string | null;
        actorTenant?: string | null;
        grant?: string | null;
        resourceId?: string | null;
        correlation?: string | null;
        /** JSON text of `attributes`, bound as text and cast, so a non-object is expressible. */
        attributes?: string;
        tenant?: string;
        /** The tenant context of the transaction (defaults to T1). */
        context?: string;
      };
      const insert = (override: Insert) =>
        inTenant(
          jobSql!,
          override.context ?? T1,
          (tx) => tx`
            INSERT INTO awcms_audit_events
              (tenant_id, actor_tenant_user_id, actor_tenant_id, delegated_grant_id,
               module_key, action, resource_type, resource_id, severity, message,
               attributes, correlation_id)
            VALUES (${override.tenant ?? T1}, ${override.actor ?? null},
                    ${override.actorTenant ?? null}, ${override.grant ?? null},
                    ${override.module_key ?? base.module_key},
                    ${override.action ?? base.action},
                    ${override.resource_type ?? base.resource_type},
                    ${override.resourceId ?? null},
                    ${override.severity ?? base.severity},
                    ${override.message ?? base.message},
                    ${override.attributes ?? GOOD}::text::jsonb,
                    ${override.correlation ?? null})
          `
        );
      // The NEW policy must be what refuses: PostgreSQL names a failing
      // RESTRICTIVE policy in the message, a permissive tenant-isolation
      // failure does not.
      const POLICY = /awcms_audit_events_workflow_purge_insert/;
      const UUID = "11111111-2222-4333-8444-555555555555";

      // The controls: the vocabulary itself is accepted, with and without a
      // UUID correlation id.
      await insert({});
      await insert({ correlation: UUID });
      expect(await auditRows(T1)).toHaveLength(2);

      for (const bad of [
        { module_key: "logging" },
        { action: "delete" },
        { resource_type: "audit_event" },
        { severity: "critical" },
        { message: "something else" },
        { actor: APPROVER },
        { actorTenant: T2 },
        { grant: UUID },
        { resourceId: UUID },
        { correlation: "not-a-uuid" },
        { correlation: "x".repeat(300) },
        { correlation: "AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE" },
        { attributes: "[]" },
        { attributes: '"text"' },
        { attributes: "1" },
        { attributes: "null" },
        { attributes: '{"userId":"x"}' },
        { attributes: GOOD.replace("}", ',"note":"x"}') },
        // A key missing.
        { attributes: GOOD.replace('"tasksDeleted":1,', "") },
        // A value that is not a number, or not a small non-negative integer.
        {
          attributes: GOOD.replace(
            '"instancesPurged":1',
            '"instancesPurged":"1"'
          )
        },
        {
          attributes: GOOD.replace(
            '"instancesPurged":1',
            '"instancesPurged":-1'
          )
        },
        {
          attributes: GOOD.replace(
            '"instancesPurged":1',
            '"instancesPurged":1.5'
          )
        },
        {
          attributes: GOOD.replace(
            '"instancesPurged":1',
            '"instancesPurged":10000000000'
          )
        },
        { attributes: GOOD.replace('"passes":1', '"passes":0') },
        {
          attributes: GOOD.replace('"tasksDeleted":1', '"tasksDeleted":{"a":1}')
        },
        {
          attributes: GOOD.replace(
            '"instancesSkipped":0',
            '"instancesSkipped":null'
          )
        },
        // A tenant context for T2, a row for T2, and a vocabulary violation:
        // the permissive isolation passes, so ONLY the new clause refuses it.
        { tenant: T2, context: T2, module_key: "logging" }
      ]) {
        await assertRejected(insert(bad), POLICY).catch((error: Error) => {
          throw new Error(
            `${JSON.stringify(bad).slice(0, 160)}: ${error.message}`
          );
        });
      }

      // Honest limit, pinned: the role names its own tenant context, so a
      // well-formed row for another tenant is accepted (it can already purge that
      // tenant's eligible instances by design); only the SHAPE is bounded.
      await insert({ tenant: T2, context: T2 });
      expect(await auditRows(T2)).toHaveLength(1);

      // A row for another tenant than the context is refused by the permissive
      // tenant isolation, a different layer.
      await assertRejected(insert({ tenant: T2 }), /row-level security/i);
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
      const kept = await seedInstance({ months: 66 });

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

  describe("delegations (ADR-0185 section 8, slice S4)", () => {
    const DELEGATOR = "e1818300-0000-4000-8000-0000000000b1";
    const OTHER_DELEGATE = "e1818300-0000-4000-8000-0000000000b3";

    /** A delegation written with the guards OFF; `revokedMonths`/`endedMonths` are how long ago it ended. */
    async function seedDelegation(spec: {
      tenant?: string;
      revokedMonths?: number;
      endedMonths?: number;
      fromMonths?: number;
      delegate?: string;
    }): Promise<string> {
      const tenant = spec.tenant ?? T1;

      return getAdminSql().begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;

        const rows = (await tx`
          INSERT INTO awcms_workflow_delegations
            (tenant_id, delegator_tenant_user_id, delegate_tenant_user_id,
             effective_from, effective_to, reason, status,
             created_by_tenant_user_id, revoked_at)
          VALUES (
            ${tenant}, ${DELEGATOR}, ${spec.delegate ?? DELEGATE},
            now() - make_interval(months => ${spec.fromMonths ?? 96}),
            ${
              spec.endedMonths === undefined
                ? null
                : tx`now() - make_interval(months => ${spec.endedMonths})`
            },
            'cover', ${spec.revokedMonths === undefined ? "active" : "revoked"},
            ${REQUESTER},
            ${
              spec.revokedMonths === undefined
                ? null
                : tx`now() - make_interval(months => ${spec.revokedMonths})`
            }
          )
          RETURNING id
        `) as { id: string }[];

        return rows[0]!.id;
      }) as Promise<string>;
    }

    /** A surviving decision made on behalf of DELEGATOR by DELEGATE `months` ago, on the task of `instanceId`. */
    async function seedOnBehalfDecision(
      instanceId: string,
      months: number
    ): Promise<void> {
      await getAdminSql().begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;

        const task = (await tx`
          SELECT id FROM awcms_workflow_tasks WHERE workflow_instance_id = ${instanceId} LIMIT 1
        `) as { id: string }[];

        await tx`
          INSERT INTO awcms_workflow_decisions
            (tenant_id, workflow_task_id, decision, decided_by_tenant_user_id,
             on_behalf_of_tenant_user_id, created_at)
          VALUES (${T1}, ${task[0]!.id}, 'approve', ${DELEGATE}, ${DELEGATOR},
                  now() - make_interval(months => ${months}))
        `;
      });
    }

    async function delegationExists(id: string): Promise<boolean> {
      const rows = (await getAdminSql()`
        SELECT count(*)::int AS n FROM awcms_workflow_delegations WHERE id = ${id}
      `) as { n: number }[];

      return rows[0]!.n > 0;
    }

    async function delegationAuditRows(tenant: string) {
      return (await getAdminSql()`
        SELECT action, resource_type, resource_id, message, attributes
        FROM awcms_audit_events
        WHERE tenant_id = ${tenant} AND resource_type = 'workflow_delegation_purge'
        ORDER BY created_at, id
      `) as {
        action: string;
        resource_type: string;
        resource_id: string | null;
        message: string;
        attributes: Record<string, number>;
      }[];
    }

    test("a delegation is purged 1,825 days after it was revoked or expired; a younger one, and an open-ended active one, stay", async () => {
      const revoked = await seedDelegation({ revokedMonths: 61 });
      const expired = await seedDelegation({ endedMonths: 62 });
      const revokedYoung = await seedDelegation({ revokedMonths: 59 });
      const expiredYoung = await seedDelegation({ endedMonths: 10 });
      const openEnded = await seedDelegation({});
      // Revoked 61 months ago although its effective_to is later: the
      // revocation ends it, so it is eligible on that clock.
      const revokedEarly = await seedDelegation({
        revokedMonths: 61,
        endedMonths: 2
      });

      const result = await runWorkflowDelegationPurge(jobSql!, {});

      expect(result.failed).toEqual([]);
      expect(result.auditFailures).toEqual([]);
      expect(result.totals).toEqual({
        delegationsPurged: 3,
        delegationsSkipped: 0
      });

      for (const gone of [revoked, expired, revokedEarly]) {
        expect(await delegationExists(gone)).toBe(false);
      }
      for (const kept of [revokedYoung, expiredYoung, openEnded]) {
        expect(await delegationExists(kept)).toBe(true);
      }

      // Idempotent: a second run finds nothing and writes no second audit row.
      expect((await runWorkflowDelegationPurge(jobSql!, {})).totals).toEqual({
        delegationsPurged: 0,
        delegationsSkipped: 0
      });
      expect(await delegationAuditRows(T1)).toHaveLength(1);
    });

    test("a delegation is held while a surviving decision cites it, and goes in the same job run once that instance is purged", async () => {
      const cited = await seedDelegation({ revokedMonths: 61 });
      const lonely = await seedDelegation({
        revokedMonths: 61,
        delegate: OTHER_DELEGATE
      });
      // A young instance (not purgeable) carrying an on-behalf decision made
      // inside the delegation window: it survives, so the delegation is held.
      const young = await seedInstance({ months: 3 });

      await seedOnBehalfDecision(young.instanceId, 66);

      const held = await runWorkflowDelegationPurge(jobSql!, {});

      expect(held.totals.delegationsPurged).toBe(1);
      expect(await delegationExists(cited)).toBe(true);
      expect(await delegationExists(lonely)).toBe(false);

      // An old instance carrying such a decision: the instance purge frees the
      // delegation, and the delegation phase of the same run takes it.
      const old = await seedInstance({ months: 66 });

      await seedOnBehalfDecision(old.instanceId, 66);
      await getAdminSql().begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`DELETE FROM awcms_workflow_decisions WHERE on_behalf_of_tenant_user_id IS NOT NULL
                 AND workflow_task_id IN (SELECT id FROM awcms_workflow_tasks WHERE workflow_instance_id = ${young.instanceId})`;
      });

      const dry = await runWorkflowDelegationDryRun(jobSql!, {});

      // Still cited by the old instance's decision: not eligible yet.
      expect(dry.eligible).toBe(0);

      const entry = await runScript(["--commit", "--tenant=" + T1], {
        WORKFLOW_PURGE_ENABLED: "true"
      });

      expect(entry.code).toBe(0);
      expect(entry.stdout).toContain("delegationsPurged=1");
      expect(await exists(old.instanceId)).toBe(false);
      expect(await delegationExists(cited)).toBe(false);
    });

    test("a decision outside the delegation window, or by another delegate, does not hold it", async () => {
      const delegation = await seedDelegation({
        revokedMonths: 61,
        fromMonths: 76
      });
      const young = await seedInstance({ months: 3 });

      // Made 86 months ago: before the window opened 76 months ago.
      await seedOnBehalfDecision(young.instanceId, 86);

      expect((await runWorkflowDelegationDryRun(jobSql!, {})).eligible).toBe(1);
      expect(
        (await runWorkflowDelegationPurge(jobSql!, {})).totals.delegationsPurged
      ).toBe(1);
      expect(await delegationExists(delegation)).toBe(false);
    });

    test("legal holds: tenant-wide and workflow.workflow_delegations hold it, workflow.workflow_instances does not, and a release holds for 30 days (29 days holds, 31 days does not)", async () => {
      const delegation = await seedDelegation({ revokedMonths: 66 });

      await insertHold(T1, "workflow.workflow_instances");

      expect((await runWorkflowDelegationDryRun(jobSql!, {})).eligible).toBe(1);

      const wide = await insertHold(T1);

      expect((await runWorkflowDelegationPurge(jobSql!, {})).totals).toEqual({
        delegationsPurged: 0,
        delegationsSkipped: 0
      });
      expect(await delegationExists(delegation)).toBe(true);

      await getAdminSql()`
        UPDATE awcms_data_lifecycle_legal_holds
        SET status = 'released', released_by = ${REQUESTER}, release_reason = 'done'
        WHERE id = ${wide}
      `;

      // (a) released a moment ago and 29 days ago: still held.
      expect((await runWorkflowDelegationDryRun(jobSql!, {})).eligible).toBe(0);
      await backdateRelease(wide, 29);
      expect((await runWorkflowDelegationDryRun(jobSql!, {})).eligible).toBe(0);

      // (b) 31 days ago: free.
      await backdateRelease(wide, 31);
      expect((await runWorkflowDelegationDryRun(jobSql!, {})).eligible).toBe(1);

      const scoped = await insertHold(T1, "workflow.workflow_delegations");

      expect((await runWorkflowDelegationDryRun(jobSql!, {})).eligible).toBe(0);

      await getAdminSql()`
        UPDATE awcms_data_lifecycle_legal_holds
        SET status = 'released', released_by = ${REQUESTER}, release_reason = 'done'
        WHERE id = ${scoped}
      `;
      await backdateRelease(scoped, 31);

      expect(
        (await runWorkflowDelegationPurge(jobSql!, {})).totals.delegationsPurged
      ).toBe(1);
      expect(await delegationExists(delegation)).toBe(false);
    });

    test("another tenant's delegation is not touched by a hold or a run on this one; every tenant is walked", async () => {
      const one = await seedDelegation({ revokedMonths: 66, tenant: T1 });
      const two = await seedDelegation({ revokedMonths: 66, tenant: T2 });

      await insertHold(T1);
      await runWorkflowDelegationPurge(jobSql!, {});

      expect(await delegationExists(one)).toBe(true);
      expect(await delegationExists(two)).toBe(false);
    });

    test("the dry run counts and deletes, tombstones and audits nothing", async () => {
      const delegation = await seedDelegation({ revokedMonths: 66 });

      const dry = await runWorkflowDelegationDryRun(jobSql!, {});

      expect(dry.eligible).toBe(1);
      expect(dry.failed).toEqual([]);
      expect(await delegationExists(delegation)).toBe(true);
      expect(await delegationAuditRows(T1)).toEqual([]);
      expect(await tombstones()).toBe(0);
    });

    test("one audit row per tenant pass: counts only, in its own vocabulary; the policy bounds its shape", async () => {
      await seedDelegation({ revokedMonths: 66 });
      await seedDelegation({ revokedMonths: 67, delegate: OTHER_DELEGATE });

      await runWorkflowDelegationPurge(jobSql!, {
        correlationId: "00000000-0000-4000-8000-000000000001"
      });

      const rows = await delegationAuditRows(T1);

      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        action: "purge_delegations",
        resource_type: "workflow_delegation_purge",
        resource_id: null,
        message: "Workflow retention purge of delegations of a tenant batch.",
        attributes: { delegationsPurged: 2, delegationsSkipped: 0, passes: 1 }
      });

      const insert = (attributes: string, action = "purge_delegations") =>
        inTenant(
          jobSql!,
          T1,
          (tx) =>
            tx`
            INSERT INTO awcms_audit_events
              (tenant_id, module_key, action, resource_type, severity, message, attributes)
            VALUES (${T1}, 'workflow', ${action}, 'workflow_delegation_purge', 'info',
                    'Workflow retention purge of delegations of a tenant batch.',
                    ${attributes}::jsonb)
          `
        );
      const POLICY = /row-level security|violates/i;

      await assertRejected(
        insert(
          '{"delegationsPurged":1,"delegationsSkipped":0,"passes":1,"extra":1}'
        ),
        POLICY
      );
      await assertRejected(
        insert('{"delegationsPurged":"1","delegationsSkipped":0,"passes":1}'),
        POLICY
      );
      await assertRejected(
        insert('{"delegationsPurged":1,"delegationsSkipped":0}'),
        POLICY
      );
      // The two vocabularies do not mix: the instance action with delegation counters.
      await assertRejected(
        insert(
          '{"delegationsPurged":1,"delegationsSkipped":0,"passes":1}',
          "purge"
        ),
        POLICY
      );
    });

    test("the job role cannot delete a delegation itself, the application role no longer can, and the functions refuse another tenant and answer false for the unknown or the young", async () => {
      const young = await seedDelegation({ revokedMonths: 5 });
      const eligible = await seedDelegation({ revokedMonths: 66 });

      await assertRejected(
        inTenant(
          jobSql!,
          T1,
          (tx) =>
            tx`DELETE FROM awcms_workflow_delegations WHERE id = ${eligible}`
        ),
        /permission denied/i
      );
      await assertRejected(
        inTenant(
          jobSql!,
          T1,
          (tx) => tx`SELECT id FROM awcms_workflow_delegations`
        ),
        /permission denied/i
      );

      // The precondition is asserted, not skipped: the harness activates awcms_app.
      expect(appRoleActivated).toBe(true);
      await assertRejected(
        inTenant(
          getAppRoleSql(),
          T1,
          (tx) =>
            tx`DELETE FROM awcms_workflow_delegations WHERE id = ${eligible}`
        ),
        /permission denied/i
      );

      // Another tenant's context is an error, not an empty answer.
      await assertRejected(
        inTenant(
          jobSql!,
          T2,
          (tx) =>
            tx`SELECT awcms_workflow_purge_delegation(${T1}::uuid, ${eligible}::uuid)`
        ),
        /transaction tenant/i
      );

      const answers = (await inTenant(
        jobSql!,
        T1,
        (tx) => tx`
          SELECT awcms_workflow_purge_delegation(${T1}::uuid, ${young}::uuid) AS young,
                 awcms_workflow_purge_delegation(${T1}::uuid, ${crypto.randomUUID()}::uuid) AS unknown,
                 awcms_workflow_purge_delegation(${T1}::uuid, NULL) AS nothing
        `
      )) as { young: boolean; unknown: boolean; nothing: boolean }[];

      expect(answers[0]).toEqual({
        young: false,
        unknown: false,
        nothing: false
      });
      expect(await delegationExists(young)).toBe(true);
      expect(await delegationExists(eligible)).toBe(true);

      // A cursor is both halves or neither.
      await assertRejected(
        inTenant(
          jobSql!,
          T1,
          (tx) =>
            tx`SELECT * FROM awcms_workflow_delegation_purge_candidates(${T1}::uuid, 10, now(), NULL)`
        ),
        /cursor/i
      );
    });

    test("a clock no writer can set: as awcms_app, a delegation cannot be started revoked or already ended, its window and parties cannot change, the revocation stamps the database clock, and none of it ages a fresh delegation into the purge", async () => {
      expect(appRoleActivated).toBe(true);

      const app = getAppRoleSql();
      const GUARD = /WORKFLOW_DELEGATION_CLOCK/;

      // INSERT: already revoked, or already ended, is refused.
      await assertRejected(
        inTenant(
          app,
          T1,
          (tx) => tx`
            INSERT INTO awcms_workflow_delegations
              (tenant_id, delegator_tenant_user_id, delegate_tenant_user_id, reason,
               created_by_tenant_user_id, status, revoked_at)
            VALUES (${T1}, ${DELEGATOR}, ${DELEGATE}, 'forged', ${DELEGATOR},
                    'revoked', now() - interval '60 months')`
        ),
        GUARD
      );
      await assertRejected(
        inTenant(
          app,
          T1,
          (tx) => tx`
            INSERT INTO awcms_workflow_delegations
              (tenant_id, delegator_tenant_user_id, delegate_tenant_user_id, reason,
               created_by_tenant_user_id, effective_from, effective_to)
            VALUES (${T1}, ${DELEGATOR}, ${DELEGATE}, 'forged', ${DELEGATOR},
                    now() - interval '90 months', now() - interval '60 months')`
        ),
        GUARD
      );

      // The statements the create and revoke paths of workflow-delegation-directory
      // run still work, and created_at is the database clock whatever was sent.
      const created = (await inTenant(
        app,
        T1,
        (tx) => tx`
          INSERT INTO awcms_workflow_delegations
            (tenant_id, delegator_tenant_user_id, delegate_tenant_user_id, reason,
             status, created_by_tenant_user_id, created_at)
          VALUES (${T1}, ${DELEGATOR}, ${DELEGATE}, 'cover', 'active', ${DELEGATOR},
                  now() - interval '60 months')
          RETURNING id, created_at > now() - interval '1 hour' AS fresh`
      )) as { id: string; fresh: boolean }[];
      const id = created[0]!.id;

      expect(created[0]!.fresh).toBe(true);

      // UPDATE: the window, the parties, the tenant, created_at and the reason are fixed.
      for (const statement of [
        (tx: Bun.TransactionSQL) =>
          tx`UPDATE awcms_workflow_delegations SET effective_from = now() - interval '90 months' WHERE id = ${id}`,
        (tx: Bun.TransactionSQL) =>
          tx`UPDATE awcms_workflow_delegations SET effective_to = now() + interval '1 day' WHERE id = ${id}`,
        (tx: Bun.TransactionSQL) =>
          tx`UPDATE awcms_workflow_delegations SET delegator_tenant_user_id = ${OTHER_DELEGATE} WHERE id = ${id}`,
        (tx: Bun.TransactionSQL) =>
          tx`UPDATE awcms_workflow_delegations SET delegate_tenant_user_id = ${OTHER_DELEGATE} WHERE id = ${id}`,
        (tx: Bun.TransactionSQL) =>
          tx`UPDATE awcms_workflow_delegations SET created_at = now() - interval '60 months' WHERE id = ${id}`,
        (tx: Bun.TransactionSQL) =>
          tx`UPDATE awcms_workflow_delegations SET reason = 'changed' WHERE id = ${id}`,
        // Back-dating the revocation of a delegation that is still active.
        (tx: Bun.TransactionSQL) =>
          tx`UPDATE awcms_workflow_delegations SET revoked_at = now() - interval '60 months' WHERE id = ${id}`,
        // Revoking while also moving the window.
        (tx: Bun.TransactionSQL) =>
          tx`UPDATE awcms_workflow_delegations SET status = 'revoked', effective_from = now() - interval '90 months' WHERE id = ${id}`
      ]) {
        await assertRejected(inTenant(app, T1, statement), GUARD);
      }

      // The one allowed change: the revocation, with a revoked_at the database stamps.
      const revoked = (await inTenant(
        app,
        T1,
        (tx) => tx`
          UPDATE awcms_workflow_delegations
          SET status = 'revoked', revoked_at = now() - interval '60 months',
              revoked_by_tenant_user_id = ${DELEGATOR}, revoke_reason = 'done'
          WHERE id = ${id} AND status = 'active'
          RETURNING revoked_at > now() - interval '1 hour' AS fresh`
      )) as { fresh: boolean }[];

      expect(revoked[0]!.fresh).toBe(true);

      // Once revoked it is final: no second revocation, no reactivation.
      await assertRejected(
        inTenant(
          app,
          T1,
          (tx) =>
            tx`UPDATE awcms_workflow_delegations SET revoked_at = now() - interval '60 months' WHERE id = ${id}`
        ),
        GUARD
      );
      await assertRejected(
        inTenant(
          app,
          T1,
          (tx) =>
            tx`UPDATE awcms_workflow_delegations SET status = 'active', revoked_at = NULL WHERE id = ${id}`
        ),
        GUARD
      );

      // Nothing the application role could do made it purgeable.
      expect((await runWorkflowDelegationDryRun(jobSql!, {})).eligible).toBe(0);
      expect(
        (await runWorkflowDelegationPurge(jobSql!, {})).totals.delegationsPurged
      ).toBe(0);
      expect(await delegationExists(id)).toBe(true);
    });

    test("the trigger layer and the RESTRICTIVE floor, as the purge owner and as a role that was re-granted DELETE", async () => {
      const young = await seedDelegation({ revokedMonths: 5 });
      const held = await seedDelegation({
        revokedMonths: 66,
        delegate: OTHER_DELEGATE
      });
      const free = await seedDelegation({ revokedMonths: 66 });

      await insertHold(T1, "workflow.workflow_delegations");

      // A re-granted DELETE on awcms_app is still refused by the trigger.
      await getAdminSql()`GRANT DELETE ON awcms_workflow_delegations TO awcms_app`;
      try {
        expect(appRoleActivated).toBe(true);
        await assertRejected(
          inTenant(
            getAppRoleSql(),
            T1,
            (tx) =>
              tx`DELETE FROM awcms_workflow_delegations WHERE id = ${young}`
          ),
          /deleted only by the retention purge/
        );
        await assertRejected(
          inTenant(
            getAppRoleSql(),
            T1,
            (tx) =>
              tx`DELETE FROM awcms_workflow_delegations WHERE id = ${free}`
          ),
          /deleted only by the retention purge/
        );
      } finally {
        await getAdminSql()`REVOKE DELETE ON awcms_workflow_delegations FROM awcms_app`;
      }

      // The purge owner, logging in as itself: the floor hides a young row and a
      // held one (zero rows, no error); once the hold is released and its grace
      // has run, the eligible row is deleted.
      const owner = await connectAs("awcms_workflow_purge_owner");

      try {
        for (const target of [young, held, free]) {
          const gone = (await inTenant(
            owner.sql,
            T1,
            (tx) =>
              tx`DELETE FROM awcms_workflow_delegations WHERE id = ${target} RETURNING id`
          )) as { id: string }[];

          expect(gone).toEqual([]);
          expect(await delegationExists(target)).toBe(true);
        }

        await getAdminSql()`
          UPDATE awcms_data_lifecycle_legal_holds
          SET status = 'released', released_by = ${REQUESTER}, release_reason = 'done'
          WHERE tenant_id = ${T1} AND status = 'active'
        `;
        await getAdminSql().begin(async (tx) => {
          await tx`SET LOCAL session_replication_role = replica`;
          await tx`UPDATE awcms_data_lifecycle_legal_holds
                   SET released_at = clock_timestamp() - interval '31 days'
                   WHERE tenant_id = ${T1} AND status = 'released'`;
        });

        const gone = (await inTenant(
          owner.sql,
          T1,
          (tx) =>
            tx`DELETE FROM awcms_workflow_delegations WHERE id = ${free} RETURNING id`
        )) as { id: string }[];

        expect(gone).toHaveLength(1);
        expect(await delegationExists(free)).toBe(false);
        // The young one is still protected by the floor.
        expect(
          (await inTenant(
            owner.sql,
            T1,
            (tx) =>
              tx`DELETE FROM awcms_workflow_delegations WHERE id = ${young} RETURNING id`
          )) as unknown[]
        ).toEqual([]);
      } finally {
        await owner.sql.close({ timeout: 1 });
        await getAdminSql().unsafe(
          `ALTER ROLE awcms_workflow_purge_owner NOLOGIN PASSWORD NULL`
        );
      }
    });

    test("an active hold that lapsed 29 days ago still holds a delegation and an instance; one that lapsed 31 days ago does not (the same 30 days as a release)", async () => {
      const delegation = await seedDelegation({ revokedMonths: 66 });
      const instance = await seedInstance({ months: 66 });
      const hold = (await getAdminSql()`
        INSERT INTO awcms_data_lifecycle_legal_holds
          (tenant_id, descriptor_key, scope_description, reason, authority_reference,
           requested_by, starts_at, ends_at)
        VALUES (${T1}, NULL, 's', 'r', 'a', ${REQUESTER},
                now() - interval '200 days', now() - interval '29 days')
        RETURNING id
      `) as { id: string }[];
      const setEnd = (days: number) =>
        getAdminSql().begin(async (tx) => {
          await tx`SET LOCAL session_replication_role = replica`;
          await tx`UPDATE awcms_data_lifecycle_legal_holds
                   SET ends_at = clock_timestamp() - make_interval(days => ${days})
                   WHERE id = ${hold[0]!.id}`;
        });

      expect((await runWorkflowDelegationDryRun(jobSql!, {})).eligible).toBe(0);
      expect((await runWorkflowPurgeDryRun(jobSql!, {})).eligible).toBe(0);

      await setEnd(31);

      expect((await runWorkflowDelegationDryRun(jobSql!, {})).eligible).toBe(1);
      expect((await runWorkflowPurgeDryRun(jobSql!, {})).eligible).toBe(1);
      expect(await delegationExists(delegation)).toBe(true);
      expect(await exists(instance.instanceId)).toBe(true);
    });

    test("the job's session does its interval arithmetic in UTC", async () => {
      const rows = (await jobSql!`
        SELECT current_setting('TimeZone') AS tz
      `) as { tz: string }[];

      expect(rows[0]!.tz).toBe("UTC");
    });
  });

  describe("the dry-run breakdown (ADR-0185 section 10, sql/957)", () => {
    const DELEGATOR_B = "e1818300-0000-4000-8000-0000000000b1";

    async function seedReferrer(
      kind: "hr" | "procurement" | "omes_request" | "omes_egress",
      instanceId: string,
      tenant = T1
    ): Promise<void> {
      await getAdminSql().begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;

        if (kind === "hr") {
          await tx`
            INSERT INTO awcms_hr_attendance_corrections
              (tenant_id, employment_id, kind, proposed_kind, proposed_occurred_at,
               reason, workflow_instance_id, requested_by)
            VALUES (${tenant}, ${crypto.randomUUID()}, 'add', 'clock_in', now(), 'r',
                    ${instanceId}, ${REQUESTER})
          `;
        } else if (kind === "procurement") {
          await tx`
            INSERT INTO awcms_procurement_documents
              (tenant_id, document_no, mode, location_id, supplier_id,
               approval_status, approval_instance_id)
            VALUES (${tenant}, ${`PD-${crypto.randomUUID()}`}, 'receive',
                    ${crypto.randomUUID()}, ${crypto.randomUUID()}, 'pending', ${instanceId})
          `;
        } else if (kind === "omes_request") {
          await tx`
            INSERT INTO awcms_omes_operation_requests
              (tenant_id, request_id, server_id, operation, workflow_instance_id)
            VALUES (${tenant}, ${`r-${crypto.randomUUID()}`}, 'srv', 'stop', ${instanceId})
          `;
        } else {
          await tx`
            INSERT INTO awcms_omes_ai_egress_approvals
              (tenant_id, correlation_id, idempotency_key, server_id, policy_version,
               classification, destination, reason_code, requested_approve,
               workflow_instance_id)
            VALUES (${tenant}, 'c', ${crypto.randomUUID()}, 'srv', 'v1',
                    'CONFIDENTIAL', 'private_endpoint',
                    'AI_EGRESS_APPROVAL_REQUIRED_CONFIDENTIAL_PRIVATE_ENDPOINT',
                    true, ${instanceId})
          `;
        }
      });
    }

    async function seedEndedDelegation(
      months: number,
      tenant = T1
    ): Promise<string> {
      return getAdminSql().begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;

        const rows = (await tx`
          INSERT INTO awcms_workflow_delegations
            (tenant_id, delegator_tenant_user_id, delegate_tenant_user_id,
             effective_from, effective_to, reason, status, created_by_tenant_user_id)
          VALUES (${tenant}, ${DELEGATOR_B}, ${DELEGATE},
                  now() - make_interval(months => ${months + 12}),
                  now() - make_interval(months => ${months}),
                  'cover', 'active', ${REQUESTER})
          RETURNING id
        `) as { id: string }[];

        return rows[0]!.id;
      }) as Promise<string>;
    }

    async function breakdown(tenant = T1) {
      return inTenant(jobSql!, tenant, (tx) =>
        readWorkflowPurgeBreakdown(tx as unknown as Bun.SQL, tenant)
      );
    }

    test("every bucket, with the exclusive ones adding up to the finished total", async () => {
      await seedInstance({ months: 66 }); // eligible
      await seedInstance({ months: 67, status: "rejected" }); // eligible
      await seedInstance({ months: 5 }); // too young: in no bucket
      await seedInstance({ months: 76, status: "pending" }); // not finished
      await seedInstance({
        months: 66,
        resourceType: "hr_attendance_correction"
      }); // floor
      const hr = await seedInstance({ months: 200 });
      const proc = await seedInstance({ months: 200 });
      const both = await seedInstance({ months: 200 });

      await seedReferrer("hr", hr.instanceId);
      await seedReferrer("procurement", proc.instanceId);
      await seedReferrer("hr", both.instanceId);
      await seedReferrer("omes_request", both.instanceId);

      const b = await breakdown();

      expect(b.instancesFinishedPastPeriod).toBe(6);
      expect(b.instancesHeldByFloor).toBe(1);
      expect(b.instancesHeldByReferrer).toBe(3);
      expect(b.instancesHeldByOtherReferrer).toBe(0);
      expect(b.referrerHrAttendanceCorrection).toBe(2);
      expect(b.referrerProcurementDocument).toBe(1);
      expect(b.referrerOmesOperationRequest).toBe(1);
      expect(b.referrerOmesAiEgressApproval).toBe(0);
      expect(b.instancesHeldByLegalHold).toBe(0);
      expect(b.instancesNotTombstonable).toBe(0);
      expect(b.instancesEligible).toBe(2);
      expect(
        b.instancesHeldByFloor +
          b.instancesHeldByReferrer +
          b.instancesHeldByLegalHold +
          b.instancesNotTombstonable +
          b.instancesEligible
      ).toBe(b.instancesFinishedPastPeriod);

      // The eligible count is what the dry run and a real run reach.
      expect((await runWorkflowPurgeDryRun(jobSql!, {})).eligible).toBe(
        b.instancesEligible
      );
    });

    test("the scan is bounded: a capped tenant answers a lower bound over the OLDEST rows and says so", async () => {
      await seedInstance({ months: 86 });
      await seedInstance({ months: 76 });
      await seedInstance({ months: 66 });

      const capped = await inTenant(jobSql!, T1, (tx) =>
        readWorkflowPurgeBreakdown(tx as unknown as Bun.SQL, T1, 2)
      );

      expect(capped.capped).toBe(true);
      expect(capped.instancesFinishedPastPeriod).toBe(2);
      expect(capped.instancesEligible).toBe(2);

      const exact = await inTenant(jobSql!, T1, (tx) =>
        readWorkflowPurgeBreakdown(tx as unknown as Bun.SQL, T1, 3)
      );

      expect(exact.capped).toBe(false);
      expect(exact.instancesEligible).toBe(3);

      // Delegations are bounded the same way.
      await seedEndedDelegation(66);
      await seedEndedDelegation(67);
      await seedEndedDelegation(68);

      const delegations = await inTenant(jobSql!, T1, (tx) =>
        readWorkflowPurgeBreakdown(tx as unknown as Bun.SQL, T1, 2)
      );

      expect(delegations.capped).toBe(true);
      expect(delegations.delegationsEndedPastPeriod).toBe(2);
    });

    test("the cap is clamped like the candidate limit", async () => {
      await seedInstance({ months: 66 });

      const rows = (await inTenant(
        jobSql!,
        T1,
        (tx) =>
          tx`SELECT scan_capped, instances_eligible FROM awcms_workflow_purge_dry_run_breakdown(${T1}::uuid, ${-5}::integer)`
      )) as { scan_capped: boolean; instances_eligible: string }[];

      expect(rows[0]).toEqual({ scan_capped: false, instances_eligible: "1" });
    });

    test("an instance held by a referrer counts as referenced and, for a known kind, in no 'other' bucket", async () => {
      const held = await seedInstance({ months: 200 });

      await seedReferrer("procurement", held.instanceId);

      const b = await breakdown();

      expect(b.instancesHeldByReferrer).toBe(1);
      expect(b.instancesHeldByOtherReferrer).toBe(0);
    });

    test("the OMES egress approval kind is counted", async () => {
      const held = await seedInstance({ months: 200 });

      await seedReferrer("omes_egress", held.instanceId);

      const b = await breakdown();

      expect(b.referrerOmesAiEgressApproval).toBe(1);
      expect(b.instancesHeldByReferrer).toBe(1);
      expect(b.instancesEligible).toBe(0);
    });

    test("a legal hold, an expired one inside the 30-day grace and a recently released one hold; an old release does not", async () => {
      await seedInstance({ months: 66 });
      await seedInstance({ months: 66 });

      const hold = await insertHold(T1);
      let b = await breakdown();

      expect(b.instancesHeldByLegalHold).toBe(2);
      expect(b.instancesEligible).toBe(0);

      await getAdminSql()`
        UPDATE awcms_data_lifecycle_legal_holds
        SET status = 'released', released_at = now(), released_by = ${REQUESTER},
            release_reason = 'done'
        WHERE id = ${hold}
      `;
      await backdateRelease(
        hold,
        WORKFLOW_PURGE_LEGAL_HOLD_RELEASE_GRACE_DAYS - 1
      );
      b = await breakdown();
      expect(b.instancesHeldByLegalHold).toBe(2);

      await backdateRelease(
        hold,
        WORKFLOW_PURGE_LEGAL_HOLD_RELEASE_GRACE_DAYS + 1
      );
      b = await breakdown();
      expect(b.instancesHeldByLegalHold).toBe(0);
      expect(b.instancesEligible).toBe(2);
    });

    test("a hold on another module's descriptor does not hold a workflow instance", async () => {
      await seedInstance({ months: 66 });
      await insertHold(T1, "media.assets");

      const b = await breakdown();

      expect(b.instancesHeldByLegalHold).toBe(0);
      expect(b.instancesEligible).toBe(1);
    });

    test("an instance that cannot be tombstoned is reported apart and never eligible", async () => {
      const bad = await seedInstance({ months: 66 });

      await getAdminSql().begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`
          UPDATE awcms_workflow_instances
          SET resource_id = ${"x".repeat(250)} WHERE id = ${bad.instanceId}
        `;
      });

      const b = await breakdown();

      expect(b.instancesNotTombstonable).toBe(1);
      expect(b.instancesEligible).toBe(0);
    });

    test("delegations: cited by a surviving decision, held by a legal hold, eligible; open-ended and young ones are in none", async () => {
      const cited = await seedEndedDelegation(66);
      const free = await seedEndedDelegation(67);

      await seedEndedDelegation(3); // young
      await getAdminSql().begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`
          INSERT INTO awcms_workflow_delegations
            (tenant_id, delegator_tenant_user_id, delegate_tenant_user_id,
             effective_from, reason, status, created_by_tenant_user_id)
          VALUES (${T1}, ${DELEGATOR_B}, ${DELEGATE}, now() - interval '96 months',
                  'open', 'active', ${REQUESTER})
        `;
      });

      const instance = await seedInstance({ months: 5 });

      await getAdminSql().begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;

        const task = (await tx`
          SELECT id FROM awcms_workflow_tasks WHERE workflow_instance_id = ${instance.instanceId} LIMIT 1
        `) as { id: string }[];

        // Made inside the window of BOTH ended delegations (same parties), so
        // both are cited; then move it out of the second one's window below.
        await tx`
          INSERT INTO awcms_workflow_decisions
            (tenant_id, workflow_task_id, decision, decided_by_tenant_user_id,
             on_behalf_of_tenant_user_id, created_at)
          VALUES (${T1}, ${task[0]!.id}, 'approve', ${DELEGATE}, ${DELEGATOR_B},
                  now() - interval '76 months')
        `;
      });

      let b = await breakdown();

      // 76 months ago lies inside both windows (66+12=78 .. 66 and 79 .. 67).
      expect(b.delegationsEndedPastPeriod).toBe(2);
      expect(b.delegationsCitedByDecision).toBe(2);
      expect(b.delegationsEligible).toBe(0);

      await getAdminSql().begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`DELETE FROM awcms_workflow_decisions WHERE on_behalf_of_tenant_user_id = ${DELEGATOR_B}`;
      });
      b = await breakdown();
      expect(b.delegationsCitedByDecision).toBe(0);
      expect(b.delegationsEligible).toBe(2);

      await insertHold(T1, "workflow.workflow_delegations");
      b = await breakdown();
      expect(b.delegationsHeldByLegalHold).toBe(2);
      expect(b.delegationsEligible).toBe(0);
      expect(cited).not.toBe(free);
    });

    test("counts only: the row has no id, name or content column", async () => {
      await seedInstance({ months: 66 });

      const rows = (await inTenant(
        jobSql!,
        T1,
        (tx) =>
          tx`SELECT * FROM awcms_workflow_purge_dry_run_breakdown(${T1}::uuid)`
      )) as Record<string, unknown>[];

      expect(rows).toHaveLength(1);
      for (const [key, value] of Object.entries(rows[0]!)) {
        expect(key).toMatch(/^(instances|referrer|delegations|scan)_/);
        expect(String(value)).toMatch(/^(\d+|true|false)$/);
      }
    });

    test("it refuses a tenant that is not the transaction tenant, and no context at all", async () => {
      await assertRejected(
        inTenant(
          jobSql!,
          T1,
          (tx) =>
            tx`SELECT * FROM awcms_workflow_purge_dry_run_breakdown(${T2}::uuid)`
        ),
        /transaction tenant/
      );
      await assertRejected(
        jobSql!.begin(
          (tx) =>
            tx`SELECT * FROM awcms_workflow_purge_dry_run_breakdown(${T1}::uuid)`
        ) as Promise<unknown>,
        /transaction tenant/
      );
    });

    test("it never reports another tenant's rows", async () => {
      await seedInstance({ months: 66, tenant: T2 });

      expect((await breakdown(T1)).instancesFinishedPastPeriod).toBe(0);
      expect((await breakdown(T2)).instancesEligible).toBe(1);
    });

    test("only the job role may execute it: the application role is refused", async () => {
      expect(appRoleActivated).toBe(true);

      await assertRejected(
        inTenant(
          getAppRoleSql(),
          T1,
          (tx) =>
            tx`SELECT * FROM awcms_workflow_purge_dry_run_breakdown(${T1}::uuid)`
        ),
        /permission denied/
      );
    });

    test("the runner walks every tenant, totals them, deletes nothing and writes no audit row", async () => {
      const one = await seedInstance({ months: 66, tenant: T1 });

      await seedInstance({ months: 66, tenant: T2 });

      const report = await runWorkflowPurgeBreakdown(jobSql!, {});

      expect(report.failed).toEqual([]);
      expect(report.tenantsChecked).toBe(2);
      expect(report.totals.instancesEligible).toBe(2);
      expect(await exists(one.instanceId)).toBe(true);
      expect(await tombstones()).toBe(0);
      expect(await auditRows(T1)).toEqual([]);

      const only = await runWorkflowPurgeBreakdown(
        jobSql!,
        {},
        { onlyTenantId: T1 }
      );

      expect(only.tenantsChecked).toBe(1);
      expect(only.totals.instancesEligible).toBe(1);
    });

    test("the entrypoint prints the breakdown in a dry run", async () => {
      await seedInstance({ months: 66 });

      const run = await runScript(["--dry-run"]);

      expect(run.code).toBe(0);
      expect(run.stdout).toContain("workflow:purge BREAKDOWN TOTAL");
      expect(run.stdout).toContain("eligible=1");
      expect(run.stdout).toContain(`tenant=${T1}`);
    });
  });

  describe("the entrypoint, as its own process with only its own login", () => {
    test("a dry run (the default) reports, deletes nothing and exits 0", async () => {
      const kept = await seedInstance({ months: 66 });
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
      const kept = await seedInstance({ months: 66 });
      const run = await runScript(["--commit"]);

      expect(run.code).toBe(1);
      expect(run.stderr).toContain("WORKFLOW_PURGE_ENABLED");
      expect(await exists(kept.instanceId)).toBe(true);
    });

    test("--commit with the gate deletes, and --tenant limits it to one tenant", async () => {
      const one = await seedInstance({ months: 66, tenant: T1 });
      const two = await seedInstance({ months: 66, tenant: T2 });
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
      const kept = await seedInstance({ months: 66 });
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

      const kept = await seedInstance({ months: 66 });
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
