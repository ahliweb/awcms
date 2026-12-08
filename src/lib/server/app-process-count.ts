/**
 * `APP_PROCESS_COUNT` — how many application processes one container runs
 * behind its single port (Issue #1502, ADR-0172 Decision 1 and 2).
 *
 * Pure and dependency-free ON PURPOSE. `standalone-entry.ts` calls it on every
 * boot, including the default one-process boot, and that boot must not pull in
 * the supervisor or `node:cluster`. This file imports only `node:os`.
 *
 * ## The rules (fail closed)
 *
 * - unset or blank -> 1 (today's behaviour, exactly);
 * - otherwise a plain decimal positive integer: `"2"`, never `"2.5"`, `"1e1"`,
 *   `"0x2"`, `"+2"`, `" 2 "` is trimmed but `"2 3"` is not;
 * - never above the node's vCPU count (`os.availableParallelism()`): the cap is
 *   the hard maximum of the ADR, so a typo cannot fork-bomb a small node.
 *
 * An invalid value THROWS rather than falling back to 1. Falling back would
 * turn an operator's "I asked for 4" into one silent process, which is the
 * failure mode `config:validate` exists to prevent.
 *
 * ## What a count above 1 does NOT yet mean
 *
 * ADR-0172 Decision 3 gates raising the count in any deployment on separate
 * issues (rate limit, connection budget, graceful shutdown, observability) and
 * on the measurement plan. This module only validates the number.
 */
import { availableParallelism } from "node:os";

export const APP_PROCESS_COUNT_ENV = "APP_PROCESS_COUNT";

/** Why a value was refused. Stable strings: `config:validate` and boot share them. */
export type AppProcessCountProblem =
  "not_a_positive_integer" | "above_vcpu_count";

export type AppProcessCountResult =
  | { ok: true; count: number }
  | { ok: false; problem: AppProcessCountProblem; vcpus: number };

export function currentVcpuCount(): number {
  return Math.max(1, availableParallelism());
}

export function parseAppProcessCount(
  raw: string | undefined,
  vcpus: number = currentVcpuCount()
): AppProcessCountResult {
  const text = (raw ?? "").trim();

  if (text === "") {
    return { ok: true, count: 1 };
  }

  if (!/^[1-9][0-9]{0,5}$/.test(text)) {
    return { ok: false, problem: "not_a_positive_integer", vcpus };
  }

  const count = Number(text);

  if (count > vcpus) {
    return { ok: false, problem: "above_vcpu_count", vcpus };
  }

  return { ok: true, count };
}

export function describeAppProcessCountProblem(
  raw: string | undefined,
  result: Extract<AppProcessCountResult, { ok: false }>
): string {
  return result.problem === "not_a_positive_integer"
    ? `${APP_PROCESS_COUNT_ENV}=${JSON.stringify(raw)} bukan bilangan bulat positif desimal (contoh: 1, 2). Kosongkan untuk 1 proses.`
    : `${APP_PROCESS_COUNT_ENV}=${raw?.trim()} melebihi jumlah vCPU node (${result.vcpus}); batas keras ADR-0172 adalah jumlah vCPU.`;
}

/** Boot-time resolver: the count, or a thrown error carrying the same message `config:validate` prints. */
export function resolveAppProcessCount(
  env: NodeJS.ProcessEnv = process.env,
  vcpus: number = currentVcpuCount()
): number {
  const raw = env[APP_PROCESS_COUNT_ENV];
  const result = parseAppProcessCount(raw, vcpus);

  if (!result.ok) {
    throw new Error(describeAppProcessCountProblem(raw, result));
  }

  return result.count;
}

/**
 * Lenient read for the rate limiter and its preflight (Issue #1503): a value
 * that is not a plain positive decimal integer reads as 1. The vCPU cap is NOT
 * applied here. `parseAppProcessCount` / `config:validate` / the boot are what
 * refuse a bad value; this reader must not let a typo make the limiter look
 * multi-process, nor hide a multi-process request behind a cap error.
 */
function lenientPositiveInt(raw: string | undefined): number {
  const text = (raw ?? "").trim();

  return /^[1-9][0-9]{0,5}$/.test(text) ? Number(text) : 1;
}

/**
 * The number of independent in-process counters a deployment runs:
 * replicas (`APP_INSTANCE_COUNT`) x processes per replica (`APP_PROCESS_COUNT`).
 * Without a shared store every rate limit is multiplied by this (ADR-0066,
 * ADR-0172 Decision 3.2). `APP_INSTANCE_COUNT` keeps meaning REPLICAS.
 */
export function effectiveInstanceCount(
  env: Readonly<Record<string, string | undefined>> = process.env
): number {
  return (
    lenientPositiveInt(env.APP_INSTANCE_COUNT) *
    lenientPositiveInt(env[APP_PROCESS_COUNT_ENV])
  );
}
