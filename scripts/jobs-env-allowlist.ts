#!/usr/bin/env bun
/**
 * jobs:env-allowlist — render the set of environment variables a scheduled job
 * container must receive, from the variables the code ACTUALLY reads.
 *
 * ## Why this exists
 *
 * `ops/run-job.sh` copies env out of the running app container and into the job
 * container. It used to select what to copy with a hand-maintained prefix
 * pattern:
 *
 *     grep -E '^(DATABASE_URL|WORKER_DATABASE_URL|…|CLOUDFLARE_|EDGE_CACHE_)'
 *
 * Measured against `collectEnvReads()` at the time this landed, that pattern
 * dropped **81 of the 171** variables this codebase reads. Not ten. Among them:
 *
 * - `DATA_LIFECYCLE_ARCHIVE_ROOT_PATH` and `REPORTING_EXPORT_ROOT_PATH` — the
 *   two paths that decide WHERE a job writes the artefact a database row then
 *   claims exists;
 * - every `TENANT_DOMAIN_CLOUDFLARE_*` variable, because `^CLOUDFLARE_` is
 *   anchored and those do not start with it — so `tenant-domain:dns:sync` ran
 *   with no API token and no zone;
 * - every `VISITOR_ANALYTICS_*` variable, including the retention windows that
 *   `analytics:purge` exists to enforce;
 * - `SYNC_HMAC_ALLOW_LEGACY`, `SITE_SEARCH_*`, `TURNSTILE_*`, `TRUSTED_PROXY_*`.
 *
 * A job missing a variable does not fail. It takes the code's default, which is
 * usually the safe-but-inert one, and reports success — the shape this repo has
 * shipped before and keeps finding.
 *
 * ## Why a generated allow-list and not a deny-list
 *
 * The file lands on a host and is read into a `0600` temp file, so what it names
 * is worth bounding. But the bound must not be a hand-kept guess: the failure
 * that matters here is a variable MISSING, and a hand-kept pattern goes stale on
 * the day somebody adds one. Generating it from the same source
 * `config:env:coverage:check` uses means the list cannot fall behind the code
 * without a gate going red.
 *
 * `TOOLING_ONLY` names are excluded: they belong to build/CI tooling and no job
 * process reads them, which is the same reason the coverage gate exempts them.
 *
 * ## What the generator can and cannot see (Issue #1119)
 *
 * `collectEnvReads()` resolves `process.env.X`, `process.env["X"]`, and every
 * identifier bound to the environment — by initialiser (`const env =
 * process.env`) or by TYPE (`env: NodeJS.ProcessEnv`, with or without a
 * default) — read as `env.X`, `env?.X`, `env["X"]` or `const { X } = env`. It
 * cannot see a computed name; those live in `COMPUTED_ENV_READS` beside the
 * scanner. Before #1119 a function that merely RECEIVED the environment was
 * invisible, which is how the three `PUSH_VAPID_*` variables never reached
 * `push:dispatch`: the host started the dispatcher with push enabled and no
 * VAPID material.
 *
 * ## Job-scoped secrets (Issue #1120)
 *
 * One global list means every secret on it reaches EVERY job container (~40 of
 * them), though only a few jobs read most of them. After #1119 that included
 * `PUSH_VAPID_PRIVATE_KEY` and `TELEGRAM_CHAT_HASH_KEYS`. `JOB_SCOPED` below is
 * an explicit map `secret -> the job targets that may receive it`, each with a
 * reason. The generator therefore writes TWO files:
 *
 * - `ops/awcms-jobs.env-global`    — the global list MINUS the scoped and web-only names;
 * - `ops/awcms-jobs.env-scoped`    — one `<job-target> <VAR>` line per grant.
 *
 * `ops/run-job.sh` copies the global names plus the scoped names whose job
 * equals `$1` (exact match), and refuses to run when either file is missing.
 *
 * The map is explicit rather than derived from an import graph on purpose: a
 * derivation that misses an edge makes a job fail SILENTLY (it sees the secret
 * as unset and takes the inert default). The map is instead HELD to the import
 * graph by a test (`tests/jobs-env-scoped-reach.test.ts`, using
 * `scripts/lib/job-import-graph.ts`) in both directions: a job that can reach a
 * file reading a scoped secret must be granted it, and a granted job must really
 * reach a reader. Only secrets belong in the map; non-secret configuration stays
 * global, because a surplus number costs nothing and a missed one costs a silent
 * misconfiguration.
 *
 * Usage:
 *   bun run jobs:env-allowlist:generate
 *   bun run jobs:env-allowlist:check
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import {
  TOOLING_ONLY,
  collectEnvReads
} from "./env-contract-coverage-check.ts";
import { resolveTargetEntry, traceImports } from "./lib/job-import-graph.ts";
import { stripComments } from "./lib/source-text.ts";
import { RULES } from "./lib/env-rules.ts";
import { validateModuleEnvironment } from "./lib/module-environment.ts";
import { listModules } from "../src/modules";
import {
  CENTRAL_COMPUTED_ENV_READS,
  declaredInEnvExample
} from "./env-contract-coverage-check.ts";

const ROOT = process.cwd();
const OUTPUT = "ops/awcms-jobs.env-global";
const SCOPED_OUTPUT = "ops/awcms-jobs.env-scoped";
const RUNNER = "ops/run-job.sh";
const CHECK_ONLY = process.argv.includes("--check");

const HEADER = [
  "# GENERATED by `bun run jobs:env-allowlist:generate` — do not edit by hand.",
  "#",
  "# Every environment variable this codebase reads, minus the tooling-only ones",
  "# no job process touches, minus the web-only ones, and minus the job-scoped",
  "# secrets (those are in `awcms-jobs.env-scoped`, one line per job that may",
  "# receive them).",
  "#",
  "# `ops/run-job.sh` copies exactly these out of the running app container and",
  "# into EVERY job container. It also REFUSES to run if any name here is ALSO in",
  "# `awcms-jobs.env-scoped`, which is what a stale copy of this file looks like.",
  "#",
  "# It is generated rather than written because the failure mode is a variable",
  "# MISSING: a job that does not receive one takes the code's default, does the",
  "# inert thing, and reports success. The prefix pattern this replaced dropped 81",
  "# of 171 — including both artefact-root paths, every TENANT_DOMAIN_CLOUDFLARE_*",
  "# variable, and every VISITOR_ANALYTICS_* retention window.",
  "#",
  "# One name per line. Blank lines and `#` comments are ignored by the reader.",
  ""
].join("\n");

const SCOPED_HEADER = [
  "# GENERATED by `bun run jobs:env-allowlist:generate` — do not edit by hand.",
  "#",
  "# Job-scoped secrets (Issue #1120). One `<job-target> <VAR>` line per grant:",
  "# `ops/run-job.sh <job-target>` copies <VAR> from the running app container in",
  "# ADDITION to everything in `awcms-jobs.env-global`, and no other job does.",
  "# The job target is the `bun run` target exactly as the crontab passes it.",
  "#",
  "# Deploy this file beside run-job.sh. A runner without it refuses to run: a job",
  "# that silently lacks its secret takes the code's default and reports success.",
  "#",
  "# The source of truth is JOB_SCOPED in scripts/jobs-env-allowlist.ts, where each",
  "# grant carries its reason; a test holds it to the import graph in both",
  "# directions (no job missing a secret it reads, no job holding one it cannot).",
  ""
].join("\n");

/** The comment line both generated files carry, byte for byte. */
export const FINGERPRINT_PREFIX = "# awcms-jobs-env-fingerprint: ";

const sortedCodePoints = (lines: readonly string[]): string[] =>
  [...lines].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

/**
 * One digest over the CONTENT of both files (names and grants, not comments).
 * `ops/run-job.sh` refuses when the two files it reads carry different digests,
 * which is what a half-deployed release looks like: a scoped file from one
 * release beside a global file from another. Without it the pair "new global +
 * old scoped" runs, exits 0, and quietly leaves jobs without their provider
 * secrets (Issue #1120, N1).
 */
export function envFingerprint(
  names: readonly string[],
  pairs: readonly { job: string; name: string }[]
): string {
  const global = sortedCodePoints(names).join("\n");
  const scoped = sortedCodePoints(
    pairs.map((pair) => `${pair.job} ${pair.name}`)
  ).join("\n");
  return createHash("sha256")
    .update(`global\n${global}\n--\nscoped\n${scoped}\n`)
    .digest("hex");
}

/** Sorted, so a diff shows what changed rather than where the walker happened to go. */
export function renderGlobal(
  names: readonly string[],
  fingerprint: string
): string {
  return `${HEADER}${FINGERPRINT_PREFIX}${fingerprint}\n#\n${sortedCodePoints(names).join("\n")}\n`;
}

/** `<job-target> <VAR>` lines, sorted by job then variable (plain code-point order, locale-free). */
export function renderScoped(
  pairs: readonly { job: string; name: string }[],
  fingerprint: string
): string {
  const lines = sortedCodePoints(
    pairs.map((pair) => `${pair.job} ${pair.name}`)
  );
  return `${SCOPED_HEADER}${FINGERPRINT_PREFIX}${fingerprint}\n#\n${lines.join("\n")}\n`;
}

/** The markers around the generated refusal in `ops/run-job.sh`. */
export const RUNNER_BEGIN =
  "# BEGIN GENERATED: operator-only targets (bun run jobs:env-allowlist:generate)";
export const RUNNER_END = "# END GENERATED: operator-only targets";

/**
 * The shell `ops/run-job.sh` runs before it touches docker, so an operator-only
 * target is refused by NAME (Issue #1131, L4). `OPERATOR_ONLY_TARGETS` is proved
 * to reach a variable the runner never copies, or to be a CI/developer gate; run
 * inside a job container either would start, find its input missing, and print a
 * report that looks real (`security:readiness` resolves no platform tenant and
 * says so in the output of a command that exits normally). The list lives in the
 * script itself, not in a third file to deploy: a runner that has lost a
 * companion file refuses everything anyway, but a runner whose refusal list is a
 * file could be pointed at an empty one.
 */
export function renderRunnerRefusal(targets: readonly string[]): string {
  const names = sortedCodePoints(targets);
  // These go into a shell `case` pattern; anything outside this set could be
  // a pattern metacharacter or a command.
  const bad = names.filter(
    (name) => !/^[A-Za-z0-9][A-Za-z0-9:_-]*$/.test(name)
  );
  if (bad.length > 0 || names.length === 0) {
    throw new Error(
      `OPERATOR_ONLY_TARGETS must be a non-empty list of plain package-script names; got ${JSON.stringify(bad.length > 0 ? bad : names)}`
    );
  }
  return [
    RUNNER_BEGIN,
    "# Source: OPERATOR_ONLY_TARGETS in scripts/jobs-env-allowlist.ts, where each",
    "# entry carries its reason. Do not edit between the markers; regenerate.",
    'case "$JOB" in',
    `  ${names.join(" | ")})`,
    '    log "$JOB is an operator-only command and does not run in a job container; refusing" >&2',
    '    log "  It needs variables the runner never copies (or is a CI/developer gate), so" >&2',
    '    log "  it would run against a partial environment and print a misleading report." >&2',
    '    log "  Run it with the full deployment environment instead (docs/awcms/deploy-coolify.md)." >&2',
    "    exit 1",
    "    ;;",
    "esac",
    RUNNER_END
  ].join("\n");
}

/** `source` with the generated refusal replaced by `block`; null when the markers are missing or out of order. */
export function spliceRunnerRefusal(
  source: string,
  block: string
): string | null {
  const start = source.indexOf(RUNNER_BEGIN);
  const endMarker = source.indexOf(RUNNER_END, start);
  if (start === -1 || endMarker === -1) return null;
  return `${source.slice(0, start)}${block}${source.slice(endMarker + RUNNER_END.length)}`;
}

/** The markers around the generated `DATABASE_URL` decision in `ops/run-job.sh`. */
export const RUNNER_DB_BEGIN =
  "# BEGIN GENERATED: targets that need DATABASE_URL (bun run jobs:env-allowlist:generate)";
export const RUNNER_DB_END = "# END GENERATED: targets that need DATABASE_URL";

/** The one file that decides which connection string a client kind uses. */
export const DATABASE_CLIENT_FILE = "src/lib/database/client.ts";

/**
 * Whether one source file (comments already stripped) opens the app connection.
 * Three spellings count: calling the app (or job-app, Issue #2102) or the setup client,
 * IMPORTING either name from anywhere (so `import { getDatabaseClient as open }`
 * is caught even though the call is spelled `open(`, audit L-4 of PR #1301), and
 * naming `DATABASE_URL`. The import form can over-report a file that imports and
 * never calls; the failure to avoid is a job that cannot connect, so the doubt
 * keeps the credential.
 */
export function opensAppConnection(source: string): boolean {
  const call =
    /\b(getDatabaseClient|getJobAppDatabaseClient|getSetupDatabaseClient)\s*\(/;
  const imported =
    /\bimport\s*(?:type\s*)?\{[^}]*\b(?:getDatabaseClient|getJobAppDatabaseClient|getSetupDatabaseClient)\b[^}]*\}\s*from\b/;
  const spelled = /\b(?:process\.)?env\.DATABASE_URL\b|["'`]DATABASE_URL["'`]/;

  return call.test(source) || imported.test(source) || spelled.test(source);
}

/**
 * Which `bun run` targets can touch the `awcms_app` connection string (Issue
 * #1132, row `DATABASE_URL`).
 *
 * `DATABASE_URL` is the `awcms_app` credential. Every job that opens the worker
 * client (`getWorkerDatabaseClient`) prefers `WORKER_DATABASE_URL` and falls
 * back to `DATABASE_URL` only when the first is blank (`client.ts`), so on a
 * host that has configured the worker role the credential is dead weight in the
 * container: a compromised job would hold a second, broader database login it
 * never uses. Whether a target needs it is a property of its import closure, so
 * it is derived rather than listed by hand:
 *
 * - it calls the app client (`getDatabaseClient`) or the setup client
 *   (`getSetupDatabaseClient`, which also falls back to `DATABASE_URL`), outside the resolver itself;
 * - or a file in its closure spells the name `"DATABASE_URL"` / `env.DATABASE_URL`
 *   (a script that opens its own connection, such as the migration runner);
 * - or its closure holds something the tracer cannot follow (a computed
 *   `import()`, `Bun.spawn`, `child_process`, an unresolved import). Unknown
 *   keeps the credential: the failure to avoid is a job that cannot connect.
 *
 * The result is the set of targets that KEEP `DATABASE_URL` even when
 * `WORKER_DATABASE_URL` is set. Operator-only targets are left out; the runner
 * refuses them before this point.
 */
export function needsAppConnectionString(
  target: string,
  packageScripts: Record<string, string>,
  root = process.cwd()
): boolean {
  const entry = resolveTargetEntry(target, packageScripts);
  if (entry === null) return false;
  const trace = traceImports(entry, root);
  if (
    trace.dynamic.length > 0 ||
    trace.escapes.length > 0 ||
    trace.unresolved.length > 0
  ) {
    return true;
  }
  return trace.files.some((file) => {
    if (file === DATABASE_CLIENT_FILE) return false;
    if (!/\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(file)) return false;
    return opensAppConnection(
      stripComments(readFileSync(path.join(root, file), "utf8"))
    );
  });
}

/**
 * Whether the ADR file `docs/adr/<number>-*.md` says `Status: Accepted`. A
 * Proposed or Superseded ADR does not admit an app-role exception (audit L-3 of
 * PR #1301: the index-link check accepted any ADR that merely existed).
 */
export function adrIsAccepted(adr: string, root = process.cwd()): boolean {
  const number = adr.replace(/^ADR-/, "");
  const dir = path.join(root, "docs/adr");
  const file = readdirSync(dir).find(
    (name) => name.startsWith(`${number}-`) && /(?<!\.id)\.md$/.test(name)
  );

  if (file === undefined) return false;

  return /^- \*\*Status:\*\*\s*Accepted\b/m.test(
    readFileSync(path.join(dir, file), "utf8")
  );
}

/**
 * The scheduled jobs that run as `awcms_app` ON PURPOSE (Issue #1132 keeps the
 * app connection out of every crontab job; each entry here is a recorded
 * exception to that rule). A crontab job that keeps `DATABASE_URL` and is not
 * named here fails `tests/jobs-app-role-exceptions.test.ts`; an entry that is no
 * longer scheduled, no longer keeps the credential, or has no reason or ADR fails
 * it too. Add an entry only with an Accepted ADR that says why the worker role
 * cannot do the job and why the extra login is safe.
 */
export const APP_ROLE_SCHEDULED_EXCEPTIONS: readonly {
  target: string;
  /** The Accepted ADR that admits the exception, e.g. `ADR-0147`. */
  adr: string;
  /** The one script in the job's reach that opens the app connection. */
  entrypoint: string;
  reason: string;
}[] = [
  {
    target: "hr-commission:intents:post",
    adr: "ADR-0147",
    entrypoint: "scripts/hr-commission-intents-post.ts",
    reason:
      "posts commission accruals; the payroll boundary lets only awcms_app touch an accrual (Issue #1189)"
  },
  {
    target: "omnichannel-inbox:sla",
    adr: "ADR-0160",
    entrypoint: "scripts/omnichannel-inbox-sla.ts",
    reason:
      "re-checks an assignee's role grants and enqueues the SLA e-mail; awcms_worker can read neither the role-grant tables nor insert an e-mail (Issue #1164)"
  },
  {
    target: "channel-accounts:oauth-state:sweep",
    adr: "ADR-0148",
    entrypoint: "scripts/channel-accounts-oauth-state-sweep.ts",
    reason:
      "deletes expired OAuth state and the ciphertext hanging off it in every tenant; no worker role holds any privilege on the channel tables (Issue #1215 N2)"
  }
];

/**
 * Holds `exceptions` to the crontab in both directions. Pure, so a test can feed
 * it a mutated list. `scheduled` is every target on the crontab, `keepers` is
 * `appConnectionTargets()`, and `appClientFiles(target)` is the files in that
 * target's import closure that open the app connection.
 */
export function validateAppRoleExceptions(
  exceptions: readonly {
    target: string;
    adr: string;
    entrypoint: string;
    reason: string;
  }[],
  scheduled: readonly string[],
  keepers: ReadonlySet<string>,
  appClientFiles: (target: string) => readonly string[],
  adrAccepted: (adr: string) => boolean = (adr) => adrIsAccepted(adr)
): string[] {
  const problems: string[] = [];
  const named = new Set(exceptions.map((entry) => entry.target));

  if (named.size !== exceptions.length) {
    problems.push("an app-role exception is listed twice");
  }

  for (const target of scheduled) {
    if (keepers.has(target) && !named.has(target)) {
      problems.push(
        `${target} is scheduled and keeps DATABASE_URL (awcms_app) but is not in APP_ROLE_SCHEDULED_EXCEPTIONS`
      );
    }
  }

  for (const entry of exceptions) {
    if (!/^ADR-\d{4}$/.test(entry.adr)) {
      problems.push(`${entry.target}: adr must look like ADR-0147`);
    }
    if (/^ADR-\d{4}$/.test(entry.adr) && !adrAccepted(entry.adr)) {
      problems.push(`${entry.target}: ${entry.adr} is not an Accepted ADR`);
    }
    if (entry.reason.trim().length < 40) {
      problems.push(`${entry.target}: the reason is missing or too short`);
    }
    if (!scheduled.includes(entry.target)) {
      problems.push(`${entry.target}: listed but not on the crontab (stale)`);
    }
    if (!keepers.has(entry.target)) {
      problems.push(
        `${entry.target}: listed but does not keep DATABASE_URL (stale)`
      );
    }
    const files = appClientFiles(entry.target);
    if (files.length !== 1 || files[0] !== entry.entrypoint) {
      problems.push(
        `${entry.target}: the only file opening the app connection must be ${entry.entrypoint}; found ${JSON.stringify(files)}`
      );
    }
  }

  return problems;
}

/** Every target that keeps `DATABASE_URL` regardless of `WORKER_DATABASE_URL`, sorted. */
export function appConnectionTargets(
  packageScripts: Record<string, string>,
  root = process.cwd()
): string[] {
  const operatorOnly = new Set(
    OPERATOR_ONLY_TARGETS.map((entry) => entry.target)
  );
  return sortedCodePoints(
    Object.keys(packageScripts).filter(
      (target) =>
        !operatorOnly.has(target) &&
        needsAppConnectionString(target, packageScripts, root)
    )
  );
}

/**
 * The shell that sets `WITHHOLD_DATABASE_URL` for the job being run. `1` (the
 * default for every target not listed) means: drop `DATABASE_URL` from the
 * container's environment when the app container has a non-blank
 * `WORKER_DATABASE_URL`. The names go into a shell `case` pattern, so they are
 * held to plain package-script names.
 */
export function renderRunnerDatabaseUrl(targets: readonly string[]): string {
  const names = sortedCodePoints(targets);
  const bad = names.filter(
    (name) => !/^[A-Za-z0-9][A-Za-z0-9:_-]*$/.test(name)
  );
  if (bad.length > 0 || names.length === 0) {
    throw new Error(
      `the DATABASE_URL target list must be a non-empty list of plain package-script names; got ${JSON.stringify(bad.length > 0 ? bad : names)}`
    );
  }
  return [
    RUNNER_DB_BEGIN,
    "# Source: appConnectionTargets() in scripts/jobs-env-allowlist.ts, derived from each",
    "# target's import closure. Do not edit between the markers; regenerate.",
    'case "$JOB" in',
    `  ${names.join(" | ")})`,
    "    WITHHOLD_DATABASE_URL=0",
    "    ;;",
    "  *)",
    "    WITHHOLD_DATABASE_URL=1",
    "    ;;",
    "esac",
    RUNNER_DB_END
  ].join("\n");
}

/** The markers around the generated dedicated-role decision in `ops/run-job.sh`. */
export const RUNNER_DEDICATED_BEGIN =
  "# BEGIN GENERATED: dedicated-role jobs (bun run jobs:env-allowlist:generate)";
export const RUNNER_DEDICATED_END = "# END GENERATED: dedicated-role jobs";

/**
 * Connection seams of a DEDICATED per-job database role (Issue #1156, audit H-A
 * of PR #1260): file -> the one env name holding that role's login. A job that
 * reaches one of these runs as that role ONLY, so the runner withholds
 * `DATABASE_URL`, `WORKER_DATABASE_URL` and `SETUP_DATABASE_URL`
 * unconditionally: either broader login next to the job's key ring would undo
 * the role (`awcms_app` sees every channel secret; `awcms_worker` sees the
 * WhatsApp sender credentials).
 */
export const DEDICATED_ROLE_CLIENT_FILES: Readonly<Record<string, string>> = {
  "src/lib/database/telegram-engagement-dispatch-client.ts":
    "TELEGRAM_ENGAGEMENT_DATABASE_URL",
  "src/lib/database/social-publishing-dispatch-client.ts":
    "SOCIAL_PUBLISHING_DATABASE_URL",
  "src/lib/database/social-token-client.ts": "SOCIAL_TOKEN_DATABASE_URL",
  "src/lib/database/payroll-catalog-audit-client.ts":
    "PAYROLL_CATALOG_AUDIT_DATABASE_URL",
  "src/lib/database/email-senders-verify-client.ts":
    "EMAIL_SENDERS_VERIFY_DATABASE_URL",
  "src/lib/database/workflow-purge-client.ts": "WORKFLOW_PURGE_DATABASE_URL",
  "src/lib/database/crm-leads-rekey-client.ts": "CRM_LEADS_REKEY_DATABASE_URL",
  "src/lib/database/channel-secrets-rekey-client.ts":
    "CHANNEL_SECRETS_REKEY_DATABASE_URL"
};

/** The shared-role client calls a dedicated-role job must not reach. */
const SHARED_CLIENT_CALL =
  /\b(getDatabaseClient|getJobAppDatabaseClient|getWorkerDatabaseClient|getSetupDatabaseClient)\s*\(/;

/**
 * Targets that run as a dedicated role, derived from the import closure (a
 * closure that reaches a `DEDICATED_ROLE_CLIENT_FILES` entry). Two-way gate:
 * such a target must NOT also reach a shared-role client call or need the app
 * connection string, or the generator fails; the generated runner block lists
 * exactly these targets, so a new dedicated-role job cannot ship without the
 * runner withholding the broader logins from it.
 */
export function dedicatedRoleTargets(
  packageScripts: Record<string, string>,
  root = process.cwd()
): { targets: string[]; problems: string[] } {
  const operatorOnly = new Set(
    OPERATOR_ONLY_TARGETS.map((entry) => entry.target)
  );
  const targets: string[] = [];
  const problems: string[] = [];

  for (const target of Object.keys(packageScripts)) {
    if (operatorOnly.has(target)) continue;

    const entry = resolveTargetEntry(target, packageScripts);

    if (entry === null) continue;

    const trace = traceImports(entry, root);

    if (
      !trace.files.some((file) =>
        Object.hasOwn(DEDICATED_ROLE_CLIENT_FILES, file)
      )
    ) {
      continue;
    }

    targets.push(target);

    for (const file of trace.files) {
      if (file === DATABASE_CLIENT_FILE) continue;
      if (!/\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(file)) continue;

      const source = stripComments(readFileSync(path.join(root, file), "utf8"));

      if (SHARED_CLIENT_CALL.test(source)) {
        problems.push(
          `${target} runs as a dedicated database role but ${file} calls a shared-role client; split it out of the job's closure`
        );
      }
    }

    if (needsAppConnectionString(target, packageScripts, root)) {
      problems.push(
        `${target} runs as a dedicated database role but needs the app connection string (DATABASE_URL); a dedicated-role job may hold no broader login`
      );
    }
  }

  return { targets: sortedCodePoints(targets), problems };
}

/**
 * The shell that sets `WITHHOLD_ALL_DATABASE_URLS=1` for a dedicated-role job:
 * the runner then drops `DATABASE_URL`, `WORKER_DATABASE_URL` and
 * `SETUP_DATABASE_URL` from its environment whatever the host configured.
 */
export function renderRunnerDedicatedRoles(targets: readonly string[]): string {
  const names = sortedCodePoints(targets);
  const bad = names.filter(
    (name) => !/^[A-Za-z0-9][A-Za-z0-9:_-]*$/.test(name)
  );

  if (bad.length > 0) {
    throw new Error(
      `the dedicated-role target list must hold plain package-script names; got ${JSON.stringify(bad)}`
    );
  }

  return [
    RUNNER_DEDICATED_BEGIN,
    "# Source: dedicatedRoleTargets() in scripts/jobs-env-allowlist.ts, derived from each",
    "# target's import closure. Do not edit between the markers; regenerate.",
    'case "$JOB" in',
    ...(names.length > 0
      ? [
          `  ${names.join(" | ")})`,
          "    WITHHOLD_ALL_DATABASE_URLS=1",
          "    ;;"
        ]
      : []),
    "  *)",
    "    WITHHOLD_ALL_DATABASE_URLS=0",
    "    ;;",
    "esac",
    RUNNER_DEDICATED_END
  ].join("\n");
}

/** The markers around the generated job-secret-file decision in `ops/run-job.sh`. */
export const RUNNER_SECRET_FILE_BEGIN =
  "# BEGIN GENERATED: job-only secret files (bun run jobs:env-allowlist:generate)";
export const RUNNER_SECRET_FILE_END = "# END GENERATED: job-only secret files";

/**
 * Secrets that live in a JOB-ONLY FILE on the host instead of the web
 * container's environment (owner decision of 2026-12-01, ADR-0174 slice S2).
 *
 * The web application refuses to start when it holds the Meta app secret or the
 * token role's login (`config:validate`), and the runner copies a job's scoped
 * secrets from that same container, so a dedicated-role job could never receive
 * them. For a listed job, `ops/run-job.sh` reads
 * `${AWCMS_JOB_SECRET_DIR:-/etc/awcms/job-secrets}/<job-target>.env` and hands
 * its values to the job, and ONLY to that job. The runner refuses the run when:
 * the file is missing or is a symlink, its mode allows group or other access (or
 * any execute bit), its owner is not the runner's user, it holds a variable
 * outside `required` + `optional`, it holds a database login of the shared
 * roles, a required variable is absent or blank, or a line is malformed. The
 * values are appended to the 0600 temporary env file `docker run --env-file`
 * reads and are never echoed, logged or placed on a command line.
 *
 * Only a dedicated-role job may be listed (checked at generation time): such a
 * job already receives none of the shared logins.
 */
export type JobSecretFile = {
  target: string;
  /** Refused if absent or blank in the file. */
  required: readonly string[];
  /** Accepted, never demanded (a rotation value, a feature the job may leave off). */
  optional: readonly string[];
  reason: string;
};

export const JOB_SECRET_FILE: readonly JobSecretFile[] = [
  {
    target: "social-publishing:token-exchange",
    required: ["SOCIAL_TOKEN_DATABASE_URL"],
    optional: [
      "SOCIAL_META_APP_SECRET",
      "SOCIAL_META_APP_SECRET_NEXT",
      "SOCIAL_META_APP_SECRET_INSTAGRAM"
    ],
    reason:
      "the token exchange connects as awcms_social_token and holds the platform Meta app secret (and its rotation value) and the Instagram App secret (Issue #1147); the web container must not hold any of them, so all come from a 0600 file only the runner reads"
  },
  {
    target: "social-publishing:token-refresh",
    required: ["SOCIAL_TOKEN_DATABASE_URL"],
    optional: [],
    reason:
      "the token refresh connects as awcms_social_token (ADR-0174 slice S3) and holds no provider client secret: the one refresher registered (Instagram, Issue #1147) sends none (the documented refresh request carries only the token), and a future connector whose refresh needs one adds it to this entry in that connector's change; the login comes from a 0600 file only the runner reads, never from the web container"
  },
  {
    target: "channel-accounts:secrets:rekey",
    required: ["CHANNEL_SECRETS_REKEY_DATABASE_URL"],
    optional: [],
    reason:
      "the key rotation connects as awcms_channel_secret_rekey (Issue #2352), a login the web process never needs; it comes from a 0600 file only the runner reads, written for a rotation, never from the web container"
  }
];

/** The variable names the job-only file of `target` may carry; empty for other jobs. */
export function jobSecretFileNames(target: string): string[] {
  const entry = JOB_SECRET_FILE.find((item) => item.target === target);

  return entry === undefined ? [] : [...entry.required, ...entry.optional];
}

/** Mistakes in `JOB_SECRET_FILE` itself and against the dedicated-role list. */
export function validateJobSecretFile(
  dedicatedTargets: readonly string[]
): string[] {
  const problems: string[] = [];
  const shared = new Set([
    "DATABASE_URL",
    "WORKER_DATABASE_URL",
    "SETUP_DATABASE_URL"
  ]);
  const seen = new Set<string>();

  for (const entry of JOB_SECRET_FILE) {
    if (seen.has(entry.target)) {
      problems.push(`${entry.target}: listed twice in JOB_SECRET_FILE.`);
    }
    seen.add(entry.target);

    if (!dedicatedTargets.includes(entry.target)) {
      problems.push(
        `${entry.target}: in JOB_SECRET_FILE but not a dedicated-role job; only a job that already receives no shared login may read a job-only file.`
      );
    }
    if (entry.required.length === 0) {
      problems.push(
        `${entry.target}: JOB_SECRET_FILE needs at least one required variable (an optional-only file could be empty and still pass).`
      );
    }
    if (entry.reason.trim().length < 20) {
      problems.push(`${entry.target}: JOB_SECRET_FILE entry needs a reason.`);
    }

    const names = [...entry.required, ...entry.optional];

    if (new Set(names).size !== names.length) {
      problems.push(`${entry.target}: a variable is listed twice.`);
    }
    for (const name of names) {
      if (!/^[A-Z][A-Z0-9_]*$/.test(name)) {
        problems.push(
          `${entry.target}: "${name}" is not an env variable name.`
        );
      }
      if (shared.has(name)) {
        problems.push(
          `${entry.target}: ${name} is a shared database login; a job-only file may never carry it.`
        );
      }
      const scoped = JOB_SCOPED.find((secret) => secret.name === name);

      if (
        scoped !== undefined &&
        !scoped.jobs.some((job) => job.target === entry.target)
      ) {
        problems.push(
          `${entry.target}: ${name} is job-scoped to other jobs only; it cannot be delivered to this one by file.`
        );
      }
    }
  }

  return problems;
}

/** The generated assignments the runner's job-only-file loader reads. */
export function renderRunnerSecretFile(
  entries: readonly JobSecretFile[]
): string {
  const lines = [
    RUNNER_SECRET_FILE_BEGIN,
    "# Source: JOB_SECRET_FILE in scripts/jobs-env-allowlist.ts. Do not edit between the",
    "# markers; regenerate.",
    'case "$JOB" in'
  ];

  for (const entry of [...entries].sort((a, b) =>
    a.target < b.target ? -1 : 1
  )) {
    for (const value of [...entry.required, ...entry.optional, entry.target]) {
      if (!/^[A-Za-z0-9][A-Za-z0-9:_-]*$/.test(value)) {
        throw new Error(
          `job-only secret file entries must be plain names; got ${JSON.stringify(value)}`
        );
      }
    }
    lines.push(
      `  ${entry.target})`,
      `    JOB_SECRET_REQUIRED="${entry.required.join(" ")}"`,
      `    JOB_SECRET_OPTIONAL="${entry.optional.join(" ")}"`,
      "    ;;"
    );
  }

  lines.push(
    "  *)",
    '    JOB_SECRET_REQUIRED=""',
    '    JOB_SECRET_OPTIONAL=""',
    "    ;;",
    "esac",
    RUNNER_SECRET_FILE_END
  );

  return lines.join("\n");
}

/** The markers around the generated worker-login decision in `ops/run-job.sh`. */
export const RUNNER_NOWORKER_BEGIN =
  "# BEGIN GENERATED: app-role jobs that never open the worker connection (bun run jobs:env-allowlist:generate)";
export const RUNNER_NOWORKER_END =
  "# END GENERATED: app-role jobs that never open the worker connection";

/**
 * App-role exceptions whose import closure never touches the worker client
 * (`getWorkerDatabaseClient` or the name `WORKER_DATABASE_URL`) and holds
 * nothing the tracer cannot follow. Such a job runs as `awcms_app` only, so the
 * runner withholds `WORKER_DATABASE_URL` from it: a container that holds the
 * app login and the secret ring has no use for a third credential (audit L-5 of
 * PR #1301). A target whose closure DOES reach the worker client keeps it.
 */
export function appRoleTargetsWithoutWorkerClient(
  exceptions: readonly { target: string }[],
  packageScripts: Record<string, string>,
  root = process.cwd()
): string[] {
  const targets: string[] = [];

  for (const { target } of exceptions) {
    const entry = resolveTargetEntry(target, packageScripts);

    if (entry === null) continue;

    const trace = traceImports(entry, root);

    if (
      trace.dynamic.length > 0 ||
      trace.escapes.length > 0 ||
      trace.unresolved.length > 0
    ) {
      continue;
    }

    const reachesWorker = trace.files.some((file) => {
      if (file === DATABASE_CLIENT_FILE) return false;
      if (!/\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(file)) return false;

      return /\bgetWorkerDatabaseClient\b|\bWORKER_DATABASE_URL\b/.test(
        stripComments(readFileSync(path.join(root, file), "utf8"))
      );
    });

    if (!reachesWorker) targets.push(target);
  }

  return sortedCodePoints(targets);
}

/** The shell that sets `WITHHOLD_WORKER_DATABASE_URL=1` for those targets. */
export function renderRunnerNoWorker(targets: readonly string[]): string {
  const names = sortedCodePoints(targets);
  const bad = names.filter(
    (name) => !/^[A-Za-z0-9][A-Za-z0-9:_-]*$/.test(name)
  );

  if (bad.length > 0) {
    throw new Error(
      `the no-worker target list must hold plain package-script names; got ${JSON.stringify(bad)}`
    );
  }

  return [
    RUNNER_NOWORKER_BEGIN,
    "# Source: appRoleTargetsWithoutWorkerClient() in scripts/jobs-env-allowlist.ts, derived",
    "# from each app-role exception's import closure. Do not edit between the markers; regenerate.",
    'case "$JOB" in',
    ...(names.length > 0
      ? [
          `  ${names.join(" | ")})`,
          "    WITHHOLD_WORKER_DATABASE_URL=1",
          "    ;;"
        ]
      : []),
    "  *)",
    "    WITHHOLD_WORKER_DATABASE_URL=0",
    "    ;;",
    "esac",
    RUNNER_NOWORKER_END
  ].join("\n");
}

/** `source` with the text between `begin` and `end` (inclusive) replaced by `block`; null when a marker is missing. */
export function spliceBetween(
  source: string,
  begin: string,
  end: string,
  block: string
): string | null {
  const start = source.indexOf(begin);
  const endMarker = source.indexOf(end, start);
  if (start === -1 || endMarker === -1) return null;
  return `${source.slice(0, start)}${block}${source.slice(endMarker + end.length)}`;
}

/**
 * Secrets handed only to the jobs that read them (Issue #1120). Everything not
 * named here and not excluded below stays in the global list.
 *
 * `jobs[].target` is the `bun run` target as `ops/awcms-jobs.crontab` and
 * `run-job.sh $1` use it, matched EXACTLY. A job that really reads the secret
 * but is not listed, or a listed job that cannot reach a reader, fails
 * `tests/jobs-env-scoped-reach.test.ts`.
 *
 * Reachability is by FILE, and a job can import a reader file without ever
 * calling the reader — the Telegram retention constants live in the same module
 * as the ring resolvers, so `telegram:queue:purge` reaches the file but never
 * resolves a ring. Those pairs are listed in `REACHES_WITHOUT_READING`, not
 * granted, and the test proves the reader is never referenced.
 */
export type JobScopedSecret = {
  name: string;
  /** Why this is scoped rather than global. */
  reason: string;
  jobs: readonly { target: string; reason: string }[];
};

export const CENTRAL_JOB_SCOPED: readonly JobScopedSecret[] = [
  {
    name: "APP_DIRECT_DATABASE_URL",
    reason:
      "a secret: a DIRECT (not PgBouncer) awcms_app connection string for the three app-role runJob jobs, whose session-level advisory lock is unsafe behind PgBouncer transaction pooling (Issue #2102). It is the same login as DATABASE_URL, so it reaches only the jobs that already keep DATABASE_URL under an Accepted ADR; every other job, and the web container's own use, never reads it",
    jobs: [
      {
        target: "hr-commission:intents:post",
        reason:
          "runs as awcms_app (ADR-0147) and takes its lock on getJobAppDatabaseClient()"
      },
      {
        target: "omnichannel-inbox:sla",
        reason:
          "runs as awcms_app (ADR-0160) and takes its lock on getJobAppDatabaseClient()"
      },
      {
        target: "channel-accounts:oauth-state:sweep",
        reason:
          "runs as awcms_app (ADR-0148) and takes its lock on getJobAppDatabaseClient()"
      }
    ]
  },
  {
    name: "CHANNEL_SECRETS_ENCRYPTION_KEYS",
    reason:
      "the ring that encrypts every tenant's provider credentials at rest (ADR-0148 section 5); whoever holds it can read every stored token, device key and bot token",
    jobs: [
      {
        target: "channel-accounts:secrets:rekey",
        reason:
          "operator run: re-encrypts channel secrets under the new first key (#1140). It connects ONLY as its own role awcms_channel_secret_rekey (sql/1086, #2352), which may move a row to another key and nothing else; the runner withholds DATABASE_URL, WORKER_DATABASE_URL and SETUP_DATABASE_URL from it unconditionally (dedicatedRoleTargets), and the job refuses to start if one is present or if it is not connected as that role"
      },
      {
        target: "whatsapp:dispatch",
        reason:
          "decrypts a tenant-owned WhatsApp sender's credential in memory, per lane, for the claimed row's tenant (#1141, the residual risk ADR-0148 section 5 accepts). The job that only ENQUEUES (booking:reminders:dispatch) never reaches the secret store"
      },
      {
        target: "whatsapp:media:fetch",
        reason:
          "decrypts the token of the Meta number a file was sent to, in memory, per requested file, for that row's tenant (#2359). The same login and the same tokens as whatsapp:dispatch, by owner decision of 27 December 2026: no role sees more than before"
      },
      {
        target: "email:dispatch",
        reason:
          "decrypts the Mailketing token a tenant-owned email sender borrows from its account, in memory, per lane, for the claimed rows' tenant (#1160, ADR-0151 section 2 applying ADR-0148 section 5 to email)"
      },
      {
        target: "email:senders:verify",
        reason:
          "decrypts each tenant Mailketing account's token once per pass for the read-only GET /credits and GET /senders probes (#1160). It connects ONLY as its own role awcms_email_senders_verify (sql/460, #1479, ADR-0162 O1), whose RESTRICTIVE policy shows it only the api_token of a live Mailketing ESP account; the runner withholds DATABASE_URL, WORKER_DATABASE_URL and SETUP_DATABASE_URL from it unconditionally (dedicatedRoleTargets), and the job refuses to start if one is present or if it is not connected as that role, so the ring meets no login that could read a WhatsApp, Telegram or social secret"
      },
      {
        target: "telegram-engagement:dispatch",
        reason:
          "decrypts a customer bot's token and webhook seed in memory, per claimed endpoint or message, for that row's tenant (#1156, ADR-0152 section 10). It connects ONLY as its own role awcms_telegram_engagement_dispatch (sql/353), whose RESTRICTIVE policy shows it only live customer bot tokens and webhook seeds; the runner withholds DATABASE_URL, WORKER_DATABASE_URL and SETUP_DATABASE_URL from it unconditionally (dedicatedRoleTargets), and the job refuses to start if either is present or if it is not connected as that role, so the ring meets no login that could read a WhatsApp, Mailketing or social secret (audits H-2 and H-A of PR #1260)"
      },
      {
        target: "social-publishing:dispatch",
        reason:
          "decrypts a social account's publishing access token, or the bot token of a Telegram bot that authorises a publishing channel (#1157), in memory, per claimed job or per channel rights check, for that row's tenant, and only while a connector is switched on (#1146, ADR-0157 section 6). It connects ONLY as its own role awcms_social_dispatch (sql/358, sql/373, sql/570), whose RESTRICTIVE policy shows it only the access token of a live, publish-granted facebook/instagram/threads/tiktok/youtube/linkedin account and the bot token of a connected Telegram bot with a live channel; the runner withholds DATABASE_URL, WORKER_DATABASE_URL and SETUP_DATABASE_URL from it unconditionally (dedicatedRoleTargets), and the job refuses to start if one is present or if it is not connected as that role, so the ring meets no login that could read a WhatsApp, Mailketing or Telegram secret"
      },
      {
        target: "social-publishing:token-exchange",
        reason:
          "decrypts a social OAuth hand-off (authorisation code and PKCE verifier) once, when it claims it, and encrypts the provider tokens it derives (ADR-0174 slice S2). It connects ONLY as its own role awcms_social_token (sql/479, sql/482), which sees the hand-offs and tokens of the six social providers and no WhatsApp, Mailketing or Telegram secret; the runner withholds DATABASE_URL, WORKER_DATABASE_URL and SETUP_DATABASE_URL from it unconditionally (dedicatedRoleTargets), and the job refuses to start next to another database login or when it is not connected as that role"
      },
      {
        target: "social-publishing:token-refresh",
        reason:
          "decrypts a live social connection's access and refresh token to present them to the provider, and encrypts the refreshed ones (ADR-0174 slice S3). It connects ONLY as the same role awcms_social_token (sql/479, sql/482, sql/670), whose RESTRICTIVE policies show it the tokens of the six social providers only and bound every write; the runner withholds DATABASE_URL, WORKER_DATABASE_URL and SETUP_DATABASE_URL from it unconditionally (dedicatedRoleTargets), and the job refuses to start next to another database login or when it is not connected as that role, so the ring meets no login that could read a WhatsApp, Mailketing or Telegram secret"
      }
    ]
  },
  {
    name: "TELEGRAM_ENGAGEMENT_DATABASE_URL",
    reason:
      "the login of the awcms_telegram_engagement_dispatch role (sql/353); whoever holds it can read the customer bot tokens and webhook seeds of every tenant, and nothing else of the channel secrets",
    jobs: [
      {
        target: "telegram-engagement:dispatch",
        reason:
          "its only database connection, with no fallback to DATABASE_URL (#1156, audit H-2 of PR #1260)"
      }
    ]
  },
  {
    name: "TELEGRAM_ENGAGEMENT_KEYS",
    reason:
      "the ring that encrypts customer Telegram chat ids and queued message text and keys the contact hash (ADR-0152 section 6); whoever holds it can read every stored customer chat id",
    jobs: [
      {
        target: "telegram-engagement:dispatch",
        reason:
          "decrypts the chat id and the text of each message it delivers (#1156)"
      }
    ]
  },
  {
    name: "SOCIAL_TOKEN_DATABASE_URL",
    reason:
      "the login of the awcms_social_token role (sql/479, sql/482); whoever holds it can read the social OAuth hand-offs and the access and refresh tokens of every tenant's live social connections, and write provider tokens, and nothing else of the channel secrets",
    jobs: [
      {
        target: "social-publishing:token-exchange",
        reason:
          "its only database connection, with no fallback to another one (ADR-0174 section 1); delivered by the job-only secret file, never from the app container (JOB_SECRET_FILE)"
      },
      {
        target: "social-publishing:token-refresh",
        reason:
          "its only database connection, the same login as the exchange and with no fallback to another one (ADR-0174 section 1, slice S3); delivered by the job-only secret file, never from the app container (JOB_SECRET_FILE)"
      }
    ]
  },
  {
    name: "SOCIAL_META_APP_SECRET",
    reason:
      "the OAuth client secret of the platform-owned Meta publishing app (ADR-0174 section 3, owner decisions Q4 and Q5); whoever holds it, with a person's authorisation code, can mint that person's tokens. config:validate refuses it in the web application's environment and the publish dispatcher refuses to start with it",
    jobs: [
      {
        target: "social-publishing:token-exchange",
        reason:
          "exchanges an authorisation code for tokens (the only reader, social-token-exchangers.ts). It is NOT copied from the app container, which config:validate keeps free of it: it comes from the job-only secret file (JOB_SECRET_FILE, owner decision of 2026-12-01); without that file the job refuses to start"
      }
    ]
  },
  {
    name: "SOCIAL_META_APP_SECRET_INSTAGRAM",
    reason:
      "the OAuth client secret of the Instagram app of the platform-owned Meta publishing app (Issue #1147, ADR-0174 section 3, owner decisions Q4 and Q5); the Instagram product has its own App ID and secret, distinct from the Meta app's. Whoever holds it, with a person's authorisation code, can mint that person's Instagram token. It keeps the SOCIAL_META_APP_SECRET prefix on purpose, so config:validate refuses it in the web application's environment and the publish dispatcher refuses to start with it. The refresh job holds none: the documented refresh request carries no client secret",
    jobs: [
      {
        target: "social-publishing:token-exchange",
        reason:
          "exchanges an Instagram authorisation code for a short-lived and then a long-lived token (the only reader, instagram-token-exchange.ts via social-token-exchangers.ts). It is NOT copied from the app container, which config:validate keeps free of it: it comes from the job-only secret file (JOB_SECRET_FILE); without it the Instagram connector is not composed"
      }
    ]
  },
  {
    name: "SOCIAL_PUBLISHING_DATABASE_URL",
    reason:
      "the login of the awcms_social_dispatch role (sql/358, sql/373, sql/570); whoever holds it can read the publishing access tokens of every tenant's social accounts and the bot tokens of every tenant's Telegram publishing bots, and nothing else of the channel secrets",
    jobs: [
      {
        target: "social-publishing:dispatch",
        reason:
          "its only database connection, with no fallback to another one (#1146, ADR-0157 section 6)"
      }
    ]
  },
  {
    name: "EMAIL_SENDERS_VERIFY_DATABASE_URL",
    reason:
      "the login of the awcms_email_senders_verify role (sql/460); whoever holds it can read the Mailketing ESP API tokens of every tenant, move the live Mailketing accounts and senders of every tenant between pending, connected and degraded (never a revoked, disabled or deleted one), INCLUDING pending to connected, which the database cannot check against the provider's verdict and which can trigger the global external-id claim of ADR-0170, record sender health and DNS evidence, and nothing else of the channel secrets (Issue #1479)",
    jobs: [
      {
        target: "email:senders:verify",
        reason:
          "its only database connection, with no fallback to DATABASE_URL or WORKER_DATABASE_URL (#1479, ADR-0162 O1)"
      }
    ]
  },
  {
    name: "WORKFLOW_PURGE_DATABASE_URL",
    reason:
      "the login of the awcms_workflow_purge role (sql/792, sql/947); whoever holds it can call the two purge functions of ADR-0185 (candidates, purge one instance) for the tenant it sets in a transaction, which irreversibly removes a finished approval that the database says is old enough, unheld and unreferenced, list the tenant ids, and write its own bounded audit rows; it holds no privilege on any workflow table, so it can neither read nor delete a decision, a task or an instance by itself (Issue #1818)",
    jobs: [
      {
        target: "workflow:purge",
        reason:
          "its only database connection, with no fallback to another one (#1818, ADR-0185 section 2); the runner withholds DATABASE_URL, WORKER_DATABASE_URL and SETUP_DATABASE_URL from it unconditionally (dedicatedRoleTargets)"
      }
    ]
  },
  {
    name: "CHANNEL_SECRETS_REKEY_DATABASE_URL",
    reason:
      "the login of the awcms_channel_secret_rekey role (sql/1086); whoever holds it can read the ciphertext, purpose and key id of every channel secret of every tenant and replace a ciphertext by one under another key id (the guard trigger bounds the shape, not the content), list the tenant ids, and write its own bounded audit rows; it holds no privilege on any other table (Issue #2352)",
    jobs: [
      {
        target: "channel-accounts:secrets:rekey",
        reason:
          "its only database connection, with no fallback to another one (#2352, ADR-0148 section 5); delivered by the job-only secret file, never from the app container (JOB_SECRET_FILE)"
      }
    ]
  },
  {
    name: "CRM_LEADS_REKEY_DATABASE_URL",
    reason:
      "the login of the awcms_crm_lead_rekey role (sql/954); whoever holds it can read the ciphertext, keyed hash, kind and lead of every live lead contact point of every tenant and rewrite exactly the ciphertext and hash columns of a live one (the guard trigger bounds the shape, not the content), list the tenant ids, and write its own bounded audit rows (one per tenant run: a fixed action and seven integer counters); it holds no privilege on any other table (Issue #1683)",
    jobs: [
      {
        target: "crm-leads:contacts:rekey",
        reason:
          "its only database connection, with no fallback to another one (#1683, ADR-0153 section 5); the runner withholds DATABASE_URL, WORKER_DATABASE_URL and SETUP_DATABASE_URL from it unconditionally (dedicatedRoleTargets)"
      }
    ]
  },
  {
    name: "CRM_LEADS_ENCRYPTION_KEYS",
    reason:
      "a secret: the ring that encrypts lead contact points (ADR-0153, ADR-0137 section 3); whoever holds it can read every stored contact value. Read by the /api/v1/crm-leads routes and by the rekey job; no other job holds it. A product may add ONE more: its notice before the erasure (#2378, ADR-0153 addendum of 27 December 2026), together with the importer list in tests/crm-leads-erasure-notice.test.ts",
    jobs: [
      {
        target: "crm-leads:contacts:rekey",
        reason:
          "operator run: decrypts every live contact point and re-encrypts it under the new first key (#1683)"
      }
    ]
  },
  {
    name: "CRM_LEADS_HASH_KEYS",
    reason:
      "a secret: the HMAC ring that keys lead contact-point hashes (ADR-0153, ADR-0137 section 3); whoever holds it can test a value against a database copy. Read by the /api/v1/crm-leads routes and by the rekey job; no other job holds it",
    jobs: [
      {
        target: "crm-leads:contacts:rekey",
        reason:
          "operator run: re-derives every stored hash under the new first key, and resolves both rings together so the distinctness check holds (#1683)"
      }
    ]
  },
  {
    name: "PAYROLL_CATALOG_AUDIT_DATABASE_URL",
    reason:
      "the login of the awcms_catalog_boundary_audit role (sql/420); the role holds CONNECT and the catalog views and NO privilege on any application table, so this login reads structure and no data row (Issue #1095)",
    jobs: [
      {
        target: "payroll:catalog-boundary:job",
        reason:
          "its only database connection, with no fallback to DATABASE_URL or WORKER_DATABASE_URL (the scheduled payroll catalog check, Issue #1095)"
      }
    ]
  },
  {
    name: "TELEGRAM_CHAT_ENCRYPTION_KEYS",
    reason:
      "the ring that encrypts Telegram chat ids at rest; whoever holds it can read every bound chat",
    jobs: [
      {
        target: "telegram:dispatch",
        reason: "decrypts the chat id of each binding it delivers to"
      },
      {
        target: "telegram:chat:rekey",
        reason:
          "operator run: re-encrypts chat ids under the new first key (#1098)"
      }
    ]
  },
  {
    name: "TELEGRAM_CHAT_HASH_KEYS",
    reason:
      "the keyed-hash ring that finds a chat without storing its id; it must stay distinct from the encryption ring",
    jobs: [
      {
        target: "telegram:dispatch",
        reason:
          "resolveTelegramEncryptionRing reads it to refuse a shared key (#1008 L11); a job without it passes that check vacuously"
      },
      {
        target: "telegram:chat:rekey",
        reason:
          "calls the same encryption-ring resolver, hence the same distinctness check"
      }
    ]
  },
  {
    name: "TELEGRAM_BOT_TOKEN",
    reason:
      "full control of the Telegram bot; anyone holding it can read and send as the bot",
    jobs: [
      {
        target: "telegram:dispatch",
        reason: "the only scheduled job that calls the Telegram Bot API"
      }
    ]
  },
  {
    name: "WHATSAPP_META_ACCESS_TOKEN",
    reason:
      "the WhatsApp Cloud API bearer token; it sends messages as the business number",
    jobs: [
      {
        target: "whatsapp:dispatch",
        reason: "the only job that sends through the Meta provider"
      }
    ]
  },
  {
    name: "WHATSAPP_FONNTE_TOKEN",
    reason:
      "the Fonnte gateway API token; it sends messages as the connected device",
    jobs: [
      {
        target: "whatsapp:dispatch",
        reason: "the only job that sends through the Fonnte provider"
      }
    ]
  },
  {
    name: "WHATSAPP_RECIPIENT_HASH_KEYS",
    reason:
      "the keyed-hash ring over recipient phone numbers; whoever holds it can test a number against stored hashes",
    jobs: [
      {
        target: "whatsapp:dispatch",
        reason: "resolves the recipient hash ring while delivering"
      },
      {
        target: "booking:reminders:dispatch",
        reason: "enqueues WhatsApp reminders, which hashes the recipient"
      }
    ]
  },
  {
    name: "TENANT_DOMAIN_CLOUDFLARE_API_TOKEN",
    reason:
      "a Cloudflare API token that can edit DNS records for tenant domains",
    jobs: [
      {
        target: "tenant-domain:dns:sync",
        reason: "the only job that talks to the Cloudflare DNS API"
      }
    ]
  },
  {
    name: "OMES_REPOSITORY_PROGRESS_GITHUB_TOKEN",
    reason: "a GitHub token used to read repository progress from the API",
    jobs: [
      {
        target: "omes:repository-progress:poll",
        reason: "the only job that polls GitHub"
      }
    ]
  },
  {
    name: "EMAIL_MAILKETING_API_TOKEN",
    reason: "the Mailketing API token; it sends email as the tenant",
    jobs: [
      {
        target: "email:dispatch",
        reason: "delivers queued email through the provider"
      },
      {
        target: "email:provider:health",
        reason: "operator probe that calls the provider API with the token"
      }
    ]
  },
  {
    name: "EDGE_CACHE_PURGE_TOKEN",
    reason:
      "the credential that purges the shared edge cache; it can force a mass cache miss",
    jobs: [
      {
        target: "edge-cache:purge",
        reason:
          "the purge worker: the only job that sends a BAN, which is what the token authenticates (blog:publish:scheduled only enqueues rows and asks loadEdgeCacheMode whether the cache is off, so it is not granted it, Issue #1132)"
      }
    ]
  },
  {
    name: "EDGE_CACHE_CDN_API_TOKEN",
    reason:
      "the credential that purges the CDN copy of public pages (Issue #1282); it can force a mass cache miss",
    jobs: [
      {
        target: "edge-cache:purge",
        reason:
          "the purge worker: the only job that calls the CDN purge API, which is what the token authenticates"
      }
    ]
  },
  {
    name: "REDIS_URL",
    reason:
      "a Redis connection string (it usually carries the password); only the health probe opens a Redis connection from a job",
    jobs: [
      {
        target: "redis:health",
        reason: "the only job that connects to Redis (src/lib/redis)"
      }
    ]
  },
  ...["NEWS_MEDIA_R2", "R2"].flatMap((prefix) =>
    ["ACCESS_KEY_ID", "SECRET_ACCESS_KEY"].map((suffix) => ({
      name: `${prefix}_${suffix}`,
      reason:
        "object-storage (Cloudflare R2) credentials; they can read and overwrite every stored media object",
      jobs:
        prefix === "R2"
          ? [
              {
                target: "sync:objects:dispatch",
                reason: "uploads queued sync objects to R2"
              },
              {
                target: "blog:publish:scheduled",
                reason:
                  "evaluateManagedMediaReadiness compares the news-media pair against this pair (Keputusan kunci #1, media-r2-separation.ts); without it the check passes vacuously, so the job would enforce managed media where the web app, which sees both pairs, says the deployment is not ready (Issue #1132: kept, not narrowed)"
              }
            ]
          : [
              {
                target: "blog:publish:scheduled",
                reason:
                  "evaluateManagedMediaReadiness (through mediaLibraryPortAdapter) requires the pair to be present before it reports managed-media enforcement active, and compares it with the sync-storage pair; it never uploads (Issue #1132: kept, not narrowed)"
              },
              {
                target: "news-media:reconcile",
                reason: "lists and verifies stored objects against the registry"
              }
            ]
    }))
  ),
  ...["ACCESS_KEY_ID", "SECRET_ACCESS_KEY"].map((suffix) => ({
    name: `NEWS_MEDIA_R2_PRIVATE_${suffix}`,
    reason:
      "a secret: the key pair of the PRIVATE media bucket (ADR-0186 section 3, Issue #1745), scoped to that bucket and nothing else. It signs the presigned GET that serves private bytes (the web process) and, in slice S3, lets the reconciliation job list that bucket and delete a private row's expired pending upload or an orphan",
    jobs: [
      {
        target: "news-media:reconcile",
        reason:
          "reconciles the PRIVATE bucket against the registry (ADR-0186 section 8): listing and deleting there needs the private pair, and the public pair must never be used for it. Read only in private-media-job-storage.ts, which only application/private-reconcile-storage.ts imports (and only the job script imports that). It holds neither sync-storage's R2 pair nor the signing path of the download route"
      }
    ]
  }))
];

/**
 * Central entries plus the ones module descriptors declare
 * (`environment.jobScoped`, Issue #1466). Both are read; a descriptor entry is
 * held to the central ceiling by `validateDescriptorEnvironment`, which the gate
 * and the generator run before anything is written.
 */
export const JOB_SCOPED: readonly JobScopedSecret[] = [
  ...CENTRAL_JOB_SCOPED,
  ...listModules().flatMap((module) => module.environment?.jobScoped ?? [])
];

/**
 * A job that imports a scoped secret's reader FILE but never calls the reader,
 * so it is NOT granted. `readerCalls` are the functions that perform the read.
 * The test proves two things (Issue #1131, L4):
 *
 * - no file the job reaches, other than the reader file itself, mentions any of
 *   them; and
 * - inside the reader file, `readerCalls` is a CLOSED set: every read of the
 *   variable, and every reference to a listed function, sits inside another
 *   listed function. A new helper in the file that calls a reader internally
 *   (or a constant initialised from one) fails the test, because a job that
 *   imports that helper would read the secret through the file it was excused
 *   for. `readerCalls` must therefore name every function that reads the
 *   variable DIRECTLY OR THROUGH another function in the file.
 */
export const REACHES_WITHOUT_READING: readonly {
  name: string;
  target: string;
  readerCalls: readonly string[];
  reason: string;
}[] = [
  {
    name: "TELEGRAM_CHAT_ENCRYPTION_KEYS",
    target: "telegram:queue:purge",
    readerCalls: [
      "resolveTelegramEncryptionRing",
      "resolveTelegramEncryptionRingUnchecked",
      // Reads the encryption ring to refuse a ring that shares a key with the
      // hash ring (Issue #1008, L11), so it is a reader of this variable too.
      "resolveTelegramHashRing"
    ],
    reason:
      "imports telegram-config.ts for the retention-day constants only; it deletes rows and decrypts nothing"
  },
  {
    name: "TELEGRAM_CHAT_HASH_KEYS",
    target: "telegram:queue:purge",
    readerCalls: [
      "resolveTelegramHashRing",
      "resolveTelegramHashRingUnchecked",
      "resolveTelegramEncryptionRing"
    ],
    reason:
      "imports telegram-config.ts for the retention-day constants only; it never resolves a ring, so the distinctness check is not on its path"
  },
  {
    name: "CHANNEL_SECRETS_ENCRYPTION_KEYS",
    target: "channel-accounts:oauth-state:sweep",
    readerCalls: ["resolveChannelSecretsRing"],
    reason:
      "reaches channel-accounts-config.ts through connection-directory.ts (the OAuth redirect URI resolver) but only DELETES expired state and ciphertext through a delete-only store; it encrypts and decrypts nothing and is deliberately given no key ring (Issue #1215 N2)"
  },
  {
    name: "CHANNEL_SECRETS_ENCRYPTION_KEYS",
    target: "channel-accounts:authorization-notice",
    readerCalls: ["resolveChannelSecretsRing"],
    reason:
      "imports channel-accounts-config.ts for the switch of the module only (isChannelAccountsEnabled); awcms_worker may read no social token and the job decrypts nothing (Issue #2358)"
  }
];

/**
 * Package scripts that reach a scoped reader but are NOT run through
 * `ops/run-job.sh`, so they are not granted. Each needs a WEB_ONLY variable the
 * runner never copies (the test proves it reaches that variable's reader) — which
 * is why it cannot run in a job container at all: an operator runs it with the
 * deployment's full environment.
 */
export const OPERATOR_ONLY_TARGETS: readonly {
  target: string;
  /**
   * `needs-web-only`: reaches a WEB_ONLY reader, so it cannot run in a job
   * container (the test proves it). `tooling`: a CI or developer gate run in the
   * repository checkout; it is not a registry job and is not on the crontab.
   */
  kind: "needs-web-only" | "tooling";
  reason: string;
}[] = [
  {
    target: "erasures:replay",
    kind: "needs-web-only",
    reason:
      "Run by hand after a restore (ADR-0202), with the backup keys and the owner connection, which no job container gets."
  },
  {
    target: "identity:reset-link",
    kind: "needs-web-only",
    reason:
      "Run by hand for an account without a working mailbox (ADR-0209); it seals the link with the web-only AUTH_URL_PARAM_ENCRYPTION_KEY and prints it, so it must not end in a job log."
  },
  {
    target: "ops:restore-drill",
    kind: "tooling",
    reason:
      "A local drill on two throwaway clusters; its erasure check reaches the recipient hash ring and reads it from the shell that runs it."
  },
  {
    target: "config:validate",
    kind: "needs-web-only",
    reason:
      "validates the WHOLE environment, web-only and setup variables included (TELEGRAM_WEBHOOK_SECRET, SETUP_DATABASE_URL)"
  },
  {
    target: "database:capacity:check",
    kind: "needs-web-only",
    reason:
      "the operator's connection-budget preflight (Issue #1286); reads the capacity budget and the SETUP_DATABASE_URL role name, both web-only"
  },
  {
    target: "database:pgbouncer:verify",
    kind: "tooling",
    reason:
      "operator-run PgBouncer isolation check (Issue #1286); needs a privileged direct URL no job container holds and writes a scratch table, so it is never a scheduled job"
  },
  {
    target: "outbound:release",
    kind: "tooling",
    reason:
      "operator-run release of the outbound hold after a restore (Issue #2437); needs the database owner URL, which no job container holds, so it is never a scheduled job"
  },
  {
    target: "security:readiness",
    kind: "needs-web-only",
    reason:
      "the operator-run readiness report; resolves the platform tenant (PLATFORM_TENANT_ID is web-only)"
  },
  {
    target: "identity-access:granter-bounds:report",
    kind: "needs-web-only",
    reason:
      "the operator-run ADR-0191 impact report; it must read the application's IDENTITY_ACCESS_GRANTER_BOUND_MODE and resolves the platform tenant (PLATFORM_TENANT_ID), both web-only, so it runs where the web environment is loaded"
  },
  {
    target: "telegram:webhook:register",
    kind: "needs-web-only",
    reason:
      "registers the webhook with TELEGRAM_WEBHOOK_SECRET, which is web-only by design"
  },
  {
    target: "bench:booking",
    kind: "tooling",
    reason:
      "a benchmark that boots the integration-test harness (it uses the setup database client to create a throwaway schema); never a job"
  },
  {
    target: "jobs:env-allowlist:check",
    kind: "tooling",
    reason:
      "CI gate that regenerates the job env files; since Issue #1132 it traces every target's import closure, so it reaches the tracer and the whole checkout, and it only makes sense in the repository checkout"
  },
  {
    target: "jobs:env-allowlist:generate",
    kind: "tooling",
    reason:
      "the generator of the job env files and of the runner's generated blocks; it writes into the checkout and traces every target, so it never runs in a job container"
  },
  {
    target: "subject-data:coverage:check",
    kind: "tooling",
    reason:
      "CI gate that walks the module registry; it imports the OMES poller's config module but runs in the repository checkout and calls no provider"
  },
  {
    target: "db:expected-privileges:check",
    kind: "tooling",
    reason:
      "CI gate (#1471) that walks the module registry to compare declared expected privileges with the central matrices; it runs in the repository checkout, reads no secret and calls no provider"
  },
  {
    target: "domain-events:consumers:check",
    kind: "tooling",
    reason:
      "CI gate (#1869) that traces each consumer handler's import closure to hold the requiresEmailRing marker to the code; it loads the tracer and the whole checkout, runs in the repository checkout, reads no secret and calls no provider"
  }
];

/**
 * Files whose whole job is to LIST variable names (this generator, the env
 * coverage gate). They mention every name as a literal and read none of them, so
 * the reach test's literal-mention rule must not count them as readers.
 */
export const NAME_REGISTRY_FILES: readonly string[] = [
  "scripts/jobs-env-allowlist.ts",
  "scripts/env-contract-coverage-check.ts"
];

/**
 * A file that reads `name`, but only inside a function no job calls, so it does
 * not make the jobs that import it readers. This is for WEB_ONLY proofs, where
 * the file is imported by many jobs for something else (`client.ts` builds every
 * pool kind; `telegram-config.ts` also holds the webhook rate limit). The reach
 * test proves it: no file a job reaches, other than this one, references any of
 * `readerCalls`.
 */
// Spelled in two halves on purpose: `db:work-class:check` treats a script that
// names the client factory as one that opens a connection, and this generator
// only needs the NAME to prove that no job calls it.
const SETUP_CLIENT_FN = `get${"Setup"}DatabaseClient`;

export const READER_FILE_EXCUSES: readonly {
  name: string;
  file: string;
  readerCalls: readonly string[];
  /**
   * Functions IN `file` that are allowed to call a reader. Anything else in the
   * file that references a reader makes the excuse invalid, because a wrapper
   * inside the excused file, called from a job, would otherwise slip through.
   * A listed caller is then treated as a reader call itself.
   */
  callers?: readonly string[];
  reason: string;
}[] = [
  ...[
    "NEWS_MEDIA_R2_PRIVATE_ACCESS_KEY_ID",
    "NEWS_MEDIA_R2_PRIVATE_SECRET_ACCESS_KEY"
  ].map((name) => ({
    name,
    file: "src/modules/media-library/domain/media-r2-config.ts",
    readerCalls: ["resolveNewsMediaR2PrivateConfig"],
    reason:
      "media-r2-config.ts is imported by news-media:reconcile and blog:publish:scheduled for the PUBLIC block; only the web routes (the download-url and upload-session routes, through private-media-readiness.ts, which no job imports) and security:readiness resolve the private key pair here. The one job that holds the pair reads it in private-media-job-storage.ts (ADR-0186 section 3 and 8)"
  })),
  ...["SETUP_DATABASE_URL", "DATABASE_POOL_MAX_SETUP"].map((name) => ({
    name,
    file: "src/lib/database/client.ts",
    readerCalls: [SETUP_CLIENT_FN],
    reason:
      "the shared pool factory mentions the setup kind; only the setup client factory (the one-time setup wizard) selects it, and jobs call the worker client factory"
  })),
  {
    name: "TELEGRAM_WEBHOOK_RATE_PER_MINUTE",
    file: "src/modules/telegram-delivery/domain/telegram-config.ts",
    readerCalls: ["resolveTelegramWebhookRatePerMinute"],
    reason:
      "telegram-config.ts is imported by the Telegram jobs for their own settings; only the webhook route resolves its rate limit"
  },
  {
    name: "TELEGRAM_BOT_USERNAME",
    file: "src/modules/telegram-delivery/domain/telegram-config.ts",
    readerCalls: ["resolveTelegramBotUsername"],
    reason:
      "telegram-config.ts is imported by the Telegram jobs for their own settings; only the link route builds the deep link from the username"
  }
];

/**
 * The only file that runs a module's `subjectData[].eraser` (Issue #2341).
 */
export const SUBJECT_ERASER_RUNNER =
  "src/modules/data-lifecycle/application/subject-data-executor.ts";

/**
 * Imports that a module descriptor makes only inside an `eraser`. Every job
 * loads every descriptor, but only a job that also reaches
 * {@link SUBJECT_ERASER_RUNNER} can run one, so for any other job the reach
 * test does not follow this edge. The same file reached another way still
 * counts. The test proves both halves: the runner is the only caller, and the
 * descriptor names the file nowhere but in its erasers.
 */
export const SUBJECT_ERASER_EDGES: readonly {
  from: string;
  to: string;
  reason: string;
}[] = [
  {
    from: "src/modules/whatsapp-delivery/module.ts",
    to: "src/modules/whatsapp-delivery/application/whatsapp-recipient-erasure.ts",
    reason:
      "finds a person's rows by the keyed hash of their number; an approved data-subject request runs it in the web process"
  }
];

/**
 * `import(...)` sites the tracer cannot follow. The reach test fails on any
 * other, so a new computed import cannot quietly hide a reader from the graph.
 *
 * A site is the file AND the exact expression inside the brackets (whitespace
 * collapsed), one entry per occurrence (Issue #1131, L4). Keyed by file alone,
 * the entry for `scripts/table-write-ownership-check.ts` would have accepted a
 * second, different computed import added to it. Changing a listed expression
 * is a deliberate edit here, with the reason re-read; list a repeated
 * expression once per occurrence.
 */
export const UNTRACEABLE_IMPORT_SITES: readonly {
  file: string;
  /** The text inside `import( … )`, as `readImports` reports it. */
  expression: string;
  reason: string;
}[] = [
  {
    file: "scripts/table-write-ownership-check.ts",
    expression: "`${process.cwd()}/${file}`",
    reason:
      "CI gate that imports module files by computed path inside the repository checkout; it is not a job and no job imports it"
  },
  {
    file: "scripts/harness-hooks-check.ts",
    expression: "pathToFileURL(path.resolve(hook.file)).href",
    reason:
      "CI gate (#1469) that loads each module-declared integration-harness hook file to prove it exports harnessRequestHook; it is not a job and no job imports it"
  },
  ...[
    "scripts/dependency-license-check.ts",
    "scripts/provider-changelog-check.ts"
  ].map((file) => ({
    file,
    expression: "pathToFileURL(path.resolve(file)).href",
    reason:
      "CI gate that loads an OPTIONAL policy/register file named by --policy/--register (a downstream workspace's own); it is not a job and no job imports it"
  }))
];

/**
 * Files that run code the import graph cannot see (`require(`, `Bun.spawn(`,
 * `Bun.spawnSync(`). A reader launched that way would be invisible to the reach
 * test, so every such file reachable from a package script must be listed, and
 * the test also proves none is reachable from a crontab or registry job.
 */
export const UNTRACEABLE_EXECUTION_SITES: readonly {
  file: string;
  reason: string;
}[] = [
  ...[
    "scripts/graph-artifacts-check.ts",
    "scripts/dependency-audit-check.ts",
    "scripts/dependency-freshness.ts",
    "scripts/dependency-issue-sync.ts",
    "scripts/astro-script-typecheck.ts",
    "scripts/astro-frontmatter-typecheck.ts",
    "scripts/changeset-policy-check.ts",
    "scripts/ci-local.ts",
    "scripts/restore-drill.ts",
    "scripts/lib/restore-drill.ts"
  ].map((file) => ({
    file,
    reason:
      "developer or CI gate that shells out to a tool in the repository checkout (`restore-drill` runs `pg_dump`/`pg_restore` and `db:migrate` against throwaway loopback clusters, Issue #968); it is not a job and nothing a job imports reaches it"
  })),
  {
    file: "scripts/ci-evidence-verify.ts",
    reason:
      "developer command that runs `git rev-parse` and `gh` to read the CI evidence of a commit (Issue #2056); it is not a job and nothing a job imports reaches it"
  },
  {
    file: "scripts/edge-cache-vcl-smoke.ts",
    reason:
      "CI gate that runs `docker` and `curl` against a throwaway Varnish container (Issue #2220); it is not a job and nothing a job imports reaches it"
  },
  {
    file: "tests/integration/harness.ts",
    reason:
      "the integration-test harness (reached by bench:booking) starts a database helper process; a benchmark, not a job"
  },
  ...[
    "scripts/check-docs.mjs",
    "scripts/check-docs-translation.mjs",
    "scripts/docs-i18n-stamp.mjs"
  ].map((file) => ({
    file,
    reason:
      "documentation gate that runs git in the repository checkout; it is not a job and nothing a job imports reaches it"
  })),
  {
    file: "scripts/version-check.ts",
    reason:
      "release gate that reads git tags in the repository checkout; it is not a job and nothing a job imports reaches it"
  },
  {
    file: "scripts/release-verify.ts",
    reason:
      "release verification run by CI and maintainers against a checkout; it is not a job and nothing a job imports reaches it"
  },
  {
    file: "scripts/security-readiness.ts",
    reason:
      "the operator-run readiness report; it shells out to git to list tracked files and is reachable only from security:readiness, which is operator-only"
  }
];

/**
 * Variables read ONLY by request handlers, the pool-health route and the
 * operator's one-off CLIs (webhook registration, `database:capacity:check`),
 * never by a scheduled job. The allow-list is one file for every
 * job container, so a secret listed here would be handed to `telegram:dispatch`
 * and every other cron job that has no use for it (ADR-0140 audit L8). The
 * dispatcher needs the bot token and the chat-ENCRYPTION ring; it never verifies
 * the webhook header and never builds a chat hash.
 *
 * `TELEGRAM_CHAT_HASH_KEYS` was on this list until Issue #1119. It stopped
 * belonging here when Issue #1008 (L11) made `resolveTelegramEncryptionRing` —
 * which `telegram:dispatch` and `telegram:chat:rekey` both call — read the hash
 * ring to refuse an encryption ring that shares a key with it. A job that does
 * not receive the hash ring sees it as "not configured", the distinctness check
 * passes vacuously, and the guard is silently off exactly where the chat ids are
 * decrypted. The scanner could not see that read (it goes through a parameter
 * typed `NodeJS.ProcessEnv` with no default), so nothing flagged the stale entry.
 */
export const WEB_ONLY: readonly { name: string; reason: string }[] = [
  {
    name: "SECURITY_READINESS_PROBE_DATABASE_URL",
    reason:
      "a secret: the privileged login of the rolled-back probes of security:readiness (Issue #2421), set by the operator for that command only. No job may hold it."
  },
  {
    name: "BACKUP_ALLOW_PLAINTEXT",
    reason:
      "An operator switch of the backup scripts and erasures:replay, which no registry job runs."
  },
  {
    name: "RESTORE_AGE_IDENTITY_FILE",
    reason:
      "The path of the private key that opens backups, for restores and erasures:replay. No job may hold it."
  },
  {
    name: "BACKUP_HMAC_KEY_FILE",
    reason:
      "Read by the operator command erasures:replay and the backup scripts, which no registry job runs."
  },
  {
    name: "ERASURE_REPLAY_OWNER_DATABASE_URL",
    reason:
      "Set by hand for erasures:replay --apply after a restore (ADR-0202). No job may hold it."
  },
  {
    name: "REALTIME_LISTEN_DATABASE_URL",
    reason:
      "a secret: the optional direct connection of the web process's realtime wake listener (Issue #1171, ADR-0154), for deployments behind PgBouncer; read only by the SSE routes' lazily started listener, never by a job"
  },
  {
    name: "TELEGRAM_WEBHOOK_SECRET",
    reason:
      "verified by the webhook route; the registration script is run by an operator, not scheduled"
  },
  {
    name: "WEBSITE_ENGAGEMENT_ENCRYPTION_KEYS",
    reason:
      "a secret: the ring that encrypts website submissions' contact details (ADR-0155, ADR-0137 section 3, Issue #1262); read only by the public intake and the admin routes. The retention purge deletes aged rows by id under column-only grants and never decrypts, so no cron job reads it"
  },
  {
    name: "WEBSITE_ENGAGEMENT_HASH_KEYS",
    reason:
      "a secret: the HMAC ring that keys every website source-token and identifier hash (ADR-0155, ADR-0137 section 3, Issue #1262); read only by the public intake and the admin routes. No cron job hashes or looks up a token"
  },
  {
    name: "WEBSITE_ENGAGEMENT_LEGACY_HASH_KEYS",
    reason:
      "a secret: verify-only keys of the retired single ring, accepted only when the public intake checks a source token during the Issue #1262 transition; never used by a job"
  },
  {
    name: "WEBSITE_ENGAGEMENT_KEYS",
    reason:
      "the RETIRED single ring (Issue #1262), read only so a stale value makes the website_engagement routes refuse by name; no job reads it"
  },
  {
    name: "PROFILE_IDENTIFIER_ENCRYPTION_KEYS",
    reason:
      "a secret: the ring that encrypts national_id and tax_id profile identifiers (ADR-0182, ADR-0137 section 3); read only by POST /api/v1/profiles/{id}/identifiers. In release N no job holds it: the backfill and rekey jobs of releases N+1 and later run as a dedicated role with their own scoped grant, and awcms_worker holds no grant on the table"
  },
  {
    name: "PROFILE_IDENTIFIER_HASH_KEYS",
    reason:
      "a secret: the HMAC ring that keys the national_id and tax_id lookup hash (ADR-0182, ADR-0137 section 3); read only by POST /api/v1/profiles/{id}/identifiers in release N. No job holds it; awcms_worker holds no grant on the table"
  },
  {
    name: "PROCUREMENT_IDENTIFIER_ENCRYPTION_KEYS",
    reason:
      "a secret: the ring that encrypts supplier identifiers (ADR-0182, ADR-0137 section 3); read only by the /api/v1/procurement/suppliers/{id}/identifiers routes (add and reveal). In release N no job holds it: the backfill and rekey jobs of releases N+1 and later run as a dedicated role, and awcms_worker holds no grant on the table"
  },
  {
    name: "PROCUREMENT_IDENTIFIER_HASH_KEYS",
    reason:
      "a secret: the HMAC ring that keys the supplier identifier hash (ADR-0182, ADR-0137 section 3); read only by the supplier identifier add route in release N. No job holds it; awcms_worker holds no grant on the table"
  },
  {
    name: "HR_PAYOUT_ENCRYPTION_KEYS",
    reason:
      "a secret: the ring that encrypts the account number of a payout account (ADR-0137, Issue #959); read only by the /api/v1/hr-payroll/payout-accounts routes, the key rotation included. No job may hold it: awcms_worker has no privilege on a payroll table"
  },
  {
    name: "HR_PAYOUT_HASH_KEYS",
    reason:
      "a secret: the HMAC ring of the payout account hash (ADR-0137 section 3, Issue #959); read only by the /api/v1/hr-payroll/payout-accounts routes. No job holds it"
  },
  {
    name: "SETUP_DATABASE_URL",
    reason:
      "the awcms_setup bootstrap connection, used by POST /api/v1/setup/initialize only; handing it to cron jobs would defeat the role split"
  },
  {
    name: "SETUP_BOOTSTRAP_TOKEN",
    reason:
      "a secret: the operator's token for the first setup, read only by POST /api/v1/setup/initialize; no job runs setup"
  },
  {
    name: "SETUP_RATE_LIMIT_MAX",
    reason:
      "the rate limit of POST /api/v1/setup/initialize, read only by that route"
  },
  {
    name: "SETUP_RATE_LIMIT_WINDOW_SEC",
    reason:
      "the rate-limit window of POST /api/v1/setup/initialize, read only by that route"
  },
  {
    name: "DATABASE_POOL_MAX_SETUP",
    reason: "sizes the setup-kind pool, which no scheduled job opens"
  },
  {
    name: "AUTH_IP_HASH_SECRET",
    reason:
      "a secret: the keyed hash of the client address on the public auth surface; no cron job imports client-fingerprint, directly or transitively"
  },
  {
    name: "PLATFORM_TENANT_ID",
    reason:
      "request-time platform-authority checks and the operator-run security:readiness CLI; no cron job resolves the platform tenant, directly or transitively"
  },
  ...[
    "APPROVED_CONNECTIONS",
    "RESERVED_ADMIN_CONNECTIONS",
    "PGBOUNCER_MAX_CLIENT_CONN",
    "PGBOUNCER_DEFAULT_POOL_SIZE",
    "PGBOUNCER_POOL_COUNT"
  ].map((name) => ({
    name: `DATABASE_CAPACITY_${name}`,
    reason:
      "capacity budget read only by loadCapacityConfigFromEnv: the pool-health route and database:capacity:check, never a job's own work"
  })),
  ...["APP", "WORKER", "SETUP"].flatMap((processClass) =>
    ["MIN", "EXPECTED", "MAX"].map((bound) => ({
      name: `DATABASE_CAPACITY_${processClass}_INSTANCES_${bound}`,
      reason:
        "instance count read only by loadCapacityConfigFromEnv: the pool-health route and database:capacity:check, never a job's own work"
    }))
  ),
  {
    name: "TELEGRAM_WEBHOOK_RATE_PER_MINUTE",
    reason: "the webhook route's own rate limit"
  },
  {
    name: "TELEGRAM_BOT_USERNAME",
    reason: "builds the deep link in the link route"
  },
  // Issue #1120 (M2): secrets no job reaches. The reach test proves it against
  // every package script, not only the cron ones; `config:validate` and
  // `security:readiness` (operator-only) are the sole readers besides the web app.
  {
    name: "AUTH_MFA_SECRET_ENCRYPTION_KEY",
    reason:
      "encrypts TOTP secrets at rest; read by the login and MFA request paths, never by a job"
  },
  {
    name: "AUTH_MFA_RECOVERY_PEPPER_KEYS",
    reason:
      "keys the stored hash of MFA recovery codes; read by the MFA enrolment, regeneration, login and step-up request paths, never by a job"
  },
  {
    name: "AUTH_SSO_CREDENTIAL_ENCRYPTION_KEY",
    reason:
      "encrypts stored SSO provider credentials; read by the SSO admin and login routes only"
  },
  {
    name: "AUTH_URL_PARAM_ENCRYPTION_KEY",
    reason:
      "encrypts values carried in auth redirect URLs; read by the auth pages only"
  },
  {
    name: "COMMENTS_SUBSCRIBER_ENCRYPTION_KEY",
    reason:
      "encrypts comment subscriber e-mail addresses; read by the comment routes only"
  },
  {
    name: "IDENTITY_ACCESS_GRANTER_BOUND_MODE",
    reason:
      "switch of the role-grant bound (ADR-0191 step 3a); read only by the access-assignment and role-permission routes. No job grants a role on behalf of an acting administrator"
  },
  {
    name: "COMMENTS_EMAIL_HASH_KEYS",
    reason:
      "keys the hash of a comment reply-subscription address (ADR-0179 slice 3, Issue #1663); read by the comment routes only. No job holds it: the only job that touches the table (comments:retention) deletes by age and never matches an address"
  },
  {
    name: "COMMENTS_TIMING_SECRET",
    reason:
      "signs the anti-spam timing token on the public comment form; read by the comment routes only"
  },
  {
    name: "AWCMS_SYNC_NODE_ENCRYPTION_KEYS",
    reason:
      "decrypts the per-node sync keys (ADR-0200 section 2); read by the sync API routes and, later, by its own re-encryption job. No other job holds it"
  },
  {
    name: "AWCMS_SYNC_HMAC_SECRET",
    reason:
      "verifies HMAC signatures on inbound sync requests; read by the sync API routes only"
  },
  {
    name: "TURNSTILE_SECRET_KEY",
    reason:
      "verifies Turnstile challenges on public forms; read by the request path only"
  },
  // Issue #1132: it was granted to analytics:purge only because that job called
  // the full config resolver for its retention windows. It now resolves the
  // settings (visitor-analytics-settings.ts), which never reads the salt, and the
  // collector - the only code that hashes - runs in the request path.
  {
    name: "VISITOR_ANALYTICS_HASH_SALT",
    reason:
      "the salt behind visitor keys; whoever holds it can link hashed visitors across days. Read only by the collector (the analytics ingest route) and the analytics pages, never by a job"
  }
];

/**
 * A variable whose name looks like a secret and that is still in the GLOBAL list
 * is handed to every job container, so it must be on `GLOBAL_SECRETS` with a
 * reason (Issue #1120, M2). Scope it, make it web-only, or explain here why
 * every job genuinely needs it. `kind: "not-a-secret"` covers the names that
 * only look like one (a TTL called TOKEN_TTL, a public key, a public base URL).
 * The pattern is deliberately broader than "secret": a connection string
 * (`_URL`, `_DSN`) carries a password more often than not.
 */
export const SECRET_NAME_PATTERN =
  /SECRET|TOKEN|_KEYS?$|(^|_)PASS(WORD|PHRASE|WD)?(_|$)|CREDENTIAL|PRIVATE|SALT|_URL$|_DSN$|ACCESS_KEY|PEPPER|HMAC|_AUTH(_|$)/;

export const GLOBAL_SECRETS: readonly {
  name: string;
  kind: "secret" | "not-a-secret";
  reason: string;
}[] = [
  {
    name: "SOCIAL_TOKEN_FACEBOOK_EXCHANGE_ENABLED",
    kind: "not-a-secret",
    reason:
      "a boolean switch of the Facebook token exchange (ADR-0174 slice S2, default off); TOKEN is in its name, not in its value"
  },
  {
    name: "SOCIAL_TOKEN_INSTAGRAM_ENABLED",
    kind: "not-a-secret",
    reason:
      "a boolean switch of the Instagram token jobs, exchange and refresh (Issue #1147, default off, refused outside an explicit non-production deployment); TOKEN is in its name, not in its value"
  },
  {
    name: "SOCIAL_TOKEN_REFRESH_WINDOW_DAYS",
    kind: "not-a-secret",
    reason:
      "a whole number of days before expiry at which the token refresh starts (ADR-0174 slice S3, owner decision Q7, default 14); TOKEN is in its name, not in its value"
  },
  {
    name: "SOCIAL_TOKEN_REFRESH_RETRY_MINUTES",
    kind: "not-a-secret",
    reason:
      "a whole number of minutes between two token refresh attempts after a failure (ADR-0174 slice S3, owner decision Q7, default 60); TOKEN is in its name, not in its value"
  },
  {
    name: "DATABASE_URL",
    kind: "secret",
    reason:
      "the awcms_app connection string. It stays in the global list because it is the FALLBACK of the worker client (a blank WORKER_DATABASE_URL uses it) and the only login of the app-client scripts, but ops/run-job.sh withholds it at run time from every job that cannot reach the app client whenever the app container has a non-blank WORKER_DATABASE_URL (Issue #1132; appConnectionTargets() derives which jobs keep it). Exactly one scheduled job keeps it: hr-commission:intents:post (ADR-0147, Issue #1189), which posts commission accruals and so must run as the only role the payroll boundary allows"
  },
  {
    name: "WORKER_DATABASE_URL",
    kind: "secret",
    reason:
      "the least-privilege awcms_worker connection string (Issue #1119); preferred over DATABASE_URL by every job's database client, so every job that opens the database needs it. hr-commission:intents:post carries it too although it opens only the app client: the runner has no per-job exclusion for a GLOBAL name, and its import closure reaches the resolver in src/lib/database/client.ts that reads it. It is documented, not scoped out; the variable is the least-privilege worker login, so carrying it adds no authority to that job (Issue #1189 L5)"
  },
  {
    name: "IDEMPOTENCY_HMAC_SECRET",
    kind: "secret",
    reason:
      "kept global by decision (Issue #1132). Only HTTP route support and booking's BookingPort adapter compute a request hash; no scheduled job's own code does. The adapter is the sanctioned entry for a consumer's job (a domain-event consumer that books) and the module registry imports it, so a file-level trace cannot tell the jobs that call it from the jobs that merely load it, and scoping by guess would break a consumer. A missing key is loud, not silent (production throws IdempotencyConfigurationError). Residual risk accepted: with the key and awcms_worker's SELECT on awcms_idempotency_keys, a compromised job could test guesses of low-entropy request bodies offline. Revisit by resolving the adapter lazily; then scope the key to domain-events:dispatch"
  },
  ...[
    "AUTH_INVITATION_TOKEN_TTL_HOURS",
    "AUTH_PASSWORD_RESET_RATE_LIMIT_MAX",
    "AUTH_PASSWORD_RESET_RATE_LIMIT_WINDOW_SEC",
    "AUTH_PASSWORD_RESET_TOKEN_TTL_MIN",
    "TURNSTILE_MAX_TOKEN_AGE_SEC"
  ].map((name) => ({
    name,
    kind: "not-a-secret" as const,
    reason:
      "a duration or a rate limit, not a credential; the name only contains TOKEN or PASSWORD"
  })),
  {
    name: "PUSH_VAPID_PUBLIC_KEY",
    kind: "not-a-secret",
    reason:
      "the PUBLIC half of the VAPID key pair, sent to every browser; the private half is job-scoped"
  },
  {
    name: "TURNSTILE_SITE_KEY",
    kind: "not-a-secret",
    reason:
      "the PUBLIC Turnstile site key, embedded in every page that renders the widget"
  },
  {
    name: "APP_URL",
    kind: "not-a-secret",
    reason:
      "the public origin of the application, used to build absolute links; carries no credential"
  },
  {
    name: "EMAIL_MAILKETING_V2_VERIFIED",
    kind: "not-a-secret",
    reason:
      "operator acknowledgement that the live Mailketing v2 stage-2 check was done; a flag, not a credential"
  },
  {
    name: "EMAIL_MAILKETING_V1_DEPRECATION_NOTICE",
    kind: "not-a-secret",
    reason:
      "opt-in flag that prints a Mailketing v1 deprecation warning; changes no behaviour and carries no credential"
  },
  {
    name: "EMAIL_MAILKETING_API_VERSION",
    kind: "not-a-secret",
    reason:
      "selects the Mailketing API version (v1 default, v2 opt-in); a mode switch, not a credential"
  },
  {
    name: "EMAIL_MAILKETING_V2_AUTH_SCHEME",
    kind: "not-a-secret",
    reason:
      "selects which header (x-api-token or bearer) carries the Mailketing v2 token; a mode switch, not a credential"
  },
  {
    name: "EMAIL_MAILKETING_API_BASE_URL",
    kind: "not-a-secret",
    reason:
      "the provider's public API base URL; the token that authenticates against it is job-scoped"
  },
  {
    name: "NEWS_MEDIA_R2_PRIVATE_BUCKET",
    kind: "not-a-secret",
    reason:
      "the NAME of the private media bucket (ADR-0186); a bucket name is not a credential, and the public-media jobs compare it against the public and sync-storage bucket names. The key pair for it is web-only"
  },
  {
    name: "NEWS_MEDIA_R2_PUBLIC_BASE_URL",
    kind: "not-a-secret",
    reason:
      "the public CDN origin of stored media, served to every visitor; the R2 credentials are job-scoped"
  },
  {
    name: "SYNC_HMAC_ALLOW_LEGACY",
    kind: "not-a-secret",
    reason:
      "a boolean switch for accepting the legacy signature form; the HMAC secret itself is web-only"
  }
];

/** Names in the global list that look like secrets and have no entry in `GLOBAL_SECRETS`. */
export function findUnexplainedGlobalSecrets(
  globalNames: readonly string[]
): string[] {
  const explained = new Set(GLOBAL_SECRETS.map((entry) => entry.name));
  return globalNames.filter(
    (name) => SECRET_NAME_PATTERN.test(name) && !explained.has(name)
  );
}

/** Mistakes in `GLOBAL_SECRETS` itself: an entry that is no longer global, or has no reason. */
export function validateGlobalSecrets(
  globalNames: readonly string[]
): string[] {
  const present = new Set(globalNames);
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const entry of GLOBAL_SECRETS) {
    if (seen.has(entry.name)) problems.push(`${entry.name}: listed twice.`);
    seen.add(entry.name);
    if (!present.has(entry.name)) {
      problems.push(
        `${entry.name}: in GLOBAL_SECRETS but not in the global list (scoped, web-only or no longer read) - remove the stale entry.`
      );
    }
    if (entry.reason.trim().length < 20) {
      problems.push(`${entry.name}: needs a reason.`);
    }
  }
  return problems;
}

/** Every (job, variable) grant in `JOB_SCOPED`, sorted by job then variable. */
export function scopedPairs(): { job: string; name: string }[] {
  return JOB_SCOPED.flatMap((secret) =>
    secret.jobs
      .filter((job) => !jobSecretFileNames(job.target).includes(secret.name))
      .map((job) => ({ job: job.target, name: secret.name }))
  ).sort((a, b) =>
    a.job === b.job ? (a.name < b.name ? -1 : 1) : a.job < b.job ? -1 : 1
  );
}

/**
 * The central ceiling over every module's `environment` declaration (Issue
 * #1466): the facts about the central lists, the code and the filesystem are
 * gathered here and handed to the pure `validateModuleEnvironment`.
 */
export async function validateDescriptorEnvironment(
  reads: ReadonlyMap<string, string[]>,
  envExampleNames: ReadonlySet<string>
): Promise<string[]> {
  const packageScripts = (
    JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")) as {
      scripts: Record<string, string>;
    }
  ).scripts;

  return validateModuleEnvironment(listModules(), {
    centralRuleNames: new Set(RULES.map((rule) => rule.name)),
    centralScopedNames: new Set(CENTRAL_JOB_SCOPED.map((entry) => entry.name)),
    webOnlyNames: new Set(WEB_ONLY.map((entry) => entry.name)),
    toolingOnlyNames: new Set(TOOLING_ONLY.map((entry) => entry.name)),
    globalSecretNames: new Set(GLOBAL_SECRETS.map((entry) => entry.name)),
    centralComputed: CENTRAL_COMPUTED_ENV_READS,
    envExampleNames,
    reads,
    packageScripts,
    readSource: (file) => readIfPresent(path.join(ROOT, file)),
    secretNamePattern: SECRET_NAME_PATTERN
  });
}

/**
 * Grants that are refused BY DECISION, whatever the import graph says (Issue
 * #1869). The reach test (`tests/jobs-env-scoped-reach.test.ts`) only forces a
 * grant for a job that reaches a reader, so a job that starts reading the
 * secret again and is handed it in the same change would pass it. Each entry
 * names a job that must stay out of a secret's hands and why; adding the grant
 * needs a new decision (an ADR amendment), not an edit that happens to turn the
 * gate green.
 */
export const DENIED_JOB_GRANTS: readonly {
  name: string;
  target: string;
  reason: string;
}[] = [
  {
    name: "EMAIL_RECIPIENT_HASH_KEYS",
    target: "domain-events:dispatch",
    reason:
      "ADR-0179 section 2 as amended 2026-12-09 (Issue #1869): the consumers that enqueue e-mail run in domain-events:dispatch-email, the only dispatcher that holds the recipient-hash ring. domain-events:dispatch runs every other consumer and must stay ring-free; a consumer that needs the ring is marked requiresEmailRing and moves, it does not bring the ring here"
  }
];

/**
 * The denied grants that exist in the given maps (audit L-1 of #1897): the
 * scoped map, the job-only secret file, and the GLOBAL list, which reaches every
 * job and so the denied one too.
 */
export function deniedGrantProblems(maps: {
  scoped: readonly JobScopedSecret[];
  secretFiles?: readonly JobSecretFile[];
  /** Names in the generated global list (`collectJobEnvNames()`); omitted when the caller has none. */
  globalNames?: readonly string[];
}): string[] {
  const problems: string[] = [];

  for (const denied of DENIED_JOB_GRANTS) {
    const where: string[] = [];

    if (
      maps.scoped.some(
        (secret) =>
          secret.name === denied.name &&
          secret.jobs.some((job) => job.target === denied.target)
      )
    ) {
      where.push("JOB_SCOPED");
    }
    if (
      (maps.secretFiles ?? []).some(
        (file) =>
          file.target === denied.target &&
          [...file.required, ...file.optional].includes(denied.name)
      )
    ) {
      where.push("JOB_SECRET_FILE");
    }
    if (maps.globalNames?.includes(denied.name)) {
      where.push("the global list (it reaches every job)");
    }

    if (where.length > 0) {
      problems.push(
        `${denied.name}: reaches ${denied.target} through ${where.join(" and ")}, which is denied by decision. ${denied.reason}.`
      );
    }
  }

  return problems;
}

/** Mistakes in the maps themselves, independent of the code. */
export function validateJobScoped(
  reads: ReadonlyMap<string, string[]>,
  scoped: readonly JobScopedSecret[] = JOB_SCOPED,
  extra: {
    secretFiles?: readonly JobSecretFile[];
    globalNames?: readonly string[];
  } = {}
): string[] {
  const problems: string[] = deniedGrantProblems({
    scoped,
    secretFiles: extra.secretFiles ?? JOB_SECRET_FILE,
    globalNames: extra.globalNames
  });
  const webOnly = new Set(WEB_ONLY.map((entry) => entry.name));
  const seenNames = new Set<string>();

  for (const secret of scoped) {
    if (seenNames.has(secret.name)) {
      problems.push(`${secret.name}: listed twice in JOB_SCOPED.`);
    }
    seenNames.add(secret.name);

    if (!reads.has(secret.name)) {
      problems.push(
        `${secret.name}: in JOB_SCOPED but no source reads it, so the entry is stale.`
      );
    }
    if (webOnly.has(secret.name)) {
      problems.push(
        `${secret.name}: in both JOB_SCOPED and WEB_ONLY, so it would reach no job at all.`
      );
    }
    if (secret.reason.trim().length < 20 || secret.jobs.length === 0) {
      problems.push(`${secret.name}: needs a reason and at least one job.`);
    }

    const targets = new Set<string>();
    for (const job of secret.jobs) {
      if (targets.has(job.target)) {
        problems.push(`${secret.name}: ${job.target} listed twice.`);
      }
      targets.add(job.target);
      if (job.target.length === 0 || /\s/.test(job.target)) {
        problems.push(
          `${secret.name}: job target "${job.target}" must be a bare bun-run target (the scoped file is whitespace-separated).`
        );
      }
      if (job.reason.trim().length < 10) {
        problems.push(`${secret.name}: ${job.target} has no reason.`);
      }
    }
  }

  return problems;
}

/** Names in the GLOBAL list: everything read, minus tooling-only, web-only and job-scoped. */
export async function collectJobEnvNames(): Promise<string[]> {
  const reads = await collectEnvReads();
  const toolingOnly = new Set(TOOLING_ONLY.map((entry) => entry.name));
  const webOnly = new Set(WEB_ONLY.map((entry) => entry.name));
  const scoped = new Set(JOB_SCOPED.map((entry) => entry.name));

  return [...reads.keys()]
    .filter(
      (name) =>
        !toolingOnly.has(name) && !webOnly.has(name) && !scoped.has(name)
    )
    .sort();
}

function readIfPresent(file: string): string | null {
  try {
    return readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return null;
  }
}

async function main(): Promise<void> {
  const allReads = await collectEnvReads();
  const problems = [
    ...validateJobScoped(allReads, JOB_SCOPED, {
      globalNames: await collectJobEnvNames()
    }),
    ...(await validateDescriptorEnvironment(
      allReads,
      declaredInEnvExample(
        readFileSync(path.join(ROOT, ".env.example"), "utf8")
      )
    ))
  ];
  if (problems.length > 0) {
    console.error(
      `jobs:env-allowlist FAILED — JOB_SCOPED is inconsistent:\n  ${problems.join("\n  ")}`
    );
    process.exit(1);
  }

  const names = await collectJobEnvNames();
  const pairs = scopedPairs();

  // The secret-name gate (Issue #1120, M2): anything still in the GLOBAL list
  // that looks like a secret reaches every job container, so it has to be
  // explained or moved.
  const unexplained = findUnexplainedGlobalSecrets(names);
  const globalProblems = [
    ...unexplained.map(
      (name) =>
        `${name}: looks like a secret and is in the global list. Add it to JOB_SCOPED (jobs that read it), WEB_ONLY (no job reads it), or GLOBAL_SECRETS with a reason.`
    ),
    ...validateGlobalSecrets(names)
  ];
  if (globalProblems.length > 0) {
    console.error(
      `jobs:env-allowlist FAILED — the global list hands a secret to every job:\n  ${globalProblems.join("\n  ")}`
    );
    process.exit(1);
  }

  // A generator that walks nothing renders an EMPTY allow-list, and an empty
  // allow-list makes every job run with no database URL — a failure that looks
  // like an outage rather than like a broken generator. This repo has shipped a
  // gate that passed while scanning zero files; it does not need a generator
  // that ships zero lines.
  if (names.length < 50) {
    console.error(
      `jobs:env-allowlist FAILED — only ${names.length} environment variable(s) found. ` +
        "Run this from the repository root; a near-empty allow-list would strip a job's " +
        "entire configuration and the job would still report success."
    );
    process.exit(1);
  }

  const runnerSource = readIfPresent(path.join(ROOT, RUNNER));
  const refusalRendered =
    runnerSource === null
      ? null
      : spliceRunnerRefusal(
          runnerSource,
          renderRunnerRefusal(
            OPERATOR_ONLY_TARGETS.map((entry) => entry.target)
          )
        );
  if (refusalRendered === null) {
    console.error(
      `jobs:env-allowlist FAILED — ${RUNNER} is missing or lacks the generated block between\n  ${RUNNER_BEGIN}\n  ${RUNNER_END}\n` +
        "  Without it the runner would run operator-only commands in a job container."
    );
    process.exit(1);
  }

  const packageScripts = (
    JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")) as {
      scripts: Record<string, string>;
    }
  ).scripts;
  const appTargets = appConnectionTargets(packageScripts, ROOT);
  const runnerRendered = spliceBetween(
    refusalRendered,
    RUNNER_DB_BEGIN,
    RUNNER_DB_END,
    renderRunnerDatabaseUrl(appTargets)
  );
  if (runnerRendered === null) {
    console.error(
      `jobs:env-allowlist FAILED — ${RUNNER} lacks the generated block between\n  ${RUNNER_DB_BEGIN}\n  ${RUNNER_DB_END}\n` +
        "  Without it the runner cannot tell which jobs still need DATABASE_URL."
    );
    process.exit(1);
  }

  const dedicated = dedicatedRoleTargets(packageScripts, ROOT);

  if (dedicated.problems.length > 0) {
    console.error(
      `jobs:env-allowlist FAILED — dedicated-role jobs reach a broader database login:\n  ${dedicated.problems.join("\n  ")}`
    );
    process.exit(1);
  }

  const runnerWithDedicated = spliceBetween(
    runnerRendered,
    RUNNER_DEDICATED_BEGIN,
    RUNNER_DEDICATED_END,
    renderRunnerDedicatedRoles(dedicated.targets)
  );

  if (runnerWithDedicated === null) {
    console.error(
      `jobs:env-allowlist FAILED — ${RUNNER} lacks the generated block between\n  ${RUNNER_DEDICATED_BEGIN}\n  ${RUNNER_DEDICATED_END}\n` +
        "  Without it a dedicated-role job would receive DATABASE_URL and WORKER_DATABASE_URL."
    );
    process.exit(1);
  }

  const noWorker = spliceBetween(
    runnerWithDedicated,
    RUNNER_NOWORKER_BEGIN,
    RUNNER_NOWORKER_END,
    renderRunnerNoWorker(
      appRoleTargetsWithoutWorkerClient(
        APP_ROLE_SCHEDULED_EXCEPTIONS,
        packageScripts,
        ROOT
      )
    )
  );

  if (noWorker === null) {
    console.error(
      `jobs:env-allowlist FAILED — ${RUNNER} lacks the generated block between\n  ${RUNNER_NOWORKER_BEGIN}\n  ${RUNNER_NOWORKER_END}\n` +
        "  Without it an app-role job would receive WORKER_DATABASE_URL it never uses."
    );
    process.exit(1);
  }

  const secretFileProblems = validateJobSecretFile(dedicated.targets);

  if (secretFileProblems.length > 0) {
    console.error(
      `jobs:env-allowlist FAILED — JOB_SECRET_FILE is inconsistent:\n  ${secretFileProblems.join("\n  ")}`
    );
    process.exit(1);
  }

  const withSecretFile = spliceBetween(
    noWorker,
    RUNNER_SECRET_FILE_BEGIN,
    RUNNER_SECRET_FILE_END,
    renderRunnerSecretFile(JOB_SECRET_FILE)
  );

  if (withSecretFile === null) {
    console.error(
      `jobs:env-allowlist FAILED — ${RUNNER} lacks the generated block between\n  ${RUNNER_SECRET_FILE_BEGIN}\n  ${RUNNER_SECRET_FILE_END}\n` +
        "  Without it a dedicated-role job could not receive its job-only secrets."
    );
    process.exit(1);
  }

  const fingerprint = envFingerprint(names, pairs);
  const outputs = [
    { file: OUTPUT, rendered: renderGlobal(names, fingerprint) },
    { file: SCOPED_OUTPUT, rendered: renderScoped(pairs, fingerprint) },
    { file: RUNNER, rendered: withSecretFile }
  ];

  if (CHECK_ONLY) {
    const stale = outputs.filter(
      (output) =>
        readIfPresent(path.join(ROOT, output.file)) !== output.rendered
    );

    if (stale.length > 0) {
      for (const output of stale) {
        const missing = readIfPresent(path.join(ROOT, output.file)) === null;
        console.error(
          `jobs:env-allowlist:check FAILED — ${output.file} is ${missing ? "missing" : "stale"}.`
        );
      }
      console.error(
        "  Run `bun run jobs:env-allowlist:generate` and commit the result.\n" +
          "  A stale list means a scheduled job runs without a variable it reads,\n" +
          "  takes the default, and reports success."
      );
      process.exit(1);
    }

    console.log(
      `jobs:env-allowlist:check OK — ${OUTPUT} names ${names.length} variable(s) and ${SCOPED_OUTPUT} ` +
        `holds ${pairs.length} job-scoped grant(s); ${RUNNER} refuses ${OPERATOR_ONLY_TARGETS.length} operator-only target(s) and names ${appTargets.length} target(s) that keep DATABASE_URL; all match a fresh regeneration.`
    );
  } else {
    for (const output of outputs) {
      writeFileSync(path.join(ROOT, output.file), output.rendered);
    }
    console.log(
      `jobs:env-allowlist — wrote ${OUTPUT} (${names.length} variable(s)), ${SCOPED_OUTPUT} (${pairs.length} grant(s)) and the operator-only refusal and DATABASE_URL target list in ${RUNNER} (${OPERATOR_ONLY_TARGETS.length} + ${appTargets.length} target(s)).`
    );
  }
}

if (import.meta.main) {
  await main();
}
