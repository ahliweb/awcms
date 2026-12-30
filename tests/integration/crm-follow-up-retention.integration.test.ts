/**
 * Retention of closed follow-up tasks (Issue #1485, ADR-0159 O4, owner decision
 * K19.8: twelve months), against a real PostgreSQL:
 *
 *   * `purgeCrmFollowUp` removes WHOLE closed tasks (actions, notifications,
 *     then the task) closed for the whole window, audits the pass with counts,
 *     and leaves an open or escalated task, a young closed task, a task with a
 *     pending or recently settled notification and every stop signal alone;
 *   * a legal hold on any of the three descriptors stops the tenant's pass;
 *   * the database floor (sql/466) holds WITHOUT the application, for the
 *     worker (RESTRICTIVE policy) and for every role (trigger), and rests on
 *     `terminal_at`, which no role can move back.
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
  getRuntimeSql,
  getWorkerRoleSql,
  integrationEnabled,
  reassertRuntimeRoleLogins,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase,
  workerRoleActivated
} from "./harness";
import { resetDatabaseCircuitBreakerForTests } from "../../src/lib/database/circuit-breaker";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import type { LegalHoldGuardPort } from "../../src/modules/_shared/ports/legal-hold-guard-port";
import { crmLeadRestrictionHoldPortAdapter } from "../../src/modules/crm-leads/application/lead-restriction-hold-port-adapter";
import { purgeCrmFollowUp } from "../../src/modules/crm-follow-up/application/crm-follow-up-retention-purge";
import {
  CRM_FOLLOW_UP_LIFECYCLE_KEYS,
  CRM_FOLLOW_UP_NOTIFICATIONS_LIFECYCLE_KEY
} from "../../src/modules/crm-follow-up/domain/crm-follow-up-lifecycle";
import {
  CRM_FOLLOW_UP_RETENTION_FLOOR_POLICIES,
  CRM_FOLLOW_UP_RETENTION_TRIGGERS,
  pinPolicyExpression,
  pinTriggerFunction,
  probeCrmFollowUpRetentionFloors
} from "../../scripts/security-readiness";

const TENANT_A = "a1485a00-0000-4000-8000-00000000000a";
const TENANT_B = "a1485a00-0000-4000-8000-00000000000b";
const DAY = 24 * 60 * 60 * 1000;
const noHold: LegalHoldGuardPort = { isDescriptorHeld: async () => false };

async function expectPermissionDenied(
  promise: Promise<unknown>,
  what: string
): Promise<void> {
  let error: Error & { errno?: unknown };

  try {
    error = (await assertRejected(promise, what)) as typeof error;
  } finally {
    resetDatabaseCircuitBreakerForTests();
  }

  expect(String(error.errno), `${what}: ${error.message}`).toBe("42501");
}

/** A transaction that runs as `role` in `tenantId`, opened by the superuser. */
function asRole<T>(
  role: string,
  tenantId: string,
  fn: (tx: Bun.TransactionSQL) => Promise<T>
): Promise<T> {
  return getAdminSql().begin(async (tx) => {
    await tx.unsafe(`SET LOCAL ROLE "${role}"`);
    await tx`SELECT set_config('app.current_tenant_id', ${tenantId}, true)`;

    return fn(tx);
  });
}

type SeededTask = {
  taskId: string;
  actionIds: string[];
  notificationIds: string[];
};

/**
 * A task with an action and the given notifications. `terminal_at` is written
 * only by the sql/466 triggers, from the database clock: a fixture can
 * back-date it only with triggers off (superuser, `session_replication_role =
 * replica`), which is exactly what no runtime role can do. The parents (rule,
 * revision, user) are not seeded: replica mode also suspends their foreign keys
 * for the INSERT, and nothing here reads them.
 */
async function seedTask(input: {
  tenantId?: string;
  status: "open" | "escalated" | "completed" | "cancelled";
  ageDays: number;
  notifications?: { status: "pending" | "enqueued"; settledDaysAgo?: number }[];
}): Promise<SeededTask> {
  const tenantId = input.tenantId ?? TENANT_A;
  const closed = input.status === "completed" || input.status === "cancelled";
  const stamp = new Date(Date.now() - input.ageDays * DAY);

  return getAdminSql().begin(async (tx) => {
    await tx.unsafe("SET LOCAL session_replication_role = replica");

    const task = (await tx`
      INSERT INTO awcms_crm_follow_up_tasks
        (tenant_id, lead_id, rule_id, rule_revision_id, source_event_id,
         trigger_kind, title, status, assignee_mode, due_at, escalated_at,
         outcome, cancel_reason, closed_at, terminal_at, created_at, updated_at)
      VALUES
        (${tenantId}, ${crypto.randomUUID()}, ${crypto.randomUUID()},
         ${crypto.randomUUID()}, ${crypto.randomUUID()}, 'lead_created',
         'Call back', ${input.status}, 'lead_owner', ${stamp},
         ${input.status === "escalated" ? stamp : null},
         ${input.status === "completed" ? "reached" : null},
         ${input.status === "cancelled" ? "manual_cancel" : null},
         ${closed ? stamp : null}, ${closed ? stamp : null}, ${stamp}, ${stamp})
      RETURNING id
    `) as { id: string }[];
    const taskId = task[0]!.id;
    const action = (await tx`
      INSERT INTO awcms_crm_follow_up_task_actions
        (tenant_id, task_id, action, to_status, occurred_at)
      VALUES (${tenantId}, ${taskId}, 'created', 'open', ${stamp})
      RETURNING id
    `) as { id: string }[];
    const kinds = ["assigned", "due", "escalated"];
    const notificationIds: string[] = [];

    for (const [index, n] of (input.notifications ?? []).entries()) {
      const settled = n.status !== "pending";
      const at = new Date(
        Date.now() - (n.settledDaysAgo ?? input.ageDays) * DAY
      );
      const row = (await tx`
        INSERT INTO awcms_crm_follow_up_notifications
          (tenant_id, task_id, kind, recipient_tenant_user_id, scheduled_at,
           status, settled_at, terminal_at, created_at)
        VALUES
          (${tenantId}, ${taskId}, ${kinds[index]!}, ${crypto.randomUUID()},
           ${stamp}, ${n.status}, ${settled ? at : null},
           ${settled ? at : null}, ${stamp})
        RETURNING id
      `) as { id: string }[];

      notificationIds.push(row[0]!.id);
    }

    return {
      taskId,
      actionIds: [action[0]!.id],
      notificationIds
    };
  });
}

async function exists(table: string, id: string): Promise<boolean> {
  const rows = (await getAdminSql().unsafe(
    `SELECT 1 FROM ${table} WHERE id = $1`,
    [id]
  )) as unknown[];

  return rows.length > 0;
}

async function requireWorker(): Promise<Bun.SQL> {
  await reassertRuntimeRoleLogins();

  if (!workerRoleActivated) {
    throw new Error(
      "awcms_worker is not usable: the retention assertions cannot run, and a skipped assertion is not a pass."
    );
  }

  return getWorkerRoleSql();
}

const suite = integrationEnabled ? describe : describe.skip;

suite("crm_follow_up retention against PostgreSQL (sql/466)", () => {
  beforeAll(async () => {
    await setupIntegrationDatabase();
  });

  afterAll(async () => {
    await teardownIntegrationDatabase();
  });

  beforeEach(async () => {
    await resetDatabase();

    for (const [id, code] of [
      [TENANT_A, "fu1485-a"],
      [TENANT_B, "fu1485-b"]
    ] as const) {
      await getAdminSql()`
        INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
        VALUES (${id}, ${code}, ${code})
      `;
    }
  });

  test("the tasks of a lead linked to a restricted person stay, and go once the restriction ends (#2463)", async () => {
    const worker = await requireWorker();
    const admin = getAdminSql();
    const held = await seedTask({
      status: "completed",
      ageDays: 500,
      notifications: [{ status: "enqueued" }]
    });
    const unlinked = await seedTask({ status: "cancelled", ageDays: 400 });
    const [profile] = (await admin`
      INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
      VALUES (${TENANT_A}, 'person', 'Held') RETURNING id
    `) as { id: string }[];

    await admin`
      INSERT INTO awcms_profile_entity_links
        (tenant_id, profile_id, module_key, entity_type, entity_id,
         method, provenance_ref, linked_by)
      SELECT tenant_id, ${profile!.id}, 'crm_leads', 'lead', lead_id,
             'first_party_form', 'prov-1', ${crypto.randomUUID()}::uuid
      FROM awcms_crm_follow_up_tasks WHERE id = ${held.taskId}
    `;

    const restriction = await admin.begin(async (tx) => {
      // The recorder is not seeded: replica mode suspends the foreign key.
      await tx.unsafe("SET LOCAL session_replication_role = replica");

      const rows = (await tx`
        INSERT INTO awcms_processing_restrictions
          (tenant_id, profile_id, received_at, request_note, recorded_by)
        VALUES (${TENANT_A}, ${profile!.id}, now(), 'Asked by letter.',
                ${crypto.randomUUID()})
        RETURNING id
      `) as { id: string }[];

      return rows[0]!.id;
    });
    // Merged both ways with the linked lead: into it, and away from it.
    const absorbed = await seedTask({ status: "completed", ageDays: 600 });
    const survivor = await seedTask({ status: "completed", ageDays: 600 });
    const leadOf = async (taskId: string) =>
      (
        (await admin`
          SELECT lead_id FROM awcms_crm_follow_up_tasks WHERE id = ${taskId}
        `) as { lead_id: string }[]
      )[0]!.lead_id;
    const lead = async (id: string, mergedInto: string | null) =>
      admin.begin(async (tx) => {
        // Only the columns the hold reads matter: the foreign keys are off.
        await tx.unsafe("SET LOCAL session_replication_role = replica");
        await tx`
          INSERT INTO awcms_crm_leads
            (id, tenant_id, pipeline_id, revision_id, stage_key, stage_category,
             stage_entered_at, display_name, status, merged_into_lead_id)
          VALUES (${id}, ${TENANT_A}, ${crypto.randomUUID()},
                  ${crypto.randomUUID()}, 'new', 'new', now(), 'Prospect',
                  ${mergedInto ? "merged" : "open"}, ${mergedInto})
        `;
      });
    const heldLead = await leadOf(held.taskId);
    const survivorLead = await leadOf(survivor.taskId);

    await lead(heldLead, survivorLead);
    await lead(survivorLead, null);
    await lead(await leadOf(absorbed.taskId), heldLead);

    const run = () =>
      purgeCrmFollowUp(
        worker,
        TENANT_A,
        noHold,
        crmLeadRestrictionHoldPortAdapter,
        {
          correlationId: "corr-restriction"
        }
      );

    expect((await run()).purgedTasks).toBe(1);
    expect(await exists("awcms_crm_follow_up_tasks", unlinked.taskId)).toBe(
      false
    );
    expect(await exists("awcms_crm_follow_up_tasks", held.taskId)).toBe(true);
    expect(await exists("awcms_crm_follow_up_tasks", absorbed.taskId)).toBe(
      true
    );
    expect(await exists("awcms_crm_follow_up_tasks", survivor.taskId)).toBe(
      true
    );

    await admin.begin(async (tx) => {
      await tx.unsafe("SET LOCAL session_replication_role = replica");
      await tx`DELETE FROM awcms_processing_restrictions WHERE id = ${restriction}`;
    });

    expect((await run()).purgedTasks).toBe(3);
    expect(await exists("awcms_crm_follow_up_tasks", held.taskId)).toBe(false);
  });

  test("a live merge record holds both sides without a pointer; a reverted one holds nothing (#2463)", async () => {
    const worker = await requireWorker();
    const admin = getAdminSql();
    const linkedAbsorbed = await seedTask({
      status: "completed",
      ageDays: 500
    });
    const survivor = await seedTask({ status: "completed", ageDays: 500 });
    const linkedSurvivor = await seedTask({
      status: "completed",
      ageDays: 500
    });
    const absorbed = await seedTask({ status: "completed", ageDays: 500 });
    const reverted = await seedTask({ status: "completed", ageDays: 500 });
    const leadOf = async (taskId: string) =>
      (
        (await admin`
          SELECT lead_id FROM awcms_crm_follow_up_tasks WHERE id = ${taskId}
        `) as { lead_id: string }[]
      )[0]!.lead_id;
    const [profile] = (await admin`
      INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
      VALUES (${TENANT_A}, 'person', 'Held') RETURNING id
    `) as { id: string }[];

    for (const task of [linkedAbsorbed, linkedSurvivor]) {
      await admin`
        INSERT INTO awcms_profile_entity_links
          (tenant_id, profile_id, module_key, entity_type, entity_id,
           method, provenance_ref, linked_by)
        VALUES (${TENANT_A}, ${profile!.id}, 'crm_leads', 'lead',
                ${await leadOf(task.taskId)}, 'first_party_form', 'prov-1',
                ${crypto.randomUUID()}::uuid)
      `;
    }

    const merge = async (
      survivorTask: string,
      absorbedTask: string,
      isReverted = false
    ) => {
      const survivorLead = await leadOf(survivorTask);
      const absorbedLead = await leadOf(absorbedTask);

      await admin.begin(async (tx) => {
        // Only the columns the hold reads matter: the foreign keys are off.
        await tx.unsafe("SET LOCAL session_replication_role = replica");
        await tx`
          INSERT INTO awcms_crm_lead_merges
            (tenant_id, survivor_lead_id, absorbed_lead_id, snapshot,
             merged_by, undo_until, reverted_at, reverted_by)
          VALUES (${TENANT_A}, ${survivorLead}, ${absorbedLead}, '{}'::jsonb,
                  ${crypto.randomUUID()}, now() + interval '7 days',
                  ${isReverted ? new Date() : null},
                  ${isReverted ? crypto.randomUUID() : null})
        `;
      });
    };

    await merge(survivor.taskId, linkedAbsorbed.taskId);
    await merge(linkedSurvivor.taskId, absorbed.taskId);
    await merge(reverted.taskId, linkedAbsorbed.taskId, true);
    await admin.begin(async (tx) => {
      // The recorder is not seeded: replica mode suspends the foreign key.
      await tx.unsafe("SET LOCAL session_replication_role = replica");
      await tx`
        INSERT INTO awcms_processing_restrictions
          (tenant_id, profile_id, received_at, request_note, recorded_by)
        VALUES (${TENANT_A}, ${profile!.id}, now(), 'Asked by letter.',
                ${crypto.randomUUID()})
      `;
    });

    const result = await purgeCrmFollowUp(
      worker,
      TENANT_A,
      noHold,
      crmLeadRestrictionHoldPortAdapter,
      { correlationId: "corr-merge-records" }
    );

    expect(result.purgedTasks).toBe(1);
    expect(await exists("awcms_crm_follow_up_tasks", reverted.taskId)).toBe(
      false
    );

    for (const kept of [linkedAbsorbed, survivor, linkedSurvivor, absorbed]) {
      expect(await exists("awcms_crm_follow_up_tasks", kept.taskId)).toBe(true);
    }
  });

  test("whole closed tasks past the window go with their actions and notifications and are audited; everything else stays", async () => {
    const worker = await requireWorker();
    const done = await seedTask({
      status: "completed",
      ageDays: 400,
      notifications: [{ status: "enqueued" }, { status: "enqueued" }]
    });
    const cancelled = await seedTask({
      status: "cancelled",
      ageDays: 400,
      notifications: [{ status: "enqueued" }]
    });
    const young = await seedTask({
      status: "completed",
      ageDays: 100,
      notifications: [{ status: "enqueued" }]
    });
    const open = await seedTask({
      status: "open",
      ageDays: 800,
      notifications: [{ status: "pending" }]
    });
    const escalated = await seedTask({ status: "escalated", ageDays: 800 });
    const pendingNotice = await seedTask({
      status: "completed",
      ageDays: 400,
      notifications: [{ status: "enqueued" }, { status: "pending" }]
    });
    const recentNotice = await seedTask({
      status: "completed",
      ageDays: 400,
      notifications: [{ status: "enqueued", settledDaysAgo: 10 }]
    });
    const signal = (await getAdminSql()`
      INSERT INTO awcms_crm_follow_up_stop_signals
        (tenant_id, lead_id, kind, source, source_event_id, occurred_at)
      VALUES (${TENANT_A}, ${crypto.randomUUID()}, 'converted', 'lead_event',
              ${crypto.randomUUID()}, now() - interval '800 days')
      RETURNING id
    `) as { id: string }[];

    const result = await purgeCrmFollowUp(
      worker,
      TENANT_A,
      noHold,
      crmLeadRestrictionHoldPortAdapter,
      {
        correlationId: "corr-retention"
      }
    );

    expect(result).toEqual({
      purgedTasks: 2,
      purgedActions: 2,
      purgedNotifications: 3,
      held: false
    });

    for (const gone of [done, cancelled]) {
      expect(await exists("awcms_crm_follow_up_tasks", gone.taskId)).toBe(
        false
      );

      for (const id of gone.actionIds) {
        expect(await exists("awcms_crm_follow_up_task_actions", id)).toBe(
          false
        );
      }

      for (const id of gone.notificationIds) {
        expect(await exists("awcms_crm_follow_up_notifications", id)).toBe(
          false
        );
      }
    }

    for (const kept of [young, open, escalated, pendingNotice, recentNotice]) {
      expect(await exists("awcms_crm_follow_up_tasks", kept.taskId)).toBe(true);

      for (const id of kept.actionIds) {
        expect(await exists("awcms_crm_follow_up_task_actions", id)).toBe(true);
      }

      for (const id of kept.notificationIds) {
        expect(await exists("awcms_crm_follow_up_notifications", id)).toBe(
          true
        );
      }
    }

    expect(
      await exists("awcms_crm_follow_up_stop_signals", signal[0]!.id)
    ).toBe(true);

    const audit = (await getAdminSql()`
      SELECT attributes FROM awcms_audit_events
      WHERE tenant_id = ${TENANT_A} AND module_key = 'crm_follow_up'
        AND action = 'purge'
    `) as { attributes: Record<string, unknown> }[];

    expect(audit).toHaveLength(1);
    expect(audit[0]!.attributes.purgedTasks).toBe(2);
    expect(JSON.stringify(audit[0]!.attributes)).not.toContain("Call back");

    // A second pass finds nothing more.
    expect(
      await purgeCrmFollowUp(
        worker,
        TENANT_A,
        noHold,
        crmLeadRestrictionHoldPortAdapter
      )
    ).toMatchObject({
      purgedTasks: 0,
      purgedActions: 0,
      purgedNotifications: 0
    });
  });

  test("a batch bigger than the limit is worked through over passes: no closed task starves", async () => {
    const worker = await requireWorker();
    const ids: string[] = [];

    for (let i = 0; i < 5; i += 1) {
      ids.push(
        (await seedTask({ status: "completed", ageDays: 400 + i })).taskId
      );
    }

    let removed = 0;

    for (let pass = 0; pass < 5; pass += 1) {
      const result = await purgeCrmFollowUp(
        worker,
        TENANT_A,
        noHold,
        crmLeadRestrictionHoldPortAdapter,
        {
          batchLimit: 2
        }
      );

      expect(result.purgedTasks).toBeLessThanOrEqual(2);
      removed += result.purgedTasks;

      if (result.purgedTasks === 0) break;
    }

    expect(removed).toBe(5);

    for (const id of ids) {
      expect(await exists("awcms_crm_follow_up_tasks", id)).toBe(false);
    }
  });

  test("the purge is per tenant: tenant B's old closed task is untouched by tenant A's pass", async () => {
    const worker = await requireWorker();
    const b = await seedTask({
      tenantId: TENANT_B,
      status: "completed",
      ageDays: 800
    });

    await purgeCrmFollowUp(
      worker,
      TENANT_A,
      noHold,
      crmLeadRestrictionHoldPortAdapter
    );

    expect(await exists("awcms_crm_follow_up_tasks", b.taskId)).toBe(true);
  });

  test("a legal hold on ANY of the three descriptors stops the whole purge", async () => {
    const worker = await requireWorker();
    const old = await seedTask({
      status: "completed",
      ageDays: 800,
      notifications: [{ status: "enqueued" }]
    });

    expect(CRM_FOLLOW_UP_LIFECYCLE_KEYS).toHaveLength(3);

    const hold: LegalHoldGuardPort = {
      isDescriptorHeld: async (_tx, _tenant, key) =>
        key === CRM_FOLLOW_UP_NOTIFICATIONS_LIFECYCLE_KEY
    };

    expect(
      await purgeCrmFollowUp(
        worker,
        TENANT_A,
        hold,
        crmLeadRestrictionHoldPortAdapter
      )
    ).toEqual({
      purgedTasks: 0,
      purgedActions: 0,
      purgedNotifications: 0,
      held: true
    });
    expect(await exists("awcms_crm_follow_up_tasks", old.taskId)).toBe(true);
  });

  test("the window is clamped: asking for 30 days still keeps a 100-day-old closed task", async () => {
    const worker = await requireWorker();
    const young = await seedTask({ status: "completed", ageDays: 100 });

    await purgeCrmFollowUp(
      worker,
      TENANT_A,
      noHold,
      crmLeadRestrictionHoldPortAdapter,
      { retentionDays: 30 }
    );

    expect(await exists("awcms_crm_follow_up_tasks", young.taskId)).toBe(true);
  });

  test("the database floor holds without the application: the worker deletes nothing young, open, pending or with a young parent", async () => {
    await requireWorker();
    const young = await seedTask({
      status: "completed",
      ageDays: 100,
      notifications: [{ status: "enqueued", settledDaysAgo: 400 }]
    });
    const open = await seedTask({
      status: "open",
      ageDays: 800,
      notifications: [{ status: "pending" }]
    });
    const lone = await seedTask({ status: "escalated", ageDays: 800 });
    // A task old enough whose notification settled only 10 days ago: the
    // notification (not the action, which only needs an old closed parent)
    // and the task, held by its foreign key, must stay.
    const busy = await seedTask({
      status: "completed",
      ageDays: 800,
      notifications: [{ status: "enqueued", settledDaysAgo: 10 }]
    });

    const deleted = await asRole("awcms_worker", TENANT_A, async (tx) => {
      const counts: Record<string, number> = {};

      for (const [name, table, column, ids] of [
        [
          "actions",
          "awcms_crm_follow_up_task_actions",
          "task_id",
          [young.taskId, open.taskId, lone.taskId]
        ],
        [
          "notifications",
          "awcms_crm_follow_up_notifications",
          "task_id",
          [young.taskId, open.taskId, busy.taskId]
        ],
        [
          "tasks",
          "awcms_crm_follow_up_tasks",
          "id",
          [young.taskId, open.taskId, lone.taskId]
        ]
      ] as const) {
        // `(table, column)` come from this literal list, never from input.
        const rows = (await tx.unsafe(
          `DELETE FROM ${table} WHERE ${column} = ANY($1::uuid[]) RETURNING id`,
          [ids]
        )) as unknown[];

        counts[name] = rows.length;
      }

      return counts;
    });

    expect(deleted).toEqual({ actions: 0, notifications: 0, tasks: 0 });
  });

  test("the floor binds every role: the superuser cannot delete a young or open task either (trigger), and the runtime role has no DELETE", async () => {
    const young = await seedTask({
      status: "completed",
      ageDays: 100,
      notifications: [{ status: "enqueued", settledDaysAgo: 400 }]
    });
    const open = await seedTask({ status: "open", ageDays: 800 });

    for (const [table, where, id] of [
      ["awcms_crm_follow_up_tasks", "id", open.taskId],
      ["awcms_crm_follow_up_task_actions", "task_id", young.taskId],
      ["awcms_crm_follow_up_notifications", "task_id", young.taskId]
    ] as const) {
      try {
        await assertRejected(
          getAdminSql().unsafe(`DELETE FROM ${table} WHERE ${where} = $1`, [
            id
          ]),
          `owner DELETE ${table}`
        );
      } finally {
        resetDatabaseCircuitBreakerForTests();
      }
    }

    await expectPermissionDenied(
      withTenantOrThrow(
        getRuntimeSql(),
        TENANT_A,
        (tx) =>
          tx`DELETE FROM awcms_crm_follow_up_tasks WHERE id = ${young.taskId}`
      ),
      "awcms_app DELETE tasks"
    );
  });

  test("M-2: moving terminal_at back as the worker does not make a fresh task deletable", async () => {
    const worker = await requireWorker();
    const open = await seedTask({
      status: "open",
      ageDays: 0,
      notifications: [{ status: "pending" }]
    });
    const LONG_AGO = "2000-01-01T00:00:00Z";

    // The worker back-dates the stamp while the task is open, then closes it
    // and settles the notification: the triggers overwrite the stamp.
    await asRole("awcms_worker", TENANT_A, async (tx) => {
      await tx`
        UPDATE awcms_crm_follow_up_tasks
        SET terminal_at = ${LONG_AGO}, status = 'cancelled',
            cancel_reason = 'manual_cancel', closed_at = ${LONG_AGO},
            version = version + 1
        WHERE id = ${open.taskId}
      `;
      await tx`
        UPDATE awcms_crm_follow_up_notifications
        SET terminal_at = ${LONG_AGO}, status = 'cancelled',
            settle_reason = 'task_closed', settled_at = ${LONG_AGO}
        WHERE task_id = ${open.taskId}
      `;
    });

    const stamps = (await getAdminSql()`
      SELECT terminal_at FROM awcms_crm_follow_up_tasks WHERE id = ${open.taskId}
      UNION ALL
      SELECT terminal_at FROM awcms_crm_follow_up_notifications
      WHERE task_id = ${open.taskId}
    `) as { terminal_at: Date }[];

    expect(stamps).toHaveLength(2);

    for (const row of stamps) {
      expect(Date.now() - new Date(row.terminal_at).getTime()).toBeLessThan(
        60_000
      );
    }

    expect(
      await purgeCrmFollowUp(
        worker,
        TENANT_A,
        noHold,
        crmLeadRestrictionHoldPortAdapter,
        { retentionDays: 365 }
      )
    ).toMatchObject({
      purgedTasks: 0,
      purgedActions: 0,
      purgedNotifications: 0
    });
    expect(await exists("awcms_crm_follow_up_tasks", open.taskId)).toBe(true);
  });

  test("terminal_at follows the status: NULL while open or pending, stamped once on closing, kept afterwards", async () => {
    const open = await seedTask({
      status: "open",
      ageDays: 800,
      notifications: [{ status: "pending" }]
    });
    const read = async () =>
      (await getAdminSql()`
        SELECT t.terminal_at AS task_at, n.terminal_at AS notice_at
        FROM awcms_crm_follow_up_tasks t
        JOIN awcms_crm_follow_up_notifications n ON n.task_id = t.id
        WHERE t.id = ${open.taskId}
      `) as { task_at: Date | null; notice_at: Date | null }[];

    expect((await read())[0]).toEqual({ task_at: null, notice_at: null });

    await getAdminSql().begin(async (tx) => {
      await tx`SELECT set_config('app.current_tenant_id', ${TENANT_A}, true)`;
      await tx`
        UPDATE awcms_crm_follow_up_tasks
        SET status = 'completed', outcome = 'reached', closed_at = now(),
            version = version + 1
        WHERE id = ${open.taskId}
      `;
      await tx`
        UPDATE awcms_crm_follow_up_notifications
        SET status = 'enqueued', settled_at = now()
        WHERE task_id = ${open.taskId}
      `;
    });

    const closed = (await read())[0]!;

    expect(Date.now() - new Date(closed.task_at!).getTime()).toBeLessThan(
      60_000
    );
    expect(Date.now() - new Date(closed.notice_at!).getTime()).toBeLessThan(
      60_000
    );
  });

  test("T4: the action history is still UPDATE-proof for the owner after sql/466, and its trigger is pinned UPDATE-only", async () => {
    const seeded = await seedTask({ status: "open", ageDays: 0 });

    try {
      await assertRejected(
        getAdminSql()`
          UPDATE awcms_crm_follow_up_task_actions SET reason = 'overdue'
          WHERE task_id = ${seeded.taskId}
        `,
        "owner UPDATE of an action"
      );
    } finally {
      resetDatabaseCircuitBreakerForTests();
    }

    const immutable = CRM_FOLLOW_UP_RETENTION_TRIGGERS.find(
      (pin) => pin.trigger === "awcms_crm_follow_up_task_actions_immutable"
    );

    expect(immutable?.events).toBe("update");
    expect(await pinTriggerFunction(getAdminSql(), immutable!)).toBeNull();
  });

  /**
   * Runs `statements` in a transaction that is ALWAYS rolled back, then reports
   * what security:readiness' pins and probe say about the broken state.
   */
  async function findingsAfter(statements: string[]): Promise<string[]> {
    const findings: string[] = [];

    try {
      await getAdminSql().begin(async (tx) => {
        for (const statement of statements) await tx.unsafe(statement);

        for (const pin of CRM_FOLLOW_UP_RETENTION_FLOOR_POLICIES) {
          const finding = await pinPolicyExpression(
            tx as unknown as Bun.SQL,
            pin
          );

          if (finding) findings.push(finding);
        }

        for (const pin of CRM_FOLLOW_UP_RETENTION_TRIGGERS) {
          const finding = await pinTriggerFunction(
            tx as unknown as Bun.SQL,
            pin
          );

          if (finding) findings.push(finding);
        }

        throw new Error("rollback-probe");
      });
    } catch (error) {
      if ((error as Error).message !== "rollback-probe") throw error;
    }

    return findings;
  }

  test("T1: breaking a floor turns readiness red, and the restored database is green again", async () => {
    // Green first.
    expect(await findingsAfter([])).toEqual([]);

    // 1. The worker's RESTRICTIVE policy dropped.
    expect(
      await findingsAfter([
        "DROP POLICY awcms_crm_follow_up_tasks_worker_retention_floor ON awcms_crm_follow_up_tasks"
      ])
    ).toEqual([
      expect.stringContaining(
        "awcms_crm_follow_up_tasks_worker_retention_floor is missing"
      )
    ]);

    // 2. The 365 in a delete-floor body changed.
    const widened = await getAdminSql()`
      SELECT pg_get_functiondef('awcms_crm_follow_up_tasks_delete_floor'::regproc) AS def
    `;
    const definition = (widened as { def: string }[])[0]!.def.replace(
      "365 days",
      "1 day"
    );

    expect(definition).toContain("1 day");
    expect(await findingsAfter([definition])).toEqual([
      expect.stringContaining("awcms_crm_follow_up_tasks_delete_floor")
    ]);

    // 3. A stamp trigger disabled.
    expect(
      await findingsAfter([
        "ALTER TABLE awcms_crm_follow_up_notifications DISABLE TRIGGER awcms_crm_follow_up_notifications_terminal_stamp"
      ])
    ).toEqual([
      expect.stringContaining(
        "awcms_crm_follow_up_notifications_terminal_stamp"
      )
    ]);

    // Each break was rolled back: the real database is green again.
    expect(await findingsAfter([])).toEqual([]);
  });

  test("security:readiness pins the floors exactly and its behavioural probe passes", async () => {
    const admin = getAdminSql();

    for (const pin of CRM_FOLLOW_UP_RETENTION_FLOOR_POLICIES) {
      expect(await pinPolicyExpression(admin, pin)).toBeNull();
    }

    for (const pin of CRM_FOLLOW_UP_RETENTION_TRIGGERS) {
      expect(await pinTriggerFunction(admin, pin)).toBeNull();
    }

    expect(await probeCrmFollowUpRetentionFloors(admin)).toEqual({
      ran: true
    });
  });
});
