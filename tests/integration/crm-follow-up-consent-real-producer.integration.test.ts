/**
 * The consent stop against the REAL Telegram producers (audit of #1904, LOW-2):
 * the events are appended by `telegram_engagement`'s own `recordConsent` and
 * `withdrawAllPurposes`, the way production does, a block as the dedicated
 * dispatcher role (`awcms_telegram_engagement_dispatch`, a real login) and a
 * `/stop` as the app role, and the sweep then runs as `awcms_worker` with the
 * composition the scheduled job uses. A drift in the producer module string, the
 * aggregate type or id, the payload keys or the method vocabulary turns this red,
 * which a hand-built envelope in `crm-follow-up-consent-stop` cannot notice.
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
import { createCrmFollowUpDispatchComposition } from "../../scripts/lib/crm-follow-up-dispatch-composition";
import { resetDatabaseCircuitBreakerForTests } from "../../src/lib/database/circuit-breaker";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import type { DomainEventForHandler } from "../../src/modules/_shared/domain-event-consumer-contract";
import { appendDomainEvent } from "../../src/modules/domain-event-runtime/application/append-domain-event";
import { handleLeadSignal } from "../../src/modules/crm-follow-up/application/lead-event-consumer";
import { runFollowUpDispatchPass } from "../../src/modules/crm-follow-up/application/follow-up-dispatch";
import { createRule } from "../../src/modules/crm-follow-up/application/rule-directory";
import type { RuleDefinition } from "../../src/modules/crm-follow-up/domain/rule-definition";
import { createEmailWorkflowNotificationAdapter } from "../../src/modules/email/application/workflow-notification-port-adapter";
import {
  recordConsent,
  withdrawAllPurposes
} from "../../src/modules/telegram-engagement/application/contact-directory";

setDefaultTimeout(120_000);

const TENANT = "a1485400-0000-4000-8000-00000000000a";
const ROLE = "awcms_telegram_engagement_dispatch";
const ROLE_PASSWORD = "t1485-real-producer-fixture-password";
const PURPOSES = ["support", "marketing", "transactional"] as const;
const port = createEmailWorkflowNotificationAdapter();

let counter = 0;
let roleLogin: Bun.SQL | undefined;
let databaseName = "";
let savedEnabled: string | undefined;

function loginUrl(): string {
  const url = new URL(process.env.DATABASE_URL!);

  url.username = ROLE;
  url.password = ROLE_PASSWORD;
  url.pathname = `/${databaseName}`;

  return url.toString();
}

const asApp = <T>(fn: (tx: Bun.TransactionSQL) => Promise<T>) =>
  withTenantOrThrow(getRuntimeSql(), TENANT, fn);
const asDispatchRole = <T>(fn: (tx: Bun.TransactionSQL) => Promise<T>) =>
  withTenantOrThrow(roleLogin!, TENANT, fn);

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

async function seedOwner(): Promise<string> {
  const sql = getAdminSql();
  const profile = (await sql`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${TENANT}, 'person', 'Owner') RETURNING id
  `) as { id: string }[];
  const identity = (await sql`
    INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${TENANT}, ${profile[0]!.id}, 'owner-real@example.com', 'x') RETURNING id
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
      (tenant_id, provider, account_kind, external_id, display_name, auth_mode, status)
    VALUES (${TENANT}, 'telegram', 'bot', ${String(9_300_000 + counter)},
            ${`bot-${counter}`}, 'bot_token', 'connected')
    RETURNING id
  `) as { id: string }[];

  return rows[0]!.id;
}

/** A started contact whose three purposes are opted in through the REAL `recordConsent`. */
async function seedContact(account: string): Promise<string> {
  counter += 1;
  const rows = (await getAdminSql()`
    INSERT INTO awcms_telegram_engagement_contacts
      (tenant_id, account_id, contact_hash, chat_ciphertext, masked_label)
    VALUES (${TENANT}, ${account}, ${`k1:${counter.toString(16).padStart(64, "0")}`}, 'v2:k1:AAAA:BBBB:CCCC', 'tg-1234')
    RETURNING id
  `) as { id: string }[];
  const contact = rows[0]!.id;

  for (const purpose of PURPOSES) {
    await asApp((tx) =>
      recordConsent(tx, TENANT, {
        accountId: account,
        contactId: contact,
        purpose,
        action: "opt_in",
        method: purpose === "support" ? "start_command" : "consent_button",
        noticeVersion: purpose === "support" ? null : "v1",
        updateId: null,
        occurredAt: new Date(),
        recordedBy: null,
        correlationId: null
      })
    );
  }

  return contact;
}

type Pipeline = { pipelineId: string; revisionId: string };

async function seedPipeline(actor: string): Promise<Pipeline> {
  return getAdminSql().begin(async (tx) => {
    await tx`SET LOCAL session_replication_role = replica`;

    const pipeline = (await tx`
      INSERT INTO awcms_crm_pipelines (tenant_id, code, name, current_revision_number)
      VALUES (${TENANT}, 'pipe-real', 'Pipeline', 1) RETURNING id
    `) as { id: string }[];
    const revision = (await tx`
      INSERT INTO awcms_crm_pipeline_revisions
        (tenant_id, pipeline_id, revision_number, initial_stage_key, definition_hash, published_by)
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

async function linkedLeadWithCadence(
  pipe: Pipeline,
  owner: string,
  account: string,
  contact: string
): Promise<string> {
  const lead = await getAdminSql().begin(async (tx) => {
    await tx`SET LOCAL session_replication_role = replica`;

    const rows = (await tx`
      INSERT INTO awcms_crm_leads
        (tenant_id, pipeline_id, revision_id, stage_key, stage_category, status)
      VALUES (${TENANT}, ${pipe.pipelineId}, ${pipe.revisionId}, 'new_lead', 'new', 'open')
      RETURNING id
    `) as { id: string }[];

    await tx`
      INSERT INTO awcms_contact_link_evidence
        (tenant_id, lead_id, channel_account_id, contact_ref, method,
         provenance_ref, occurred_at, recorded_by)
      VALUES (${TENANT}, ${rows[0]!.id}, ${account}, ${contact},
              'first_party_form', 'form:1', now(), ${owner})
    `;

    return rows[0]!.id;
  });
  const created = await asApp((tx) =>
    appendDomainEvent(tx, TENANT, {
      eventType: "awcms.crm_leads.lead.created",
      eventVersion: "1.0",
      aggregateType: "crm_leads.lead",
      aggregateId: lead,
      producerModule: "crm_leads",
      payload: {
        leadId: lead,
        pipelineId: crypto.randomUUID(),
        revisionId: crypto.randomUUID(),
        stageKey: "new",
        stageCategory: "new",
        ownerTenantUserId: owner,
        occurredAt: new Date().toISOString(),
        recordedAt: new Date().toISOString()
      }
    })
  );
  const stored = (await getAdminSql()`
    SELECT payload FROM awcms_domain_events WHERE id = ${created.eventId}
  `) as { payload: Record<string, unknown> }[];
  const event: DomainEventForHandler = {
    id: created.eventId,
    eventType: "awcms.crm_leads.lead.created",
    eventVersion: "1.0",
    aggregateType: "crm_leads.lead",
    aggregateId: lead,
    orderKey: `crm_leads.lead:${lead}`,
    correlationId: null,
    causationId: null,
    producerModule: "crm_leads",
    eventSequence: String(created.eventSequence),
    payload: stored[0]!.payload,
    occurredAt: new Date(),
    recordedAt: new Date()
  };

  await withTenantOrThrow(getWorkerRoleSql(), TENANT, (tx) =>
    handleLeadSignal(tx, TENANT, event)
  );

  return lead;
}

function pass() {
  return withTenantOrThrow(getWorkerRoleSql(), TENANT, (tx) =>
    runFollowUpDispatchPass(
      tx,
      TENANT,
      port,
      createCrmFollowUpDispatchComposition().contactStop,
      new Date(Date.now() + 60_000)
    )
  );
}

async function tasksOf(lead: string) {
  return (await getAdminSql()`
    SELECT status, cancel_reason FROM awcms_crm_follow_up_tasks
    WHERE tenant_id = ${TENANT} AND lead_id = ${lead}
  `) as { status: string; cancel_reason: string | null }[];
}

async function stopKinds(lead: string) {
  return (
    (await getAdminSql()`
      SELECT kind FROM awcms_crm_follow_up_stop_signals
      WHERE tenant_id = ${TENANT} AND lead_id = ${lead}
    `) as { kind: string }[]
  ).map((row) => row.kind);
}

const suite = integrationEnabled ? describe : describe.skip;

suite(
  "the consent stop against the real Telegram producers (#1485, S3 audit LOW-2)",
  () => {
    let owner = "";
    let pipe: Pipeline;
    let account = "";

    beforeAll(async () => {
      savedEnabled = process.env.CRM_FOLLOW_UP_ENABLED;
      process.env.CRM_FOLLOW_UP_ENABLED = "true";
      await setupIntegrationDatabase();

      const admin = getAdminSql();

      databaseName = (
        (await admin`SELECT current_database() AS name`) as { name: string }[]
      )[0]!.name;
      await admin.unsafe(
        `ALTER ROLE ${ROLE} LOGIN PASSWORD '${ROLE_PASSWORD}'`
      );
      roleLogin = new Bun.SQL(loginUrl(), { max: 2 });
    });

    afterAll(async () => {
      await roleLogin?.close({ timeout: 1 });
      roleLogin = undefined;
      await getAdminSql().unsafe(`ALTER ROLE ${ROLE} NOLOGIN PASSWORD NULL`);
      if (savedEnabled === undefined) delete process.env.CRM_FOLLOW_UP_ENABLED;
      else process.env.CRM_FOLLOW_UP_ENABLED = savedEnabled;
      await teardownIntegrationDatabase();
    });

    beforeEach(async () => {
      expect(workerRoleActivated).toBe(true);
      resetDatabaseCircuitBreakerForTests();
      await resetDatabase();
      await getAdminSql()`
      INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
      VALUES (${TENANT}, 'real-producer', 'Real producer')
    `;
      owner = await seedOwner();
      await getAdminSql()`
      INSERT INTO awcms_crm_follow_up_settings (tenant_id, enabled) VALUES (${TENANT}, true)
    `;
      pipe = await seedPipeline(owner);
      account = await seedBot();
      await asApp((tx) =>
        createRule(tx, TENANT, owner, {
          code: "rule-real",
          name: "Rule",
          definition: definition()
        })
      );
    });

    test("a /stop recorded by the real withdrawAllPurposes (as the app role) stops the cadence as consent_withdrawn, one stop per purpose event", async () => {
      const contact = await seedContact(account);
      const lead = await linkedLeadWithCadence(pipe, owner, account, contact);

      expect(await tasksOf(lead)).toHaveLength(1);

      const result = await asApp((tx) =>
        withdrawAllPurposes(tx, TENANT, {
          accountId: account,
          contactId: contact,
          method: "stop_command",
          updateId: null,
          occurredAt: new Date(),
          recordedBy: null,
          correlationId: null
        })
      );

      expect(result.withdrawn).toHaveLength(3);
      expect((await pass()).stopped).toBe(3);
      expect(await tasksOf(lead)).toEqual([
        { status: "cancelled", cancel_reason: "stop_consent_withdrawn" }
      ]);
      expect(new Set(await stopKinds(lead))).toEqual(
        new Set(["consent_withdrawn"])
      );
    });

    test("a provider 403 recorded by the real withdrawAllPurposes AS THE DISPATCH ROLE (a real login; the only method its policy admits) stops the cadence as sender_blocked", async () => {
      const contact = await seedContact(account);
      const lead = await linkedLeadWithCadence(pipe, owner, account, contact);

      await asDispatchRole((tx) =>
        withdrawAllPurposes(tx, TENANT, {
          accountId: account,
          contactId: contact,
          method: "provider_forbidden",
          updateId: null,
          occurredAt: new Date(),
          recordedBy: null,
          correlationId: null
        })
      );

      expect((await pass()).stopped).toBe(3);
      expect(await tasksOf(lead)).toEqual([
        { status: "cancelled", cancel_reason: "stop_sender_blocked" }
      ]);
      expect(new Set(await stopKinds(lead))).toEqual(
        new Set(["sender_blocked"])
      );
    });

    test("a membership block (bot_blocked, recorded by the webhook path as the app role) is sender_blocked", async () => {
      const contact = await seedContact(account);
      const lead = await linkedLeadWithCadence(pipe, owner, account, contact);

      await asApp((tx) =>
        withdrawAllPurposes(tx, TENANT, {
          accountId: account,
          contactId: contact,
          method: "bot_blocked",
          updateId: null,
          occurredAt: new Date(),
          recordedBy: null,
          correlationId: null
        })
      );
      await pass();

      expect(new Set(await stopKinds(lead))).toEqual(
        new Set(["sender_blocked"])
      );
    });

    test("a provider refusal recorded by the real recordConsent as the dispatch role is sender_blocked too", async () => {
      const contact = await seedContact(account);
      const lead = await linkedLeadWithCadence(pipe, owner, account, contact);

      await asDispatchRole((tx) =>
        recordConsent(tx, TENANT, {
          accountId: account,
          contactId: contact,
          purpose: "marketing",
          action: "opt_out",
          method: "provider_forbidden",
          noticeVersion: null,
          updateId: null,
          occurredAt: new Date(),
          recordedBy: null,
          correlationId: null
        })
      );
      await pass();

      expect(await stopKinds(lead)).toEqual(["sender_blocked"]);
    });

    test("the REAL opt-in that follows lifts it: the next cadence starts only when no purpose is opted out", async () => {
      const contact = await seedContact(account);
      const lead = await linkedLeadWithCadence(pipe, owner, account, contact);

      await asApp((tx) =>
        withdrawAllPurposes(tx, TENANT, {
          accountId: account,
          contactId: contact,
          method: "stop_command",
          updateId: null,
          occurredAt: new Date(),
          recordedBy: null,
          correlationId: null
        })
      );
      await pass();

      for (const purpose of PURPOSES) {
        await asApp((tx) =>
          recordConsent(tx, TENANT, {
            accountId: account,
            contactId: contact,
            purpose,
            action: "opt_in",
            method: purpose === "support" ? "start_command" : "consent_button",
            noticeVersion: purpose === "support" ? null : "v1",
            updateId: null,
            occurredAt: new Date(),
            recordedBy: null,
            correlationId: null
          })
        );
      }

      const next = await asApp((tx) =>
        appendDomainEvent(tx, TENANT, {
          eventType: "awcms.crm_leads.lead.created",
          eventVersion: "1.0",
          aggregateType: "crm_leads.lead",
          aggregateId: lead,
          producerModule: "crm_leads",
          payload: {
            leadId: lead,
            pipelineId: crypto.randomUUID(),
            revisionId: crypto.randomUUID(),
            stageKey: "new",
            stageCategory: "new",
            ownerTenantUserId: owner,
            occurredAt: new Date().toISOString(),
            recordedAt: new Date().toISOString()
          }
        })
      );
      const stored = (await getAdminSql()`
      SELECT payload FROM awcms_domain_events WHERE id = ${next.eventId}
    `) as { payload: Record<string, unknown> }[];

      await withTenantOrThrow(getWorkerRoleSql(), TENANT, (tx) =>
        handleLeadSignal(tx, TENANT, {
          id: next.eventId,
          eventType: "awcms.crm_leads.lead.created",
          eventVersion: "1.0",
          aggregateType: "crm_leads.lead",
          aggregateId: lead,
          orderKey: `crm_leads.lead:${lead}`,
          correlationId: null,
          causationId: null,
          producerModule: "crm_leads",
          eventSequence: String(next.eventSequence),
          payload: stored[0]!.payload,
          occurredAt: new Date(),
          recordedAt: new Date()
        })
      );

      expect((await tasksOf(lead)).map((task) => task.status).sort()).toEqual([
        "cancelled",
        "open"
      ]);
    });
  }
);
