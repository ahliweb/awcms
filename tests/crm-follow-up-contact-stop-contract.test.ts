/**
 * The contract of the automatic follow-up stop (Issue #1485 O2, ADR-0187
 * slice S1), pinned from source and from the descriptors (no database). The
 * behaviour is proved in `integration/crm-follow-up-contact-stop.integration`.
 *
 * What a source test can pin that a behavioural one cannot: the direction of
 * the dependency (a System module emits, a domain module consumes), the
 * neutral port importing nothing, the three copies of the event literal staying
 * equal, the payload having no room for a body or a name, and the ordering
 * never reading a clock.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import { describe, expect, test } from "bun:test";

import { crmFollowUpModule } from "../src/modules/crm-follow-up/module";
import {
  CONTACT_REPLIED_EVENT,
  CONTACT_STOP_KINDS,
  STOP_SOURCES
} from "../src/modules/crm-follow-up/domain/crm-follow-up-constants";
import { CONTACT_REPLIED_EVENT_TYPE } from "../src/modules/omnichannel-inbox/domain/inbox-constants";
import { omnichannelInboxModule } from "../src/modules/omnichannel-inbox/module";
import { OMNICHANNEL_INBOX_CONTACT_REPLIED_EVENT_TYPE } from "../src/modules/domain-event-runtime/domain/event-type-registry";
import { CAPABILITY_CONTRACT_VERSIONS } from "../src/modules/_shared/capability-contract-versions";

const ROOT = path.resolve(import.meta.dir, "..");
const read = (file: string) => readFileSync(path.join(ROOT, file), "utf8");

function sourceFiles(directory: string): string[] {
  const found: string[] = [];

  for (const entry of readdirSync(path.join(ROOT, directory))) {
    const relative = path.join(directory, entry);

    if (statSync(path.join(ROOT, relative)).isDirectory()) {
      found.push(...sourceFiles(relative));
    } else if (/\.(ts|astro)$/.test(entry)) {
      found.push(relative);
    }
  }

  return found;
}

/** Drops comments so a sentence about `now()` is not mistaken for a call. */
function code(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");
}

describe("the event: one literal, three homes, no room for a body", () => {
  test("the crm_follow_up, inbox and registry literals are the same string", () => {
    expect(CONTACT_REPLIED_EVENT).toBe(CONTACT_REPLIED_EVENT_TYPE);
    expect(CONTACT_REPLIED_EVENT).toBe(
      OMNICHANNEL_INBOX_CONTACT_REPLIED_EVENT_TYPE
    );
    expect(CONTACT_REPLIED_EVENT).toBe(
      "awcms.omnichannel_inbox.conversation.contact_replied"
    );
  });

  test("the inbox PUBLISHES it and crm_follow_up CONSUMES it, never the reverse", () => {
    expect(omnichannelInboxModule.events?.publishes).toContain(
      CONTACT_REPLIED_EVENT
    );
    expect(crmFollowUpModule.events?.publishes ?? []).not.toContain(
      CONTACT_REPLIED_EVENT
    );

    const consumer = crmFollowUpModule.domainEventConsumers?.find(
      (entry) => entry.name === "crm_follow_up.contact_signals"
    );

    expect(consumer).toBeDefined();
    expect([...consumer!.eventTypes]).toEqual([CONTACT_REPLIED_EVENT]);
    expect([...consumer!.eventVersions]).toEqual(["1.0"]);
    // The inbox declares no consumer of anything of crm_follow_up's.
    expect(
      (omnichannelInboxModule.capabilities?.consumes ?? []).map(
        (entry) => entry.providedBy
      )
    ).not.toContain("crm_follow_up");
  });

  test("the inbox imports nothing of crm_*: it learns no lead (ADR-0013)", () => {
    for (const file of sourceFiles("src/modules/omnichannel-inbox")) {
      const text = code(read(file));

      expect(text).not.toMatch(/crm-follow-up|crm-leads|crm_follow_up_stop/);
      expect(text).not.toMatch(/awcms_crm_|awcms_contact_link_evidence/);
    }
  });

  test("the AsyncAPI channel, operation and payload exist, and the payload carries ids only", () => {
    const spec = read("asyncapi/awcms-domain-events.asyncapi.yaml");

    expect(spec).toContain(
      `  ${CONTACT_REPLIED_EVENT}:\n    address: ${CONTACT_REPLIED_EVENT}`
    );
    expect(spec).toContain("publishOmnichannelInboxContactReplied:");

    const schema = spec.slice(
      spec.indexOf("    OmnichannelInboxContactReplied:")
    );
    const properties = [
      ...schema
        .slice(schema.indexOf("      properties:"))
        .matchAll(/^ {8}(\w+):/gm)
    ].map((match) => match[1]);

    expect(properties).toEqual([
      "contractVersion",
      "privacyClass",
      "sourceKind",
      "channelAccountId",
      "contactRef",
      "sourceEventId",
      "inboundAt"
    ]);
  });
});

describe("the port: neutral ground, counts only", () => {
  test("it imports nothing", () => {
    const text = code(
      read("src/modules/_shared/ports/crm-follow-up-stop-port.ts")
    );

    expect(text).not.toMatch(/^\s*import\s/m);
  });

  test("it is provided by crm_follow_up and versioned", () => {
    expect(crmFollowUpModule.capabilities?.provides).toContain(
      "crm_follow_up_stop"
    );
    expect(CAPABILITY_CONTRACT_VERSIONS.crm_follow_up_stop).toBe("1.1.0");
    expect(CAPABILITY_CONTRACT_VERSIONS.crm_lead).toBe("1.2.0");
  });

  test("the port admits the reply kind (S1) and the two consent kinds (S3, with the sql/971 CHECK)", () => {
    expect([...CONTACT_STOP_KINDS]).toEqual([
      "reply_received",
      "consent_withdrawn",
      "sender_blocked"
    ]);
    expect([...STOP_SOURCES]).toEqual(["lead_event", "staff", "inbound_event"]);
  });

  test("the result type has counts and no id", () => {
    const text = read("src/modules/_shared/ports/crm-follow-up-stop-port.ts");
    const result = text.slice(
      text.indexOf("export type CrmFollowUpContactStopResult")
    );

    expect(result.slice(0, result.indexOf("};"))).toMatch(
      /leads: number;[\s\S]*stopped: number;[\s\S]*replayed: number;[\s\S]*ignored: number;/
    );
    expect(result.slice(0, result.indexOf("};"))).not.toMatch(
      /leadId|contactRef/
    );
  });
});

describe("ordering never reads a clock", () => {
  test("the consumer, the adapter and the applicability predicate use no now() / Date.now / new Date for ordering", () => {
    for (const file of [
      "src/modules/crm-follow-up/application/contact-reply-consumer.ts",
      "src/modules/crm-follow-up/application/contact-stop.ts"
    ]) {
      const text = code(read(file));

      expect(text).not.toMatch(/Date\.now\(|\bnow\(\)/);
    }

    const engine = code(
      read("src/modules/crm-follow-up/application/task-engine.ts")
    );
    const predicate = engine.slice(
      engine.indexOf("export async function leadStopApplies"),
      engine.indexOf("export async function isActiveTenantUser")
    );

    // The application holds NO copy of the predicate: it calls the one SQL
    // function the task insert guard also calls (L-3).
    expect(predicate).toContain("awcms_crm_follow_up_stop_applies");
    expect(predicate).not.toMatch(/now\(\)|Date\.now|occurred_at|recorded_at/);
    expect(engine).not.toMatch(/stopAppliesSql|leadHasStopSignal/);

    for (const file of [
      "src/modules/crm-follow-up/application/follow-up-dispatch.ts",
      "src/modules/crm-follow-up/application/simulation.ts"
    ]) {
      const text = code(read(file));

      expect(text).toContain("leadStopApplies(");
      expect(text).not.toMatch(/FROM awcms_crm_follow_up_stop_signals/);
    }
  });

  test("the stop is ordered by the SOURCE event's sequence, not the derived event's", () => {
    const text = code(
      read("src/modules/crm-follow-up/application/contact-reply-consumer.ts")
    );

    expect(text).toContain("sourceSequence: row.event_sequence");
    expect(text).not.toContain("event.eventSequence");
  });
});

describe("sql/970 pins", () => {
  const sql = read("sql/970_awcms_crm_follow_up_contact_reply_stop.sql");

  test("the source CHECK has exactly the three branches, inbound only for reply_received with a sequence", () => {
    expect(sql).toMatch(
      /source = 'inbound_event' AND source_event_id IS NOT NULL\s+AND recorded_by IS NULL\s+AND source_event_sequence IS NOT NULL AND source_event_sequence > 0\s+AND kind = 'reply_received'/
    );
    // lead-event and staff stops refuse a sequence.
    expect(sql).toMatch(
      /source = 'lead_event'[\s\S]*source_event_sequence IS NULL[\s\S]*source = 'staff'[\s\S]*source_event_sequence IS NULL/
    );
  });

  test("the ordering predicate is ONE SQL function that the insert guard calls, and ordering is by insertion order (not 'commit order')", () => {
    expect(sql).toMatch(
      /CREATE OR REPLACE FUNCTION awcms_crm_follow_up_stop_applies\(/
    );
    expect(sql).toContain("s.source_event_sequence IS NULL");
    expect(sql).toContain(
      "s.source_event_sequence >\n               awcms_crm_follow_up_cadence_start("
    );
    expect(sql).toMatch(
      /IF awcms_crm_follow_up_stop_applies\(\s+NEW\.tenant_id, NEW\.lead_id, true, NEW\.source_event_sequence\)/
    );
    expect(sql).not.toMatch(/monotone commit[- ]order/i);

    for (const file of [
      "src/modules/_shared/ports/crm-follow-up-stop-port.ts",
      "src/modules/_shared/domain-event-consumer-contract.ts",
      "src/modules/crm-follow-up/application/task-engine.ts"
    ]) {
      expect(read(file)).not.toMatch(/monotone commit[- ]order/i);
    }
  });

  test("the worker gets READ-only column grants, and never a method, a provenance or a name", () => {
    const grants = [
      ...sql.matchAll(/GRANT SELECT \(([^)]*)\)\s+ON (\w+) TO awcms_worker/g)
    ];

    expect(grants.map((match) => match[2])).toEqual([
      "awcms_contact_link_evidence",
      "awcms_crm_leads"
    ]);

    const columns = grants.flatMap((match) =>
      match[1]!.split(",").map((column) => column.trim())
    );

    for (const forbidden of [
      "method",
      "provenance_ref",
      "recorded_by",
      "display_name",
      "owner_tenant_user_id"
    ]) {
      expect(columns).not.toContain(forbidden);
    }
    expect(sql).not.toMatch(
      /GRANT (INSERT|UPDATE|DELETE)[^;]*awcms_(contact_link_evidence|crm_leads)/
    );
  });
});
