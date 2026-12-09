/**
 * The register of behavioural probes that `security:readiness` could not run
 * (Issue #1837).
 *
 * A behavioural probe seeds rows in a rolled-back transaction and assumes the
 * role it checks. That needs a superuser connection, or a member of the role;
 * the application's own `awcms_app` login is neither. Until now such a probe
 * returned "did not run" and the report went green on the exact pins alone: a
 * gate that reads like a proof and is a catalogue comparison. Every skip now
 * goes through `skipProbe`, which records the probe by name, so:
 *
 *  - `checkBehaviouralProbesRan` fails by name when any probe was skipped:
 *    `critical` (it blocks go-live) when `APP_ENV=production`, `warning`
 *    elsewhere (a development database is allowed to run the pins only, and the
 *    report says so);
 *  - `printReport` lists the skipped probes on every run, even when none.
 *
 * `tests/security-readiness-probe-skips.test.ts` fails on a bare skip: a
 * `ran: false` / `return null` that does not pass through `skipProbe` is a
 * silent skip again.
 */

const skipped = new Set<string>();

/**
 * Record that `name` was skipped and hand `result` back, so a probe's early
 * exit reads `return skipProbe("probeX", { ran: false })` and keeps its type.
 */
export function skipProbe<T>(name: string, result: T): T {
  skipped.add(name);

  return result;
}

/** The probes skipped since the last `resetSkippedProbes`, sorted. */
export function listSkippedProbes(): string[] {
  return [...skipped].sort();
}

/** Start of a readiness run: nothing has been skipped yet. */
export function resetSkippedProbes(): void {
  skipped.clear();
}

/**
 * Strict mode is production, the one environment the other readiness checks
 * already escalate for (`APP_ENV=production`). There is no second switch: a
 * knob that turns the gate off is the thing this change removes.
 */
export function isStrictReadiness(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return env.APP_ENV === "production";
}
