/**
 * The in-image process supervisor (Issue #1502, ADR-0172 Decision 1, Option A).
 *
 * LOADED ONLY when `APP_PROCESS_COUNT` is above 1 (`standalone-entry.ts`
 * imports it dynamically). At the default count of 1 this module is never
 * evaluated, so the one-process boot keeps today's module graph.
 *
 * ## What the primary is
 *
 * It forks N workers that each run the entry file's normal serving path on the
 * shared port (`node:cluster`, part of the Bun runtime; no dependency). The
 * primary itself serves nothing, opens no database pool and starts no job
 * (ADR-0172 Decision 5): it forks, restarts, and forwards signals. It does NOT
 * import the Astro server entry.
 *
 * ## Fail-closed choices ADR-0172 does not spell out (recorded in the module README / PR)
 *
 * - A worker that dies is restarted, but under a BUDGET: more than
 *   `RESTART_BUDGET` deaths inside `RESTART_WINDOW_MS` and the primary stops
 *   forking, terminates the remaining workers and exits non-zero, so the
 *   container healthcheck and the orchestrator notice. A crash loop is never
 *   absorbed silently.
 * - Restarts are DELAYED with exponential back-off (Issue #1505): the n-th
 *   death inside the window waits `min(max, base * 2^(n-1))` before the fork,
 *   so a crash loop neither spins a CPU nor hammers the database with
 *   reconnects while the budget is being spent. A shutdown signal cancels
 *   every pending restart.
 * - `SIGTERM`/`SIGINT` on the primary stops restarts and forwards `SIGTERM` to
 *   every worker, whose own handler drains (`graceful-shutdown.ts`). The
 *   primary exits 0 only when EVERY worker left cleanly (exit code 0); a
 *   worker that was forced (hard timeout) or killed makes the primary exit 1.
 *   If the workers outlast the hard timeout plus a grace, the primary
 *   `SIGKILL`s the stragglers and exits 1.
 */
import cluster from "node:cluster";

import {
  APP_WORKER_ID_ENV,
  SUPERVISOR_MESSAGE_TYPE,
  type SupervisorSnapshot,
  type WorkerSlotState
} from "./supervisor-status";

export const RESTART_BUDGET = 5;
export const RESTART_WINDOW_MS = 60_000;
export const RESTART_BACKOFF_BASE_MS = 500;
export const RESTART_BACKOFF_MAX_MS = 10_000;
/** Extra time the primary grants beyond a worker's own hard timeout before SIGKILL. */
export const SHUTDOWN_GRACE_MS = 5_000;
/** Kept for the primary's own ceiling when no worker timeout is passed. */
export const SHUTDOWN_TIMEOUT_MS = 30_000;

export type SupervisorOptions = {
  count: number;
  /** Deaths tolerated inside `restartWindowMs` before the primary gives up. */
  restartBudget?: number;
  restartWindowMs?: number;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  /** The workers' own drain timeout; the primary waits this plus the grace. */
  shutdownTimeoutMs?: number;
  /** Worker entry. Default: the process's own entry file (`process.argv[1]`). */
  exec?: string;
  log?: (
    level: "info" | "warning" | "error",
    event: string,
    fields: Record<string, unknown>
  ) => void;
  now?: () => number;
  exit?: (code: number) => void;
};

export function isPrimaryProcess(): boolean {
  return cluster.isPrimary;
}

/**
 * Pure bookkeeping so the budget is testable without forking: true when this
 * death exhausts the budget. Mutates `deaths` (timestamps, ms).
 */
export function recordWorkerDeath(
  deaths: number[],
  at: number,
  budget: number = RESTART_BUDGET,
  windowMs: number = RESTART_WINDOW_MS
): boolean {
  deaths.push(at);

  while (deaths.length > 0 && deaths[0]! <= at - windowMs) {
    deaths.shift();
  }

  return deaths.length > budget;
}

/**
 * Delay before the restart that follows the `deathsInWindow`-th death
 * (1-based): `base * 2^(n-1)`, capped. Pure, so the schedule is testable.
 */
export function restartDelayMs(
  deathsInWindow: number,
  baseMs: number = RESTART_BACKOFF_BASE_MS,
  maxMs: number = RESTART_BACKOFF_MAX_MS
): number {
  const exponent = Math.max(0, deathsInWindow - 1);

  return Math.min(maxMs, baseMs * 2 ** Math.min(exponent, 30));
}

export function runSupervisor(options: SupervisorOptions): void {
  const {
    count,
    exec,
    restartBudget = RESTART_BUDGET,
    restartWindowMs = RESTART_WINDOW_MS,
    backoffBaseMs = RESTART_BACKOFF_BASE_MS,
    backoffMaxMs = RESTART_BACKOFF_MAX_MS,
    shutdownTimeoutMs = SHUTDOWN_TIMEOUT_MS,
    log: rawLog = () => {},
    now = Date.now,
    exit = (code: number) => process.exit(code)
  } = options;

  if (!cluster.isPrimary) {
    throw new Error("runSupervisor must be called from the primary process");
  }

  if (!Number.isInteger(count) || count < 2) {
    throw new Error(
      `runSupervisor needs a count of at least 2, got ${String(count)}`
    );
  }

  if (exec) {
    cluster.setupPrimary({ exec });
  }

  // Issue #1506: every primary line says it is the primary, so a log reader can
  // tell it from a worker's (whose lines carry `processRole: "worker"` and `workerId`).
  const log: typeof rawLog = (level, event, fields) =>
    rawLog(level, event, { processRole: "primary", ...fields });

  const deaths: number[] = [];
  const pendingRestarts = new Set<ReturnType<typeof setTimeout>>();
  let stopping = false;
  let dirtyExit = false;

  // Issue #1506: a stable slot number (1..count) per worker, reused by the
  // replacement after a restart. It is the worker's label in logs and metric
  // series (`APP_WORKER_ID`) and the key of the status the primary broadcasts.
  const slotOfWorker = new Map<number, number>();
  const slotState = new Map<number, WorkerSlotState>();

  const snapshot = (): SupervisorSnapshot => ({
    count,
    workers: [...slotState].map(([workerId, state]) => ({ workerId, state }))
  });

  /** Tell every connected worker what the primary sees. A closed channel is not an error here. */
  const broadcast = () => {
    const message = { type: SUPERVISOR_MESSAGE_TYPE, snapshot: snapshot() };

    for (const live of Object.values(cluster.workers ?? {})) {
      try {
        if (live?.isConnected()) live.send(message);
      } catch {
        // the worker is on its way out; the next exit event re-broadcasts
      }
    }
  };

  const liveWorkers = () =>
    Object.values(cluster.workers ?? {}).filter((w) => w !== undefined);

  const nothingLeft = () =>
    liveWorkers().length === 0 && pendingRestarts.size === 0;

  const forwardTerm = () => {
    for (const live of liveWorkers()) {
      // The process, not `Worker#kill`: kill() disconnects the IPC channel
      // first and a worker would then see a disconnect before its signal.
      live.process.kill("SIGTERM");
    }
  };

  let hardTimer: ReturnType<typeof setTimeout> | undefined;

  const armHardTimeout = () => {
    hardTimer = setTimeout(() => {
      log("error", "server.supervisor_shutdown_timeout", {
        timeoutMs: shutdownTimeoutMs + SHUTDOWN_GRACE_MS
      });

      for (const live of liveWorkers()) {
        live.process.kill("SIGKILL");
      }

      exit(1);
    }, shutdownTimeoutMs + SHUTDOWN_GRACE_MS);

    hardTimer.unref?.();
  };

  const beginStop = () => {
    stopping = true;

    for (const timer of pendingRestarts) clearTimeout(timer);

    pendingRestarts.clear();
  };

  const setState = (slot: number, state: WorkerSlotState) => {
    slotState.set(slot, state);
    broadcast();
  };

  const firstFreeSlot = (): number => {
    const taken = new Set(slotOfWorker.values());

    for (let i = 1; ; i += 1) {
      if (!taken.has(i)) return i;
    }
  };

  const forkOne = (slot: number) => {
    const worker = cluster.fork({ [APP_WORKER_ID_ENV]: String(slot) });

    slotOfWorker.set(worker.id, slot);
    slotState.set(slot, "starting");
    log("info", "server.worker_started", { workerId: slot });
  };

  cluster.on("listening", (worker) => {
    const slot = slotOfWorker.get(worker.id);

    if (slot !== undefined) setState(slot, "up");
  });

  cluster.on("exit", (worker, code, signal) => {
    const slot = slotOfWorker.get(worker.id);

    slotOfWorker.delete(worker.id);
    log(stopping ? "info" : "warning", "server.worker_exited", {
      workerId: slot ?? worker.id,
      code,
      signal
    });

    if (slot !== undefined) setState(slot, "restarting");

    if (stopping) {
      if (code !== 0) dirtyExit = true;

      if (nothingLeft()) {
        if (hardTimer) clearTimeout(hardTimer);

        exit(dirtyExit ? 1 : 0);
      }

      return;
    }

    if (recordWorkerDeath(deaths, now(), restartBudget, restartWindowMs)) {
      log("error", "server.worker_restart_budget_spent", {
        budget: restartBudget,
        windowMs: restartWindowMs
      });
      beginStop();
      dirtyExit = true;
      forwardTerm();
      armHardTimeout();

      if (nothingLeft()) {
        if (hardTimer) clearTimeout(hardTimer);

        // Non-zero on purpose: a spent budget is a failure the orchestrator must see.
        exit(1);
      }

      return;
    }

    const delayMs = restartDelayMs(deaths.length, backoffBaseMs, backoffMaxMs);

    log("info", "server.worker_restart_scheduled", {
      delayMs,
      deathsInWindow: deaths.length
    });

    const restartSlot = slot ?? firstFreeSlot();

    const timer = setTimeout(() => {
      pendingRestarts.delete(timer);

      if (stopping) return;

      forkOne(restartSlot);
      broadcast();
    }, delayMs);

    pendingRestarts.add(timer);
  });

  const stop = (signal: NodeJS.Signals) => {
    if (stopping) return;

    beginStop();
    log("info", "server.supervisor_stopping", { signal });

    if (nothingLeft()) {
      exit(0);

      return;
    }

    forwardTerm();
    armHardTimeout();
  };

  process.on("SIGTERM", () => stop("SIGTERM"));
  process.on("SIGINT", () => stop("SIGINT"));

  for (let i = 1; i <= count; i += 1) {
    forkOne(i);
  }

  log("info", "server.supervisor_started", { count });
}
