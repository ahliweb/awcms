/**
 * Inbox conversation sources of other modules, slice 2 (Issue #2322,
 * ADR-0206): the projection of the four neutral events, through the real
 * dispatcher as `awcms_worker`, and the rebuild.
 *
 * No base module declares a source, so the suite adds one to the registry for
 * its own duration and publishes through the public builder.
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test
} from "bun:test";

import {
  assertRejected,
  getAdminSql,
  getRuntimeSql,
  getWorkerRoleSql,
  integrationEnabled,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase,
  workerRoleActivated
} from "./harness";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { listModules } from "../../src/modules";
import {
  buildInboxSourceEvent,
  type InboxSourceFact
} from "../../src/modules/_shared/inbox-source-contract";
import type { ModuleDescriptor } from "../../src/modules/_shared/module-contract";
import { handleContactReplied } from "../../src/modules/crm-follow-up/application/contact-reply-consumer";
import { createCrmLeadPortAdapter } from "../../src/modules/crm-leads/application/crm-lead-port-adapter";
import { appendDomainEvent } from "../../src/modules/domain-event-runtime/application/append-domain-event";
import { dispatchDomainEventsForTenant } from "../../src/modules/domain-event-runtime/application/dispatch-domain-events";
import { rebuildProjection } from "../../src/modules/omnichannel-inbox/application/conversation-projector";
import { applyRecentSourceCustomerStates } from "../../src/modules/omnichannel-inbox/application/source-event-projector";

setDefaultTimeout(60_000);

const TENANT = "a2322000-0000-4000-8000-00000000000c";
const APP = "sample_chat_app";
const SOURCE = "sample_chat";
const PLANTED = "planted-2322-projection";
const REPLIED = "awcms.omnichannel_inbox.conversation.contact_replied";
const MINUTE = 60_000;

const sourceModule = {
  key: APP,
  name: "Sample Chat App",
  version: "0.1.0",
  status: "experimental",
  description: "A test source of the inbox.",
  dependencies: ["domain_event_runtime"],
  inboxConversationSources: [
    {
      sourceKey: SOURCE,
      label: "Sample chat",
      description: "A test channel.",
      channelProviders: ["telegram"]
    }
  ]
} as ModuleDescriptor;

let savedInbox: string | undefined;
let savedFollowUp: string | undefined;
let botSerial = 9_300_000;

/** A past instant, `minutes` before now. */
const ago = (minutes: number) => new Date(Date.now() - minutes * MINUTE);

async function publish(fact: InboxSourceFact): Promise<string> {
  const result = await withTenantOrThrow(getRuntimeSql(), TENANT, (tx) =>
    appendDomainEvent(tx, TENANT, buildInboxSourceEvent(APP, fact))
  );

  return result.eventId;
}

function interaction(
  conversationRef: string,
  contactRef: string,
  receivedAt: Date,
  channelAccountId: string | null = null
) {
  return publish({
    kind: "interaction",
    sourceKey: SOURCE,
    conversationRef,
    contactRef,
    channelAccountId,
    receivedAt
  });
}

function reply(conversationRef: string, repliedAt: Date) {
  return publish({
    kind: "reply",
    sourceKey: SOURCE,
    conversationRef,
    repliedAt
  });
}

function optOut(contactRef: string) {
  return publish({
    kind: "consent",
    sourceKey: SOURCE,
    contactRef,
    action: "opt_out",
    occurredAt: new Date()
  });
}

function erasure(contactRef: string) {
  return publish({
    kind: "erasure",
    sourceKey: SOURCE,
    contactRef,
    erasedAt: new Date()
  });
}

async function dispatch(): Promise<void> {
  for (let pass = 0; pass < 5; pass += 1) {
    const result = await dispatchDomainEventsForTenant(
      getWorkerRoleSql(),
      TENANT,
      { limit: 100 }
    );

    if (result.claimed === 0) return;
  }
}

async function seedBot(): Promise<string> {
  botSerial += 1;
  const rows = (await getAdminSql()`
    INSERT INTO awcms_channel_accounts
      (tenant_id, provider, account_kind, external_id, display_name, auth_mode,
       status)
    VALUES (${TENANT}, 'telegram', 'bot', ${String(botSerial)},
            ${`bot-${botSerial}`}, 'bot_token', 'connected')
    RETURNING id
  `) as { id: string }[];

  return rows[0]!.id;
}

async function conversations() {
  return (await getAdminSql()`
    SELECT source_ref::text AS source_ref, source_kind,
           contact_ref::text AS contact_ref, customer_state, status,
           awaiting_since, response_due_kind, first_responded_at,
           last_responded_at, answered_through, first_inbound_at,
           last_inbound_at
    FROM awcms_inbox_conversations
    WHERE tenant_id = ${TENANT}
    ORDER BY source_ref
  `) as Record<string, unknown>[];
}

async function conversation(sourceRef: string) {
  return (await conversations()).find((row) => row.source_ref === sourceRef);
}

async function repliedEvents() {
  return (await getAdminSql()`
    SELECT payload FROM awcms_domain_events
    WHERE tenant_id = ${TENANT} AND event_type = ${REPLIED}
    ORDER BY event_sequence
  `) as { payload: Record<string, unknown> }[];
}

async function eventCount(): Promise<number> {
  const rows = (await getAdminSql()`
    SELECT count(*)::int AS n FROM awcms_domain_events
    WHERE tenant_id = ${TENANT}
  `) as { n: number }[];

  return rows[0]!.n;
}

const suite = integrationEnabled ? describe : describe.skip;

suite("inbox conversation sources, projection (#2322)", () => {
  beforeAll(async () => {
    savedInbox = process.env.OMNICHANNEL_INBOX_ENABLED;
    savedFollowUp = process.env.CRM_FOLLOW_UP_ENABLED;
    process.env.OMNICHANNEL_INBOX_ENABLED = "true";
    process.env.CRM_FOLLOW_UP_ENABLED = "true";
    listModules().push(sourceModule);
    await setupIntegrationDatabase();
  });

  afterAll(async () => {
    listModules().splice(listModules().indexOf(sourceModule), 1);
    if (savedInbox === undefined) delete process.env.OMNICHANNEL_INBOX_ENABLED;
    else process.env.OMNICHANNEL_INBOX_ENABLED = savedInbox;
    if (savedFollowUp === undefined) delete process.env.CRM_FOLLOW_UP_ENABLED;
    else process.env.CRM_FOLLOW_UP_ENABLED = savedFollowUp;
    await teardownIntegrationDatabase();
  });

  beforeEach(async () => {
    expect(workerRoleActivated).toBe(true);
    await resetDatabase();
    await getAdminSql()`
      INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
      VALUES (${TENANT}, 'inbox-projection', 'Inbox Projection')
    `;
    await getAdminSql()`
      INSERT INTO awcms_inbox_sla_policies
        (tenant_id, name, timezone, first_response_minutes,
         next_response_minutes, working_hours)
      VALUES (${TENANT}, 'Default', 'UTC', 60, 60,
              '[{"start":0,"end":1440},{"start":0,"end":1440},{"start":0,"end":1440},{"start":0,"end":1440},{"start":0,"end":1440},{"start":0,"end":1440},{"start":0,"end":1440}]'::jsonb)
    `;
  });

  test("an interaction becomes one waiting conversation; a second dispatch changes nothing", async () => {
    const ref = crypto.randomUUID();
    const contact = crypto.randomUUID();

    await interaction(ref, contact, ago(10));
    await dispatch();
    await dispatch();

    const rows = await conversations();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      source_ref: ref,
      source_kind: SOURCE,
      contact_ref: contact,
      customer_state: "active",
      response_due_kind: "first"
    });
    expect(rows[0]!.awaiting_since).not.toBeNull();
    // No channel account: nothing to report to the follow-up work.
    expect(await repliedEvents()).toHaveLength(0);
  });

  test("with an account, contact_replied names the contact once and crm_follow_up accepts it", async () => {
    const bot = await seedBot();
    const ref = crypto.randomUUID();
    const contact = crypto.randomUUID();

    await interaction(ref, contact, ago(10), bot);
    await dispatch();
    await dispatch();

    const events = await repliedEvents();
    expect(events).toHaveLength(1);
    expect(events[0]!.payload).toMatchObject({
      sourceKind: SOURCE,
      channelAccountId: bot,
      contactRef: contact
    });

    const [stored] = (await getAdminSql()`
      SELECT id, payload, event_sequence::text AS seq
      FROM awcms_domain_events
      WHERE tenant_id = ${TENANT} AND event_type = ${REPLIED}
    `) as { id: string; payload: Record<string, unknown>; seq: string }[];
    const result = await withTenantOrThrow(getRuntimeSql(), TENANT, (tx) =>
      handleContactReplied(
        tx,
        TENANT,
        {
          id: stored!.id,
          eventType: REPLIED,
          eventVersion: "1.0",
          aggregateType: "omnichannel_inbox.conversation",
          aggregateId: ref,
          orderKey: ref,
          correlationId: null,
          causationId: null,
          producerModule: "omnichannel_inbox",
          eventSequence: stored!.seq,
          payload: stored!.payload
        } as Parameters<typeof handleContactReplied>[2],
        { leadPort: createCrmLeadPortAdapter() }
      )
    );

    expect(result.handled).toBe(true);
  });

  test("an account of a provider the source does not declare projects nothing", async () => {
    const [account] = (await getAdminSql()`
      INSERT INTO awcms_channel_accounts
        (tenant_id, provider, account_kind, external_id, display_name,
         auth_mode, status)
      VALUES (${TENANT}, 'sample_other', 'account', 'other-1', 'other',
              'api_token', 'connected')
      RETURNING id
    `) as { id: string }[];

    await interaction(
      crypto.randomUUID(),
      crypto.randomUUID(),
      ago(10),
      account!.id
    );
    await dispatch();

    expect(await conversations()).toHaveLength(0);
    expect(await repliedEvents()).toHaveLength(0);
  });

  test("a staff reply ends the wait, and the next message is measured as a next response", async () => {
    const ref = crypto.randomUUID();
    const contact = crypto.randomUUID();
    const repliedAt = ago(20);

    await interaction(ref, contact, ago(30));
    await dispatch();
    await reply(ref, repliedAt);
    await dispatch();

    const answered = await conversation(ref);
    expect(answered!.awaiting_since).toBeNull();
    expect(answered!.response_due_kind).toBeNull();
    expect(answered!.first_responded_at).toEqual(repliedAt);
    expect(answered!.last_responded_at).toEqual(repliedAt);

    const nextAt = ago(10);
    await interaction(ref, contact, nextAt);
    await dispatch();

    const waiting = await conversation(ref);
    expect(waiting!.awaiting_since).toEqual(nextAt);
    expect(waiting!.response_due_kind).toBe("next");
  });

  test("a reply that arrives after a newer message leaves that message waiting", async () => {
    const ref = crypto.randomUUID();
    const contact = crypto.randomUUID();
    const newerAt = ago(10);

    await interaction(ref, contact, ago(30));
    await interaction(ref, contact, newerAt);
    await dispatch();
    await reply(ref, ago(20));
    await dispatch();

    expect((await conversation(ref))!.awaiting_since).toEqual(newerAt);
  });

  test("consent and erasure published before the conversation are applied on creation", async () => {
    const opted = crypto.randomUUID();
    const erased = crypto.randomUUID();
    const optedRef = crypto.randomUUID();
    const erasedRef = crypto.randomUUID();

    await optOut(opted);
    await erasure(erased);
    await dispatch();
    await interaction(optedRef, opted, ago(10));
    await interaction(erasedRef, erased, ago(10));
    await dispatch();

    expect(await conversation(optedRef)).toMatchObject({
      customer_state: "opted_out",
      awaiting_since: null
    });
    expect(await conversation(erasedRef)).toMatchObject({
      customer_state: "withdrawn",
      status: "closed",
      awaiting_since: null
    });
  });

  test("an erasure reaches every conversation of the contact", async () => {
    const contact = crypto.randomUUID();

    await interaction(crypto.randomUUID(), contact, ago(10));
    await interaction(crypto.randomUUID(), contact, ago(9));
    await erasure(contact);
    await dispatch();

    const rows = await conversations();
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.customer_state === "withdrawn")).toBe(true);
  });

  test("the SLA sweep applies an opt-out the consumer never saw", async () => {
    const contact = crypto.randomUUID();
    const ref = crypto.randomUUID();

    await interaction(ref, contact, ago(10));
    await dispatch();
    await optOut(contact);

    const applied = await withTenantOrThrow(getRuntimeSql(), TENANT, (tx) =>
      applyRecentSourceCustomerStates(tx, TENANT, ago(60))
    );

    expect(applied).toBe(1);
    expect((await conversation(ref))!.customer_state).toBe("opted_out");
  });

  test("a rebuild gives the same rows and appends no event", async () => {
    const bot = await seedBot();
    const contact = crypto.randomUUID();
    const other = crypto.randomUUID();
    const ref = crypto.randomUUID();

    await interaction(ref, contact, ago(40), bot);
    await reply(ref, ago(30));
    await interaction(ref, contact, ago(20), bot);
    await interaction(crypto.randomUUID(), other, ago(15));
    await optOut(other);
    await dispatch();

    const before = await conversations();
    const events = await eventCount();

    await getAdminSql()`
      DELETE FROM awcms_inbox_conversations WHERE tenant_id = ${TENANT}
    `;
    await withTenantOrThrow(getRuntimeSql(), TENANT, (tx) =>
      rebuildProjection(tx, TENANT)
    );

    expect(await conversations()).toEqual(before);
    expect(await eventCount()).toBe(events);
  });

  test("a stored event with a field outside the contract projects nothing", async () => {
    const ref = crypto.randomUUID();
    const built = buildInboxSourceEvent(APP, {
      kind: "interaction",
      sourceKey: SOURCE,
      conversationRef: ref,
      contactRef: crypto.randomUUID(),
      channelAccountId: null,
      receivedAt: new Date()
    });
    const payload = { ...built.payload, body: PLANTED };

    // Past the outbox, which refuses it, straight into the log.
    await getAdminSql()`
      INSERT INTO awcms_domain_events
        (tenant_id, event_type, event_version, aggregate_type, aggregate_id,
         order_key, producer_module, payload)
      VALUES (${TENANT}, ${built.eventType}, '1.0', ${built.aggregateType},
              ${ref}, ${`${built.aggregateType}:${ref}`}, ${APP}, ${payload})
    `;
    await withTenantOrThrow(getRuntimeSql(), TENANT, (tx) =>
      rebuildProjection(tx, TENANT)
    );

    expect(await conversations()).toHaveLength(0);
    const traces = (await getAdminSql()`
      SELECT
        (SELECT count(*) FROM awcms_inbox_activity
          WHERE tenant_id = ${TENANT})::int AS activity,
        (SELECT count(*) FROM awcms_audit_events
          WHERE tenant_id = ${TENANT}
            AND attributes::text LIKE ${`%${PLANTED}%`})::int AS audit
    `) as { activity: number; audit: number }[];
    expect(traces[0]).toEqual({ activity: 0, audit: 0 });
  });

  test("a source module that is off for the tenant opens no conversation", async () => {
    await getAdminSql()`
      INSERT INTO awcms_modules (module_key, module_name)
      VALUES (${APP}, 'Sample Chat App')
      ON CONFLICT (module_key) DO NOTHING
    `;
    await getAdminSql()`
      INSERT INTO awcms_tenant_modules (tenant_id, module_key, enabled)
      VALUES (${TENANT}, ${APP}, false)
    `;

    await interaction(crypto.randomUUID(), crypto.randomUUID(), ago(10));
    await dispatch();

    expect(await conversations()).toHaveLength(0);
  });

  test("the projector's role cannot write a response stamp without a reply event", async () => {
    const ref = crypto.randomUUID();

    await interaction(ref, crypto.randomUUID(), ago(10));
    await dispatch();

    const error = await assertRejected(
      getWorkerRoleSql().begin(async (tx) => {
        await tx`SELECT set_config('app.current_tenant_id', ${TENANT}, true)`;
        await tx`
          UPDATE awcms_inbox_conversations
          SET first_responded_at = now(), last_responded_at = now()
          WHERE source_ref = ${ref}
        `;
      }),
      "a forged response"
    );

    expect(error.message).toContain("WORKER_RESPONSE_ONLY_FROM_A_REPLY");
  });
});
