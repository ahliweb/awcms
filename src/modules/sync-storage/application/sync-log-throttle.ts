/**
 * The log lines a caller can make the sync routes write (ADR-0200 section 7).
 * One line per key per hour. A key can hold the caller's own text (a node code),
 * so the refusal lines also share a cap per process and per hour, and a full map
 * drops its oldest entry: clearing it would let every known key write again.
 */
import {
  log,
  type LogContext,
  type LogLevel
} from "../../../lib/logging/logger";

const INTERVAL_MS = 3_600_000;
export const SYNC_LOG_MAX_ENTRIES = 1000;
/** Refusal lines one process writes in an hour. */
export const SYNC_REFUSAL_LINES_PER_HOUR = 200;

const loggedAt = new Map<string, number>();
const refusals = { since: 0, lines: 0, noted: false };

export function logSyncThrottled(
  level: LogLevel,
  event: string,
  key: string,
  context: LogContext,
  options: { refusal?: boolean; now?: number } = {}
): void {
  const now = options.now ?? Date.now();
  const entry = `${event}:${key}`;
  const last = loggedAt.get(entry);

  if (last !== undefined && now - last < INTERVAL_MS) return;

  if (options.refusal) {
    if (now - refusals.since >= INTERVAL_MS) {
      refusals.since = now;
      refusals.lines = 0;
      refusals.noted = false;
    }

    if (refusals.lines >= SYNC_REFUSAL_LINES_PER_HOUR) {
      if (!refusals.noted) {
        refusals.noted = true;
        log("warning", "sync.refusal_lines_suppressed", {
          moduleKey: "sync_storage",
          linesPerHour: SYNC_REFUSAL_LINES_PER_HOUR
        });
      }

      return;
    }

    refusals.lines += 1;
  }

  // Deleted first, so that the map stays ordered from the oldest line.
  loggedAt.delete(entry);
  loggedAt.set(entry, now);

  if (loggedAt.size > SYNC_LOG_MAX_ENTRIES) {
    loggedAt.delete(loggedAt.keys().next().value!);
  }

  log(level, event, context);
}

/** Test-only. Never call this from production code. */
export function resetSyncLogThrottleForTests(): void {
  loggedAt.clear();
  refusals.since = 0;
  refusals.lines = 0;
  refusals.noted = false;
}
