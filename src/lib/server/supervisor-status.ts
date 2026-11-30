/**
 * What a worker knows about its siblings (Issue #1506, ADR-0172 Decision 3.5).
 *
 * ## Why this exists
 *
 * Behind one shared listener a request lands on an arbitrary worker, so
 * `GET /api/v1/health` answered by worker 1 says nothing about worker 2 unless
 * somebody tells it. The primary is the only process that sees every worker
 * start and die, so it BROADCASTS a snapshot over the cluster IPC channel on
 * every state change, and each worker keeps the latest one here. The health
 * handler reads it; a dead sibling therefore makes every answer say
 * `degraded` until the primary restarts it.
 *
 * Pure and dependency-free (no `node:cluster`): the worker side imports it
 * from the request path.
 *
 * ## Fail closed
 *
 * In a supervised process (`APP_WORKER_ID` set) a worker that has NOT yet
 * received a snapshot reports `degraded` with an `unknown` state rather than
 * `ok`: "I do not know about my siblings" is not green. A process that is not
 * supervised (`APP_WORKER_ID` unset: the default count of 1) is unaffected and
 * the health body keeps today's shape.
 *
 * ## Privacy
 *
 * A snapshot carries slot numbers and the words `starting`/`up`/`restarting`.
 * No pid, host, tenant or request data.
 */

/** Env var the primary sets on each worker: the stable slot number (1..N) of that worker. Reused by the replacement after a restart. */
export const APP_WORKER_ID_ENV = "APP_WORKER_ID";

export const SUPERVISOR_MESSAGE_TYPE = "awcms.supervisor.status";

export type WorkerSlotState = "starting" | "up" | "restarting";

export type SupervisorSnapshot = {
  /** Configured number of processes (`APP_PROCESS_COUNT`). */
  count: number;
  workers: Array<{ workerId: number; state: WorkerSlotState }>;
};

export type SupervisorMessage = {
  type: typeof SUPERVISOR_MESSAGE_TYPE;
  snapshot: SupervisorSnapshot;
};

/** The label this process carries, or `undefined` when it is not a supervised worker. Only a plain small decimal is accepted, so the value can never carry anything but a slot number into logs or metric labels. */
export function currentWorkerId(
  env: NodeJS.ProcessEnv = process.env
): string | undefined {
  const raw = env[APP_WORKER_ID_ENV];

  return raw !== undefined && /^[1-9][0-9]{0,3}$/.test(raw) ? raw : undefined;
}

let latest: SupervisorSnapshot | undefined;

export function isSupervisorMessage(
  value: unknown
): value is SupervisorMessage {
  if (typeof value !== "object" || value === null) return false;

  const message = value as Partial<SupervisorMessage>;
  const snapshot = message.snapshot;

  return (
    message.type === SUPERVISOR_MESSAGE_TYPE &&
    typeof snapshot === "object" &&
    snapshot !== null &&
    Number.isInteger(snapshot.count) &&
    Array.isArray(snapshot.workers) &&
    snapshot.workers.every(
      (w) =>
        Number.isInteger(w.workerId) &&
        (w.state === "starting" || w.state === "up" || w.state === "restarting")
    )
  );
}

/** Worker side: accept a snapshot from the primary. Anything that is not a well-formed supervisor message is ignored. */
export function acceptSupervisorMessage(value: unknown): boolean {
  if (!isSupervisorMessage(value)) return false;

  latest = value.snapshot;

  return true;
}

/** Worker side: subscribe once to the primary's broadcasts. */
export function installSupervisorStatusListener(
  source: Pick<NodeJS.Process, "on"> = process
): void {
  source.on("message", (value: unknown) => {
    acceptSupervisorMessage(value);
  });
}

export function getSupervisorSnapshot(): SupervisorSnapshot | undefined {
  return latest;
}

export function resetSupervisorSnapshotForTests(): void {
  latest = undefined;
}

export type ProcessHealth = {
  status: "ok" | "degraded";
  /** Present only when this process is a supervised worker. */
  processes?: {
    reportedBy: number;
    configured: number;
    up: number;
    workers: Array<{
      workerId: number;
      state: WorkerSlotState | "unknown";
    }>;
  };
};

/**
 * The health view of THIS process. `ok` unless it is a supervised worker and
 * any slot is not `up` (or it has not been told yet).
 */
export function describeProcessHealth(
  env: NodeJS.ProcessEnv = process.env,
  snapshot: SupervisorSnapshot | undefined = latest
): ProcessHealth {
  const id = currentWorkerId(env);

  if (id === undefined) {
    return { status: "ok" };
  }

  const reportedBy = Number(id);

  if (snapshot === undefined) {
    return {
      status: "degraded",
      processes: {
        reportedBy,
        configured: 0,
        up: 0,
        workers: [{ workerId: reportedBy, state: "unknown" }]
      }
    };
  }

  const workers = [...snapshot.workers].sort((a, b) => a.workerId - b.workerId);
  const up = workers.filter((w) => w.state === "up").length;

  return {
    // A slot missing from the snapshot is as bad as a dead one.
    status:
      up === snapshot.count && workers.length === snapshot.count
        ? "ok"
        : "degraded",
    processes: { reportedBy, configured: snapshot.count, up, workers }
  };
}
