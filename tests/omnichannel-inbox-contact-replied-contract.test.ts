/**
 * The emission of `contact_replied` (Issue #1485 O2, ADR-0187 slice S2), pinned
 * from source and from the AsyncAPI contract (no database). The behaviour is
 * proved in `integration/omnichannel-inbox-contact-replied.integration`.
 *
 * What a source test pins that a behavioural one cannot: that the emission has
 * ONE call site (the projector consumer), so a rebuild, the SLA sweep and the
 * rebuild route can never reach it, and that the payload the emitter builds and
 * the AsyncAPI schema list the same ids-only keys.
 */
import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, test } from "bun:test";
import { parse } from "yaml";

const ROOT = path.resolve(import.meta.dir, "..");
const read = (file: string) => readFileSync(path.join(ROOT, file), "utf8");

const PAYLOAD_KEYS = [
  "channelAccountId",
  "contactRef",
  "contractVersion",
  "inboundAt",
  "privacyClass",
  "sourceEventId",
  "sourceKind"
];

describe("the inbox emits contact_replied from ONE place (ADR-0187 S2)", () => {
  test("only the projector consumer in module.ts calls the emitter; the projection, the sweep and the rebuild route never do", () => {
    const callers = [
      "src/modules/omnichannel-inbox/module.ts",
      "src/modules/omnichannel-inbox/application/conversation-projector.ts",
      "src/modules/omnichannel-inbox/application/sla-job.ts",
      "src/pages/api/v1/omnichannel-inbox/projection/rebuild.ts"
    ];

    for (const file of callers) {
      const source = read(file);
      const calls = /emitContactReplied|contact-replied-emitter/.test(source);

      expect({ file, calls }).toEqual({
        file,
        calls: file.endsWith("module.ts")
      });
    }

    // And nothing else under the inbox appends the event.
    for (const file of [
      "src/modules/omnichannel-inbox/application/conversation-projector.ts",
      "src/modules/omnichannel-inbox/application/sla-job.ts"
    ]) {
      expect(read(file)).not.toContain("appendDomainEvent");
      expect(read(file)).not.toContain("CONTACT_REPLIED_EVENT_TYPE");
    }
  });

  test("the emitter reads the envelope with the projection's own reader, requires a channel account and appends in the caller's transaction", () => {
    const source = read(
      "src/modules/omnichannel-inbox/application/contact-replied-emitter.ts"
    );

    expect(source).toContain("readEnvelope(event.eventType, event.payload)");
    expect(source).toContain('fact.kind !== "inbound"');
    expect(source).toContain("fact.channelAccountId === null");
    expect(source).toContain("appendDomainEvent(tx, tenantId");
    // No clock orders anything here, and nothing is read from a CRM table.
    expect(source).not.toMatch(/awcms_crm_|crm-leads|crm-follow-up/);
    expect(source).not.toContain("Date.now");
  });

  test("the payload keys the emitter builds are exactly the AsyncAPI schema's required and declared keys (ids and an instant only)", () => {
    const source = read(
      "src/modules/omnichannel-inbox/application/contact-replied-emitter.ts"
    );
    const block = source.slice(source.indexOf("payload: {"));
    const emitted = [...block.matchAll(/^\s{6}(\w+):/gm)]
      .map((match) => match[1]!)
      .slice(0, PAYLOAD_KEYS.length)
      .sort();
    const document = parse(
      read("asyncapi/awcms-domain-events.asyncapi.yaml")
    ) as {
      components: {
        schemas: Record<
          string,
          { required: string[]; properties: Record<string, unknown> }
        >;
      };
    };
    const schema = document.components.schemas.OmnichannelInboxContactReplied!;

    expect(emitted).toEqual(PAYLOAD_KEYS);
    expect([...schema.required].sort()).toEqual(PAYLOAD_KEYS);
    expect(Object.keys(schema.properties).sort()).toEqual(PAYLOAD_KEYS);
  });
});
