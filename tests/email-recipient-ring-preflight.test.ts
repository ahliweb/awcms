/**
 * The enqueuing jobs refuse to run without a usable email recipient-hash ring
 * (audit M-2 of #1828, ADR-0179 section 2 as amended by slice 2b).
 *
 * With `EMAIL_ENABLED=true` and no ring, the workflow port's enqueue answers
 * "queued: 0", which the follow-up dispatcher, the SLA summary and the
 * domain-event consumers read as "handled": a pending notice would be CONSUMED
 * for good. So each of the three jobs asks `emailRecipientRingPreflightRefusal`
 * before it touches anything and exits non-zero. Two halves:
 *
 * 1. the pure decision (email off: run; email on and a usable ring: run; email on
 *    and none/invalid: refuse, one line, no secret);
 * 2. each job's `main()` really calls it FIRST (a spawned process, no database:
 *    the marker line is on stderr and the exit code is non-zero; with the call
 *    removed the marker is absent, which is what turns this red).
 */
import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";

import { stripComments } from "../scripts/lib/source-text";
import {
  EMAIL_RECIPIENT_RING_PREFLIGHT_MARKER,
  emailRecipientRingPreflightRefusal
} from "../src/modules/email/domain/email-recipient-ring-env";

const JOBS = [
  { name: "crm-follow-up:dispatch", file: "scripts/crm-follow-up-dispatch.ts" },
  { name: "omnichannel-inbox:sla", file: "scripts/omnichannel-inbox-sla.ts" },
  {
    name: "channel-accounts:authorization-notice",
    file: "scripts/channel-accounts-authorization-notice.ts"
  },
  {
    name: "channel-accounts:authorization-notice",
    file: "scripts/channel-accounts-authorization-notice.ts"
  },
  {
    name: "domain-events:dispatch-email",
    file: "scripts/domain-events-dispatch-email.ts"
  }
] as const;

const validRing = () => `k1:${randomBytes(32).toString("base64")}`;

describe("emailRecipientRingPreflightRefusal", () => {
  test("email off (unset, false, anything but 'true'): the job may run without a ring", () => {
    for (const enabled of [undefined, "false", "", "TRUE", "1"]) {
      expect(
        emailRecipientRingPreflightRefusal("job:x", { EMAIL_ENABLED: enabled })
      ).toBeNull();
    }
  });

  test("email on with a usable ring: the job may run", () => {
    expect(
      emailRecipientRingPreflightRefusal("job:x", {
        EMAIL_ENABLED: "true",
        EMAIL_RECIPIENT_HASH_KEYS: validRing()
      })
    ).toBeNull();
  });

  test("email on with no ring, a blank one or an invalid one: refused with ONE line naming the job, and no value is echoed", () => {
    const secret = "k1:changeme-looks-like-a-placeholder-value";

    for (const ring of [undefined, "", "   ", secret]) {
      const line = emailRecipientRingPreflightRefusal("job:x", {
        EMAIL_ENABLED: "true",
        EMAIL_RECIPIENT_HASH_KEYS: ring
      });

      expect(line).not.toBeNull();
      expect(line).toContain(EMAIL_RECIPIENT_RING_PREFLIGHT_MARKER);
      expect(line).toContain("job=job:x");
      expect(line).not.toContain("\n");
      expect(line).not.toContain("changeme-looks");
    }
  });
});

describe("every enqueuing job asks before it does anything", () => {
  for (const job of JOBS) {
    test(`${job.name}: main() refuses first (source) ...`, () => {
      const source = stripComments(readFileSync(job.file, "utf8"));
      const main = source.slice(source.indexOf("async function main()"));
      const call = main.indexOf("emailRecipientRingPreflightRefusal(");
      const firstClient = main.search(/get(Worker|JobApp)?DatabaseClient\(/);

      expect(call).toBeGreaterThan(-1);
      expect(firstClient).toBeGreaterThan(call);
    });

    test(`${job.name}: ... and a spawned run with email on and no ring exits non-zero with the marker, before any database access`, () => {
      const result = Bun.spawnSync(["bun", job.file], {
        env: {
          PATH: process.env.PATH ?? "",
          HOME: process.env.HOME ?? "",
          EMAIL_ENABLED: "true",
          APP_ENV: "development"
        },
        stdout: "pipe",
        stderr: "pipe"
      });
      const stderr = result.stderr.toString();

      expect(result.exitCode).not.toBe(0);
      expect(stderr).toContain(EMAIL_RECIPIENT_RING_PREFLIGHT_MARKER);
      expect(stderr).toContain(`job=${job.name}`);
      // Nothing ran: no job telemetry reached stdout.
      expect(result.stdout.toString()).not.toContain('"jobName"');
    }, 30000);
  }
});
