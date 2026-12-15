/**
 * The `auth_hash` gate: one process-wide semaphore in front of every argon2id
 * hash and verify (Issue #1962, finding A-PERF-01; the concurrency half of
 * #2004, F-PERF-03).
 *
 * ## Why a gate of its own
 *
 * One argon2id operation holds 64 MiB and a CPU core for tens to hundreds of
 * milliseconds (`PASSWORD_HASH_OPTIONS` in `password.ts`). Before this gate
 * nothing bounded how many ran at once, so a login burst grew memory by
 * 64 MiB per concurrent attempt, and because the verify ran inside the login
 * transaction it also held a pool connection and one of the eight
 * `interactive` work-class slots (`src/lib/database/work-class.ts`) for its
 * whole duration. The login, the password reset and the dummy verify of an
 * unknown identifier now hash OUTSIDE any transaction, and this gate is what
 * bounds them instead: hashing is limited by CPU, so it is gated by CPU, not
 * by the database pool.
 *
 * ## Shape (mirrors the work-class gate on purpose)
 *
 * - **Concurrency**: the node's vCPU count divided by `APP_PROCESS_COUNT`
 *   (floor, at least 1), so N processes on one node together run at most one
 *   hash per vCPU. Not env-tunable, for the same reason the work-class sizes
 *   are not (ADR-0172 Decision 6): it is derived from the machine.
 * - **Bounded FIFO queue**: `QUEUE_DEPTH_MULTIPLIER` times the concurrency.
 *   A caller that finds the queue full is refused IMMEDIATELY (it never
 *   waits), and a queued caller gives up after `QUEUE_TIMEOUT_MS`. Memory is
 *   bounded by construction: at most `max` hashes and `maxQueueDepth` small
 *   waiter records exist at any time.
 * - **Cancellation**: a caller may pass an `AbortSignal` (the request's own,
 *   which aborts when the client disconnects). A waiter whose signal aborts
 *   leaves the queue at once. A hash that has STARTED is never cancelled:
 *   `Bun.password` cannot be interrupted, and the login path must still record
 *   the outcome of a verify that ran.
 * - **Overload answer**: `PasswordHashBusyError`, which carries the `503` +
 *   `Retry-After` response (`AUTH_BUSY`) a request-path caller returns. It is
 *   decided BEFORE any password is checked and without regard to which account
 *   was named, so it is the same answer for a known and an unknown identifier.
 *
 * Process-wide singleton, registered in
 * `src/lib/server/process-singleton-registry.ts`.
 */
import { fail } from "../../modules/_shared/api-response";
import { recordCounter, recordGauge } from "../observability/metrics-port";
import {
  APP_PROCESS_COUNT_ENV,
  currentVcpuCount,
  parseAppProcessCount
} from "../server/app-process-count";

/** Queue depth per unit of concurrency; the work-class gate's default (Issue #743). */
export const PASSWORD_HASH_QUEUE_DEPTH_MULTIPLIER = 4;

/** How long a queued caller waits for a slot; the work-class gate's default. */
export const PASSWORD_HASH_QUEUE_TIMEOUT_MS = 2000;

/** `Retry-After` (seconds) on the `503 AUTH_BUSY` answer. */
export const PASSWORD_HASH_BUSY_RETRY_AFTER_SECONDS = 2;

export type PasswordHashBusyReason = "queue_full" | "timeout" | "aborted";

export type PasswordHashGateLimits = {
  maxConcurrency: number;
  maxQueueDepth: number;
  queueTimeoutMs: number;
};

/**
 * Thrown when the gate refused to start a hash. Nothing was hashed or
 * verified, so a caller has nothing to record about the password: it answers
 * with `response` and stops.
 */
export class PasswordHashBusyError extends Error {
  readonly code = "AUTH_BUSY";
  readonly reason: PasswordHashBusyReason;
  readonly retryAfterSeconds = PASSWORD_HASH_BUSY_RETRY_AFTER_SECONDS;

  constructor(reason: PasswordHashBusyReason) {
    super(`Password hashing is saturated (${reason}).`);
    this.name = "PasswordHashBusyError";
    this.reason = reason;
  }

  /** A fresh `503` each time: a `Response` body can be read only once. */
  get response(): Response {
    return passwordHashBusyResponse();
  }
}

/** The `503 AUTH_BUSY` + `Retry-After` + `no-store` answer, identical for every caller. */
export function passwordHashBusyResponse(): Response {
  return fail(
    503,
    "AUTH_BUSY",
    "The service is busy. Try again shortly.",
    {},
    undefined,
    {
      "Retry-After": String(PASSWORD_HASH_BUSY_RETRY_AFTER_SECONDS),
      // A shared cache must never store this and replay it to later clients
      // (same as the `503 DATABASE_BUSY` answer, Issue #2006).
      "Cache-Control": "no-store"
    }
  );
}

/**
 * Central safety net (Issue #1962): runs a request handler and turns an
 * escaped `PasswordHashBusyError` into the same `503 AUTH_BUSY` answer, so no
 * path can ever surface a saturated gate as a 500. The login and reset routes
 * answer it themselves; the middleware wraps every request in this for the
 * rest.
 */
export async function answerPasswordHashBusy(
  run: () => Promise<Response>
): Promise<Response> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof PasswordHashBusyError) return error.response;
    throw error;
  }
}

/**
 * Pure: the per-process concurrency for `vcpus` and the raw
 * `APP_PROCESS_COUNT`. An invalid count falls back to 1 here (boot and
 * `config:validate` refuse it separately); never below one slot.
 */
export function resolvePasswordHashLimits(
  vcpus: number,
  rawProcessCount: string | undefined
): PasswordHashGateLimits {
  const parsed = parseAppProcessCount(rawProcessCount, Math.max(1, vcpus));
  const processCount = parsed.ok ? parsed.count : 1;
  const maxConcurrency = Math.max(1, Math.floor(vcpus / processCount));

  return {
    maxConcurrency,
    maxQueueDepth: maxConcurrency * PASSWORD_HASH_QUEUE_DEPTH_MULTIPLIER,
    queueTimeoutMs: PASSWORD_HASH_QUEUE_TIMEOUT_MS
  };
}

type Waiter = {
  grant: () => void;
  refuse: (reason: PasswordHashBusyReason) => void;
};

type GateState = PasswordHashGateLimits & {
  active: number;
  queue: Waiter[];
};

function createGate(limits: PasswordHashGateLimits): GateState {
  return { ...limits, active: 0, queue: [] };
}

function defaultLimits(): PasswordHashGateLimits {
  return resolvePasswordHashLimits(
    currentVcpuCount(),
    process.env[APP_PROCESS_COUNT_ENV]
  );
}

let gate: GateState = createGate(defaultLimits());

export type PasswordHashSlot = { release: () => void };

function emitGauges(state: GateState): void {
  recordGauge("auth_password_hash_active", state.active);
  recordGauge("auth_password_hash_queued", state.queue.length);
}

function refusal(reason: PasswordHashBusyReason): PasswordHashBusyError {
  recordCounter("auth_password_hash_rejected_total", { reason });
  // No per-refusal log line on purpose: under a flood that would be one log
  // line per attacker request. The counter above is the signal.
  return new PasswordHashBusyError(reason);
}

function makeSlot(state: GateState): PasswordHashSlot {
  let released = false;

  return {
    release: () => {
      if (released) return;
      released = true;

      // A reset for tests swaps `gate`; a slot from the old state must not
      // touch the new one.
      if (state !== gate) return;

      const next = state.queue.shift();

      if (next) {
        // Handed straight to the next waiter: `active` stays the same.
        next.grant();
      } else {
        state.active = Math.max(0, state.active - 1);
      }

      emitGauges(state);
    }
  };
}

/**
 * Takes one hashing slot. Resolves at once when one is free, queues FIFO when
 * not, and rejects with `PasswordHashBusyError` when the queue is full
 * (`queue_full`, immediately), when the wait exceeds the queue timeout
 * (`timeout`), or when `signal` aborts first (`aborted`).
 */
export function acquirePasswordHashSlot(options?: {
  signal?: AbortSignal;
}): Promise<PasswordHashSlot> {
  const state = gate;
  const signal = options?.signal;

  if (signal?.aborted) {
    return Promise.reject(refusal("aborted"));
  }

  if (state.active < state.maxConcurrency) {
    state.active += 1;
    emitGauges(state);

    return Promise.resolve(makeSlot(state));
  }

  if (state.queue.length >= state.maxQueueDepth) {
    return Promise.reject(refusal("queue_full"));
  }

  return new Promise<PasswordHashSlot>((resolve, reject) => {
    let settled = false;

    const leave = () => {
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };

    const dequeue = () => {
      const index = state.queue.indexOf(waiter);

      if (index >= 0) state.queue.splice(index, 1);
      emitGauges(state);
    };

    const waiter: Waiter = {
      grant: () => {
        if (settled) return;
        leave();
        resolve(makeSlot(state));
      },
      refuse: (reason) => {
        if (settled) return;
        leave();
        dequeue();
        reject(refusal(reason));
      }
    };

    const onAbort = () => waiter.refuse("aborted");
    const timer = setTimeout(
      () => waiter.refuse("timeout"),
      state.queueTimeoutMs
    );

    signal?.addEventListener("abort", onAbort, { once: true });
    state.queue.push(waiter);
    emitGauges(state);
  });
}

/** Runs `work` while holding one slot, and always gives the slot back. */
export async function withPasswordHashSlot<T>(
  work: () => Promise<T>,
  options?: { signal?: AbortSignal }
): Promise<T> {
  const slot = await acquirePasswordHashSlot(options);

  try {
    return await work();
  } finally {
    slot.release();
  }
}

export type PasswordHashGateSaturation = PasswordHashGateLimits & {
  active: number;
  queued: number;
};

export function getPasswordHashGateSaturation(): PasswordHashGateSaturation {
  return {
    maxConcurrency: gate.maxConcurrency,
    maxQueueDepth: gate.maxQueueDepth,
    queueTimeoutMs: gate.queueTimeoutMs,
    active: gate.active,
    queued: gate.queue.length
  };
}

/**
 * Test-only: replaces the gate with a fresh one, optionally with smaller
 * limits so saturation can be produced deterministically. Queued waiters of
 * the old gate are refused so no timer outlives the test.
 */
export function resetPasswordHashGateForTests(
  limits?: Partial<PasswordHashGateLimits>
): void {
  const old = gate;

  gate = createGate({ ...defaultLimits(), ...limits });

  for (const waiter of [...old.queue]) {
    waiter.refuse("timeout");
  }
}
