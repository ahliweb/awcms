/**
 * `CrmFollowUpStopPort` and its consumer against a real PostgreSQL, on the
 * least-privilege roles (Issue #1485 O2, ADR-0187 slice S1): a linked contact
 * replies, the staff cadence of its lead stops.
 *
 *   * contact to lead ONLY through ACTIVE link evidence (revoked, erased,
 *     merged, anonymised, soft-deleted, another account, another contact: no
 *     stop; no link at all: no stop and no error);
 *   * the ordering rule, in BOTH processing orders and BOTH relative positions
 *     of the reply: a reply ordered after the cadence began stops it whichever
 *     event is processed first; a reply ordered before (the message that
 *     created the lead) never does; the order is `event_sequence`, never a
 *     clock, and it is the SOURCE event's, not the derived event's;
 *   * replay: one stop row and one audit row;
 *   * a forged event (wrong producer), a pointer at a non-inbound event, and a
 *     malformed payload stop nothing;
 *   * nothing about the contact, a body or a lead id leaks into the port
 *     result or the audit attributes (other than the lead id the staff stop
 *     also carries);
 *   * a stop that cannot be written is retried and then dead-lettered, never
 *     swallowed (M-1); the payload is bound to its source event (L-1);
 *   * the runtime quarantines a poison event without halting another tenant or
 *     another aggregate (ADR-0187 verification 2), and the dispatcher role
 *     can append a domain event from inside its own transaction (verification
 *     1);
 *   * the database refuses a stop outside its CHECK, a task under a stop that
 *     applies to it, and a rewrite of a task's sequence.
 *
 * Gated on `DATABASE_URL` (harness section Gating).
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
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
import { grantTasksReadTenantWide } from "./crm-follow-up-key-grant";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import type { DomainEventForHandler } from "../../src/modules/_shared/domain-event-consumer-contract";
import { appendDomainEvent } from "../../src/modules/domain-event-runtime/application/append-domain-event";
import { dispatchDomainEventsForTenant } from "../../src/modules/domain-event-runtime/application/dispatch-domain-events";
import { buildDomainEventConsumerRegistry } from "../../src/modules/domain-event-runtime/infrastructure/consumer-registry";
import { createEmailWorkflowNotificationAdapter } from "../../src/modules/email/application/workflow-notification-port-adapter";
import { createCrmFollowUpDispatchComposition } from "../../scripts/lib/crm-follow-up-dispatch-composition";
import { DEFAULT_EMAIL_TEMPLATES } from "../../src/modules/email/domain/email-default-templates";
import {
  recordContactLink,
  revokeContactLink
} from "../../src/modules/crm-leads/application/contact-link-evidence-directory";
import type { ContactLinkMethod } from "../../src/modules/crm-leads/domain/contact-link-evidence";
import { createCrmLeadPortAdapter } from "../../src/modules/crm-leads/application/crm-lead-port-adapter";
import { handleContactReplied } from "../../src/modules/crm-follow-up/application/contact-reply-consumer";
import { simulateRevision } from "../../src/modules/crm-follow-up/application/simulation";
import { recordContactStop } from "../../src/modules/crm-follow-up/application/contact-stop";
import { runFollowUpDispatchPass } from "../../src/modules/crm-follow-up/application/follow-up-dispatch";
import { handleLeadSignal } from "../../src/modules/crm-follow-up/application/lead-event-consumer";
import { createRule } from "../../src/modules/crm-follow-up/application/rule-directory";
import { recordStopSignal } from "../../src/modules/crm-follow-up/application/task-engine";
import type { RuleDefinition } from "../../src/modules/crm-follow-up/domain/rule-definition";
import { listModules } from "../../src/modules/index";

const TENANT_A = "a1485000-0000-4000-8000-00000000000a";
const TENANT_B = "a1485000-0000-4000-8000-00000000000b";
const ACCOUNT = "a1485000-0000-4000-8000-0000000000c1";
const OTHER_ACCOUNT = "a1485000-0000-4000-8000-0000000000c2";
const CONTACT = "a1485000-0000-4000-8000-0000000000d1";
const CONSUMER = "crm_follow_up.contact_signals";
const INBOUND_TYPE = "awcms.telegram_engagement.interaction.received";
const REPLIED_TYPE = "awcms.omnichannel_inbox.conversation.contact_replied";
const port = createEmailWorkflowNotificationAdapter();

let counter = 0;
let savedEnabled: string | undefined;

const app = () => getRuntimeSql();
const worker = () =>
  workerRoleActivated ? getWorkerRoleSql() : getRuntimeSql();

function inTenant<T>(
  tenantId: string,
  fn: (tx: Bun.TransactionSQL) => Promise<T>,
  sql: Bun.SQL = app()
): Promise<T> {
  return withTenantOrThrow(sql, tenantId, fn);
}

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
    notify: { onAssign: true, onDue: false },
    maxOpenPerLead: 1,
    calendar: ALWAYS
  };
}

async function seedUser(tenantId: string, tag: string): Promise<string> {
  counter += 1;
  const sql = getAdminSql();
  const profile = (await sql`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${tenantId}, 'person', ${`Staff ${tag}-${counter}`})
    RETURNING id
  `) as { id: string }[];
  const identity = (await sql`
    INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${tenantId}, ${profile[0]!.id}, ${`s${counter}-${tag}@example.com`}, 'x')
    RETURNING id
  `) as { id: string }[];
  const user = (await sql`
    INSERT INTO awcms_tenant_users (tenant_id, identity_id)
    VALUES (${tenantId}, ${identity[0]!.id})
    RETURNING id
  `) as { id: string }[];

  // A recipient of a notice can open the task (Issue #1877: the dispatcher
  // suppresses a notice to someone who cannot).
  await grantTasksReadTenantWide(sql, tenantId, user[0]!.id);

  return user[0]!.id;
}

async function seedTemplates(tenantId: string, by: string): Promise<void> {
  for (const template of DEFAULT_EMAIL_TEMPLATES.filter((entry) =>
    entry.templateKey.startsWith("crm.follow_up_")
  )) {
    await getAdminSql()`
      INSERT INTO awcms_email_templates
        (tenant_id, template_key, name, subject_template, text_body_template,
         created_by, updated_by)
      VALUES (${tenantId}, ${template.templateKey}, ${template.name},
              ${template.subjectTemplate}, ${template.textBodyTemplate},
              ${by}, ${by})
    `;
  }
}

async function enable(tenantId: string): Promise<void> {
  await getAdminSql()`
    INSERT INTO awcms_crm_follow_up_settings (tenant_id, enabled)
    VALUES (${tenantId}, true)
    ON CONFLICT (tenant_id) DO UPDATE SET enabled = true
  `;
}

async function newRule(tenantId: string, actor: string): Promise<string> {
  counter += 1;
  const result = await inTenant(tenantId, (tx) =>
    createRule(tx, tenantId, actor, {
      code: `rule-${counter}`,
      name: "Rule",
      definition: definition()
    })
  );

  expect(result.outcome).toBe("created");
  return result.outcome === "created" ? result.rule.id : "";
}

type Pipeline = { pipelineId: string; revisionId: string };

/** The pipeline and its revision are immutable and cross-referenced: one superuser transaction with triggers off. */
async function seedPipeline(
  tenantId: string,
  actor: string
): Promise<Pipeline> {
  return getAdminSql().begin(async (tx) => {
    await tx`SET LOCAL session_replication_role = replica`;

    counter += 1;

    const pipeline = (await tx`
      INSERT INTO awcms_crm_pipelines (tenant_id, code, name, current_revision_number)
      VALUES (${tenantId}, ${`pipe-${counter}`}, 'Pipeline', 1)
      RETURNING id
    `) as { id: string }[];
    const revision = (await tx`
      INSERT INTO awcms_crm_pipeline_revisions
        (tenant_id, pipeline_id, revision_number, initial_stage_key,
         definition_hash, published_by)
      VALUES (${tenantId}, ${pipeline[0]!.id}, 1, 'new_lead',
              ${"0".repeat(64)}, ${actor})
      RETURNING id
    `) as { id: string }[];

    await tx`
      INSERT INTO awcms_crm_pipeline_stages
        (tenant_id, revision_id, stage_key, name, position, category)
      VALUES (${tenantId}, ${revision[0]!.id}, 'new_lead', 'New', 1, 'new')
    `;

    return { pipelineId: pipeline[0]!.id, revisionId: revision[0]!.id };
  });
}

type LeadState = "open" | "merged" | "anonymized" | "deleted";

async function seedLead(
  tenantId: string,
  pipe: Pipeline,
  state: LeadState = "open",
  mergedInto: string | null = null
): Promise<string> {
  return getAdminSql().begin(async (tx) => {
    await tx`SET LOCAL session_replication_role = replica`;

    const rows = (await tx`
      INSERT INTO awcms_crm_leads
        (tenant_id, pipeline_id, revision_id, stage_key, stage_category,
         status, merged_into_lead_id, anonymized_at, deleted_at)
      VALUES (${tenantId}, ${pipe.pipelineId}, ${pipe.revisionId}, 'new_lead', 'new',
              ${state === "deleted" ? "open" : state},
              ${state === "merged" ? mergedInto : null},
              ${state === "anonymized" ? new Date() : null},
              ${state === "deleted" ? new Date() : null})
      RETURNING id
    `) as { id: string }[];

    return rows[0]!.id;
  });
}

async function link(
  tenantId: string,
  leadId: string,
  actor: string,
  over: {
    account?: string;
    contact?: string;
    revoked?: boolean;
    erased?: boolean;
  } = {}
): Promise<void> {
  await getAdminSql().begin(async (tx) => {
    await tx`SET LOCAL session_replication_role = replica`;
    await tx`
      INSERT INTO awcms_contact_link_evidence
        (tenant_id, lead_id, channel_account_id, contact_ref, method,
         provenance_ref, occurred_at, recorded_by, revoked_at, revoked_by,
         revoke_reason, erased_at)
      VALUES (${tenantId}, ${leadId}, ${over.account ?? ACCOUNT},
              ${over.erased ? null : (over.contact ?? CONTACT)},
              'first_party_form', 'form:1', now(), ${actor},
              ${over.revoked || over.erased ? new Date() : null},
              ${over.revoked || over.erased ? actor : null},
              ${over.revoked || over.erased ? "wrong_person" : null},
              ${over.erased ? new Date() : null})
    `;
  });
}

async function seedAccount(): Promise<void> {
  await getAdminSql()`
    INSERT INTO awcms_channel_accounts
      (id, tenant_id, provider, account_kind, external_id, display_name,
       auth_mode, status)
    VALUES (${ACCOUNT}, ${TENANT_A}, 'telegram', 'bot', 'bot-2331',
            'Test bot', 'bot_token', 'pending')
  `;
}

type Appended = {
  id: string;
  sequence: string;
  payload: Record<string, unknown>;
};

async function append(
  tenantId: string,
  eventType: string,
  aggregateType: string,
  aggregateId: string,
  producerModule: string,
  payload: Record<string, unknown>
): Promise<Appended> {
  const full = {
    contractVersion: "1",
    privacyClass: "pseudonymous",
    ...payload
  };
  const result = await inTenant(tenantId, (tx) =>
    appendDomainEvent(tx, tenantId, {
      eventType,
      eventVersion: "1.0",
      aggregateType,
      aggregateId,
      producerModule,
      payload: full
    })
  );

  return {
    id: result.eventId,
    sequence: String(result.eventSequence),
    payload: full
  };
}

/** The inbound ENVELOPE event the inbox would project (its sequence orders the stop). */
function inbound(
  tenantId: string,
  over: { account?: string; conversation?: string; producer?: string } = {}
): Promise<Appended> {
  return append(
    tenantId,
    INBOUND_TYPE,
    "telegram_engagement_contact",
    crypto.randomUUID(),
    over.producer ?? "telegram_engagement",
    {
      eventKind: "message",
      channelAccountId: over.account ?? ACCOUNT,
      conversationRef: over.conversation ?? CONTACT,
      receivedAt: new Date().toISOString()
    }
  );
}

function leadCreated(
  tenantId: string,
  leadId: string,
  owner: string
): Promise<Appended> {
  return append(
    tenantId,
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

/** The derived event the inbox will emit in S2 (the producer is configurable to prove a forged one is refused). */
function replied(
  tenantId: string,
  sourceEventId: string,
  over: {
    producer?: string;
    account?: string;
    contact?: string;
    payload?: Record<string, unknown>;
  } = {}
): Promise<Appended> {
  return append(
    tenantId,
    REPLIED_TYPE,
    "omnichannel_inbox.conversation",
    crypto.randomUUID(),
    over.producer ?? "omnichannel_inbox",
    {
      sourceKind: "telegram",
      channelAccountId: over.account ?? ACCOUNT,
      contactRef: over.contact ?? CONTACT,
      sourceEventId,
      inboundAt: new Date().toISOString(),
      ...over.payload
    }
  );
}

function asHandlerEvent(
  eventType: string,
  aggregateId: string,
  producerModule: string,
  appended: Appended
): DomainEventForHandler {
  return {
    id: appended.id,
    eventType,
    eventVersion: "1.0",
    aggregateType: "x",
    aggregateId,
    orderKey: `x:${aggregateId}`,
    correlationId: null,
    causationId: null,
    producerModule,
    eventSequence: appended.sequence,
    payload: appended.payload,
    occurredAt: new Date(),
    recordedAt: new Date()
  };
}

const leadEvent = (lead: string, appended: Appended) =>
  asHandlerEvent("awcms.crm_leads.lead.created", lead, "crm_leads", appended);

const repliedEvent = (appended: Appended, producer = "omnichannel_inbox") =>
  asHandlerEvent(REPLIED_TYPE, "conv", producer, appended);

function runLead(tenantId: string, event: DomainEventForHandler) {
  return withTenantOrThrow(worker(), tenantId, (tx) =>
    handleLeadSignal(tx, tenantId, event)
  );
}

function runReplied(tenantId: string, event: DomainEventForHandler) {
  return withTenantOrThrow(worker(), tenantId, (tx) =>
    handleContactReplied(tx, tenantId, event, {
      leadPort: createCrmLeadPortAdapter()
    })
  );
}

async function tasksOf(tenantId: string, leadId: string) {
  return (await getAdminSql()`
    SELECT id, status, cancel_reason, source_event_sequence::text AS seq
    FROM awcms_crm_follow_up_tasks
    WHERE tenant_id = ${tenantId} AND lead_id = ${leadId}
    ORDER BY created_at
  `) as {
    id: string;
    status: string;
    cancel_reason: string | null;
    seq: string | null;
  }[];
}

async function stopsOf(tenantId: string, leadId: string) {
  return (await getAdminSql()`
    SELECT kind, source, source_event_id, source_event_sequence::text AS seq
    FROM awcms_crm_follow_up_stop_signals
    WHERE tenant_id = ${tenantId} AND lead_id = ${leadId}
  `) as {
    kind: string;
    source: string;
    source_event_id: string | null;
    seq: string | null;
  }[];
}

async function auditsOf(action: string) {
  return (await getAdminSql()`
    SELECT severity, resource_id, attributes::text AS attributes, message
    FROM awcms_audit_events WHERE action = ${action}
  `) as {
    severity: string;
    resource_id: string;
    attributes: string;
    message: string;
  }[];
}

async function queuedMails(tenantId: string) {
  return (await getAdminSql()`
    SELECT template_key FROM awcms_email_messages
    WHERE tenant_id = ${tenantId} AND template_key LIKE 'crm.follow_up_%'
  `) as { template_key: string }[];
}

function dispatchNotices(tenantId: string) {
  return withTenantOrThrow(worker(), tenantId, (tx) =>
    runFollowUpDispatchPass(
      tx,
      tenantId,
      port,
      createCrmFollowUpDispatchComposition().contactStop,
      new Date(Date.now() + 60_000)
    )
  );
}

/** The database must refuse the statement (PostgreSQL error), whatever it was. */
function refuses(statement: PromiseLike<unknown>): Promise<Error> {
  return assertRejected(
    Promise.resolve(statement),
    "a statement the contract forbids"
  );
}

const suite = integrationEnabled ? describe : describe.skip;

suite(
  "crm_follow_up contact stop on the least-privilege roles (#1485 O2)",
  () => {
    let owner = "";
    let ownerB = "";
    let pipe: Pipeline;

    beforeAll(async () => {
      savedEnabled = process.env.CRM_FOLLOW_UP_ENABLED;
      process.env.CRM_FOLLOW_UP_ENABLED = "true";
      await setupIntegrationDatabase();
    });

    afterAll(async () => {
      if (savedEnabled === undefined) delete process.env.CRM_FOLLOW_UP_ENABLED;
      else process.env.CRM_FOLLOW_UP_ENABLED = savedEnabled;
      await teardownIntegrationDatabase();
    });

    beforeEach(async () => {
      await resetDatabase();
      await getAdminSql()`
      INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
      VALUES (${TENANT_A}, 'cs-a', 'Contact stop A'), (${TENANT_B}, 'cs-b', 'Contact stop B')
    `;
      owner = await seedUser(TENANT_A, "owner");
      ownerB = await seedUser(TENANT_B, "owner-b");
      await enable(TENANT_A);
      await enable(TENANT_B);
      await seedTemplates(TENANT_A, owner);
      pipe = await seedPipeline(TENANT_A, owner);
    });

    test("the consumer is declared, owned by crm_follow_up, and subscribed to the one derived event", () => {
      const registry = buildDomainEventConsumerRegistry(listModules());
      const consumer = registry.find((entry) => entry.name === CONSUMER);

      expect(consumer).toBeDefined();
      expect(consumer!.ownerModuleKey).toBe("crm_follow_up");
      expect([...consumer!.eventTypes]).toEqual([REPLIED_TYPE]);
    });

    describe("contact to lead: only through ACTIVE link evidence", () => {
      async function stopFor(
        setup: (lead: string) => Promise<void>,
        over: { account?: string; contact?: string } = {}
      ) {
        const lead = await seedLead(TENANT_A, pipe);

        await setup(lead);

        const source = await inbound(TENANT_A);
        const derived = await replied(TENANT_A, source.id, over);
        const result = await runReplied(TENANT_A, repliedEvent(derived));

        return { lead, result, stops: await stopsOf(TENANT_A, lead) };
      }

      test("an active link: one stop for the lead, counts only in the result", async () => {
        const { lead, result, stops } = await stopFor((l) =>
          link(TENANT_A, l, owner)
        );

        expect(result).toEqual({
          handled: true,
          counts: { leads: 1, stopped: 1, replayed: 0, ignored: 0 }
        });
        expect(stops).toHaveLength(1);
        expect(stops[0]).toMatchObject({
          kind: "reply_received",
          source: "inbound_event"
        });
        expect(JSON.stringify(result)).not.toContain(lead);
        expect(JSON.stringify(result)).not.toContain(CONTACT);
      });

      test.each([
        ["no link at all", async () => undefined],
        [
          "a revoked link",
          (l: string) => link(TENANT_A, l, owner, { revoked: true })
        ],
        [
          "an erased link",
          (l: string) => link(TENANT_A, l, owner, { erased: true })
        ]
      ] as const)("%s stops nothing and is not an error", async (_n, setup) => {
        const { result, stops } = await stopFor(async (l) => {
          await setup(l);
        });

        expect(result).toMatchObject({
          handled: true,
          counts: { leads: 0, stopped: 0, replayed: 0, ignored: 0 }
        });
        expect(stops).toHaveLength(0);
      });

      describe("#2331: a link a staff member recorded", () => {
        async function linkedLead(method: ContactLinkMethod) {
          await newRule(TENANT_A, owner);

          const lead = await seedLead(TENANT_A, pipe);

          await getAdminSql()`
            INSERT INTO awcms_crm_lead_source_touches
              (tenant_id, lead_id, touch_number, source_kind,
               channel_account_id, occurred_at, recorded_by)
            VALUES (${TENANT_A}, ${lead}, 1, 'manual', ${ACCOUNT}, now(), ${owner})
          `;
          await seedAccount();

          const recorded = await inTenant(TENANT_A, (tx) =>
            recordContactLink(tx, TENANT_A, owner, {
              leadId: lead,
              channelAccountId: ACCOUNT,
              contactRef: CONTACT,
              method,
              provenanceRef: "conversation:1",
              occurredAt: new Date().toISOString()
            })
          );

          if (recorded.outcome !== "recorded")
            throw new Error(recorded.outcome);

          const start = async () =>
            runLead(
              TENANT_A,
              leadEvent(lead, await leadCreated(TENANT_A, lead, owner))
            );
          const reply = async () =>
            runReplied(
              TENANT_A,
              repliedEvent(
                await replied(TENANT_A, (await inbound(TENANT_A)).id)
              )
            );
          const revoke = () =>
            inTenant(TENANT_A, (tx) =>
              revokeContactLink(
                tx,
                TENANT_A,
                owner,
                recorded.id,
                "wrong_person"
              )
            );

          return { lead, start, reply, revoke };
        }

        const statuses = async (lead: string) =>
          (await tasksOf(TENANT_A, lead)).map((task) => task.status);

        test.each([
          "lead_created_from_conversation",
          "staff_selected_existing_lead"
        ] as const)(
          "%s: the next reply stops the rule task",
          async (method) => {
            const { lead, start, reply } = await linkedLead(method);

            await start();
            expect(await statuses(lead)).toEqual(["open"]);
            await reply();
            expect(await statuses(lead)).toEqual(["cancelled"]);

            const stops = await stopsOf(TENANT_A, lead);

            expect(stops.map((stop) => [stop.kind, stop.source])).toEqual([
              ["reply_received", "inbound_event"]
            ]);
          }
        );

        test("once revoked, a reply leaves the lead alone", async () => {
          const { lead, start, reply, revoke } = await linkedLead(
            "staff_selected_existing_lead"
          );

          await start();
          await revoke();
          await reply();
          expect(await statuses(lead)).toEqual(["open"]);
          expect(await stopsOf(TENANT_A, lead)).toEqual([]);
        });

        test("revoking does NOT undo a reply that already stopped the cadence", async () => {
          const { lead, start, reply, revoke } = await linkedLead(
            "staff_selected_existing_lead"
          );

          await start();
          await reply();
          await revoke();
          await start();
          expect(await statuses(lead)).toEqual(["cancelled"]);
          expect(await stopsOf(TENANT_A, lead)).toHaveLength(1);
        });
      });

      test("a link to ANOTHER channel account, or another contact, stops nothing (exact pair only)", async () => {
        const other = await stopFor((l) =>
          link(TENANT_A, l, owner, { account: OTHER_ACCOUNT })
        );
        const diff = await stopFor((l) =>
          link(TENANT_A, l, owner, { contact: "contact:someone-else" })
        );

        expect(other.stops).toHaveLength(0);
        expect(diff.stops).toHaveLength(0);
      });

      test.each(["merged", "anonymized", "deleted"] as const)(
        "a %s lead is not stopped (the lead must be open)",
        async (state) => {
          const survivor = await seedLead(TENANT_A, pipe);
          const lead = await seedLead(
            TENANT_A,
            pipe,
            state,
            state === "merged" ? survivor : null
          );

          await link(TENANT_A, lead, owner);

          const source = await inbound(TENANT_A);
          const derived = await replied(TENANT_A, source.id);
          const result = await runReplied(TENANT_A, repliedEvent(derived));

          expect(result).toMatchObject({ handled: true });
          expect(await stopsOf(TENANT_A, lead)).toHaveLength(0);
        }
      );

      test("a link of ANOTHER tenant never stops this tenant's lead (the tenant key)", async () => {
        const lead = await seedLead(TENANT_A, pipe);

        await link(TENANT_A, lead, owner);

        const source = await inbound(TENANT_B);
        const derived = await replied(TENANT_B, source.id);
        const result = await runReplied(TENANT_B, repliedEvent(derived));

        expect(result).toMatchObject({
          handled: true,
          counts: { leads: 0 }
        });
        expect(await stopsOf(TENANT_A, lead)).toHaveLength(0);
        expect(ownerB).not.toBe("");
      });
    });

    describe("ordering: the stop is PERMANENT from the start of the cadence, by event_sequence, in BOTH processing orders", () => {
      async function scenario(input: {
        replyAfterLeadEvent: boolean;
        replyFirst: boolean;
        contact?: string;
      }) {
        await newRule(TENANT_A, owner);

        const lead = await seedLead(TENANT_A, pipe);

        await link(TENANT_A, lead, owner, { contact: input.contact });

        let source: Appended;
        let created: Appended;

        if (input.replyAfterLeadEvent) {
          created = await leadCreated(TENANT_A, lead, owner);
          source = await inbound(TENANT_A, { conversation: input.contact });
        } else {
          source = await inbound(TENANT_A, { conversation: input.contact });
          created = await leadCreated(TENANT_A, lead, owner);
        }

        // The DERIVED event is appended last in every case: ordering by it would
        // make the message that created the lead look "after" the lead event.
        const derived = await replied(TENANT_A, source.id, {
          contact: input.contact
        });

        expect(BigInt(derived.sequence)).toBeGreaterThan(
          BigInt(created.sequence)
        );

        const doLead = () => runLead(TENANT_A, leadEvent(lead, created));
        const doReply = () => runReplied(TENANT_A, repliedEvent(derived));

        if (input.replyFirst) {
          await doReply();
          await doLead();
        } else {
          await doLead();
          await doReply();
        }

        return { lead, created, tasks: await tasksOf(TENANT_A, lead) };
      }

      test("reply AFTER the lead event, lead event processed first: the task is cancelled", async () => {
        const { tasks } = await scenario({
          replyAfterLeadEvent: true,
          replyFirst: false
        });

        expect(tasks).toHaveLength(1);
        expect(tasks[0]).toMatchObject({
          status: "cancelled",
          cancel_reason: "stop_reply_received"
        });
      });

      test("reply AFTER the lead event, reply processed first (it overtook): no task is created", async () => {
        const { tasks, lead } = await scenario({
          replyAfterLeadEvent: true,
          replyFirst: true
        });

        expect(tasks).toHaveLength(0);
        expect(await stopsOf(TENANT_A, lead)).toHaveLength(1);
      });

      test("reply BEFORE the cadence began (the message that created the lead), lead processed first: the task stays open and NO stop row and NO audit row is written", async () => {
        const { tasks, lead } = await scenario({
          replyAfterLeadEvent: false,
          replyFirst: false
        });

        expect(tasks).toHaveLength(1);
        expect(tasks[0]!.status).toBe("open");
        expect(await stopsOf(TENANT_A, lead)).toHaveLength(0);
        expect(
          await auditsOf("crm_follow_up.stop_signal.recorded")
        ).toHaveLength(0);
      });

      test("reply BEFORE the cadence began, reply processed first: the task is still created and open (a stale stop row is inert)", async () => {
        const { tasks, lead } = await scenario({
          replyAfterLeadEvent: false,
          replyFirst: true
        });

        expect(tasks).toHaveLength(1);
        expect(tasks[0]!.status).toBe("open");
        // Recorded because the cadence start was not yet known (fail closed);
        // it applies to nothing, because it is ordered before that start.
        expect(await stopsOf(TENANT_A, lead)).toHaveLength(1);
      });

      test("PERMANENT: a reply after the cadence began also blocks a LATER trigger event's task (owner decision 8 Dec 2026)", async () => {
        const { tasks, lead } = await scenario({
          replyAfterLeadEvent: true,
          replyFirst: false
        });

        expect(tasks[0]!.status).toBe("cancelled");

        // A trigger event ordered AFTER the reply creates nothing.
        const later = await leadCreated(TENANT_A, lead, owner);

        await runLead(TENANT_A, leadEvent(lead, later));
        expect(await tasksOf(TENANT_A, lead)).toHaveLength(1);
      });

      test("PERMANENT: a reply that overtook a live task created by a later event cancels it too", async () => {
        await newRule(TENANT_A, owner);

        const lead = await seedLead(TENANT_A, pipe);

        await link(TENANT_A, lead, owner);

        const first = await leadCreated(TENANT_A, lead, owner);
        const source = await inbound(TENANT_A);
        const second = await leadCreated(TENANT_A, lead, owner);
        const derived = await replied(TENANT_A, source.id);

        // Both lead events are processed BEFORE the reply (maxOpenPerLead is 1,
        // so only the first creates a task; the second is capped, which is
        // fine: what is asserted is that the stop cancels every live task).
        await runLead(TENANT_A, leadEvent(lead, first));
        await runLead(TENANT_A, leadEvent(lead, second));
        await runReplied(TENANT_A, repliedEvent(derived));

        const tasks = await tasksOf(TENANT_A, lead);

        expect(tasks.every((task) => task.status === "cancelled")).toBe(true);
        expect(tasks.length).toBeGreaterThanOrEqual(1);
      });

      test("the dispatch re-check applies the SAME rule: a stale stop (before the cadence) never suppresses a notice; one after the cadence does", async () => {
        const stale = await scenario({
          replyAfterLeadEvent: false,
          replyFirst: true
        });

        expect(stale.tasks[0]!.status).toBe("open");
        expect(await stopsOf(TENANT_A, stale.lead)).toHaveLength(1);
        await dispatchNotices(TENANT_A);
        expect(await queuedMails(TENANT_A)).toHaveLength(1);

        await resetDatabase();
        await getAdminSql()`
        INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
        VALUES (${TENANT_A}, 'cs-a', 'Contact stop A')
      `;
        owner = await seedUser(TENANT_A, "owner2");
        await enable(TENANT_A);
        await seedTemplates(TENANT_A, owner);
        pipe = await seedPipeline(TENANT_A, owner);

        await newRule(TENANT_A, owner);

        const lead = await seedLead(TENANT_A, pipe);

        await link(TENANT_A, lead, owner);

        const created = await leadCreated(TENANT_A, lead, owner);

        await runLead(TENANT_A, leadEvent(lead, created));

        const tasks = await tasksOf(TENANT_A, lead);

        expect(tasks).toHaveLength(1);

        // A stop that applies but did not cancel the task (as if recorded by a
        // concurrent path): inserted directly.
        await getAdminSql()`
        INSERT INTO awcms_crm_follow_up_stop_signals
          (tenant_id, lead_id, kind, source, source_event_id,
           source_event_sequence, occurred_at)
        VALUES (${TENANT_A}, ${lead}, 'reply_received', 'inbound_event',
                ${crypto.randomUUID()}, ${(BigInt(created.sequence) + 1000n).toString()}::bigint,
                now())
      `;
        await dispatchNotices(TENANT_A);

        const notices = (await getAdminSql()`
        SELECT status, settle_reason FROM awcms_crm_follow_up_notifications
        WHERE task_id = ${tasks[0]!.id}
      `) as { status: string; settle_reason: string | null }[];

        expect(notices[0]).toMatchObject({
          status: "cancelled",
          settle_reason: "lead_stopped"
        });
        expect(await queuedMails(TENANT_A)).toHaveLength(0);
      });

      test("the simulation reports the same answer as the engine: a stale stop does not block, a stop after the cadence does", async () => {
        const stale = await scenario({
          replyAfterLeadEvent: false,
          replyFirst: true
        });
        const simulate = (lead: string) =>
          inTenant(TENANT_A, (tx) =>
            simulateRevision(tx, TENANT_A, {
              definition: definition(),
              trigger: {
                kind: "lead_created",
                pipelineId: null,
                stageCategory: null,
                stageKey: null,
                ownerTenantUserId: owner,
                occurredAt: new Date()
              },
              leadId: lead
            })
          );

        expect((await simulate(stale.lead)).lead?.stopped).toBe(false);

        const after = await scenario({
          replyAfterLeadEvent: true,
          replyFirst: false,
          contact: "a1485000-0000-4000-8000-0000000000d2"
        });

        expect((await simulate(after.lead)).lead?.stopped).toBe(true);
      });
    });

    describe("idempotency, trust and isolation", () => {
      test("a replayed event writes ONE stop and ONE audit row", async () => {
        const lead = await seedLead(TENANT_A, pipe);

        await link(TENANT_A, lead, owner);

        const source = await inbound(TENANT_A);
        const derived = await replied(TENANT_A, source.id);
        const first = await runReplied(TENANT_A, repliedEvent(derived));
        const again = await runReplied(TENANT_A, repliedEvent(derived));

        expect(first).toMatchObject({ counts: { stopped: 1, replayed: 0 } });
        expect(again).toMatchObject({ counts: { stopped: 0, replayed: 1 } });
        expect(await stopsOf(TENANT_A, lead)).toHaveLength(1);
        expect(
          await auditsOf("crm_follow_up.stop_signal.recorded")
        ).toHaveLength(1);
      });

      test("the audit row is warning, system-sourced, and carries no contact reference, body or name", async () => {
        await newRule(TENANT_A, owner);

        const lead = await seedLead(TENANT_A, pipe);

        await link(TENANT_A, lead, owner);

        const created = await leadCreated(TENANT_A, lead, owner);

        await runLead(TENANT_A, leadEvent(lead, created));

        const source = await inbound(TENANT_A);
        const derived = await replied(TENANT_A, source.id);

        await runReplied(TENANT_A, repliedEvent(derived));

        const rows = await auditsOf("crm_follow_up.stop_signal.recorded");

        expect(rows).toHaveLength(1);
        expect(rows[0]!.severity).toBe("warning");
        expect(rows[0]!.resource_id).toBe(lead);

        const attributes = JSON.parse(rows[0]!.attributes);

        expect(attributes).toMatchObject({
          kind: "reply_received",
          source: "omnichannel_inbox",
          sourceEventId: source.id,
          cancelledTasks: 1
        });
        expect(rows[0]!.attributes).not.toContain(CONTACT);
        expect(rows[0]!.attributes).not.toContain(ACCOUNT);
        expect(rows[0]!.message).not.toContain(CONTACT);
      });

      test("a FORGED event (another module's producer) stops nothing", async () => {
        const lead = await seedLead(TENANT_A, pipe);

        await link(TENANT_A, lead, owner);

        const source = await inbound(TENANT_A);
        const forged = await replied(TENANT_A, source.id, {
          producer: "crm_leads"
        });
        const result = await runReplied(
          TENANT_A,
          repliedEvent(forged, "crm_leads")
        );

        expect(result).toEqual({ handled: false, reason: "forged" });
        expect(await stopsOf(TENANT_A, lead)).toHaveLength(0);
      });

      test("an event pointing at a NON-inbound event, a missing one, or a malformed payload stops nothing", async () => {
        const lead = await seedLead(TENANT_A, pipe);

        await link(TENANT_A, lead, owner);

        const notInbound = await leadCreated(TENANT_A, lead, owner);
        const pointsAtLeadEvent = await replied(TENANT_A, notInbound.id);
        const pointsNowhere = await replied(TENANT_A, crypto.randomUUID());
        const source = await inbound(TENANT_A);
        const badRef = await replied(TENANT_A, source.id, {
          contact: 'has space and "quotes"'
        });
        const noAccount = await replied(TENANT_A, source.id, {
          payload: { channelAccountId: null }
        });

        for (const appended of [
          pointsAtLeadEvent,
          pointsNowhere,
          badRef,
          noAccount
        ]) {
          expect(await runReplied(TENANT_A, repliedEvent(appended))).toEqual({
            handled: false,
            reason: "malformed"
          });
        }

        expect(await stopsOf(TENANT_A, lead)).toHaveLength(0);
      });

      test("a source event of ANOTHER tenant cannot be borrowed for its ordering", async () => {
        const lead = await seedLead(TENANT_A, pipe);

        await link(TENANT_A, lead, owner);

        const foreign = await inbound(TENANT_B);
        const derived = await replied(TENANT_A, foreign.id);

        expect(await runReplied(TENANT_A, repliedEvent(derived))).toEqual({
          handled: false,
          reason: "malformed"
        });
      });

      test("with the deployment switch off the consumer is inert; with the tenant switch off it still records", async () => {
        const lead = await seedLead(TENANT_A, pipe);

        await link(TENANT_A, lead, owner);

        const source = await inbound(TENANT_A);
        const derived = await replied(TENANT_A, source.id);

        process.env.CRM_FOLLOW_UP_ENABLED = "false";

        try {
          expect(await runReplied(TENANT_A, repliedEvent(derived))).toEqual({
            handled: false,
            reason: "inactive"
          });
        } finally {
          process.env.CRM_FOLLOW_UP_ENABLED = "true";
        }

        expect(await stopsOf(TENANT_A, lead)).toHaveLength(0);

        await getAdminSql()`
        UPDATE awcms_crm_follow_up_settings SET enabled = false WHERE tenant_id = ${TENANT_A}
      `;
        expect(await runReplied(TENANT_A, repliedEvent(derived))).toMatchObject(
          {
            handled: true,
            counts: { stopped: 1 }
          }
        );
        expect(await stopsOf(TENANT_A, lead)).toHaveLength(1);
      });

      test("a stop that cannot be written is NOT swallowed: the delivery is retried and then dead-lettered, and the other tenant is unaffected (M-1)", async () => {
        const poison = await seedLead(TENANT_A, pipe);

        await link(TENANT_A, poison, owner);

        const source = await inbound(TENANT_A);
        const derived = await replied(TENANT_A, source.id);

        await getAdminSql().unsafe(`
        CREATE OR REPLACE FUNCTION test_poison_stop() RETURNS trigger AS $f$
        BEGIN
          IF NEW.lead_id = '${poison}' THEN RAISE EXCEPTION 'poison lead'; END IF;
          RETURN NEW;
        END $f$ LANGUAGE plpgsql;
        CREATE TRIGGER test_poison_stop BEFORE INSERT ON awcms_crm_follow_up_stop_signals
          FOR EACH ROW EXECUTE FUNCTION test_poison_stop();
      `);

        try {
          const statusOf = async () =>
            (
              (await getAdminSql()`
              SELECT status, attempt_count FROM awcms_domain_event_deliveries
              WHERE event_id = ${derived.id} AND consumer_name = ${CONSUMER}
            `) as { status: string; attempt_count: number }[]
            )[0]!;
          let now = new Date();

          const lines: string[] = [];
          const original = console.log;

          console.log = (...args: unknown[]) => {
            lines.push(args.map(String).join(" "));
          };

          try {
            await dispatchDomainEventsForTenant(worker(), TENANT_A, { now });
          } finally {
            console.log = original;
          }

          // Logged with the SQLSTATE read from `errno` (Bun.SQL), codes only.
          const failure = lines.find((line) =>
            line.includes("crm_follow_up.contact_stop_failed")
          );

          expect(failure).toBeDefined();
          expect(JSON.parse(failure!).errorCode).toBe("P0001");
          expect(failure).not.toContain(CONTACT);

          const first = await statusOf();

          // NOT delivered: a swallowed failure would be marked delivered and
          // the stop lost for good.
          expect(first.status).toBe("pending");
          expect(Number(first.attempt_count)).toBe(1);

          for (
            let i = 0;
            i < 12 && (await statusOf()).status === "pending";
            i += 1
          ) {
            now = new Date(now.getTime() + 2 * 3600_000);
            await dispatchDomainEventsForTenant(worker(), TENANT_A, { now });
          }

          expect((await statusOf()).status).toBe("dead_letter");
          expect(await stopsOf(TENANT_A, poison)).toHaveLength(0);
        } finally {
          await getAdminSql().unsafe(
            "DROP TRIGGER test_poison_stop ON awcms_crm_follow_up_stop_signals; DROP FUNCTION test_poison_stop()"
          );
        }
      });

      test("a NON-database failure is not swallowed either: the port rejects (M-1)", async () => {
        const source = await inbound(TENANT_A);

        await expect(
          withTenantOrThrow(worker(), TENANT_A, (tx) =>
            recordContactStop(
              tx,
              TENANT_A,
              {
                channelAccountId: ACCOUNT,
                contactRef: CONTACT,
                kind: "reply_received",
                sourceEventId: source.id,
                sourceSequence: source.sequence,
                occurredAt: new Date()
              },
              {
                leadPort: {
                  listLeadIdsLinkedToContact: async () => {
                    throw new TypeError("not a database error");
                  }
                }
              }
            )
          )
        ).rejects.toThrow("not a database error");
      });

      test("the payload is BOUND to its source event: another account, another contact, another source kind or another producer stops nothing (L-1)", async () => {
        const lead = await seedLead(TENANT_A, pipe);

        await link(TENANT_A, lead, owner);

        const source = await inbound(TENANT_A);
        const wrongAccount = await replied(TENANT_A, source.id, {
          account: OTHER_ACCOUNT
        });
        // Linked for the OTHER account too, so only the binding can refuse it.
        const otherLead = await seedLead(TENANT_A, pipe);

        await link(TENANT_A, otherLead, owner, {
          account: OTHER_ACCOUNT,
          contact: CONTACT
        });

        const wrongContact = await replied(TENANT_A, source.id, {
          contact: "a1485000-0000-4000-8000-0000000000d9"
        });
        const wrongKind = await replied(TENANT_A, source.id, {
          payload: { sourceKind: "website" }
        });
        const strangerSource = await inbound(TENANT_A, {
          producer: "crm_leads"
        });
        const wrongProducer = await replied(TENANT_A, strangerSource.id);

        for (const appended of [
          wrongAccount,
          wrongContact,
          wrongKind,
          wrongProducer
        ]) {
          expect(await runReplied(TENANT_A, repliedEvent(appended))).toEqual({
            handled: false,
            reason: "malformed"
          });
        }

        expect(await stopsOf(TENANT_A, lead)).toHaveLength(0);
        expect(await stopsOf(TENANT_A, otherLead)).toHaveLength(0);
      });

      test("a refused event is logged at warning with tenant, event and reason, and nothing about the contact (L-2)", async () => {
        const lines: string[] = [];
        const original = console.log;

        console.log = (...args: unknown[]) => {
          lines.push(args.map(String).join(" "));
        };

        try {
          const source = await inbound(TENANT_A);
          const forged = await replied(TENANT_A, source.id, {
            producer: "crm_leads"
          });

          await runReplied(TENANT_A, repliedEvent(forged, "crm_leads"));
        } finally {
          console.log = original;
        }

        const refused = lines.filter((line) =>
          line.includes("crm_follow_up.contact_reply_refused")
        );

        expect(refused).toHaveLength(1);

        const entry = JSON.parse(refused[0]!);

        expect(entry.level).toBe("warning");
        expect(entry.tenantId).toBe(TENANT_A);
        expect(entry.reason).toBe("forged");
        expect(typeof entry.eventId).toBe("string");
        expect(refused[0]).not.toContain(CONTACT);
      });

      test("a uuid-shaped contact reference matches whatever its case in the stored link (L-5)", async () => {
        const lead = await seedLead(TENANT_A, pipe);

        await link(TENANT_A, lead, owner, { contact: CONTACT.toUpperCase() });

        const source = await inbound(TENANT_A);
        const derived = await replied(TENANT_A, source.id);

        expect(await runReplied(TENANT_A, repliedEvent(derived))).toMatchObject(
          { handled: true, counts: { stopped: 1 } }
        );
      });
    });

    describe("ADR-0187 verification: the runtime", () => {
      test("CLAIM 1: the dispatcher role (awcms_worker) can append a domain event from inside its own transaction, and the follow-up consumer gets its delivery", async () => {
        if (!workerRoleActivated) {
          if (process.env.CI) {
            throw new Error(
              "awcms_worker could not be activated; this test would assert nothing."
            );
          }

          console.warn("[skip] awcms_worker is not activated.");
          return;
        }

        const lead = await seedLead(TENANT_A, pipe);

        await link(TENANT_A, lead, owner);

        const source = await inbound(TENANT_A);
        // Appended AS awcms_worker, in the dispatcher's own transaction kind
        // (`background_sync` work class), exactly what S2's projector will do.
        const appended = await withTenantOrThrow(
          getWorkerRoleSql(),
          TENANT_A,
          (tx) =>
            appendDomainEvent(tx, TENANT_A, {
              eventType: REPLIED_TYPE,
              eventVersion: "1.0",
              aggregateType: "omnichannel_inbox.conversation",
              aggregateId: crypto.randomUUID(),
              producerModule: "omnichannel_inbox",
              payload: {
                contractVersion: "1",
                privacyClass: "pseudonymous",
                sourceKind: "telegram",
                channelAccountId: ACCOUNT,
                contactRef: CONTACT,
                sourceEventId: source.id,
                inboundAt: new Date().toISOString()
              }
            }),
          { workClass: "background_sync" }
        );

        expect(appended.deliveriesCreated).toBeGreaterThanOrEqual(1);

        const result = await dispatchDomainEventsForTenant(
          getWorkerRoleSql(),
          TENANT_A
        );

        expect(result.deadLettered).toBe(0);
        expect(await stopsOf(TENANT_A, lead)).toHaveLength(1);

        const delivery = (await getAdminSql()`
          SELECT status FROM awcms_domain_event_deliveries
          WHERE event_id = ${appended.eventId} AND consumer_name = ${CONSUMER}
        `) as { status: string }[];

        expect(delivery[0]!.status).toBe("delivered");
      });

      test("CLAIM 2: a poison event is quarantined; another tenant, another aggregate and later passes are not halted", async () => {
        const poison = await seedLead(TENANT_A, pipe);
        const healthy = await seedLead(TENANT_A, pipe);
        const pipeB = await seedPipeline(TENANT_B, ownerB);
        const otherTenantLead = await seedLead(TENANT_B, pipeB);
        const lost = (lead: string, tenant: string) =>
          append(
            tenant,
            "awcms.crm_leads.lead.lost",
            "crm_leads.lead",
            lead,
            "crm_leads",
            {
              leadId: lead,
              pipelineId: crypto.randomUUID(),
              transitionId: crypto.randomUUID(),
              toStageKey: "lost",
              toCategory: "lost",
              occurredAt: new Date().toISOString()
            }
          );

        await getAdminSql().unsafe(`
        CREATE OR REPLACE FUNCTION test_poison_stop() RETURNS trigger AS $f$
        BEGIN
          IF NEW.lead_id = '${poison}' THEN RAISE EXCEPTION 'poison event'; END IF;
          RETURN NEW;
        END $f$ LANGUAGE plpgsql;
        CREATE TRIGGER test_poison_stop BEFORE INSERT ON awcms_crm_follow_up_stop_signals
          FOR EACH ROW EXECUTE FUNCTION test_poison_stop();
      `);

        try {
          const poisoned = await lost(poison, TENANT_A);
          const laterSameAggregate = await append(
            TENANT_A,
            "awcms.crm_leads.lead.assigned",
            "crm_leads.lead",
            poison,
            "crm_leads",
            {
              leadId: poison,
              fromOwnerTenantUserId: null,
              toOwnerTenantUserId: null,
              assignedAt: new Date().toISOString()
            }
          );
          const fine = await lost(healthy, TENANT_A);
          const otherTenant = await lost(otherTenantLead, TENANT_B);
          let now = new Date();

          const statusOf = async (eventId: string) =>
            (
              (await getAdminSql()`
            SELECT status FROM awcms_domain_event_deliveries
            WHERE event_id = ${eventId} AND consumer_name = 'crm_follow_up.lead_signals'
          `) as { status: string }[]
            )[0]!.status;

          // Tenant A, pass 1: the healthy aggregate is delivered, the poisoned
          // one failed, and the LATER event of the poisoned aggregate waits
          // behind it (head of line, per order key).
          await dispatchDomainEventsForTenant(worker(), TENANT_A, { now });
          expect(await statusOf(fine.id)).toBe("delivered");
          expect(await statusOf(poisoned.id)).not.toBe("delivered");
          expect(await statusOf(laterSameAggregate.id)).toBe("pending");

          // Tenant B was never touched by A's failure.
          await dispatchDomainEventsForTenant(worker(), TENANT_B, { now });
          expect(await statusOf(otherTenant.id)).toBe("delivered");
          expect(await stopsOf(TENANT_B, otherTenantLead)).toHaveLength(1);

          // Retry until the runtime quarantines (dead-letters) the poison.
          for (
            let i = 0;
            i < 12 && (await statusOf(poisoned.id)) === "pending";
            i += 1
          ) {
            now = new Date(now.getTime() + 2 * 3600_000);
            await dispatchDomainEventsForTenant(worker(), TENANT_A, { now });
          }

          expect(await statusOf(poisoned.id)).toBe("dead_letter");

          // Quarantined: the aggregate's later event is no longer blocked.
          now = new Date(now.getTime() + 2 * 3600_000);
          await dispatchDomainEventsForTenant(worker(), TENANT_A, { now });
          expect(await statusOf(laterSameAggregate.id)).toBe("delivered");
          expect(await stopsOf(TENANT_A, healthy)).toHaveLength(1);
          expect(await stopsOf(TENANT_A, poison)).toHaveLength(0);
        } finally {
          await getAdminSql().unsafe(
            "DROP TRIGGER test_poison_stop ON awcms_crm_follow_up_stop_signals; DROP FUNCTION test_poison_stop()"
          );
        }
      });
    });

    describe("the database refuses what the application must never do", () => {
      const stop = (
        tenant: string,
        lead: string,
        fields: {
          source: string;
          kind: string;
          eventId?: string | null;
          sequence?: string | null;
          by?: string | null;
        }
      ) =>
        getAdminSql()`
        INSERT INTO awcms_crm_follow_up_stop_signals
          (tenant_id, lead_id, kind, source, source_event_id,
           source_event_sequence, recorded_by, occurred_at)
        VALUES (${tenant}, ${lead}, ${fields.kind}, ${fields.source},
                ${fields.eventId ?? null}, ${fields.sequence ?? null}::bigint,
                ${fields.by ?? null}, now())`;

      test("the stop CHECK: inbound_event needs an event, a sequence, no author, and a reply or consent kind only (sql/971 widened it; the consent kinds are exercised in crm-follow-up-consent-stop)", async () => {
        const lead = crypto.randomUUID();
        const event = crypto.randomUUID();

        await stop(TENANT_A, lead, {
          source: "inbound_event",
          kind: "reply_received",
          eventId: event,
          sequence: "5"
        });

        for (const bad of [
          {
            source: "inbound_event",
            kind: "reply_received",
            eventId: event,
            sequence: null
          },
          {
            source: "inbound_event",
            kind: "reply_received",
            eventId: null,
            sequence: "5"
          },
          {
            source: "inbound_event",
            kind: "reply_received",
            eventId: crypto.randomUUID(),
            sequence: "0"
          },
          {
            source: "inbound_event",
            kind: "manual",
            eventId: crypto.randomUUID(),
            sequence: "5"
          },
          {
            source: "inbound_event",
            kind: "lost",
            eventId: crypto.randomUUID(),
            sequence: "5"
          },
          {
            source: "inbound_event",
            kind: "reply_received",
            eventId: crypto.randomUUID(),
            sequence: "5",
            by: owner
          },
          // A lead-event or staff stop may NOT smuggle a sequence in.
          {
            source: "lead_event",
            kind: "lost",
            eventId: crypto.randomUUID(),
            sequence: "5"
          },
          {
            source: "staff",
            kind: "manual",
            eventId: null,
            sequence: "5",
            by: owner
          }
        ]) {
          await refuses(stop(TENANT_A, crypto.randomUUID(), bad));
        }
      });

      test("one event naming a lead twice is one row; the same event may name two leads", async () => {
        const event = crypto.randomUUID();
        const a = crypto.randomUUID();
        const b = crypto.randomUUID();
        const row = {
          source: "inbound_event",
          kind: "reply_received",
          eventId: event,
          sequence: "9"
        };

        await stop(TENANT_A, a, row);
        await stop(TENANT_A, b, row);
        await refuses(stop(TENANT_A, a, row));
      });

      test("the task insert guard repeats the ordering rule; the sequence of a task never changes", async () => {
        const ruleId = await newRule(TENANT_A, owner);
        const revision = (await getAdminSql()`
        SELECT id FROM awcms_crm_follow_up_rule_revisions WHERE rule_id = ${ruleId}
      `) as { id: string }[];
        const lead = crypto.randomUUID();

        await stop(TENANT_A, lead, {
          source: "inbound_event",
          kind: "reply_received",
          eventId: crypto.randomUUID(),
          sequence: "100"
        });

        const insert = (sequence: string | null) =>
          getAdminSql()`
          INSERT INTO awcms_crm_follow_up_tasks
            (tenant_id, lead_id, rule_id, rule_revision_id, source_event_id,
             source_event_sequence, trigger_kind, title, assignee_mode, due_at)
          VALUES (${TENANT_A}, ${lead}, ${ruleId}, ${revision[0]!.id},
                  ${crypto.randomUUID()}, ${sequence}::bigint, 'lead_created',
                  'x', 'lead_owner', now())
          RETURNING id`;

        // The stop (sequence 100) applies to a task begun at 50 (the reply is
        // ordered after it) and to one with an unknown sequence (fail closed); it
        // does not apply to a task begun at 150, nor at exactly 100 (the same
        // position is not "after the cadence began").
        await refuses(insert("50"));
        await refuses(insert(null));
        await insert("150");
        const equal = await insert("100").then(
          () => "inserted",
          () => "refused"
        );

        expect(equal).toBe("inserted");

        const rows = (await getAdminSql()`
        SELECT id FROM awcms_crm_follow_up_tasks WHERE lead_id = ${lead} LIMIT 1
      `) as { id: string }[];

        await refuses(
          getAdminSql()`UPDATE awcms_crm_follow_up_tasks SET source_event_sequence = 1 WHERE id = ${rows[0]!.id}`
        );
      });

      test("as the dispatcher role: no write to link evidence or leads, and only the five lookup columns are readable", async () => {
        if (!workerRoleActivated) return;

        const lead = await seedLead(TENANT_A, pipe);

        await link(TENANT_A, lead, owner);

        const asWorker = (run: (tx: Bun.TransactionSQL) => Promise<unknown>) =>
          withTenantOrThrow(getWorkerRoleSql(), TENANT_A, run);

        // Readable: the lookup columns.
        const ok = await asWorker(
          (tx) =>
            tx`SELECT lead_id, channel_account_id, contact_ref, revoked_at, erased_at FROM awcms_contact_link_evidence`
        );

        expect((ok as unknown[]).length).toBe(1);

        // Not readable: the method, the provenance, the author.
        for (const column of ["method", "provenance_ref", "recorded_by"]) {
          await refuses(
            asWorker((tx) =>
              tx.unsafe(`SELECT ${column} FROM awcms_contact_link_evidence`)
            )
          );
        }
        // Not readable on a lead: the owner, the name, the stage.
        for (const column of [
          "owner_tenant_user_id",
          "display_name",
          "stage_key"
        ]) {
          await refuses(
            asWorker((tx) => tx.unsafe(`SELECT ${column} FROM awcms_crm_leads`))
          );
        }
        // Never a write.
        await refuses(
          asWorker(
            (tx) =>
              tx`UPDATE awcms_contact_link_evidence SET revoked_at = now() WHERE lead_id = ${lead}`
          )
        );
        await refuses(
          asWorker(
            (tx) =>
              tx`UPDATE awcms_crm_leads SET status = 'merged' WHERE id = ${lead}`
          )
        );
      });
    });

    test("a direct recordStopSignal call cannot record an inbound stop without a sequence (the database refuses)", async () => {
      const lead = await seedLead(TENANT_A, pipe);

      await refuses(
        withTenantOrThrow(worker(), TENANT_A, (tx) =>
          recordStopSignal(tx, TENANT_A, {
            leadId: lead,
            kind: "reply_received",
            source: "inbound_event",
            sourceEventId: crypto.randomUUID(),
            sourceEventSequence: null,
            recordedBy: null,
            occurredAt: new Date()
          })
        )
      );
    });
  }
);
