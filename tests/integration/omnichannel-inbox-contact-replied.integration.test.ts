/**
 * The inbox emits the derived event, and the whole chain works as the real
 * dispatcher role (Issue #1485 O2, ADR-0187 slice S2):
 *
 *   verified Telegram inbound -> `omnichannel_inbox.conversation_projector`
 *   (projects, then APPENDS `contact_replied` in its own transaction) ->
 *   `crm_follow_up.contact_signals` (resolves the contact to its ACTIVE link,
 *   stops the staff cadence if the reply is ordered after the cadence began).
 *
 * Everything runs through `dispatchDomainEventsForTenant` as `awcms_worker`
 * (never a superuser), so the append right of the dispatcher role and the
 * consumer's column grants are exercised by the production path. Pinned here:
 *
 *   * the event is emitted once per verified inbound, carries ids only, names
 *     the conversation as its aggregate and the inbound envelope as its source;
 *   * it is NOT emitted for a membership update, a consent change, a website
 *     submission or withdrawal, by a rebuild, by a sweep, by a replayed
 *     delivery, or while the inbox is switched off;
 *   * an append that fails rolls the projection back (no half state);
 *   * a reply ordered BEFORE the cadence began (the message that created the
 *     lead), a contact with NO active link, and a reply after the cadence began
 *     are each handled end to end, in the order the dispatcher really uses.
 *
 * Gated on `DATABASE_URL` (harness section Gating).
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
import { appendDomainEvent } from "../../src/modules/domain-event-runtime/application/append-domain-event";
import { dispatchDomainEventsForTenant } from "../../src/modules/domain-event-runtime/application/dispatch-domain-events";
import { replayDomainEventDelivery } from "../../src/modules/domain-event-runtime/application/delivery-replay";
import { createRule } from "../../src/modules/crm-follow-up/application/rule-directory";
import type { RuleDefinition } from "../../src/modules/crm-follow-up/domain/rule-definition";
import { rebuildProjection } from "../../src/modules/omnichannel-inbox/application/conversation-projector";
import { WEBSITE_SUBMISSION_AGGREGATE_TYPE } from "../../src/modules/_shared/ports/website-submission-port";

setDefaultTimeout(60_000);

const TENANT = "a1485200-0000-4000-8000-00000000000a";
const REPLIED_TYPE = "awcms.omnichannel_inbox.conversation.contact_replied";
const INBOX_CONSUMER = "omnichannel_inbox.conversation_projector";
const FOLLOW_UP_CONSUMER = "crm_follow_up.contact_signals";

let counter = 0;
let updateId = 7000;
let savedInbox: string | undefined;
let savedFollowUp: string | undefined;

const ALWAYS = {
  timeZone: "UTC",
  workingDays: [1, 2, 3, 4, 5, 6, 7],
  workStartMinute: 0,
  workEndMinute: 1440,
  holidays: [] as string[]
};

function definition(): RuleDefinition {
  return {
    trigger: {
      kind: "lead_created",
      pipelineId: null,
      stageCategory: null,
      stageKey: null
    },
    taskTitle: "Call the new lead",
    dueAfterMinutes: 0,
    escalation: null,
    assignee: { mode: "lead_owner", tenantUserId: null },
    notify: { onAssign: false, onDue: false },
    maxOpenPerLead: 1,
    calendar: ALWAYS
  };
}

async function seedUser(): Promise<string> {
  counter += 1;
  const sql = getAdminSql();
  const profile = (await sql`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${TENANT}, 'person', ${`Staff ${counter}`}) RETURNING id
  `) as { id: string }[];
  const identity = (await sql`
    INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${TENANT}, ${profile[0]!.id}, ${`s${counter}@example.com`}, 'x')
    RETURNING id
  `) as { id: string }[];
  const user = (await sql`
    INSERT INTO awcms_tenant_users (tenant_id, identity_id)
    VALUES (${TENANT}, ${identity[0]!.id}) RETURNING id
  `) as { id: string }[];

  return user[0]!.id;
}

async function seedBot(): Promise<string> {
  counter += 1;
  const rows = (await getAdminSql()`
    INSERT INTO awcms_channel_accounts
      (tenant_id, provider, account_kind, external_id, display_name, auth_mode,
       status)
    VALUES (${TENANT}, 'telegram', 'bot', ${String(9_200_000 + counter)},
            ${`bot-${counter}`}, 'bot_token', 'connected')
    RETURNING id
  `) as { id: string }[];

  return rows[0]!.id;
}

type Pipeline = { pipelineId: string; revisionId: string };

async function seedPipeline(actor: string): Promise<Pipeline> {
  return getAdminSql().begin(async (tx) => {
    await tx`SET LOCAL session_replication_role = replica`;

    counter += 1;

    const pipeline = (await tx`
      INSERT INTO awcms_crm_pipelines (tenant_id, code, name, current_revision_number)
      VALUES (${TENANT}, ${`pipe-${counter}`}, 'Pipeline', 1) RETURNING id
    `) as { id: string }[];
    const revision = (await tx`
      INSERT INTO awcms_crm_pipeline_revisions
        (tenant_id, pipeline_id, revision_number, initial_stage_key,
         definition_hash, published_by)
      VALUES (${TENANT}, ${pipeline[0]!.id}, 1, 'new_lead', ${"0".repeat(64)}, ${actor})
      RETURNING id
    `) as { id: string }[];

    await tx`
      INSERT INTO awcms_crm_pipeline_stages
        (tenant_id, revision_id, stage_key, name, position, category)
      VALUES (${TENANT}, ${revision[0]!.id}, 'new_lead', 'New', 1, 'new')
    `;

    return { pipelineId: pipeline[0]!.id, revisionId: revision[0]!.id };
  });
}

async function seedLead(pipe: Pipeline): Promise<string> {
  return getAdminSql().begin(async (tx) => {
    await tx`SET LOCAL session_replication_role = replica`;

    const rows = (await tx`
      INSERT INTO awcms_crm_leads
        (tenant_id, pipeline_id, revision_id, stage_key, stage_category, status)
      VALUES (${TENANT}, ${pipe.pipelineId}, ${pipe.revisionId}, 'new_lead', 'new', 'open')
      RETURNING id
    `) as { id: string }[];

    return rows[0]!.id;
  });
}

async function link(
  leadId: string,
  account: string,
  contact: string,
  actor: string
): Promise<void> {
  await getAdminSql().begin(async (tx) => {
    await tx`SET LOCAL session_replication_role = replica`;
    await tx`
      INSERT INTO awcms_contact_link_evidence
        (tenant_id, lead_id, channel_account_id, contact_ref, method,
         provenance_ref, occurred_at, recorded_by)
      VALUES (${TENANT}, ${leadId}, ${account}, ${contact},
              'first_party_form', 'form:1', now(), ${actor})
    `;
  });
}

/** As `awcms_app`: the role the producing modules publish under. */
async function publish(
  eventType: string,
  aggregateType: string,
  aggregateId: string,
  producerModule: string,
  payload: Record<string, unknown>
): Promise<string> {
  const result = await withTenantOrThrow(getRuntimeSql(), TENANT, (tx) =>
    appendDomainEvent(tx, TENANT, {
      eventType,
      eventVersion: "1.0",
      aggregateType,
      aggregateId,
      producerModule,
      payload
    })
  );

  return result.eventId;
}

function telegramInbound(
  account: string,
  contact: string,
  over: { eventKind?: string; at?: Date } = {}
) {
  updateId += 1;
  const at = over.at ?? new Date();

  return publish(
    "awcms.telegram_engagement.interaction.received",
    "telegram_engagement_contact",
    contact,
    "telegram_engagement",
    {
      contractVersion: "1",
      provider: "telegram",
      channelAccountId: account,
      eventKind: over.eventKind ?? "message",
      providerEventId: String(updateId),
      conversationRef: contact,
      senderRef: contact,
      contentKinds: ["text"],
      forwarded: false,
      provenance: "secret_header",
      occurredAt: at.toISOString(),
      receivedAt: at.toISOString(),
      correlationId: `corr-${updateId}`,
      privacyClass: "customer_content"
    }
  );
}

function telegramOptOut(account: string, contact: string) {
  return publish(
    "awcms.telegram_engagement.consent.changed",
    "telegram_engagement_contact",
    contact,
    "telegram_engagement",
    {
      contractVersion: "1",
      provider: "telegram",
      channelAccountId: account,
      contactRef: contact,
      purpose: "support",
      action: "opt_out",
      method: "stop_command",
      noticeVersion: null,
      occurredAt: new Date().toISOString(),
      privacyClass: "consent"
    }
  );
}

function websiteReceived(submission: string) {
  return publish(
    "awcms.website_engagement.submission.received",
    WEBSITE_SUBMISSION_AGGREGATE_TYPE,
    submission,
    "website_engagement",
    {
      contractVersion: "1",
      submissionId: submission,
      kind: "contact",
      receivedAt: new Date().toISOString(),
      occurredAt: new Date().toISOString(),
      privacyClass: "customer_content"
    }
  );
}

function websiteWithdrawn(submission: string) {
  return publish(
    "awcms.website_engagement.submission.withdrawn",
    WEBSITE_SUBMISSION_AGGREGATE_TYPE,
    submission,
    "website_engagement",
    {
      contractVersion: "1",
      submissionId: submission,
      withdrawnAt: new Date().toISOString(),
      privacyClass: "customer_content"
    }
  );
}

function leadCreated(leadId: string, owner: string) {
  return publish(
    "awcms.crm_leads.lead.created",
    "crm_leads.lead",
    leadId,
    "crm_leads",
    {
      leadId,
      pipelineId: crypto.randomUUID(),
      revisionId: crypto.randomUUID(),
      stageKey: "new",
      stageCategory: "new",
      ownerTenantUserId: owner,
      occurredAt: new Date().toISOString(),
      recordedAt: new Date().toISOString()
    }
  );
}

/** The production dispatcher posture: `awcms_worker`, never a superuser. */
async function dispatchAsWorker(): Promise<void> {
  for (let pass = 0; pass < 6; pass += 1) {
    const result = await dispatchDomainEventsForTenant(
      getWorkerRoleSql(),
      TENANT,
      { limit: 100 }
    );

    if (result.claimed === 0) return;
  }
}

type DerivedRow = {
  id: string;
  aggregate_type: string;
  aggregate_id: string;
  producer_module: string;
  causation_id: string | null;
  payload: Record<string, unknown>;
};

async function derivedEvents(): Promise<DerivedRow[]> {
  return (await getAdminSql()`
    SELECT id, aggregate_type, aggregate_id::text AS aggregate_id,
           producer_module, causation_id, payload
    FROM awcms_domain_events
    WHERE tenant_id = ${TENANT} AND event_type = ${REPLIED_TYPE}
    ORDER BY event_sequence
  `) as DerivedRow[];
}

async function conversationOf(contact: string) {
  return (await getAdminSql()`
    SELECT id FROM awcms_inbox_conversations
    WHERE tenant_id = ${TENANT} AND source_ref = ${contact}
  `) as { id: string }[];
}

async function tasksOf(leadId: string) {
  return (await getAdminSql()`
    SELECT status, cancel_reason FROM awcms_crm_follow_up_tasks
    WHERE tenant_id = ${TENANT} AND lead_id = ${leadId}
  `) as { status: string; cancel_reason: string | null }[];
}

async function stopsOf(leadId: string) {
  return (await getAdminSql()`
    SELECT kind, source FROM awcms_crm_follow_up_stop_signals
    WHERE tenant_id = ${TENANT} AND lead_id = ${leadId}
  `) as { kind: string; source: string }[];
}

async function stopAudits() {
  return (await getAdminSql()`
    SELECT severity, attributes::text AS attributes
    FROM awcms_audit_events
    WHERE action = 'crm_follow_up.stop_signal.recorded'
  `) as { severity: string; attributes: string }[];
}

async function deliveriesOf(consumer: string) {
  return (await getAdminSql()`
    SELECT status, attempt_count FROM awcms_domain_event_deliveries
    WHERE tenant_id = ${TENANT} AND consumer_name = ${consumer}
    ORDER BY event_sequence
  `) as { status: string; attempt_count: number }[];
}

const suite = integrationEnabled ? describe : describe.skip;

suite("the inbox emits contact_replied as awcms_worker (#1485 O2, S2)", () => {
  let owner = "";
  let pipe: Pipeline;
  let bot = "";

  beforeAll(async () => {
    savedInbox = process.env.OMNICHANNEL_INBOX_ENABLED;
    savedFollowUp = process.env.CRM_FOLLOW_UP_ENABLED;
    process.env.OMNICHANNEL_INBOX_ENABLED = "true";
    process.env.CRM_FOLLOW_UP_ENABLED = "true";
    await setupIntegrationDatabase();
  });

  afterAll(async () => {
    if (savedInbox === undefined) delete process.env.OMNICHANNEL_INBOX_ENABLED;
    else process.env.OMNICHANNEL_INBOX_ENABLED = savedInbox;
    if (savedFollowUp === undefined) delete process.env.CRM_FOLLOW_UP_ENABLED;
    else process.env.CRM_FOLLOW_UP_ENABLED = savedFollowUp;
    await teardownIntegrationDatabase();
  });

  beforeEach(async () => {
    expect(
      workerRoleActivated,
      "awcms_worker must exist: the point of this suite is its grants"
    ).toBe(true);
    await resetDatabase();
    await getAdminSql()`
      INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
      VALUES (${TENANT}, 'inbox-reply', 'Inbox reply')
    `;
    owner = await seedUser();
    await getAdminSql()`
      INSERT INTO awcms_crm_follow_up_settings (tenant_id, enabled)
      VALUES (${TENANT}, true)
      ON CONFLICT (tenant_id) DO UPDATE SET enabled = true
    `;
    await getAdminSql()`
      INSERT INTO awcms_inbox_sla_policies
        (tenant_id, name, timezone, first_response_minutes,
         next_response_minutes, working_hours)
      VALUES (${TENANT}, 'Default', 'UTC', 60, 60,
              '[{"start":0,"end":1440},{"start":0,"end":1440},{"start":0,"end":1440},{"start":0,"end":1440},{"start":0,"end":1440},{"start":0,"end":1440},{"start":0,"end":1440}]'::jsonb)
    `;
    pipe = await seedPipeline(owner);
    bot = await seedBot();
    counter += 1;
    await withTenantOrThrow(getRuntimeSql(), TENANT, (tx) =>
      createRule(tx, TENANT, owner, {
        code: `rule-${counter}`,
        name: "Rule",
        definition: definition()
      })
    );
  });

  test("a verified inbound is projected AND emits one body-free event, in the conversation's aggregate, caused by the inbound", async () => {
    const contact = crypto.randomUUID();
    const source = await telegramInbound(bot, contact);

    await dispatchAsWorker();

    const conversation = await conversationOf(contact);
    const derived = await derivedEvents();

    expect(conversation).toHaveLength(1);
    expect(derived).toHaveLength(1);

    const event = derived[0]!;

    expect(event.producer_module).toBe("omnichannel_inbox");
    expect(event.aggregate_type).toBe("omnichannel_inbox.conversation");
    expect(event.aggregate_id).toBe(conversation[0]!.id);
    expect(event.causation_id).toBe(source);
    // Ids and an instant only: the exact key set, so a field added by accident
    // (a body, a name, a Telegram id) turns this red.
    expect(Object.keys(event.payload).sort()).toEqual(
      [
        "channelAccountId",
        "contactRef",
        "contractVersion",
        "inboundAt",
        "privacyClass",
        "sourceEventId",
        "sourceKind"
      ].sort()
    );
    expect(event.payload).toMatchObject({
      contractVersion: "1",
      privacyClass: "pseudonymous",
      sourceKind: "telegram",
      channelAccountId: bot,
      contactRef: contact,
      sourceEventId: source
    });
    expect((await deliveriesOf(FOLLOW_UP_CONSUMER))[0]!.status).toBe(
      "delivered"
    );
    expect((await deliveriesOf(INBOX_CONSUMER))[0]!.status).toBe("delivered");
  });

  test("NOT emitted for what is not a verified inbound: a membership update, a consent change, a website submission or its withdrawal", async () => {
    const contact = crypto.randomUUID();
    const submission = crypto.randomUUID();

    await telegramInbound(bot, contact, { eventKind: "membership" });
    await telegramOptOut(bot, contact);
    await websiteReceived(submission);
    await websiteWithdrawn(submission);
    await dispatchAsWorker();

    // The website submission IS projected (a conversation exists), and still
    // emits nothing: it names no channel account.
    expect(await conversationOf(submission)).toHaveLength(1);
    expect(await derivedEvents()).toHaveLength(0);
  });

  test("two inbounds of one contact are two events (one per source event), never more", async () => {
    const contact = crypto.randomUUID();

    await telegramInbound(bot, contact);
    await telegramInbound(bot, contact, { at: new Date(Date.now() + 1000) });
    await dispatchAsWorker();
    await dispatchAsWorker();

    const derived = await derivedEvents();

    expect(derived).toHaveLength(2);
    expect(new Set(derived.map((row) => row.payload.sourceEventId)).size).toBe(
      2
    );
    expect(new Set(derived.map((row) => row.aggregate_id)).size).toBe(1);
  });

  test("a rebuild, a repeated dispatch and a REPLAYED delivery emit nothing more", async () => {
    const contact = crypto.randomUUID();
    const lead = await seedLead(pipe);

    await link(lead, bot, contact, owner);
    await telegramInbound(bot, contact);
    await dispatchAsWorker();

    expect(await derivedEvents()).toHaveLength(1);
    expect(await stopsOf(lead)).toHaveLength(1);

    await dispatchAsWorker();

    const rebuilt = await withTenantOrThrow(
      getWorkerRoleSql(),
      TENANT,
      (tx) => rebuildProjection(tx, TENANT),
      { workClass: "background_sync" }
    );

    expect(rebuilt.processed).toBeGreaterThanOrEqual(1);

    // An operator replays the inbound's delivery to the projector: the effect
    // ledger already holds its marker, so the handler (and its emission) is a
    // no-op the second time.
    const delivery = (await getAdminSql()`
      SELECT id FROM awcms_domain_event_deliveries
      WHERE tenant_id = ${TENANT} AND consumer_name = ${INBOX_CONSUMER}
    `) as { id: string }[];

    await getAdminSql()`
      UPDATE awcms_domain_event_deliveries
      SET status = 'dead_letter', last_error_message = 'forced for the test'
      WHERE id = ${delivery[0]!.id}
    `;
    await withTenantOrThrow(getRuntimeSql(), TENANT, (tx) =>
      replayDomainEventDelivery(
        tx,
        TENANT,
        owner,
        delivery[0]!.id,
        "replayed by the S2 test"
      )
    );
    await dispatchAsWorker();

    expect(await derivedEvents()).toHaveLength(1);
    expect(await stopsOf(lead)).toHaveLength(1);
    expect(await stopAudits()).toHaveLength(1);
  });

  test("an append that FAILS rolls the projection back: no conversation, the delivery is retried, nothing half-written", async () => {
    await getAdminSql().unsafe(`
      CREATE OR REPLACE FUNCTION test_refuse_replied() RETURNS trigger AS $f$
      BEGIN
        IF NEW.event_type = '${REPLIED_TYPE}' THEN
          RAISE EXCEPTION 'append refused for the test';
        END IF;
        RETURN NEW;
      END $f$ LANGUAGE plpgsql;
      CREATE TRIGGER test_refuse_replied BEFORE INSERT ON awcms_domain_events
        FOR EACH ROW EXECUTE FUNCTION test_refuse_replied();
    `);

    try {
      const contact = crypto.randomUUID();

      await telegramInbound(bot, contact);
      await dispatchAsWorker();

      expect(await conversationOf(contact)).toHaveLength(0);
      expect(await derivedEvents()).toHaveLength(0);

      const rows = await deliveriesOf(INBOX_CONSUMER);

      expect(rows).toHaveLength(1);
      expect(rows[0]!.status).not.toBe("delivered");
      expect(rows[0]!.attempt_count).toBeGreaterThanOrEqual(1);
    } finally {
      await getAdminSql().unsafe(
        "DROP TRIGGER IF EXISTS test_refuse_replied ON awcms_domain_events; DROP FUNCTION IF EXISTS test_refuse_replied();"
      );
    }
  });

  test("with the inbox switched off nothing is projected and nothing is emitted", async () => {
    process.env.OMNICHANNEL_INBOX_ENABLED = "false";

    try {
      const contact = crypto.randomUUID();

      await telegramInbound(bot, contact);
      await dispatchAsWorker();

      expect(await conversationOf(contact)).toHaveLength(0);
      expect(await derivedEvents()).toHaveLength(0);
    } finally {
      process.env.OMNICHANNEL_INBOX_ENABLED = "true";
    }
  });

  describe("end to end through the dispatcher: the cadence of the linked lead", () => {
    test("a reply AFTER the cadence began stops it: the task is cancelled, one stop row, one warning audit row", async () => {
      const contact = crypto.randomUUID();
      const lead = await seedLead(pipe);

      await link(lead, bot, contact, owner);
      await leadCreated(lead, owner);
      await dispatchAsWorker();

      expect(await tasksOf(lead)).toEqual([
        { status: "open", cancel_reason: null }
      ]);

      await telegramInbound(bot, contact);
      await dispatchAsWorker();

      expect(await tasksOf(lead)).toEqual([
        { status: "cancelled", cancel_reason: "stop_reply_received" }
      ]);
      expect(await stopsOf(lead)).toEqual([
        { kind: "reply_received", source: "inbound_event" }
      ]);

      const audits = await stopAudits();

      expect(audits).toHaveLength(1);
      expect(audits[0]!.severity).toBe("warning");
      expect(audits[0]!.attributes).not.toContain(contact);
    });

    test("a reply BEFORE the cadence began (the message that created the lead) stops nothing: the first task stays open, no stop row, no audit row", async () => {
      const contact = crypto.randomUUID();
      const lead = await seedLead(pipe);

      await link(lead, bot, contact, owner);
      // The creating message is ordered BEFORE the lead event, then both are
      // delivered in the dispatcher's own order.
      await telegramInbound(bot, contact);
      await leadCreated(lead, owner);
      await dispatchAsWorker();

      expect(await derivedEvents()).toHaveLength(1);
      expect(await tasksOf(lead)).toEqual([
        { status: "open", cancel_reason: null }
      ]);
      expect(await stopsOf(lead)).toHaveLength(0);
      expect(await stopAudits()).toHaveLength(0);
    });

    test("a contact with NO active link stops nothing and is not an error: the event is delivered, the unrelated lead's cadence continues", async () => {
      const contact = crypto.randomUUID();
      const lead = await seedLead(pipe);

      await leadCreated(lead, owner);
      await dispatchAsWorker();
      await telegramInbound(bot, contact);
      await dispatchAsWorker();

      expect(await derivedEvents()).toHaveLength(1);
      expect((await deliveriesOf(FOLLOW_UP_CONSUMER))[0]!.status).toBe(
        "delivered"
      );
      expect(await tasksOf(lead)).toEqual([
        { status: "open", cancel_reason: null }
      ]);
      expect(await stopsOf(lead)).toHaveLength(0);
      expect(await stopAudits()).toHaveLength(0);
    });

    test("a REVOKED link stops nothing", async () => {
      const contact = crypto.randomUUID();
      const lead = await seedLead(pipe);

      await link(lead, bot, contact, owner);
      await getAdminSql()`
        UPDATE awcms_contact_link_evidence
        SET revoked_at = now(), revoked_by = ${owner}, revoke_reason = 'wrong_person'
        WHERE tenant_id = ${TENANT} AND lead_id = ${lead}
      `;
      await leadCreated(lead, owner);
      await dispatchAsWorker();
      await telegramInbound(bot, contact);
      await dispatchAsWorker();

      expect(await tasksOf(lead)).toEqual([
        { status: "open", cancel_reason: null }
      ]);
      expect(await stopsOf(lead)).toHaveLength(0);
    });

    test("the same inbound processed twice (a second dispatch) is still one stop and one audit row", async () => {
      const contact = crypto.randomUUID();
      const lead = await seedLead(pipe);

      await link(lead, bot, contact, owner);
      await leadCreated(lead, owner);
      await dispatchAsWorker();
      await telegramInbound(bot, contact);
      await dispatchAsWorker();
      await dispatchAsWorker();

      expect(await derivedEvents()).toHaveLength(1);
      expect(await stopsOf(lead)).toHaveLength(1);
      expect(await stopAudits()).toHaveLength(1);
    });
  });
});
