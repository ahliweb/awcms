/**
 * Issue #1972 — a due task whose node has no `escalation` config must not stay
 * at the head of the escalation batch. Drives `escalateDueTasksForTenant`
 * against a fake `Bun.SQL` that honours the statements the function issues
 * (due-set SELECT with ORDER BY/LIMIT, the two UPDATEs), so the starvation and
 * its cure are observable without a database.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { resetDatabaseCircuitBreakerForTests } from "../src/lib/database/circuit-breaker";
import { resetWorkClassGatesForTests } from "../src/lib/database/work-class";
import { escalateDueTasksForTenant } from "../src/modules/workflow-approval/application/workflow-escalation";

const TENANT_ID = "11111111-1111-1111-1111-111111111111";
const ESCALATE_TO = "99999999-9999-9999-9999-999999999999";
const NOW = new Date("2026-12-11T10:00:00.000Z");

const GRAPH = {
  nodes: [
    { id: "plain", type: "approval" },
    {
      id: "escalating",
      type: "approval",
      escalation: {
        timeoutMinutes: 30,
        escalateToTenantUserId: ESCALATE_TO,
        maxEscalations: 2
      }
    }
  ]
};

type Task = {
  id: string;
  node_id: string;
  escalation_step: number;
  due_at: Date | null;
};

function fakeSql(tasks: Task[]) {
  const escalated: string[] = [];
  const run = (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join(" ? ").replace(/\s+/g, " ").trim();

    if (text.includes("FROM awcms_workflow_tasks t JOIN")) {
      const limit = values[values.length - 1] as number;
      const due = tasks
        .filter((task) => task.due_at !== null && task.due_at <= NOW)
        .sort((a, b) => a.due_at!.getTime() - b.due_at!.getTime())
        .slice(0, limit)
        .map((task) => ({
          id: task.id,
          escalation_step: task.escalation_step,
          node_id: task.node_id,
          graph: GRAPH,
          workflow_key: "wf"
        }));

      return Promise.resolve(due);
    }

    if (text.includes("SET due_at = NULL")) {
      const id = values.find(
        (value) =>
          typeof value === "string" && tasks.some((t) => t.id === value)
      );
      const task = tasks.find((candidate) => candidate.id === id);

      if (task) task.due_at = null;

      return Promise.resolve([]);
    }

    if (text.includes("SET escalation_step =")) {
      const id = values.find(
        (value) =>
          typeof value === "string" && tasks.some((t) => t.id === value)
      ) as string;
      const task = tasks.find((candidate) => candidate.id === id)!;

      task.escalation_step += 1;
      task.due_at = null;
      escalated.push(id);

      return Promise.resolve([{ id }]);
    }

    if (text.includes("INSERT INTO awcms_domain_events")) {
      return Promise.resolve([{ id: "event-1", event_sequence: 1 }]);
    }

    return Promise.resolve([]);
  };

  run.unsafe = () => Promise.resolve([]);
  run.begin = (callback: (tx: Bun.TransactionSQL) => Promise<unknown>) =>
    callback(run as unknown as Bun.TransactionSQL);

  return { sql: run as unknown as Bun.SQL, escalated };
}

describe("escalation skips and releases a task whose node has no escalation (Issue #1972)", () => {
  beforeEach(() => {
    resetDatabaseCircuitBreakerForTests();
    resetWorkClassGatesForTests();
  });

  afterEach(() => {
    resetDatabaseCircuitBreakerForTests();
    resetWorkClassGatesForTests();
  });

  function seed(): Task[] {
    const tasks: Task[] = [];

    for (let i = 0; i < 26; i += 1) {
      tasks.push({
        id: `plain-${i}`,
        node_id: "plain",
        escalation_step: 0,
        due_at: new Date(NOW.getTime() - (10_000 - i) * 60_000)
      });
    }

    tasks.push({
      id: "real",
      node_id: "escalating",
      escalation_step: 0,
      due_at: new Date(NOW.getTime() - 60_000)
    });

    return tasks;
  }

  test("26 older tasks without escalation plus one real task: the real one is escalated within two passes", async () => {
    const tasks = seed();
    const { sql, escalated } = fakeSql(tasks);

    // Pass 1 sees only the 25 oldest, all without escalation.
    const first = await escalateDueTasksForTenant(sql, TENANT_ID, NOW, 25);

    expect(first.count).toBe(0);
    expect(escalated).toEqual([]);

    const second = await escalateDueTasksForTenant(sql, TENANT_ID, NOW, 25);

    expect(second.count).toBe(1);
    expect(escalated).toEqual(["real"]);
  });

  test("a task without escalation is not selected again once it has been released", async () => {
    const tasks = seed();
    const { sql } = fakeSql(tasks);

    await escalateDueTasksForTenant(sql, TENANT_ID, NOW, 25);

    const released = tasks.filter((task) => task.node_id === "plain");

    expect(released.filter((task) => task.due_at === null)).toHaveLength(25);

    await escalateDueTasksForTenant(sql, TENANT_ID, NOW, 25);
    await escalateDueTasksForTenant(sql, TENANT_ID, NOW, 25);

    // Every plain task ends released; none is escalated or left in the due set.
    expect(released.every((task) => task.due_at === null)).toBe(true);
    expect(released.every((task) => task.escalation_step === 0)).toBe(true);
  });
});
