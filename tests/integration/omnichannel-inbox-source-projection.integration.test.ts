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
  spyOn,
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
import {
  INBOX_WORKER_GUARD_HELPER_FUNCTIONS,
  pinInvokerFunction
} from "../../scripts/security-readiness";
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
import { applyRecentSourceCustomerStates } from "../../src/modules/omnichannel-inbox/application/source-state-sweep";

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

/** An event of the source as another module of the app would publish it. */
async function publishAs(
  producer: string,
  fact: InboxSourceFact
): Promise<void> {
  await withTenantOrThrow(getRuntimeSql(), TENANT, (tx) =>
    appendDomainEvent(tx, TENANT, buildInboxSourceEvent(producer, fact))
  );
}

/** Every log line written while `work` runs. */
async function capturedLogs(work: () => Promise<unknown>): Promise<string> {
  const lines: string[] = [];
  const spy = spyOn(console, "log").mockImplementation((...args) => {
    lines.push(args.map(String).join(" "));
  });

  try {
    await work();
  } finally {
    spy.mockRestore();
  }

  return lines.join("\n");
}

async function sequenceOf(eventId: string): Promise<string> {
  const rows = (await getAdminSql()`
    SELECT event_sequence::text AS seq FROM awcms_domain_events
    WHERE tenant_id = ${TENANT} AND id = ${eventId}
  `) as { seq: string }[];

  return rows[0]!.seq;
}

/** The stamp update the projector makes, run as its role. */
function stampAsWorker(sourceRef: string, at: Date, sequence: string) {
  return getWorkerRoleSql().begin(async (tx) => {
    await tx`SELECT set_config('app.current_tenant_id', ${TENANT}, true)`;
    await tx`
      UPDATE awcms_inbox_conversations
      SET first_responded_at = ${at}, last_responded_at = ${at},
          reply_event_sequence = ${sequence}::bigint
      WHERE tenant_id = ${TENANT} AND source_ref = ${sourceRef}
    `;
  });
}

async function fullRows() {
  return (await getAdminSql()`
    SELECT * FROM awcms_inbox_conversations
    WHERE tenant_id = ${TENANT} ORDER BY id
  `) as Record<string, unknown>[];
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

  test("the SLA sweep applies an erasure recorded before a consent change that was applied", async () => {
    const contact = crypto.randomUUID();
    const ref = crypto.randomUUID();

    await interaction(ref, contact, ago(10));
    await dispatch();
    await erasure(contact);
    // Its delivery failed for good; the later change is delivered.
    await getAdminSql()`
      UPDATE awcms_domain_event_deliveries d SET status = 'dead_letter'
      FROM awcms_domain_events e
      WHERE e.id = d.event_id AND e.event_type = 'awcms.inbox_source.contact.erased'
    `;
    await optOut(contact);
    await dispatch();
    expect((await conversation(ref))!.customer_state).toBe("opted_out");

    const sweep = () =>
      withTenantOrThrow(getRuntimeSql(), TENANT, (tx) =>
        applyRecentSourceCustomerStates(tx, TENANT, ago(60))
      );

    expect(await sweep()).toBe(1);
    expect(await conversation(ref)).toMatchObject({
      customer_state: "withdrawn",
      status: "closed"
    });
    expect(await sweep()).toBe(0);
  });

  test("the SLA sweep knows the source module without the interaction in the log", async () => {
    const contact = crypto.randomUUID();
    const ref = crypto.randomUUID();

    await interaction(ref, contact, ago(10));
    await dispatch();
    await getAdminSql().begin(async (tx) => {
      await tx.unsafe("SET LOCAL session_replication_role = replica");
      await tx`
        DELETE FROM awcms_domain_events
        WHERE tenant_id = ${TENANT} AND aggregate_id = ${ref}
      `;
    });
    await optOut(contact);

    expect(
      await withTenantOrThrow(getRuntimeSql(), TENANT, (tx) =>
        applyRecentSourceCustomerStates(tx, TENANT, ago(60))
      )
    ).toBe(1);
  });

  test("only a withdrawal may name an older event", async () => {
    const contact = crypto.randomUUID();
    const ref = crypto.randomUUID();

    await interaction(ref, contact, ago(10));
    await dispatch();
    await optOut(contact);
    await dispatch();
    await publish({
      kind: "consent",
      sourceKey: SOURCE,
      contactRef: contact,
      action: "opt_in",
      occurredAt: new Date()
    });
    await dispatch();

    const [older] = (await getAdminSql()`
      SELECT event_sequence::text AS seq FROM awcms_domain_events
      WHERE tenant_id = ${TENANT} AND aggregate_id = ${contact}
        AND payload->>'action' = 'opt_out'
    `) as { seq: string }[];
    const attempt = withTenantOrThrow(
      getRuntimeSql(),
      TENANT,
      (tx) => tx`
        UPDATE awcms_inbox_conversations
        SET customer_state = 'opted_out',
            customer_state_sequence = ${older!.seq}::bigint
        WHERE tenant_id = ${TENANT} AND source_ref = ${ref}
      `
    );

    expect(
      await attempt.then(
        () => "written",
        (error) => error.errno
      )
    ).toBe("23514");
  });

  test("a missing source module is filled once, then the sweep applies the erasure", async () => {
    const contact = crypto.randomUUID();
    const ref = crypto.randomUUID();

    await interaction(ref, contact, ago(10));
    await dispatch();
    // As a row from before sql/1371.
    await getAdminSql().begin(async (tx) => {
      await tx.unsafe("SET LOCAL session_replication_role = replica");
      await tx`
        UPDATE awcms_inbox_conversations SET source_module = NULL
        WHERE tenant_id = ${TENANT} AND source_ref = ${ref}
      `;
    });
    await erasure(contact);

    const sweep = () =>
      withTenantOrThrow(getRuntimeSql(), TENANT, (tx) =>
        applyRecentSourceCustomerStates(tx, TENANT, ago(60))
      );
    const fill = (moduleKey: string) =>
      getAdminSql()`
        UPDATE awcms_inbox_conversations SET source_module = ${moduleKey}
        WHERE tenant_id = ${TENANT} AND source_ref = ${ref}
      `.then(
        () => "written",
        (error) => error.errno
      );

    expect(await sweep()).toBe(0);
    expect(await fill(sourceModule.key)).toBe("written");
    expect(await fill("other")).toBe("23514");
    expect(await sweep()).toBe(1);
    expect((await conversation(ref))!.customer_state).toBe("withdrawn");
  });

  test("the projector's role cannot move a conversation to another module", async () => {
    const ref = crypto.randomUUID();

    await interaction(ref, crypto.randomUUID(), ago(10));
    await dispatch();

    const attempt = getWorkerRoleSql().begin(async (tx) => {
      await tx`SELECT set_config('app.current_tenant_id', ${TENANT}, true)`;
      await tx`
        UPDATE awcms_inbox_conversations SET source_module = 'other'
        WHERE tenant_id = ${TENANT} AND source_ref = ${ref}
      `;
    });

    expect(
      await attempt.then(
        () => "written",
        (error) => error.errno
      )
    ).toBe("42501");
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

  test("replaying onto existing rows changes nothing and emits nothing again", async () => {
    const bot = await seedBot();
    const ref = crypto.randomUUID();
    const contact = crypto.randomUUID();

    await interaction(ref, contact, ago(30), bot);
    await reply(ref, ago(20));
    await interaction(ref, contact, ago(10), bot);
    await optOut(contact);
    await dispatch();

    const rows = await fullRows();
    const events = await eventCount();
    const emitted = (await repliedEvents()).length;
    expect(rows).toHaveLength(1);
    expect(emitted).toBeGreaterThanOrEqual(1);

    // A rebuild over the rows that are there.
    await withTenantOrThrow(getRuntimeSql(), TENANT, (tx) =>
      rebuildProjection(tx, TENANT)
    );

    expect(await fullRows()).toEqual(rows);
    expect(await eventCount()).toBe(events);

    // The same deliveries handed to the consumer again.
    await getAdminSql()`
      UPDATE awcms_domain_event_deliveries SET status = 'pending'
      WHERE tenant_id = ${TENANT}
        AND consumer_name = 'omnichannel_inbox.conversation_projector'
    `;
    const redelivered = await dispatchDomainEventsForTenant(
      getWorkerRoleSql(),
      TENANT,
      { limit: 100 }
    );
    expect(redelivered.claimed).toBeGreaterThanOrEqual(1);
    await dispatch();

    expect(await fullRows()).toEqual(rows);
    expect(await repliedEvents()).toHaveLength(emitted);
  });

  test("a refused event leaves no planted value in the logs", async () => {
    const ref = crypto.randomUUID();
    const built = buildInboxSourceEvent(APP, {
      kind: "interaction",
      sourceKey: SOURCE,
      conversationRef: ref,
      contactRef: crypto.randomUUID(),
      channelAccountId: null,
      receivedAt: ago(10)
    });

    for (const payload of [
      { ...built.payload, body: PLANTED },
      { ...built.payload, [PLANTED]: true },
      { ...built.payload, receivedAt: PLANTED }
    ]) {
      await getAdminSql()`
        INSERT INTO awcms_domain_events
          (tenant_id, event_type, event_version, aggregate_type, aggregate_id,
           order_key, producer_module, payload)
        VALUES (${TENANT}, ${built.eventType}, '1.0', ${built.aggregateType},
                ${ref}, ${`${built.aggregateType}:${ref}`}, ${APP}, ${payload})
      `;
    }

    const logs = await capturedLogs(() =>
      withTenantOrThrow(getRuntimeSql(), TENANT, (tx) =>
        rebuildProjection(tx, TENANT)
      )
    );

    expect(logs).toContain("omnichannel_inbox.source_event_refused");
    expect(logs).not.toContain(PLANTED);
    expect(await conversations()).toHaveLength(0);
  });

  test("another module's events under this source key change nothing", async () => {
    const other = "sample_other_app";
    const ref = crypto.randomUUID();
    const contact = crypto.randomUUID();

    await interaction(ref, contact, ago(30));
    await dispatch();
    const before = await fullRows();

    await publishAs(other, {
      kind: "interaction",
      sourceKey: SOURCE,
      conversationRef: crypto.randomUUID(),
      contactRef: contact,
      channelAccountId: null,
      receivedAt: ago(10)
    });
    await publishAs(other, {
      kind: "reply",
      sourceKey: SOURCE,
      conversationRef: ref,
      repliedAt: ago(5)
    });
    await publishAs(other, {
      kind: "erasure",
      sourceKey: SOURCE,
      contactRef: contact,
      erasedAt: new Date()
    });
    await dispatch();

    const applied = await withTenantOrThrow(getRuntimeSql(), TENANT, (tx) =>
      applyRecentSourceCustomerStates(tx, TENANT, ago(60))
    );

    expect(applied).toBe(0);
    expect(await fullRows()).toEqual(before);
  });

  test("an interaction naming another contact is not projected", async () => {
    const ref = crypto.randomUUID();
    const contact = crypto.randomUUID();

    await interaction(ref, contact, ago(30));
    await dispatch();
    const before = await fullRows();

    await interaction(ref, crypto.randomUUID(), ago(10));
    const logs = await capturedLogs(dispatch);

    expect(logs).toContain("contact_mismatch");
    expect(await fullRows()).toEqual(before);
  });

  test("a reply before the first message or past the skew limit is ignored", async () => {
    const ref = crypto.randomUUID();

    await interaction(ref, crypto.randomUUID(), ago(30));
    await dispatch();
    await reply(ref, ago(31));
    await reply(ref, ago(-10));
    await dispatch();

    const waiting = await conversation(ref);
    expect(waiting!.first_responded_at).toBeNull();
    expect(waiting!.awaiting_since).not.toBeNull();

    const within = ago(-4);
    await reply(ref, within);
    await dispatch();

    expect((await conversation(ref))!.first_responded_at).toEqual(within);
  });

  test("the guard takes only this conversation's reply event and its instant", async () => {
    const ref = crypto.randomUUID();
    const otherRef = crypto.randomUUID();

    await interaction(ref, crypto.randomUUID(), ago(30));
    await interaction(otherRef, crypto.randomUUID(), ago(30));
    await dispatch();

    // Stored but not dispatched: the rows are still unanswered.
    const repliedAt = ago(20);
    const own = await sequenceOf(await reply(ref, repliedAt));
    const foreign = await sequenceOf(await reply(otherRef, repliedAt));

    for (const [at, sequence, what] of [
      [repliedAt, foreign, "another conversation's reply"],
      [ago(5), own, "a stamp the reply does not say"]
    ] as const) {
      const error = await assertRejected(
        stampAsWorker(ref, at, sequence),
        what
      );

      expect(error.message).toContain("WORKER_RESPONSE_ONLY_FROM_A_REPLY");
    }

    await stampAsWorker(ref, repliedAt, own);
    expect((await conversation(ref))!.first_responded_at).toEqual(repliedAt);
  });

  /** A reply event appended by the worker role, in TENANT's context. */
  function replyAsWorker(
    conversationRef: string,
    options: { producer?: string; sourceKey?: string; tenantId?: string } = {}
  ) {
    const tenantId = options.tenantId ?? TENANT;

    return withTenantOrThrow(getWorkerRoleSql(), TENANT, (tx) =>
      appendDomainEvent(
        tx,
        tenantId,
        buildInboxSourceEvent(options.producer ?? APP, {
          kind: "reply",
          sourceKey: options.sourceKey ?? SOURCE,
          conversationRef,
          repliedAt: ago(5)
        })
      )
    );
  }

  /** What the migration of a source that replies from a worker job does. */
  async function registerWorkerReplies(): Promise<void> {
    await getAdminSql()`
      INSERT INTO awcms_inbox_worker_reply_sources (source_key, module_key)
      VALUES (${SOURCE}, ${APP})
    `;
  }

  test("the worker role records no reply for an unregistered source", async () => {
    const ref = crypto.randomUUID();

    await interaction(ref, crypto.randomUUID(), ago(10));
    await dispatch();
    const before = await eventCount();

    const error = await assertRejected(
      replyAsWorker(ref),
      "a reply of an unregistered source"
    );

    expect(error.message).toContain("WORKER_SOURCE_EVENT_NOT_REGISTERED");
    expect(await eventCount()).toBe(before);
    expect((await conversation(ref))!.first_responded_at).toBeNull();
  });

  test("the worker role records a reply for a registered source, which is projected", async () => {
    const ref = crypto.randomUUID();

    await registerWorkerReplies();
    await interaction(ref, crypto.randomUUID(), ago(10));
    await dispatch();
    await replyAsWorker(ref);
    await dispatch();

    expect((await conversation(ref))!.first_responded_at).not.toBeNull();
  });

  test("a registration covers only its own module, source and tenant", async () => {
    const ref = crypto.randomUUID();

    await registerWorkerReplies();
    const before = await eventCount();

    for (const [options, what] of [
      [{ producer: "undeclared_app" }, "another producer module"],
      [{ sourceKey: "forged_chat" }, "a forged source key"]
    ] as const) {
      const error = await assertRejected(replyAsWorker(ref, options), what);

      expect(error.message).toContain("WORKER_SOURCE_EVENT_NOT_REGISTERED");
    }

    const error = await assertRejected(
      replyAsWorker(ref, { tenantId: crypto.randomUUID() }),
      "a reply written into another tenant"
    );

    expect(error.message).toContain("row-level security");
    expect(await eventCount()).toBe(before);
  });

  test("readiness reports a changed role test behind the guard", async () => {
    const rollback = new Error("rollback");

    await getAdminSql()
      .begin(async (tx) => {
        for (const pin of INBOX_WORKER_GUARD_HELPER_FUNCTIONS) {
          expect(await pinInvokerFunction(tx, pin)).toBeNull();
          await tx.unsafe(`
            CREATE OR REPLACE FUNCTION ${pin.signature} RETURNS boolean
            LANGUAGE sql STABLE SET search_path = public, pg_temp
            AS 'SELECT false'
          `);
          expect(await pinInvokerFunction(tx, pin)).toContain(
            "no longer the reviewed one"
          );
        }

        throw rollback;
      })
      .catch((error: unknown) => {
        if (error !== rollback) throw error;
      });
  });

  test("neither runtime role can register a source", async () => {
    for (const sql of [getRuntimeSql(), getWorkerRoleSql()]) {
      const error = await assertRejected(
        (async () => {
          await sql`
            INSERT INTO awcms_inbox_worker_reply_sources
              (source_key, module_key)
            VALUES (${SOURCE}, ${APP})
          `;
        })(),
        "a registration by a runtime role"
      );

      expect(error.message).toContain("permission denied");
    }
  });

  // sql/1540: what else the worker role may not write. A plain transaction, not
  // `withTenantOrThrow`, so deliberate refusals do not open the circuit breaker.
  function asWorker<T>(run: (tx: Bun.TransactionSQL) => Promise<T>) {
    return getWorkerRoleSql().begin(async (tx) => {
      await tx`SELECT set_config('app.current_tenant_id', ${TENANT}, true)`;
      return run(tx);
    });
  }

  function consentAsWorker(kind: "consent" | "erasure") {
    const contactRef = crypto.randomUUID();
    const fact: InboxSourceFact =
      kind === "consent"
        ? {
            kind,
            sourceKey: SOURCE,
            contactRef,
            action: "opt_in",
            occurredAt: new Date()
          }
        : { kind, sourceKey: SOURCE, contactRef, erasedAt: new Date() };

    return asWorker((tx) =>
      appendDomainEvent(tx, TENANT, buildInboxSourceEvent(APP, fact))
    );
  }

  test("the worker role appends consent and erasure only as registered per event type", async () => {
    // A registration without an event type covers replies only.
    await registerWorkerReplies();

    for (const kind of ["consent", "erasure"] as const) {
      const error = await assertRejected(consentAsWorker(kind), kind);

      expect(error.message).toContain("WORKER_SOURCE_EVENT_NOT_REGISTERED");
    }

    await getAdminSql()`
      INSERT INTO awcms_inbox_worker_reply_sources
        (source_key, module_key, event_type)
      VALUES (${SOURCE}, ${APP}, 'awcms.inbox_source.consent.changed')
    `;
    await consentAsWorker("consent");

    const error = await assertRejected(consentAsWorker("erasure"), "erasure");

    expect(error.message).toContain("WORKER_SOURCE_EVENT_NOT_REGISTERED");
    expect(await eventCount()).toBe(1);
  });

  test("the worker role appends no built-in consent or unstored withdrawal", async () => {
    const aggregateId = crypto.randomUUID();

    for (const [eventType, aggregateType, producerModule, reason] of [
      [
        "awcms.telegram_engagement.consent.changed",
        "telegram_engagement_contact",
        "telegram_engagement",
        "WORKER_EVENT_TYPE_REFUSED"
      ],
      [
        "awcms.website_engagement.submission.withdrawn",
        "website_engagement_submission",
        "website_engagement",
        "WORKER_WITHDRAWAL_NOT_STORED"
      ]
    ] as const) {
      const error = await assertRejected(
        asWorker((tx) =>
          appendDomainEvent(tx, TENANT, {
            eventType,
            eventVersion: "1.0",
            aggregateType,
            aggregateId,
            producerModule,
            payload: { submissionId: aggregateId }
          })
        ),
        eventType
      );

      expect(error.message).toContain(reason);
    }

    expect(await eventCount()).toBe(0);
  });

  test("the worker role sets neither the order nor the clock of a new event", async () => {
    const id = crypto.randomUUID();

    for (const [what, run] of [
      [
        "recorded_at",
        (tx: Bun.TransactionSQL) => tx`
          INSERT INTO awcms_domain_events
            (tenant_id, event_type, event_version, aggregate_type,
             aggregate_id, order_key, producer_module, recorded_at)
          VALUES (${TENANT}, 'awcms.test.thing.happened', '1.0', 'thing',
                  ${id}, 'k', 'test', now() - interval '1 year')
        `
      ],
      [
        "event_sequence",
        (tx: Bun.TransactionSQL) => tx`
          INSERT INTO awcms_domain_events
            (tenant_id, event_type, event_version, aggregate_type,
             aggregate_id, order_key, producer_module, event_sequence)
          OVERRIDING SYSTEM VALUE
          VALUES (${TENANT}, 'awcms.test.thing.happened', '1.0', 'thing',
                  ${id}, 'k', 'test', 9223372036854775807)
        `
      ]
    ] as const) {
      const error = await assertRejected(asWorker(run), what);

      expect(error.message, what).toContain("permission denied");
    }

    expect(await eventCount()).toBe(0);
  });

  test("the worker role cannot delete or age a recent conversation", async () => {
    const ref = crypto.randomUUID();

    await interaction(ref, crypto.randomUUID(), ago(10));
    await dispatch();

    const remove = () =>
      asWorker(
        (tx) =>
          tx`
          DELETE FROM awcms_inbox_conversations
          WHERE source_ref = ${ref}
          RETURNING id
        ` as unknown as Promise<unknown[]>
      );

    expect(await remove()).toHaveLength(0);

    const error = await assertRejected(
      asWorker(
        (tx) => tx`
          UPDATE awcms_inbox_conversations
          SET last_inbound_at = now() - interval '40 days'
          WHERE source_ref = ${ref}
        `
      ),
      "ageing a conversation"
    );

    expect(error.message).toContain("WORKER_INBOUND_TIME_ONLY_MOVES_FORWARD");

    await getAdminSql()`
      UPDATE awcms_inbox_conversations
      SET first_inbound_at = now() - interval '31 days',
          last_inbound_at = now() - interval '31 days'
      WHERE source_ref = ${ref}
    `;

    expect(await remove()).toHaveLength(1);
  });
});
