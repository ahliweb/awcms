/**
 * Issue #1991: the escalation and notice-dispatch loops read each rule revision
 * ONCE per pass, not once per task. A scripted fake `tx` counts the statements
 * that read `awcms_crm_follow_up_rule_revisions` and records every other
 * statement, so the test also proves the outcome is unchanged.
 */
import { describe, expect, test } from "bun:test";
import {
  dispatchDueNotices,
  escalateDueTasks,
  type DispatchPass
} from "../src/modules/crm-follow-up/application/follow-up-dispatch";
import type { WorkflowNotificationPort } from "../src/modules/_shared/ports/workflow-notification-port";

const TENANT = "00000000-0000-4000-8000-000000000001";
const OTHER_TENANT = "00000000-0000-4000-8000-000000000002";
const NOW = new Date("2026-12-14T10:00:00.000Z");
const ESCALATION_RECIPIENT = "00000000-0000-4000-8000-0000000000aa";

// 5 tasks sharing 2 unique revisions.
const TASKS = [
  { id: "t1", lead: "l1", revision: "rev-a" },
  { id: "t2", lead: "l2", revision: "rev-a" },
  { id: "t3", lead: "l3", revision: "rev-b" },
  { id: "t4", lead: "l4", revision: "rev-a" },
  { id: "t5", lead: "l5", revision: "rev-b" }
];

const REVISION_ROW = {
  trigger_kind: "stage_entered",
  pipeline_id: null,
  stage_category: null,
  stage_key: null,
  task_title: "Call the lead",
  due_after_minutes: 60,
  escalate_after_minutes: 120,
  escalation_tenant_user_id: ESCALATION_RECIPIENT,
  assignee_mode: "fixed",
  fixed_assignee_tenant_user_id: ESCALATION_RECIPIENT,
  notify_on_assign: true,
  notify_on_due: true,
  max_open_per_lead: 1,
  time_zone: "UTC",
  working_days: 127,
  work_start_minute: 0,
  work_end_minute: 1440,
  holidays: []
};

type Harness = {
  tx: Bun.TransactionSQL;
  revisionReads: { tenantId: string; revisionId: string }[];
  /** Every statement except the rule-revision reads, in order. */
  trace: string[];
  notificationInserts: unknown[][];
};

function makeHarness(): Harness {
  const revisionReads: Harness["revisionReads"] = [];
  const trace: string[] = [];
  const notificationInserts: unknown[][] = [];

  const run = (strings: TemplateStringsArray, values: unknown[]): unknown[] => {
    const text = strings.join("?").replace(/\s+/g, " ").trim();
    const taskById = (id: unknown) => TASKS.find((t) => t.id === id)!;

    if (text.includes("FROM awcms_crm_follow_up_rule_revisions")) {
      revisionReads.push({
        tenantId: String(values[0]),
        revisionId: String(values[1])
      });

      return [REVISION_ROW];
    }

    trace.push(text.slice(0, 60) + " " + JSON.stringify(values));

    if (text.includes("pg_advisory_xact_lock")) return [];
    if (text.includes("ORDER BY escalate_at")) {
      return TASKS.map((t) => ({ id: t.id, lead_id: t.lead }));
    }
    if (text.includes("FOR UPDATE SKIP LOCKED")) {
      if (text.includes("awcms_crm_follow_up_tasks")) {
        const task = taskById(values[1]);

        return [
          { id: task.id, status: "open", rule_revision_id: task.revision }
        ];
      }

      return [
        {
          id: `n-${values[1]}`,
          task_id: String(values[1]).replace("n-", ""),
          kind: "escalated",
          recipient_tenant_user_id: ESCALATION_RECIPIENT,
          deferrals: 0
        }
      ];
    }
    if (text.startsWith("INSERT INTO awcms_crm_follow_up_notifications")) {
      notificationInserts.push(values);

      return [];
    }
    if (text.includes("FROM awcms_crm_follow_up_settings")) return [];
    if (text.includes("ORDER BY n.scheduled_at")) {
      return TASKS.map((t) => ({ id: `n-${t.id}`, lead_id: t.lead }));
    }
    if (
      text.startsWith("SELECT id, lead_id, status, title") &&
      text.includes("FROM awcms_crm_follow_up_tasks")
    ) {
      const task = taskById(values[1]);

      return [
        {
          id: task.id,
          lead_id: task.lead,
          status: "escalated",
          title: "Call the lead",
          due_at: NOW,
          assignee_tenant_user_id: ESCALATION_RECIPIENT,
          rule_revision_id: task.revision,
          pipeline_id: null
        }
      ];
    }
    if (text.includes("awcms_crm_follow_up_stop_applies")) {
      return [{ applies: false }];
    }
    if (text.includes("awcms_crm_follow_up_contact_opted_out")) {
      return [{ held: false }];
    }
    if (text.includes("FROM awcms_tenant_users")) return [{ id: "u" }];
    if (text.includes("awcms_crm_follow_up_recipient_coverage")) {
      return [{ coverage: "covered" }];
    }
    if (text.includes("SELECT count(*)::int AS n")) return [{ n: 0 }];

    // UPDATE ... / INSERT INTO actions: no rows.
    return [];
  };

  const tx = ((strings: TemplateStringsArray, ...values: unknown[]) =>
    Promise.resolve(run(strings, values))) as unknown as Bun.TransactionSQL;

  (tx as unknown as { savepoint: unknown }).savepoint = async (
    fn: (sp: unknown) => Promise<void>
  ) => fn(tx);

  return { tx, revisionReads, trace, notificationInserts };
}

const port: WorkflowNotificationPort = {
  enqueueNotification: async () => ({ queued: 1 })
};

function emptyPass(): DispatchPass {
  return {
    count: 0,
    stopped: 0,
    stopFailed: 0,
    escalated: 0,
    enqueued: 0,
    cancelled: 0,
    suppressed: 0,
    deferred: 0,
    failed: 0
  };
}

describe("crm-follow-up escalation rule-definition cache (#1991)", () => {
  test("escalation reads each revision once, not once per task", async () => {
    const h = makeHarness();
    const escalated = await escalateDueTasks(h.tx, TENANT, NOW, new Map());

    expect(escalated).toBe(5);
    expect(h.notificationInserts).toHaveLength(5);
    expect(h.revisionReads).toHaveLength(2);
    expect(new Set(h.revisionReads.map((r) => r.revisionId))).toEqual(
      new Set(["rev-a", "rev-b"])
    );
  });

  test("escalation plus dispatch of one pass share one read per revision", async () => {
    const h = makeHarness();
    const cache = new Map();
    const pass = emptyPass();

    await escalateDueTasks(h.tx, TENANT, NOW, cache);
    await dispatchDueNotices(h.tx, TENANT, port, NOW, pass, cache);

    expect(pass.enqueued).toBe(5);
    expect(pass.deferred + pass.failed + pass.cancelled + pass.suppressed).toBe(
      0
    );
    expect(h.revisionReads).toHaveLength(2);
  });

  test("a new pass re-reads: the cache never outlives its pass or crosses tenants", async () => {
    const h = makeHarness();

    await escalateDueTasks(h.tx, TENANT, NOW, new Map());
    await escalateDueTasks(h.tx, OTHER_TENANT, NOW, new Map());

    expect(h.revisionReads).toHaveLength(4);
    expect(h.revisionReads.map((r) => r.tenantId)).toEqual([
      TENANT,
      TENANT,
      OTHER_TENANT,
      OTHER_TENANT
    ]);
  });

  test("every statement other than the revision reads is unchanged", async () => {
    const h = makeHarness();

    await escalateDueTasks(h.tx, TENANT, NOW, new Map());

    // Per task: lock, select-for-update, UPDATE, INSERT action, INSERT notice.
    expect(h.trace).toHaveLength(1 + 5 * 5);
    expect(h.notificationInserts.map((v) => [v[1], v[3], v[4]])).toEqual(
      TASKS.map((t) => [t.id, ESCALATION_RECIPIENT, NOW])
    );
  });
});
