/**
 * The drain of a serving process and the shutdown timeout knob (Issue #1505,
 * ADR-0172 Decision 3.4).
 *
 * ## Scope
 *
 * Installed in every process that serves (`standalone-entry.ts`): the single
 * process of a default boot and each worker of an `APP_PROCESS_COUNT` above 1
 * (ADR-0172, addendum of 2026-12-26).
 *
 * ## The drain, in order
 *
 * 1. announce the drain (`onDrainStart`), so that open event streams end and
 *    their clients reconnect elsewhere, then stop accepting (`server.close()`);
 * 2. let in-flight requests finish; connections that are idle (keep-alive
 *    between requests) are closed as they become idle, by a short sweep,
 *    because an idle keep-alive socket would otherwise hold `close()` open for
 *    its whole keep-alive timeout;
 * 3. close the database pools (`closeResources`);
 * 4. exit 0.
 *
 * A HARD TIMEOUT bounds all of it: when it fires, every remaining connection
 * is destroyed and the process exits 1, so a stuck request can never keep a
 * deploy from finishing and the primary can tell a clean drain from a forced
 * one. A second signal while draining is ignored (it never shortens or
 * restarts the drain).
 *
 * `APP_SHUTDOWN_TIMEOUT_MS` is the hard timeout, bounded on purpose: below
 * 1 s no in-flight request could finish, above 120 s an orchestrator's own kill
 * deadline has long since decided. Invalid values THROW; they do not fall back
 * (the same stance as `APP_PROCESS_COUNT`).
 */

export const APP_SHUTDOWN_TIMEOUT_ENV = "APP_SHUTDOWN_TIMEOUT_MS";
export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 30_000;
export const MIN_SHUTDOWN_TIMEOUT_MS = 1_000;
export const MAX_SHUTDOWN_TIMEOUT_MS = 120_000;

/** How often idle keep-alive sockets are swept while draining. */
const IDLE_SWEEP_MS = 100;

export type ShutdownTimeoutResult =
  { ok: true; ms: number } | { ok: false; message: string };

export function parseShutdownTimeoutMs(
  raw: string | undefined
): ShutdownTimeoutResult {
  const text = (raw ?? "").trim();

  if (text === "") {
    return { ok: true, ms: DEFAULT_SHUTDOWN_TIMEOUT_MS };
  }

  const bounds = `${MIN_SHUTDOWN_TIMEOUT_MS} sampai ${MAX_SHUTDOWN_TIMEOUT_MS}`;

  if (!/^[1-9][0-9]{0,6}$/.test(text)) {
    return {
      ok: false,
      message: `${APP_SHUTDOWN_TIMEOUT_ENV}=${JSON.stringify(raw)} bukan bilangan bulat positif desimal (milidetik, ${bounds}).`
    };
  }

  const ms = Number(text);

  if (ms < MIN_SHUTDOWN_TIMEOUT_MS || ms > MAX_SHUTDOWN_TIMEOUT_MS) {
    return {
      ok: false,
      message: `${APP_SHUTDOWN_TIMEOUT_ENV}=${text} di luar batas (${bounds} ms).`
    };
  }

  return { ok: true, ms };
}

export function resolveShutdownTimeoutMs(
  env: NodeJS.ProcessEnv = process.env
): number {
  const result = parseShutdownTimeoutMs(env[APP_SHUTDOWN_TIMEOUT_ENV]);

  if (!result.ok) {
    throw new Error(result.message);
  }

  return result.ms;
}

/** The slice of `http.Server` the drain needs; structural so a test can drive it. */
export type DrainableServer = {
  close(callback?: (error?: Error) => void): unknown;
  closeIdleConnections?: () => void;
  closeAllConnections?: () => void;
};

export type GracefulShutdownOptions = {
  server: DrainableServer;
  /** Closes the database pools. Failures are logged, never block the exit. */
  closeResources: () => Promise<void>;
  timeoutMs: number;
  /** Called once when the drain starts; ends what would not finish by itself. */
  onDrainStart?: () => void;
  log?: (
    level: "info" | "warning" | "error",
    event: string,
    fields: Record<string, unknown>
  ) => void;
  exit?: (code: number) => void;
  /** Where the signals are subscribed. Default: the real process. */
  signalSource?: Pick<NodeJS.Process, "on">;
};

export type GracefulShutdown = {
  /** Start the drain; resolves when the process exit was requested. Idempotent. */
  drain(signal: string): Promise<void>;
  readonly draining: boolean;
};

export function installGracefulShutdown(
  options: GracefulShutdownOptions
): GracefulShutdown {
  const {
    server,
    closeResources,
    timeoutMs,
    onDrainStart,
    log = () => {},
    exit = (code: number) => process.exit(code),
    signalSource = process
  } = options;

  let draining = false;
  let pending: Promise<void> = Promise.resolve();

  const drain = (signal: string): Promise<void> => {
    if (draining) return pending;

    draining = true;
    log("info", "server.worker_draining", { signal, timeoutMs });
    onDrainStart?.();

    pending = new Promise<void>((resolve) => {
      let finished = false;
      const finish = (code: number) => {
        if (finished) return;

        finished = true;
        clearTimeout(hardTimer);
        clearInterval(sweep);
        exit(code);
        resolve();
      };

      const hardTimer = setTimeout(() => {
        log("error", "server.worker_drain_timeout", { timeoutMs });
        server.closeAllConnections?.();
        finish(1);
      }, timeoutMs);

      hardTimer.unref?.();

      const sweep = setInterval(
        () => server.closeIdleConnections?.(),
        IDLE_SWEEP_MS
      );

      sweep.unref?.();

      server.close((error) => {
        if (finished) return;

        if (error) {
          log("warning", "server.worker_close_failed", {
            message: error.message
          });
        }

        void closeResources()
          .catch((poolError: unknown) => {
            log("warning", "server.worker_pool_close_failed", {
              message:
                poolError instanceof Error ? poolError.message : "unknown"
            });
          })
          .finally(() => {
            log("info", "server.worker_drained", {});
            finish(0);
          });
      });
    });

    return pending;
  };

  signalSource.on("SIGTERM", () => void drain("SIGTERM"));
  signalSource.on("SIGINT", () => void drain("SIGINT"));

  return {
    drain,
    get draining() {
      return draining;
    }
  };
}
