/**
 * Every job that could send something out of this deployment from restored state
 * asks the outbound hold before it does (Issue #2437). Every scheduled job is
 * listed: held, or not held with the reason. A new job fails here until it is.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { CONSUMERS_AT_RELEASE } from "../scripts/lib/outbound-release-consumers";
import {
  parseOutboundHold,
  readOutboundHold
} from "../src/lib/database/outbound-hold";
import { listModules } from "../src/modules";
import { listDomainEventConsumersForPartition } from "../src/modules/domain-event-runtime/infrastructure/consumer-registry";

const ROOT = join(import.meta.dir, "..");

/** Job name → the file that claims its work, and how often that file claims. */
const HELD: Record<string, { claimedIn: string; claims: number }> = {
  "email:dispatch": {
    claimedIn: "src/modules/email/application/email-dispatch.ts",
    claims: 2
  },
  "push:dispatch": {
    claimedIn: "src/modules/push-delivery/application/push-dispatch.ts",
    claims: 1
  },
  "whatsapp:dispatch": {
    claimedIn: "src/modules/whatsapp-delivery/application/whatsapp-dispatch.ts",
    claims: 1
  },
  "telegram:dispatch": {
    claimedIn: "src/modules/telegram-delivery/application/telegram-dispatch.ts",
    claims: 1
  },
  "telegram-engagement:dispatch": {
    claimedIn: "src/modules/telegram-engagement/application/dispatch.ts",
    claims: 2
  },
  "social-publishing:dispatch": {
    claimedIn:
      "src/modules/social-publishing/application/social-publish-dispatch.ts",
    claims: 1
  },
  "domain-events:dispatch": {
    claimedIn:
      "src/modules/domain-event-runtime/application/dispatch-domain-events.ts",
    claims: 1
  },
  "domain-events:dispatch-email": {
    claimedIn:
      "src/modules/domain-event-runtime/application/dispatch-domain-events.ts",
    claims: 1
  },
  "blog:publish:scheduled": {
    claimedIn: "src/modules/blog-content/application/blog-scheduled-publish.ts",
    claims: 1
  },
  "data-lifecycle:erasure-notices:queue": {
    claimedIn:
      "src/modules/data-lifecycle/application/profile-erasure-notices-job.ts",
    claims: 1
  },
  "data-lifecycle:account-erasure-notices:queue": {
    claimedIn:
      "src/modules/data-lifecycle/application/account-erasure-notices.ts",
    claims: 1
  },
  "data-lifecycle:retained-profile-anonymization:run": {
    claimedIn:
      "src/modules/data-lifecycle/application/retained-profile-anonymization-job.ts",
    claims: 1
  },
  "booking:reminders:dispatch": {
    claimedIn: "src/modules/booking/application/booking-reminder-dispatch.ts",
    claims: 1
  }
};

const NOT_HELD: Record<string, string> = {
  // Could reach somebody from restored state; why that is accepted.
  "crm-follow-up:dispatch":
    "notices to staff only; one repeated notice is accepted",
  "omnichannel-inbox:sla":
    "notices to staff only; one repeated notice is accepted",
  "channel-accounts:authorization-notice":
    "queues mail to staff about an account they own; one repeated notice is accepted",
  "workflow:escalations:dispatch":
    "records escalations; its events are held or classified per consumer",
  "tenant-domain:dns:sync":
    "writes serving records of restored subdomains and never deletes; see the runbook",
  "social-publishing:token-exchange":
    "calls the provider about a token; publishes nothing",
  "social-publishing:token-refresh":
    "calls the provider about a token; publishes nothing",
  "email:senders:verify": "checks sender identities; no recipient",
  "email:provider:health": "a provider health check; no recipient",
  "sync:objects:dispatch": "copies stored objects, sends no message",
  "news-media:reconcile":
    "removes orphaned objects from storage; see the runbook",
  // Inbound: fetches into the database.
  "blog:ads:ingest": "inbound",
  "omes:repository-progress:poll": "inbound",
  "whatsapp:media:fetch": "inbound",
  "whatsapp:meta:preflight": "reads the provider account",
  // Database, files or cache of this deployment only.
  "analytics:purge": "database only",
  "analytics:rollup": "database only",
  "blog:ads:drop-readiness": "a read-only report",
  "blog:portable-text:backfill": "database only",
  "booking:holds:expire": "database only",
  "channel-accounts:oauth-state:sweep": "database only",
  "channel-accounts:secrets:rekey": "database only",
  "comments:retention": "database only",
  "config:validate": "reads configuration",
  "crm-follow-up:retention:purge": "database only",
  "crm-leads:contacts:rekey": "database only",
  "crm-leads:funnel:refresh": "database only",
  "crm-leads:retention:sweep": "database only",
  "data-lifecycle:archive-purge": "database and archive files only",
  "data-lifecycle:retention-anonymization:propose": "database only",
  "domain-events:deliveries:purge": "database only",
  "domain-events:events:purge": "database only",
  "email:queue:purge": "database only",
  "email:templates:seed-defaults": "database only",
  "entitlements:backfill": "database only",
  "form-drafts:purge": "database only",
  "hr-commission:intents:post": "database only",
  "hr-payroll:payout-accounts:purge": "database only",
  "identity-access:business-scope:expiry": "database only",
  "identity-access:delegated-access:expiry": "database only",
  "identity-access:subscription-lifecycle": "database only",
  "idn-regions:activate": "database only",
  "idn-regions:import": "database only",
  "idn-regions:rollback": "database only",
  "inventory:balances:reconcile": "database only",
  "logs:audit:purge": "database only",
  "payroll:catalog-boundary:job": "database only",
  "push:auth-secret:backfill": "database only",
  "push:auth-secret:rekey": "database only",
  "push:queue:purge": "database only",
  "reporting:exports:dispatch": "writes export files, sends no message",
  "reporting:exports:purge": "export files only",
  "reporting:projections:refresh": "database only",
  "site-search:reconcile": "database only",
  "social-publishing:retention:purge": "database only",
  "sync:objects:purge": "stored objects only",
  "sync:retention:purge": "database only",
  "telegram:chat:rekey": "database only",
  "telegram:queue:purge": "database only",
  "whatsapp:queue:purge": "database only",
  "workflow:purge": "database only"
};

describe("outbound hold inventory (Issue #2437)", () => {
  test("every scheduled job is listed as held or not held", () => {
    const scripts = (
      JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
        scripts: Record<string, string>;
      }
    ).scripts;
    const jobs = new Set([
      ...Object.keys(scripts).filter((name) =>
        /:dispatch(-[a-z]+)?$/.test(name)
      ),
      ...listModules().flatMap((module) =>
        (module.jobs ?? []).map((job) => job.command.replace("bun run ", ""))
      )
    ]);

    expect([...jobs].sort()).toEqual(
      [...Object.keys(HELD), ...Object.keys(NOT_HELD)].sort()
    );
  });

  for (const [job, { claimedIn, claims }] of Object.entries(HELD)) {
    test(`${job} reads the hold at each claim`, () => {
      const source = readFileSync(join(ROOT, claimedIn), "utf8");

      expect(source.match(/await readOutboundHold\(tx\b/g)).toHaveLength(
        claims
      );
    });
  }

  test("every domain event consumer is classified for the release", () => {
    const consumers = listDomainEventConsumersForPartition("all");

    expect(consumers.map((consumer) => consumer.name).sort()).toEqual(
      Object.keys(CONSUMERS_AT_RELEASE).sort()
    );

    // A consumer that queues mail may be kept, with the reason written down.
    for (const consumer of consumers) {
      expect(CONSUMERS_AT_RELEASE[consumer.name]!.reason).not.toBe("");
    }
    expect(
      CONSUMERS_AT_RELEASE["hr_workforce.attendance_correction_settler"]!
        .atRelease
    ).toBe("keep");
    expect(
      CONSUMERS_AT_RELEASE["omes_control.workflow_verdict_settler"]!.atRelease
    ).toBe("skip");
  });

  test("a catalog that cannot be read holds, and is logged as an error", async () => {
    const lines: string[] = [];
    const original = console.log;
    console.log = (line: string) => void lines.push(line);

    try {
      const tx = {
        savepoint: () => Promise.reject(new Error("no catalog"))
      } as unknown as Bun.TransactionSQL;

      expect(await readOutboundHold(tx)).toEqual({
        held: true,
        since: null,
        openErasures: null
      });
    } finally {
      console.log = original;
    }

    expect(lines.join("\n")).toContain("outbound.hold.read_failed");
    expect(lines.join("\n")).toContain('"level":"error"');
  });

  test("only an exact UTC timestamp gives a start; anything else holds all", () => {
    const since = new Date("2026-12-28T01:02:03Z");

    expect(parseOutboundHold(undefined)).toEqual({ held: false });
    expect(parseOutboundHold("2026-12-28T01:02:03Z")).toEqual({
      held: true,
      since,
      openErasures: null
    });
    expect(parseOutboundHold("2026-12-28T01:02:03Z;open=2")).toEqual({
      held: true,
      since,
      openErasures: 2
    });

    for (const value of ["", "on", "2026-12-28", "2026-13-99T00:00:00Z"]) {
      expect(parseOutboundHold(value)).toMatchObject({
        held: true,
        since: null
      });
    }
  });
});
