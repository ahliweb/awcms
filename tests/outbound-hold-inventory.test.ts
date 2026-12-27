/**
 * Every job that sends something out of this deployment asks the outbound hold
 * of a restored database before it claims work (Issue #2437). A new dispatch job
 * fails here until it is listed: held, or not held with the reason.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { CONSUMERS_AT_RELEASE } from "../scripts/lib/outbound-release-consumers";
import { parseOutboundHold } from "../src/lib/database/outbound-hold";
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
  }
};

const NOT_HELD: Record<string, string> = {
  "booking:reminders:dispatch": "only queues into held queues",
  "crm-follow-up:dispatch": "only queues into held queues",
  "reporting:exports:dispatch": "writes export files, sends no message",
  "sync:objects:dispatch": "copies stored objects, sends no message",
  "workflow:escalations:dispatch": "records escalations, sends no message"
};

describe("outbound hold inventory (Issue #2437)", () => {
  test("every dispatch job is listed as held or not held", () => {
    const scripts = (
      JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
        scripts: Record<string, string>;
      }
    ).scripts;
    const jobs = Object.keys(scripts).filter((name) =>
      /:dispatch(-[a-z]+)?$/.test(name)
    );

    expect(jobs.sort()).toEqual(
      [...Object.keys(HELD), ...Object.keys(NOT_HELD)].sort()
    );
  });

  for (const [job, { claimedIn, claims }] of Object.entries(HELD)) {
    test(`${job} reads the hold at each claim`, () => {
      const source = readFileSync(join(ROOT, claimedIn), "utf8");

      expect(source.match(/await readOutboundHold\(tx\)/g)).toHaveLength(
        claims
      );
    });
  }

  test("every domain event consumer is classified for the release", () => {
    const consumers = listDomainEventConsumersForPartition("all");

    expect(consumers.map((consumer) => consumer.name).sort()).toEqual(
      Object.keys(CONSUMERS_AT_RELEASE).sort()
    );

    for (const consumer of consumers.filter((c) => c.requiresEmailRing)) {
      expect(CONSUMERS_AT_RELEASE[consumer.name]!.atRelease).toBe("skip");
    }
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
