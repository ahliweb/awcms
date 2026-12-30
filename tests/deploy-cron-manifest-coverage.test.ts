import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { listModules } from "../src/modules";

/**
 * `deploy/cron/awcms.crontab` is written by hand, while
 * `ops/awcms-jobs.crontab` is generated from the module registry and held to it
 * by `jobs:crontab:check`. Nothing compared the hand-written file with either,
 * so a new job reached one and not the other.
 */

/**
 * Jobs that are scheduled in the generated crontab and not yet in the manifest.
 * This list may only shrink: add a new job to the manifest, not to this list.
 */
const NOT_IN_MANIFEST = [
  "booking:holds:expire",
  "booking:reminders:dispatch",
  "channel-accounts:oauth-state:sweep",
  "crm-follow-up:dispatch",
  "crm-follow-up:retention:purge",
  "crm-leads:funnel:refresh",
  "domain-events:events:purge",
  "email:senders:verify",
  "hr-commission:intents:post",
  "identity-access:delegated-access:expiry",
  "identity-access:subscription-lifecycle",
  "inventory:balances:reconcile",
  "omes:repository-progress:poll",
  "omnichannel-inbox:sla",
  "payroll:catalog-boundary:job",
  "reporting:exports:purge",
  "social-publishing:dispatch",
  "social-publishing:retention:purge",
  "social-publishing:token-exchange",
  "social-publishing:token-refresh",
  "telegram-engagement:dispatch"
];

/** Infrastructure, not a module job: it has no descriptor. */
const NOT_A_MODULE_JOB = ["edge-cache:purge"];

const RING = "EMAIL_RECIPIENT_HASH_KEYS";

const manifestLines = readFileSync("deploy/cron/awcms.crontab", "utf8")
  .split("\n")
  .filter((line) => !line.startsWith("#"))
  .flatMap((line) => {
    const match = /\s\$(AWCMS_RUN(?:_EMAIL_RING)?) (\S+)/.exec(line);
    return match ? [{ runner: match[1]!, target: match[2]! }] : [];
  });

const declaredJobs = listModules()
  .flatMap((module) => module.jobs ?? [])
  .map((job) => ({
    target: job.command.replace(/^bun run /, ""),
    schedule: job.schedule
  }));

describe("deploy/cron/awcms.crontab against the job registry", () => {
  test("every job that runs on a timer is in the manifest or listed as missing", () => {
    const scheduled = new Set(manifestLines.map((line) => line.target));
    const missing = declaredJobs
      .filter(
        (job) =>
          job.schedule?.mode === "cron" &&
          job.schedule.backlog !== "review-before-first-run"
      )
      .map((job) => job.target)
      .filter((target) => !scheduled.has(target))
      .sort();

    expect(missing).toEqual([...NOT_IN_MANIFEST].sort());
  });

  test("the manifest schedules no job that the registry does not declare", () => {
    const declared = new Set(declaredJobs.map((job) => job.target));
    const unknown = manifestLines
      .map((line) => line.target)
      .filter((target) => !declared.has(target))
      .filter((target) => !NOT_A_MODULE_JOB.includes(target));

    expect(unknown).toEqual([]);
  });

  test("a job that holds the recipient-hash ring runs with the ring env file", () => {
    const ringJobs = new Set(
      listModules()
        .flatMap((module) => module.environment?.jobScoped ?? [])
        .filter((grant) => grant.name === RING)
        .flatMap((grant) => grant.jobs.map((job) => job.target))
    );
    const wrong = manifestLines
      .filter((line) => ringJobs.has(line.target))
      .filter((line) => line.runner !== "AWCMS_RUN_EMAIL_RING");

    expect(ringJobs.size).toBeGreaterThan(0);
    expect(wrong).toEqual([]);
  });
});
