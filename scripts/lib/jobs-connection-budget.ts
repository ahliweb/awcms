/**
 * Connection budget of the scheduled jobs (Issue #1733).
 *
 * Production saw ~350 `too many clients` (max_connections = 100) at minutes
 * :00, :10 and :30. Every line of `ops/awcms-jobs.crontab` starts its own
 * process through `run-job.sh`, each process owns its own pool, and a pool's
 * ceiling is `DATABASE_POOL_MAX` (default 20) copied from the app container.
 * So the ceiling of a minute is `jobs that start in it x pool max`, and it was
 * never computed anywhere.
 *
 * This module is pure: it expands the cron expressions of the ACTIVE jobs
 * (the ones the generated crontab really installs), counts how many start in
 * each minute of the day, and holds the worst minute against a budget.
 */

import {
  DEFAULT_JOB_POOL_MAX,
  MIN_JOB_POOL_MAX
} from "../../src/lib/database/client";

export { DEFAULT_JOB_POOL_MAX, MIN_JOB_POOL_MAX };

/**
 * Connections the whole job fleet may hold at its worst minute. The rest of
 * `max_connections = 100` stays for the web app pool (default 20), admins and
 * PostgreSQL's own reserved slots.
 */
export const JOB_CONNECTION_BUDGET = 60;

type Bounds = readonly [min: number, max: number];

const MINUTE: Bounds = [0, 59];
const HOUR: Bounds = [0, 23];

/** The set of values one cron field matches. Strict on purpose: unknown shapes throw. */
export function expandCronField(field: string, [min, max]: Bounds): number[] {
  const values = new Set<number>();

  for (const atom of field.split(",")) {
    const [range = "", stepText] = atom.split("/");
    const step = stepText === undefined ? 1 : Number(stepText);

    if (!Number.isInteger(step) || step < 1) {
      throw new Error(`Invalid cron step in "${field}".`);
    }

    let lo = min;
    let hi = max;

    if (range !== "*") {
      const [a, b] = range.split("-");
      lo = Number(a);
      hi = b === undefined ? (stepText === undefined ? lo : max) : Number(b);
    }

    if (
      !Number.isInteger(lo) ||
      !Number.isInteger(hi) ||
      lo < min ||
      hi > max
    ) {
      throw new Error(`Cron field "${field}" is outside ${min}-${max}.`);
    }

    for (let value = lo; value <= hi; value += step) values.add(value);
  }

  return [...values].sort((a, b) => a - b);
}

/** `HH:MM` slots in which a five-field expression starts (day-of-month, month and weekday must be `*`). */
export function expressionSlots(expression: string): string[] {
  const [minute, hour, dom, month, dow] = expression.trim().split(/\s+/);

  if (
    minute === undefined ||
    hour === undefined ||
    dom === undefined ||
    month === undefined ||
    dow === undefined
  ) {
    throw new Error(`"${expression}" is not a five-field cron expression.`);
  }

  if (dom !== "*" || month !== "*" || dow !== "*") {
    throw new Error(
      `"${expression}": day/month/weekday restrictions are not modelled; the budget would be wrong.`
    );
  }

  const slots: string[] = [];

  for (const h of expandCronField(hour, HOUR)) {
    for (const m of expandCronField(minute, MINUTE)) {
      slots.push(`${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`);
    }
  }

  return slots;
}

export type SlotLoad = { slot: string; jobs: string[] };

/** For every minute of the day that starts at least one job, the jobs that start in it. */
export function slotLoads(
  jobs: readonly { target: string; expression: string }[]
): SlotLoad[] {
  const bySlot = new Map<string, string[]>();

  for (const job of jobs) {
    for (const slot of expressionSlots(job.expression)) {
      const list = bySlot.get(slot) ?? [];
      list.push(job.target);
      bySlot.set(slot, list);
    }
  }

  return [...bySlot.entries()]
    .map(([slot, targets]) => ({ slot, jobs: targets.sort() }))
    .sort(
      (a, b) => b.jobs.length - a.jobs.length || a.slot.localeCompare(b.slot)
    );
}

/** Highest number of jobs that start in one minute, and the minute it happens. */
export function worstSlot(
  jobs: readonly { target: string; expression: string }[]
): SlotLoad {
  return slotLoads(jobs)[0] ?? { slot: "-", jobs: [] };
}

/** Worst-case connections of that minute: every starting job at its pool ceiling. */
export function worstCaseConnections(
  jobsInSlot: number,
  poolMax: number = DEFAULT_JOB_POOL_MAX
): number {
  return jobsInSlot * poolMax;
}

/** Problems that make the crontab exceed the budget. Empty means within budget. */
export function budgetProblems(
  jobs: readonly { target: string; expression: string }[],
  poolMax: number = DEFAULT_JOB_POOL_MAX,
  budget: number = JOB_CONNECTION_BUDGET
): string[] {
  const problems: string[] = [];

  if (poolMax < MIN_JOB_POOL_MAX) {
    problems.push(
      `job pool max ${poolMax} is below ${MIN_JOB_POOL_MAX}: the advisory-lock connection would starve the handler.`
    );
  }

  const worst = worstSlot(jobs);
  const connections = worstCaseConnections(worst.jobs.length, poolMax);

  if (connections > budget) {
    problems.push(
      `${worst.slot} UTC starts ${worst.jobs.length} jobs x pool ${poolMax} = ${connections} connections, over the budget of ${budget}.`
    );
  }

  return problems;
}
