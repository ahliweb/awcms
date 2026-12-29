#!/usr/bin/env bun
/**
 * jobs:crontab — render the job schedule from the module registry, and hold the
 * rendered artefact to it.
 *
 * ## Why this exists
 *
 * `crontab -l` on the production host carried exactly ONE of the 32 declared
 * jobs. Scheduled posts never published, the domain-event outbox was never
 * drained, push delivery was inert, reporting projections went stale, and the
 * whole retention family never ran — so the retention guarantees ADR-0094 states
 * were enforced by nothing.
 *
 * `modules:jobs:check` already ensured every worker script HAS a descriptor with
 * a `recommendedSchedule`. That closed half the gap: the descriptor existed, and
 * the schedule was PROSE. "Every 1-2 minutes via cron/systemd timer." is
 * readable and unexecutable, so the schedule lived in a document and the
 * production crontab lived on a host, and nothing compared them. Now the
 * schedule is data (`ModuleJobSchedule`) and the crontab is generated from it.
 *
 * ## Why the risky jobs ship COMMENTED OUT
 *
 * Enabling these on a deployment that has been up for months is not "resuming a
 * schedule". For some of them the first tick is a single unbounded action
 * against a backlog that accumulated the entire time: every overdue post
 * published at once, every queued push delivered to real devices, every expired
 * grant revoked, every row past retention deleted in one pass. Each is the
 * CORRECT behaviour. Each deserves to be seen once before it happens.
 *
 * So a job declaring `backlog: "review-before-first-run"` is rendered as a
 * commented line carrying its own reason. Installing this file cannot fire a
 * mass delete; enabling one is a deliberate edit after a `--dry-run`. That makes
 * the review a physical act rather than a paragraph someone might read.
 *
 * A job declaring `backlog: "active-with-backlog"` has such a first run too, and
 * ships as a live line by a recorded owner decision. It is rendered in its own
 * section with its `FIRST RUN` note, so that the file does not say it is cheap.
 *
 * Usage:
 *   bun run jobs:crontab:generate
 *   bun run jobs:crontab:check
 */
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { listModules } from "../src/modules";
import type { ModuleJobSchedule } from "../src/modules/_shared/module-contract";
import { minimumIntervalSeconds } from "./lib/jobs-cron-interval";
import {
  budgetProblems,
  DEFAULT_JOB_POOL_MAX,
  JOB_CONNECTION_BUDGET,
  worstCaseConnections,
  worstSlot
} from "./lib/jobs-connection-budget";

const ROOT = path.resolve(import.meta.dirname, "..");
const OUTPUT = "ops/awcms-jobs.crontab";
const CHECK_ONLY = process.argv.includes("--check");

/**
 * Exit code `flock -E` returns when the lock is held. `flock -n` alone exits 1
 * for a held lock AND for a wrapped command that itself exits 1, so a skip could
 * not be told from a failure. Neither `run-job.sh` (0, 1, 124, 137) nor a job
 * produces this value.
 */
export const FLOCK_SKIP_EXIT = 111;

export type ScheduledJob = {
  moduleKey: string;
  target: string;
  purpose: string;
  schedule: ModuleJobSchedule;
};

/** Five fields, each a cron atom. Deliberately strict — a typo here is silence. */
const CRON_FIELD = /^(\*|\d+|\d+-\d+)(\/\d+)?(,(\*|\d+|\d+-\d+)(\/\d+)?)*$/;

export function isValidCronExpression(expression: string): boolean {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) return false;
  return fields.every((field) => CRON_FIELD.test(field));
}

/** Every declared job, with its schedule, ordered for a stable artefact. */
export function collectScheduledJobs(modules: ReturnType<typeof listModules>): {
  jobs: ScheduledJob[];
  undeclared: string[];
} {
  const jobs: ScheduledJob[] = [];
  const undeclared: string[] = [];

  for (const module of modules) {
    for (const job of module.jobs ?? []) {
      const target = job.command.replace(/^bun run /, "");
      if (!job.schedule) {
        undeclared.push(`${module.key}: ${target}`);
        continue;
      }
      jobs.push({
        moduleKey: module.key,
        target,
        purpose: job.purpose,
        schedule: job.schedule
      });
    }
  }

  jobs.sort((a, b) => a.target.localeCompare(b.target));
  return { jobs, undeclared };
}

/** Problems that make the artefact untrustworthy rather than merely stale. */
export function validateSchedules(jobs: ScheduledJob[]): string[] {
  const problems: string[] = [];

  for (const job of jobs) {
    if (job.schedule.mode === "manual") {
      if (job.schedule.because.trim().length === 0) {
        problems.push(`${job.target}: manual schedule with an empty reason.`);
      }
      continue;
    }

    if (!isValidCronExpression(job.schedule.expression)) {
      problems.push(
        `${job.target}: "${job.schedule.expression}" is not a five-field cron expression.`
      );
    }

    if (
      job.schedule.backlog !== "bounded" &&
      (job.schedule.backlogNote ?? "").trim().length === 0
    ) {
      problems.push(
        `${job.target}: backlog "${job.schedule.backlog}" without a backlogNote — say what the first run would actually do.`
      );
    }
  }

  // Issue #1733: the crontab must not start so many jobs in one minute that
  // their pools (capped by run-job.sh) can exceed the connection budget.
  const active = jobs.flatMap((job) =>
    job.schedule.mode === "cron" &&
    job.schedule.backlog !== "review-before-first-run" &&
    isValidCronExpression(job.schedule.expression)
      ? [{ target: job.target, expression: job.schedule.expression }]
      : []
  );
  problems.push(...budgetProblems(active));

  return problems;
}

/** Wrap a note into `# ` comment lines at a readable width. */
function commentWrap(text: string, prefix: string, width = 76): string[] {
  const words = text.split(/\s+/);
  const lines: string[] = [];
  let line = "";
  for (const word of words) {
    if (line.length > 0 && line.length + 1 + word.length > width) {
      lines.push(prefix + line);
      line = word;
    } else {
      line = line.length === 0 ? word : `${line} ${word}`;
    }
  }
  if (line.length > 0) lines.push(prefix + line);
  return lines;
}

export function renderCrontab(jobs: ScheduledJob[]): string {
  const cron = jobs.filter(
    (j): j is ScheduledJob & { schedule: { mode: "cron" } } =>
      j.schedule.mode === "cron"
  );
  const active = cron.filter((j) => j.schedule.backlog === "bounded");
  const activeWithBacklog = cron.filter(
    (j) => j.schedule.backlog === "active-with-backlog"
  );
  const review = cron.filter(
    (j) => j.schedule.backlog === "review-before-first-run"
  );
  const manual = jobs.filter((j) => j.schedule.mode === "manual");

  const out: string[] = [
    "# AWCMS scheduled jobs — GENERATED by `bun run jobs:crontab:generate`.",
    "# Do not edit this file; edit the `schedule` on the job's descriptor in its",
    "# module.ts and regenerate. `jobs:crontab:check` fails when the two drift.",
    "#",
    "# Install:  crontab ops/awcms-jobs.crontab   (after setting the two paths below)",
    "#",
    "# The runtime image ships only `dist/`, so `bun run <target>` cannot execute",
    "# there. `run-job.sh` runs each job in the `awcms-jobs` image instead, reading",
    "# env from the running app container so a config change takes effect on the",
    "# next tick.",
    "",
    "AWCMS_RUN_JOB=/opt/awcms-jobs/run-job.sh",
    "AWCMS_JOB_LOG=/opt/awcms-jobs/logs",
    "AWCMS_LOCK=/opt/awcms-jobs/locks",
    "AWCMS_JOB_STATE=/opt/awcms-jobs/state",
    "",
    "# Every line is wrapped in `flock -n`, matching the convention already used by",
    "# the other services on this host. The job runner takes an advisory lock in",
    "# Postgres, so overlapping runs cannot corrupt anything — but a job on a */2",
    "# schedule that occasionally takes longer than two minutes would still stack up",
    "# `docker run` processes, each pulling env and starting a container, until the",
    "# host feels it. `-n` means a tick that finds the lock held simply does not run,",
    "# which is the correct behaviour for every job here: they are all resumable and",
    "# the next tick is at most a few minutes away.",
    "#",
    "# Three things ride on each line (Issue #2002):",
    "#   - AWCMS_JOB_INTERVAL_SECONDS is the job's shortest gap between starts. The",
    "#     runner kills a job after twice that (never under 300s; override with",
    "#     AWCMS_JOB_MAX_SECONDS), so a hung job cannot hold its lock and skip",
    "#     every later tick forever.",
    "#   - `flock -E 111` gives a held lock its own exit code, and the trailing",
    "#     `||` writes a timestamped SKIPPED line to the job's log. A job that fails",
    "#     with exit 1 is NOT mistaken for a skip.",
    "#   - On success the runner stamps $AWCMS_JOB_STATE/<job>.last-success, which",
    "#     `synthetic-check.sh` reads to report the age of each job's last success.",
    "",
    "# ===========================================================================",
    "# ACTIVE — the first run costs no more than any later run.",
    "# ==========================================================================="
  ];

  for (const job of active) {
    out.push("");
    out.push(...commentWrap(`${job.moduleKey} — ${job.purpose}`, "# "));
    out.push(renderJobLine(job.schedule.expression, job.target));
  }

  if (activeWithBacklog.length > 0) {
    out.push(
      "",
      "# ===========================================================================",
      "# ACTIVE WITH A FIRST-RUN BACKLOG, switched on by an owner decision.",
      "#",
      "# Installing this file starts these. Run each with --dry-run and read the",
      "# counts BEFORE you install it. The reason is on every entry.",
      "# ==========================================================================="
    );
  }

  for (const job of activeWithBacklog) {
    out.push("");
    out.push(...commentWrap(`${job.moduleKey} — ${job.purpose}`, "# "));
    out.push(...commentWrap(`FIRST RUN: ${job.schedule.backlogNote}`, "#   "));
    out.push(renderJobLine(job.schedule.expression, job.target));
  }

  out.push(
    "",
    "# ===========================================================================",
    "# DISABLED PENDING A FIRST-RUN REVIEW.",
    "#",
    "# Each of these is correct and each has a backlog behind it, because it has",
    "# never run on this deployment. Uncomment ONE at a time, after running it with",
    "# --dry-run and reading the counts. The reason is on every entry.",
    "# ==========================================================================="
  );

  for (const job of review) {
    out.push("");
    out.push(...commentWrap(`${job.moduleKey} — ${job.purpose}`, "# "));
    out.push(...commentWrap(`FIRST RUN: ${job.schedule.backlogNote}`, "#   "));
    out.push(renderJobLine(job.schedule.expression, job.target, true));
  }

  out.push(
    "",
    "# ===========================================================================",
    "# NOT SCHEDULED — structurally operator-run. Listed so that the absence is a",
    "# recorded decision rather than an omission.",
    "# ==========================================================================="
  );

  for (const job of manual) {
    out.push("");
    out.push(`# ${job.target}`);
    out.push(
      ...commentWrap(
        job.schedule.mode === "manual" ? job.schedule.because : "",
        "#   "
      )
    );
  }

  out.push("");
  return out.join("\n");
}

/**
 * One cron line (Issue #2002). The interval is passed so `run-job.sh` can derive
 * its hard time limit; a held lock leaves a timestamped line in the job's own
 * log instead of silence.
 */
export function renderJobLine(
  expression: string,
  target: string,
  commented = false
): string {
  const name = logName(target);
  const log = `$AWCMS_JOB_LOG/${name}.log`;
  const interval = minimumIntervalSeconds(expression);
  return (
    `${commented ? "# " : ""}${expression} AWCMS_JOB_INTERVAL_SECONDS=${interval} ` +
    `/usr/bin/flock -n -E ${FLOCK_SKIP_EXIT} $AWCMS_LOCK/${name}.lock $AWCMS_RUN_JOB ${target} >> ${log} 2>&1 ` +
    `|| { s=$?; if [ $s -eq ${FLOCK_SKIP_EXIT} ]; then echo "$(date -Is) run-job: SKIPPED ${target}: the previous run still holds the lock" >> ${log}; else exit $s; fi; }`
  );
}

/** `email:dispatch` -> `email-dispatch` */
function logName(target: string): string {
  return target.replace(/:/g, "-");
}

if (import.meta.main) {
  const { jobs, undeclared } = collectScheduledJobs(listModules());

  if (undeclared.length > 0) {
    console.error(
      `jobs:crontab FAILED — ${undeclared.length} job(s) declare no \`schedule\`:`
    );
    for (const entry of undeclared) console.error(`  - ${entry}`);
    console.error(
      "\n  A job with no schedule is a job that never runs, and nothing else\n" +
        "  reports that — it produces silence, not an error. Add a `schedule` to\n" +
        '  its descriptor: `{ mode: "cron", expression, backlog }`, or\n' +
        '  `{ mode: "manual", because }` with a STRUCTURAL reason.'
    );
    process.exit(1);
  }

  const problems = validateSchedules(jobs);
  if (problems.length > 0) {
    console.error(
      `jobs:crontab FAILED — ${problems.length} invalid schedule(s):`
    );
    for (const problem of problems) console.error(`  - ${problem}`);
    process.exit(1);
  }

  const rendered = renderCrontab(jobs);
  const outputPath = path.join(ROOT, OUTPUT);

  if (CHECK_ONLY) {
    let current: string | null = null;
    try {
      current = readFileSync(outputPath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }

    if (current !== rendered) {
      console.error(
        `jobs:crontab:check FAILED — ${OUTPUT} is ${current === null ? "missing" : "stale"}.\n` +
          "  Run `bun run jobs:crontab:generate` and commit the result."
      );
      process.exit(1);
    }

    const cron = jobs.filter((j) => j.schedule.mode === "cron");
    const active = cron.filter(
      (j) =>
        j.schedule.mode === "cron" &&
        j.schedule.backlog !== "review-before-first-run"
    );
    const worst = worstSlot(
      active.flatMap((j) =>
        j.schedule.mode === "cron"
          ? [{ target: j.target, expression: j.schedule.expression }]
          : []
      )
    );
    console.log(
      `jobs:crontab:check OK — ${jobs.length} job(s): ${active.length} active, ${cron.length - active.length} awaiting a first-run review, ${jobs.length - cron.length} operator-run. Worst minute ${worst.slot} UTC: ${worst.jobs.length} jobs x pool ${DEFAULT_JOB_POOL_MAX} = ${worstCaseConnections(worst.jobs.length)} of ${JOB_CONNECTION_BUDGET} budgeted connections.`
    );
  } else {
    writeFileSync(outputPath, rendered);
    console.log(`jobs:crontab — wrote ${OUTPUT} (${jobs.length} job(s)).`);
  }
}
