/**
 * A follow-up task that a member of staff makes (Issue #2337, ADR-0159 addendum
 * of 26 December 2026), against a real PostgreSQL on the least-privilege roles:
 *
 *   * a reply does not refuse a staff task and does not cancel one, and the task
 *     is reminded when it is due; every other stop does both;
 *   * a withdrawn consent, a closed, merged, converted or erased lead and a manual
 *     stop refuse the creation, each with a closed reason;
 *   * nothing about the tasks of RULES changes while a staff task exists;
 *   * the title is emptied when the task ends and when the lead is erased, by the
 *     database, and never reaches a mail, an audit row or a log; a legal hold
 *     delays that, and no reader shows the title of a closed task meanwhile;
 *   * the database refuses a malformed staff task and any staff task of the
 *     unattended worker.
 *
 * The HTTP surface is `crm-follow-up-staff-task-api.integration.test.ts`.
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
  assertRejected,
  getAdminSql,
  getRuntimeSql,
  getWorkerRoleSql,
  integrationEnabled,
  reassertRuntimeRoleLogins,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase,
  workerRoleActivated
} from "./harness";
import {
  eraseStaffTitlesForAllTenants,
  purgeAllTenants
} from "../../scripts/crm-follow-up-retention-purge";
import { createCrmFollowUpDispatchComposition } from "../../scripts/lib/crm-follow-up-dispatch-composition";
import {
  CRM_FOLLOW_UP_STAFF_TASK_FUNCTIONS,
  CRM_FOLLOW_UP_STAFF_TASK_POLICIES,
  CRM_FOLLOW_UP_STAFF_TASK_TRIGGERS,
  pinInvokerFunction,
  pinPolicyExpression,
  pinTriggerFunction
} from "../../scripts/security-readiness";
import { resetDatabaseCircuitBreakerForTests } from "../../src/lib/database/circuit-breaker";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { TENANT_RETENTION_LOCK_NAMESPACE } from "../../src/lib/database/tenant-retention-lock";
import type { DomainEventForHandler } from "../../src/modules/_shared/domain-event-consumer-contract";
import type { LegalHoldGuardPort } from "../../src/modules/_shared/ports/legal-hold-guard-port";
import { moveLead } from "../../src/modules/crm-leads/application/lead-lifecycle";
import { createCrmLeadPortAdapter } from "../../src/modules/crm-leads/application/crm-lead-port-adapter";
import { handleContactReplied } from "../../src/modules/crm-follow-up/application/contact-reply-consumer";
import { runFollowUpDispatchPass } from "../../src/modules/crm-follow-up/application/follow-up-dispatch";
import { handleLeadSignal } from "../../src/modules/crm-follow-up/application/lead-event-consumer";
import { createRule } from "../../src/modules/crm-follow-up/application/rule-directory";
import { simulateRevision } from "../../src/modules/crm-follow-up/application/simulation";
import {
  createStaffTask,
  type StaffTaskInput
} from "../../src/modules/crm-follow-up/application/staff-task";
import { eraseStaffTaskTitles } from "../../src/modules/crm-follow-up/application/staff-title-erasure";
import {
  fetchTaskDetail,
  listTasks
} from "../../src/modules/crm-follow-up/application/task-directory";
import {
  cancelTask,
  completeTask,
  reassignLeadOwnerTasks,
  recordStopSignal
} from "../../src/modules/crm-follow-up/application/task-engine";
import {
  MAX_LIVE_STAFF_TASKS_PER_LEAD,
  STAFF_STOP_KINDS,
  STOP_KINDS,
  type StopKind
} from "../../src/modules/crm-follow-up/domain/crm-follow-up-constants";
import { CRM_FOLLOW_UP_LIFECYCLE_KEYS } from "../../src/modules/crm-follow-up/domain/crm-follow-up-lifecycle";
import type { RuleDefinition } from "../../src/modules/crm-follow-up/domain/rule-definition";
import {
  createLegalHold,
  releaseLegalHold
} from "../../src/modules/data-lifecycle/application/legal-hold-service";
import { appendDomainEvent } from "../../src/modules/domain-event-runtime/application/append-domain-event";
import { DEFAULT_EMAIL_TEMPLATES } from "../../src/modules/email/domain/email-default-templates";
import { createEmailWorkflowNotificationAdapter } from "../../src/modules/email/application/workflow-notification-port-adapter";
import { recordConsent } from "../../src/modules/telegram-engagement/application/contact-directory";

setDefaultTimeout(60_000);

const TENANT = "a2337000-0000-4000-8000-00000000000a";
const OTHER_TENANT = "a2337000-0000-4000-8000-00000000000b";
/** Distinct enough to be searched for in every table a copy could sit in. */
const TITLE = "Phone Marigold about the loan";
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const PURPOSES = ["support", "marketing", "transactional"] as const;
const port = createEmailWorkflowNotificationAdapter();
const noHold: LegalHoldGuardPort = { isDescriptorHeld: async () => false };

let counter = 0;
let savedEnabled: string | undefined;

type Tx = Bun.TransactionSQL;

const asApp = <T>(fn: (tx: Tx) => Promise<T>, tenant = TENANT) =>
  withTenantOrThrow(getRuntimeSql(), tenant, fn);
const asWorker = <T>(fn: (tx: Tx) => Promise<T>, tenant = TENANT) =>
  withTenantOrThrow(getWorkerRoleSql(), tenant, fn);

const ALWAYS = {
  timeZone: "UTC",
  workingDays: [1, 2, 3, 4, 5, 6, 7],
  workStartMinute: 0,
  workEndMinute: 1440,
  holidays: [] as string[]
};

function definition(over: Partial<RuleDefinition> = {}): RuleDefinition {
  return {
    trigger: {
      kind: "lead_created",
      pipelineId: null,
      stageCategory: null,
      stageKey: null
    },
    taskTitle: "Call the new lead",
    dueAfterMinutes: 43200,
    escalation: null,
    assignee: { mode: "lead_owner", tenantUserId: null },
    notify: { onAssign: false, onDue: false },
    maxOpenPerLead: 1,
    calendar: ALWAYS,
    ...over
  };
}

/** A person who can work on follow-up tasks: both keys, tenant-wide. */
async function seedUser(tag: string, tenant = TENANT): Promise<string> {
  counter += 1;

  const sql = getAdminSql();
  const profile = (await sql`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${tenant}, 'person', ${`Staff ${tag}-${counter}`}) RETURNING id
  `) as { id: string }[];
  const identity = (await sql`
    INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${tenant}, ${profile[0]!.id}, ${`st${counter}-${tag}@example.com`}, 'x')
    RETURNING id
  `) as { id: string }[];
  const user = (await sql`
    INSERT INTO awcms_tenant_users (tenant_id, identity_id)
    VALUES (${tenant}, ${identity[0]!.id}) RETURNING id
  `) as { id: string }[];
  const role = (await sql`
    INSERT INTO awcms_roles (tenant_id, role_code, role_name)
    VALUES (${tenant}, ${`follow-up-${counter}`}, 'Follow-up') RETURNING id
  `) as { id: string }[];

  await sql`
    INSERT INTO awcms_role_permissions (tenant_id, role_id, permission_id)
    SELECT ${tenant}, ${role[0]!.id}, id FROM awcms_permissions
    WHERE module_key = 'crm_follow_up' AND activity_code = 'tasks'
      AND action IN ('read', 'update')
  `;
  await sql`
    INSERT INTO awcms_access_policies
      (tenant_id, subject_type, tenant_user_id, role_id, scope_type, scope_id,
       granted_by_tenant_user_id, effective_from)
    VALUES (${tenant}, 'tenant_user', ${user[0]!.id}, ${role[0]!.id},
            'tenant', ${tenant}, ${user[0]!.id}, now() - interval '1 hour')
  `;

  return user[0]!.id;
}

type Pipeline = { pipelineId: string; revisionId: string };

async function seedPipeline(actor: string): Promise<Pipeline> {
  return getAdminSql().begin(async (tx) => {
    await tx`SET LOCAL session_replication_role = replica`;

    const pipeline = (await tx`
      INSERT INTO awcms_crm_pipelines (tenant_id, code, name, current_revision_number)
      VALUES (${TENANT}, 'pipe-staff', 'Pipeline', 1) RETURNING id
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

type LeadSpec = {
  status?: "open" | "merged" | "anonymized";
  category?:
    "new" | "working" | "qualified" | "converted" | "lost" | "disqualified";
  deleted?: boolean;
  mergedInto?: string;
};

let pipe: Pipeline;

async function seedLead(spec: LeadSpec = {}): Promise<string> {
  const status = spec.status ?? "open";

  return getAdminSql().begin(async (tx) => {
    await tx`SET LOCAL session_replication_role = replica`;

    const rows = (await tx`
      INSERT INTO awcms_crm_leads
        (tenant_id, pipeline_id, revision_id, stage_key, stage_category,
         status, merged_into_lead_id, anonymized_at, deleted_at)
      VALUES (${TENANT}, ${pipe.pipelineId}, ${pipe.revisionId}, 'new_lead',
              ${spec.category ?? "new"}, ${status}, ${spec.mergedInto ?? null},
              ${status === "anonymized" ? new Date() : null},
              ${spec.deleted ? new Date() : null})
      RETURNING id
    `) as { id: string }[];

    return rows[0]!.id;
  });
}

async function setLead(
  leadId: string,
  change: "anonymized" | "gone" | "soft_deleted"
): Promise<void> {
  await getAdminSql().begin(async (tx) => {
    await tx`SET LOCAL session_replication_role = replica`;

    if (change === "gone") {
      await tx`DELETE FROM awcms_crm_leads WHERE id = ${leadId}`;
    } else if (change === "soft_deleted") {
      await tx`UPDATE awcms_crm_leads SET deleted_at = now() WHERE id = ${leadId}`;
    } else {
      await tx`
        UPDATE awcms_crm_leads SET status = 'anonymized', anonymized_at = now()
        WHERE id = ${leadId}
      `;
    }
  });
}

async function seedBot(): Promise<string> {
  counter += 1;

  const rows = (await getAdminSql()`
    INSERT INTO awcms_channel_accounts
      (tenant_id, provider, account_kind, external_id, display_name, auth_mode, status)
    VALUES (${TENANT}, 'telegram', 'bot', ${String(9_400_000 + counter)},
            ${`bot-${counter}`}, 'bot_token', 'connected')
    RETURNING id
  `) as { id: string }[];

  return rows[0]!.id;
}

const consent = (
  account: string,
  contact: string,
  purpose: (typeof PURPOSES)[number],
  action: "opt_in" | "opt_out"
) =>
  asApp((tx) =>
    recordConsent(tx, TENANT, {
      accountId: account,
      contactId: contact,
      purpose,
      action,
      method:
        action === "opt_in" && purpose === "support"
          ? "start_command"
          : "consent_button",
      noticeVersion: action === "opt_in" && purpose !== "support" ? "v1" : null,
      updateId: null,
      occurredAt: new Date(),
      recordedBy: null,
      correlationId: null
    })
  );

type Contact = { account: string; contact: string };

/** A Telegram contact opted in to everything and actively linked to the lead. */
async function linkContact(leadId: string, actor: string): Promise<Contact> {
  counter += 1;

  const account = await seedBot();
  const rows = (await getAdminSql()`
    INSERT INTO awcms_telegram_engagement_contacts
      (tenant_id, account_id, contact_hash, chat_ciphertext, masked_label)
    VALUES (${TENANT}, ${account}, ${`k1:${counter.toString(16).padStart(64, "0")}`},
            'v2:k1:AAAA:BBBB:CCCC', 'tg-1234')
    RETURNING id
  `) as { id: string }[];
  const contact = rows[0]!.id;

  for (const purpose of PURPOSES) {
    await consent(account, contact, purpose, "opt_in");
  }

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

  return { account, contact };
}

async function append(
  eventType: string,
  aggregateType: string,
  aggregateId: string,
  producerModule: string,
  payload: Record<string, unknown>
): Promise<DomainEventForHandler> {
  const full = {
    contractVersion: "1",
    privacyClass: "pseudonymous",
    ...payload
  };
  const result = await asApp((tx) =>
    appendDomainEvent(tx, TENANT, {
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
    eventType,
    eventVersion: "1.0",
    aggregateType,
    aggregateId,
    orderKey: `${aggregateType}:${aggregateId}`,
    correlationId: null,
    causationId: null,
    producerModule,
    eventSequence: String(result.eventSequence),
    payload: full,
    occurredAt: new Date(),
    recordedAt: new Date()
  };
}

/** A lead event, handled by the real consumer as the worker. */
async function leadEvent(
  name: "created" | "assigned" | "converted" | "lost" | "merged",
  leadId: string,
  owner: string | null = null
): Promise<DomainEventForHandler> {
  const at = new Date().toISOString();
  const event = await append(
    `awcms.crm_leads.lead.${name}`,
    "crm_leads.lead",
    leadId,
    "crm_leads",
    {
      leadId,
      pipelineId: pipe.pipelineId,
      revisionId: pipe.revisionId,
      stageKey: "new_lead",
      stageCategory: "new",
      ownerTenantUserId: owner,
      occurredAt: at,
      recordedAt: at
    }
  );

  await asWorker((tx) => handleLeadSignal(tx, TENANT, event));

  return event;
}

/** An inbound message of the contact, through the derived event and the real consumer. */
async function reply(of: Contact, source?: DomainEventForHandler) {
  const inbound = source ?? (await inboundMessage(of));
  const derived = await append(
    "awcms.omnichannel_inbox.conversation.contact_replied",
    "omnichannel_inbox.conversation",
    crypto.randomUUID(),
    "omnichannel_inbox",
    {
      sourceKind: "telegram",
      channelAccountId: of.account,
      contactRef: of.contact,
      sourceEventId: inbound.id,
      inboundAt: new Date().toISOString()
    }
  );

  return asWorker((tx) =>
    handleContactReplied(tx, TENANT, derived, {
      leadPort: createCrmLeadPortAdapter()
    })
  );
}

function inboundMessage(of: Contact): Promise<DomainEventForHandler> {
  return append(
    "awcms.telegram_engagement.interaction.received",
    "telegram_engagement_contact",
    crypto.randomUUID(),
    "telegram_engagement",
    {
      eventKind: "message",
      channelAccountId: of.account,
      conversationRef: of.contact,
      receivedAt: new Date().toISOString()
    }
  );
}

const staffStop = (leadId: string, kind: StopKind, actor: string) =>
  asApp((tx) =>
    recordStopSignal(tx, TENANT, {
      leadId,
      kind,
      source: "staff",
      sourceEventId: null,
      recordedBy: actor,
      occurredAt: new Date()
    })
  );

/** A stop row of a lead event, written as the consumer writes it. */
const eventStop = (leadId: string, kind: "converted" | "lost" | "merged") =>
  asWorker((tx) =>
    recordStopSignal(tx, TENANT, {
      leadId,
      kind,
      source: "lead_event",
      sourceEventId: crypto.randomUUID(),
      recordedBy: null,
      occurredAt: new Date()
    })
  );

const deps = (eligibilityScope: () => Promise<null> = async () => null) => ({
  leadPort: createCrmLeadPortAdapter(),
  eligibilityScope
});

function create(
  leadId: string,
  actor: string,
  over: Partial<StaffTaskInput> = {},
  now = new Date(),
  /** Runs inside the operation, after the lead and its stops were judged. */
  meanwhile?: () => Promise<void>
) {
  return asApp((tx) =>
    createStaffTask(
      tx,
      TENANT,
      actor,
      leadId,
      {
        title: TITLE,
        dueAt: new Date(now.getTime() + DAY),
        assigneeTenantUserId: actor,
        ...over
      },
      deps(async () => {
        await meanwhile?.();
        return null;
      }),
      now
    )
  );
}

async function created(...args: Parameters<typeof create>): Promise<string> {
  const result = await create(...args);

  expect(result.outcome).toBe("created");

  return result.outcome === "created" ? result.task.id : "";
}

type TaskRow = {
  id: string;
  source: string;
  status: string;
  title: string | null;
  title_erased_at: Date | null;
  cancel_reason: string | null;
  assignee_tenant_user_id: string | null;
  created_by: string | null;
  version: number;
};

/** The rows as plain objects: `toMatchObject` compares driver rows whole. */
const plain = <T extends object>(rows: T[]): T[] =>
  Array.from(rows, (row) => ({ ...row }));

async function tasksOf(leadId: string, source?: "rule" | "staff") {
  const rows = plain(
    (await getAdminSql()`
    SELECT id, source, status, title, title_erased_at, cancel_reason,
           assignee_tenant_user_id, created_by, version
    FROM awcms_crm_follow_up_tasks
    WHERE tenant_id = ${TENANT} AND lead_id = ${leadId}
    ORDER BY created_at, id
  `) as TaskRow[]
  );

  return source ? rows.filter((row) => row.source === source) : rows;
}

type NoticeRow = {
  kind: string;
  status: string;
  settle_reason: string | null;
  recipient: string;
  scheduled_at: Date;
};

const noticesOf = async (taskId: string) =>
  plain(
    (await getAdminSql()`
      SELECT kind, status, settle_reason, recipient_tenant_user_id AS recipient,
             scheduled_at
      FROM awcms_crm_follow_up_notifications
      WHERE task_id = ${taskId} ORDER BY kind
    `) as NoticeRow[]
  );

const mails = async () =>
  (await getAdminSql()`
    SELECT template_key, variables FROM awcms_email_messages
    WHERE tenant_id = ${TENANT} ORDER BY created_at
  `) as { template_key: string; variables: Record<string, string> | string }[];

const dispatchAt = (at: Date) =>
  asWorker((tx) =>
    runFollowUpDispatchPass(
      tx,
      TENANT,
      port,
      createCrmFollowUpDispatchComposition().contactStop,
      at
    )
  );

const newRule = (actor: string, def = definition()) =>
  asApp((tx) =>
    createRule(tx, TENANT, actor, {
      code: `rule-${(counter += 1)}`,
      name: "Rule",
      definition: def
    })
  );

/** Every table this module or one of its neighbors could have copied text into. */
async function textEverywhere(): Promise<string> {
  const rows = (await getAdminSql()`
    SELECT to_jsonb(t)::text AS row FROM awcms_audit_events t
    UNION ALL SELECT to_jsonb(t)::text FROM awcms_email_messages t
    UNION ALL SELECT to_jsonb(t)::text FROM awcms_domain_events t
    UNION ALL SELECT to_jsonb(t)::text FROM awcms_idempotency_keys t
    UNION ALL SELECT to_jsonb(t)::text FROM awcms_crm_follow_up_task_actions t
    UNION ALL SELECT to_jsonb(t)::text FROM awcms_crm_follow_up_notifications t
    UNION ALL SELECT to_jsonb(t)::text FROM awcms_crm_follow_up_stop_signals t
  `) as { row: string }[];

  return rows.map((entry) => entry.row).join("\n");
}

async function expectRefusedBy(
  statement: Promise<unknown>,
  state: string,
  what: string
): Promise<Error> {
  let error: Error & { errno?: unknown };

  try {
    error = (await assertRejected(statement, what)) as typeof error;
  } finally {
    resetDatabaseCircuitBreakerForTests();
  }

  expect(String(error.errno), `${what}: ${error.message}`).toBe(state);

  return error;
}

const suite = integrationEnabled ? describe : describe.skip;

suite("a follow-up task made by staff (#2337)", () => {
  let owner = "";
  let colleague = "";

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
    await reassertRuntimeRoleLogins();
    expect(workerRoleActivated).toBe(true);
    resetDatabaseCircuitBreakerForTests();
    await resetDatabase();
    await getAdminSql()`
      INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
      VALUES (${TENANT}, 'staff-task', 'Staff task'),
             (${OTHER_TENANT}, 'staff-task-b', 'Staff task B')
    `;
    owner = await seedUser("owner");
    colleague = await seedUser("colleague");
    await getAdminSql()`
      INSERT INTO awcms_crm_follow_up_settings (tenant_id, enabled)
      VALUES (${TENANT}, true)
    `;

    for (const template of DEFAULT_EMAIL_TEMPLATES.filter((entry) =>
      entry.templateKey.startsWith("crm.follow_up_")
    )) {
      await getAdminSql()`
        INSERT INTO awcms_email_templates
          (tenant_id, template_key, name, subject_template, text_body_template,
           created_by, updated_by)
        VALUES (${TENANT}, ${template.templateKey}, ${template.name},
                ${template.subjectTemplate}, ${template.textBodyTemplate},
                ${owner}, ${owner})
      `;
    }

    pipe = await seedPipeline(owner);
  });

  describe("AC1: a lead that replied can still be called back", () => {
    test.each(["inbound", "staff"] as const)(
      "a stop for a reply (%s) does not refuse the task, and one reminder goes out when it is due",
      async (how) => {
        await newRule(owner);

        const lead = await seedLead();
        const contact = await linkContact(lead, owner);

        await leadEvent("created", lead, owner);

        if (how === "inbound") await reply(contact);
        else await staffStop(lead, "reply_received", owner);

        expect(await tasksOf(lead, "rule")).toMatchObject([
          { status: "cancelled", cancel_reason: "stop_reply_received" }
        ]);

        const now = new Date();
        const dueAt = new Date(now.getTime() + 2 * DAY);
        const task = await created(lead, owner, { dueAt }, now);

        expect(await noticesOf(task)).toMatchObject([
          { kind: "due", status: "pending", recipient: owner }
        ]);

        await dispatchAt(new Date(dueAt.getTime() - MINUTE));
        expect(await mails()).toHaveLength(0);

        await dispatchAt(new Date(dueAt.getTime() + MINUTE));
        await dispatchAt(new Date(dueAt.getTime() + 2 * MINUTE));

        const sent = await mails();

        expect(sent).toHaveLength(1);
        expect(sent[0]!.template_key).toBe("crm.follow_up_due");
        // The mail carries the reference in place of the title.
        expect(JSON.stringify(sent[0]!.variables)).toContain(task.slice(0, 8));
        expect(await textEverywhere()).not.toContain("Marigold");
        expect(await tasksOf(lead, "staff")).toMatchObject([
          { status: "open", title: TITLE, created_by: owner }
        ]);
      }
    );

    test("a colleague is told at once and reminded later; the creator is not mailed", async () => {
      const lead = await seedLead();
      const now = new Date();
      const task = await created(
        lead,
        owner,
        { assigneeTenantUserId: colleague },
        now
      );

      expect(
        (await noticesOf(task)).map((notice) => [
          notice.kind,
          notice.recipient,
          notice.scheduled_at.getTime() <= now.getTime()
        ])
      ).toEqual([
        ["assigned", colleague, true],
        ["due", colleague, false]
      ]);

      await dispatchAt(new Date(now.getTime() + MINUTE));
      expect((await mails()).map((mail) => mail.template_key)).toEqual([
        "crm.follow_up_assigned"
      ]);
    });

    test("the hourly limit per person still delays a reminder", async () => {
      await getAdminSql()`
        UPDATE awcms_crm_follow_up_settings SET max_notices_per_recipient_hour = 1
        WHERE tenant_id = ${TENANT}
      `;

      const lead = await seedLead();
      const now = new Date();
      const dueAt = new Date(now.getTime() + MINUTE);

      await created(lead, owner, { dueAt }, now);
      await created(lead, owner, { dueAt }, now);

      const pass = await dispatchAt(new Date(dueAt.getTime() + MINUTE));

      expect(pass).toMatchObject({ enqueued: 1, deferred: 1 });
    });
  });

  describe("AC2: a reply stops the automation, not the agreement", () => {
    test("the staff task stays open with its reminder; the rule task is cancelled", async () => {
      await newRule(owner);

      const lead = await seedLead();
      const contact = await linkContact(lead, owner);

      await leadEvent("created", lead, owner);

      const task = await created(lead, owner);
      const result = await reply(contact);

      expect(result).toMatchObject({ counts: { stopped: 1 } });
      expect(await tasksOf(lead, "staff")).toMatchObject([
        { status: "open", title: TITLE, version: 1 }
      ]);
      expect(await noticesOf(task)).toMatchObject([{ status: "pending" }]);
      expect(await tasksOf(lead, "rule")).toMatchObject([
        { status: "cancelled", cancel_reason: "stop_reply_received" }
      ]);
    });

    test.each(STOP_KINDS.filter((kind) => kind !== "reply_received"))(
      "a %s stop cancels the staff task, its reminder and its title",
      async (kind) => {
        const lead = await seedLead();
        const task = await created(lead, owner);

        if (kind === "converted" || kind === "lost" || kind === "merged") {
          await eventStop(lead, kind);
        } else {
          await staffStop(lead, kind, owner);
        }

        const [row] = await tasksOf(lead);

        expect(row).toMatchObject({
          id: task,
          status: "cancelled",
          cancel_reason: `stop_${kind}`,
          title: null
        });
        expect(row!.title_erased_at).not.toBeNull();
        expect(await noticesOf(task)).toMatchObject([
          { status: "cancelled", settle_reason: "lead_stopped" }
        ]);
      }
    );
  });

  describe("AC3: a withdrawn consent", () => {
    test("refuses the task while it is in force, writes nothing, and allows it after a new opt-in", async () => {
      const lead = await seedLead();
      const contact = await linkContact(lead, owner);

      await consent(contact.account, contact.contact, "marketing", "opt_out");

      expect(await create(lead, owner)).toEqual({
        outcome: "refused",
        reason: "consent_withdrawn"
      });
      expect(await tasksOf(lead)).toHaveLength(0);

      await consent(contact.account, contact.contact, "marketing", "opt_in");
      await created(lead, owner);
    });

    test("an opt-out that lands while the task is being made is the same refusal", async () => {
      const lead = await seedLead();
      const { account, contact } = await linkContact(lead, owner);

      expect(
        await create(lead, owner, {}, new Date(), () =>
          consent(account, contact, "marketing", "opt_out").then(() => {})
        )
      ).toEqual({ outcome: "refused", reason: "consent_withdrawn" });
      expect(await tasksOf(lead)).toHaveLength(0);
    });

    test("any other database error is an error, not a refusal", async () => {
      const lead = await seedLead();

      await expectRefusedBy(
        create(lead, crypto.randomUUID(), { assigneeTenantUserId: owner }),
        "23503",
        "a creator who does not exist"
      );
    });

    test("an opt-out cancels an open staff task on the next dispatch, before its reminder", async () => {
      const lead = await seedLead();
      const contact = await linkContact(lead, owner);
      const now = new Date();
      const dueAt = new Date(now.getTime() + MINUTE);

      await created(lead, owner, { dueAt }, now);
      await consent(contact.account, contact.contact, "marketing", "opt_out");
      await dispatchAt(new Date(dueAt.getTime() + MINUTE));

      expect(await tasksOf(lead)).toMatchObject([
        {
          status: "cancelled",
          cancel_reason: "stop_consent_withdrawn",
          title: null
        }
      ]);
      expect(await mails()).toHaveLength(0);
    });

    test("the database refuses it too, whatever inserts the row", async () => {
      const lead = await seedLead();
      const contact = await linkContact(lead, owner);

      await consent(contact.account, contact.contact, "marketing", "opt_out");

      const error = await expectRefusedBy(
        asApp((tx) => rawStaffTask(tx, lead)),
        "23514",
        "a staff task under an opt-out"
      );

      expect(error.message).toContain("CRM_FOLLOW_UP_CONSENT_HOLD");
    });
  });

  describe("AC4: a closed lead refuses the task when it is made", () => {
    const states: [string, LeadSpec, "converted" | "lost" | "merged"][] = [
      ["converted", { category: "converted" }, "converted"],
      ["lost", { category: "lost" }, "lost"],
      ["disqualified", { category: "disqualified" }, "lost"],
      ["merged", { status: "merged" }, "merged"],
      ["anonymized", { status: "anonymized" }, "lost"]
    ];

    test.each(states)(
      "%s, with and without a recorded stop",
      async (_name, spec, kind) => {
        for (const withStop of [false, true]) {
          const survivor =
            spec.status === "merged" ? await seedLead() : undefined;
          const lead = await seedLead({ ...spec, mergedInto: survivor });

          if (withStop) await eventStop(lead, kind);

          expect(await create(lead, owner)).toEqual({
            outcome: "refused",
            reason: "lead_closed"
          });
          expect(await tasksOf(lead)).toHaveLength(0);
        }
      }
    );

    test("a lead that was reopened keeps its stop (a stop is permanent)", async () => {
      const lead = await seedLead({ category: "working" });

      await eventStop(lead, "lost");

      expect(await create(lead, owner)).toEqual({
        outcome: "refused",
        reason: "lead_closed"
      });
    });

    test("moving the lead to a disqualified stage records a stop and cancels an open staff task", async () => {
      await getAdminSql().begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`
          INSERT INTO awcms_crm_pipeline_stages
            (tenant_id, revision_id, stage_key, name, position, category)
          VALUES (${TENANT}, ${pipe.revisionId}, 'not_a_fit', 'Not a fit', 2,
                  'disqualified')
        `;
        await tx`
          INSERT INTO awcms_crm_pipeline_transitions
            (tenant_id, revision_id, from_stage_key, to_stage_key)
          VALUES (${TENANT}, ${pipe.revisionId}, 'new_lead', 'not_a_fit')
        `;
      });

      const lead = await seedLead();

      await created(lead, owner);

      // The real move, then every event it published, through the real consumer.
      expect(
        await asApp((tx) =>
          moveLead(
            tx,
            TENANT,
            owner,
            lead,
            {
              expectedVersion: 1,
              toStageKey: "not_a_fit",
              reason: null,
              occurredAt: new Date()
            },
            { correlationId: null, actorTenantUserId: owner }
          )
        )
      ).toMatchObject({ outcome: "moved" });

      const events = (await getAdminSql()`
        SELECT id, event_type, event_sequence::text AS sequence, payload
        FROM awcms_domain_events
        WHERE tenant_id = ${TENANT} AND aggregate_id = ${lead}
        ORDER BY event_sequence
      `) as {
        id: string;
        event_type: string;
        sequence: string;
        payload: Record<string, unknown>;
      }[];

      for (const event of events) {
        await asWorker((tx) =>
          handleLeadSignal(tx, TENANT, {
            id: event.id,
            eventType: event.event_type,
            eventVersion: "1.0",
            aggregateType: "crm_leads.lead",
            aggregateId: lead,
            orderKey: `crm_leads.lead:${lead}`,
            correlationId: null,
            causationId: null,
            producerModule: "crm_leads",
            eventSequence: event.sequence,
            payload: event.payload,
            occurredAt: new Date(),
            recordedAt: new Date()
          })
        );
      }

      expect(await tasksOf(lead)).toMatchObject([
        { status: "cancelled", cancel_reason: "stop_lost", title: null }
      ]);
    });

    test("a manual stop refuses it; so does a withdrawal or a block that staff recorded", async () => {
      const reasons: Record<string, string> = {};

      for (const kind of STAFF_STOP_KINDS) {
        const lead = await seedLead();

        await staffStop(lead, kind, owner);

        const result = await create(lead, owner);

        reasons[kind] =
          result.outcome === "refused" ? result.reason : result.outcome;
      }

      expect(reasons).toEqual({
        reply_received: "created",
        consent_withdrawn: "consent_withdrawn",
        sender_blocked: "consent_withdrawn",
        manual: "stopped"
      });
    });

    test("the lead is judged before the assignee", async () => {
      const nobody = { assigneeTenantUserId: crypto.randomUUID() };
      const stopped = await seedLead();
      const optedOut = await seedLead();
      const contact = await linkContact(optedOut, owner);

      await staffStop(stopped, "manual", owner);
      await consent(contact.account, contact.contact, "marketing", "opt_out");

      expect(await create(stopped, owner, nobody)).toEqual({
        outcome: "refused",
        reason: "stopped"
      });
      expect(await create(optedOut, owner, nobody)).toEqual({
        outcome: "refused",
        reason: "consent_withdrawn"
      });
      expect(await create(await seedLead(), owner, nobody)).toEqual({
        outcome: "assignee_not_eligible"
      });
    });

    test("a lead that does not exist, is deleted or belongs to another tenant is not found", async () => {
      const deleted = await seedLead({ deleted: true });

      for (const lead of [crypto.randomUUID(), deleted]) {
        expect(await create(lead, owner)).toEqual({ outcome: "not_found" });
      }

      const lead = await seedLead();
      const foreign = await asApp(
        (tx) =>
          createStaffTask(
            tx,
            OTHER_TENANT,
            owner,
            lead,
            {
              title: TITLE,
              dueAt: new Date(Date.now() + DAY),
              assigneeTenantUserId: owner
            },
            deps()
          ),
        OTHER_TENANT
      );

      expect(foreign).toEqual({ outcome: "not_found" });
      expect(await tasksOf(lead)).toHaveLength(0);
    });
  });

  test("a lead holds a bounded number of live staff tasks; a closed one makes room", async () => {
    await newRule(owner);

    const lead = await seedLead();
    const ids: string[] = [];

    // A rule's task takes no place.
    await leadEvent("created", lead, owner);
    expect(await tasksOf(lead, "rule")).toHaveLength(1);

    for (let index = 0; index < MAX_LIVE_STAFF_TASKS_PER_LEAD; index += 1) {
      ids.push(await created(lead, owner));
    }

    expect(await create(lead, owner)).toEqual({
      outcome: "limit_reached",
      limit: MAX_LIVE_STAFF_TASKS_PER_LEAD
    });

    await asApp((tx) => cancelTask(tx, TENANT, owner, ids[0]!, 1));
    await created(lead, owner);
  });

  describe("the tasks of rules behave as if no staff task existed", () => {
    const startOf = async (lead: string) =>
      (
        (await asWorker(
          (tx) => tx`
            SELECT awcms_crm_follow_up_cadence_start(
              ${TENANT}::uuid, ${lead}::uuid, false, NULL)::text AS start
          `
        )) as { start: string | null }[]
      )[0]!.start;

    test("the start of the cadence does not move, and a message sent before it still stops nothing", async () => {
      await newRule(owner);

      const lead = await seedLead();
      const contact = await linkContact(lead, owner);
      const first = await inboundMessage(contact);

      await leadEvent("created", lead, owner);

      const before = await startOf(lead);

      expect(before).not.toBeNull();
      await created(lead, owner);
      expect(await startOf(lead)).toBe(before);

      const result = await reply(contact, first);

      expect(result).toMatchObject({ counts: { stopped: 0, ignored: 1 } });
      expect(await tasksOf(lead, "rule")).toMatchObject([{ status: "open" }]);
    });

    test("a staff task alone is not the start of a cadence", async () => {
      const lead = await seedLead();

      await created(lead, owner);
      expect(await startOf(lead)).toBeNull();
    });

    test("the cap of a rule and its simulation count rule tasks only", async () => {
      await newRule(owner);

      const lead = await seedLead();

      await created(lead, owner);

      const draft = {
        definition: definition(),
        trigger: {
          kind: "lead_created" as const,
          pipelineId: pipe.pipelineId,
          stageCategory: "new" as const,
          stageKey: "new_lead",
          ownerTenantUserId: owner,
          occurredAt: new Date()
        },
        leadId: lead
      };
      const before = await asApp((tx) => simulateRevision(tx, TENANT, draft));

      expect(before).toMatchObject({
        wouldCreateTask: true,
        blockedBy: [],
        lead: { stopped: false, liveTasks: 0 }
      });

      await leadEvent("created", lead, owner);
      expect(await tasksOf(lead, "rule")).toMatchObject([{ status: "open" }]);

      const after = await asApp((tx) => simulateRevision(tx, TENANT, draft));

      expect(after).toMatchObject({
        blockedBy: ["capped"],
        lead: { liveTasks: 1 }
      });
    });

    test("a new owner of the lead takes over the rule task and not the staff task", async () => {
      await newRule(owner);

      const lead = await seedLead();

      await leadEvent("created", lead, owner);
      await created(lead, owner);

      const moved = await asWorker((tx) =>
        reassignLeadOwnerTasks(tx, TENANT, lead, colleague)
      );

      expect(moved).toHaveLength(1);
      expect(await tasksOf(lead, "rule")).toMatchObject([
        { assignee_tenant_user_id: colleague }
      ]);
      expect(await tasksOf(lead, "staff")).toMatchObject([
        { assignee_tenant_user_id: owner, version: 1 }
      ]);
    });

    test("the predicate: a rule task gets the old answers, a staff task the matrix of the ADR", async () => {
      await newRule(owner);

      const applies = async (
        lead: string,
        source: string | null
      ): Promise<boolean[]> => {
        const answers: boolean[] = [];

        // Without a candidate, with an unknown one, and with an early and a
        // late one.
        for (const [has, candidate] of [
          [false, null],
          [true, null],
          [true, "1"],
          [true, "999999999"]
        ] as const) {
          const rows = (await asWorker((tx) =>
            source === null
              ? tx`SELECT awcms_crm_follow_up_stop_applies(
                     ${TENANT}::uuid, ${lead}::uuid, ${has},
                     ${candidate}::bigint) AS answer`
              : tx`SELECT awcms_crm_follow_up_stop_applies(
                     ${TENANT}::uuid, ${lead}::uuid, ${has},
                     ${candidate}::bigint, ${source}) AS answer`
          )) as { answer: boolean }[];

          answers.push(rows[0]!.answer);
        }

        return answers;
      };

      /** One stop of `kind`: by staff, or by an event before or after the cadence began. */
      const cases: [string, StopKind, "staff" | "before" | "after", boolean][] =
        [
          ...STAFF_STOP_KINDS.map(
            (kind) => [`${kind} by staff`, kind, "staff", false] as const
          ),
          ["a reply before", "reply_received", "before", false],
          ["a reply after", "reply_received", "after", false],
          ["an opt-out before, lifted", "consent_withdrawn", "before", false],
          ["an opt-out after, lifted", "consent_withdrawn", "after", false],
          ["an opt-out before, in force", "consent_withdrawn", "before", true],
          ["an opt-out after, in force", "consent_withdrawn", "after", true],
          ["a block after, in force", "sender_blocked", "after", true]
        ].map((entry) => [...entry]) as never;
      const staff: Record<string, boolean> = {};

      for (const [name, kind, when, optedOut] of cases) {
        const lead = await seedLead();
        const contact = await linkContact(lead, owner);
        const early = await inboundMessage(contact);

        await leadEvent("created", lead, owner);

        const late = await inboundMessage(contact);
        const event = when === "before" ? early : late;

        await getAdminSql().begin(async (tx) => {
          await tx`SET LOCAL session_replication_role = replica`;
          await tx`
            INSERT INTO awcms_crm_follow_up_stop_signals
              (tenant_id, lead_id, kind, source, source_event_id,
               source_event_sequence, recorded_by, occurred_at)
            VALUES (${TENANT}, ${lead}, ${kind},
                    ${when === "staff" ? "staff" : "inbound_event"},
                    ${when === "staff" ? null : event.id},
                    ${when === "staff" ? null : event.eventSequence}::bigint,
                    ${when === "staff" ? owner : null}, now())
          `;
        });

        if (optedOut) {
          await consent(
            contact.account,
            contact.contact,
            "marketing",
            "opt_out"
          );
        }

        expect(await applies(lead, "rule"), name).toEqual(
          await applies(lead, null)
        );

        const answers = await applies(lead, "staff");

        // The order never matters for a staff task.
        expect(new Set(answers).size, name).toBe(1);
        staff[name] = answers[0]!;
      }

      expect(staff).toEqual({
        "reply_received by staff": false,
        "consent_withdrawn by staff": true,
        "sender_blocked by staff": true,
        "manual by staff": true,
        "a reply before": false,
        "a reply after": false,
        "an opt-out before, lifted": false,
        "an opt-out after, lifted": false,
        "an opt-out before, in force": true,
        "an opt-out after, in force": true,
        "a block after, in force": true
      });
    });

    test("a kind or a source nobody knows is covered by every stop", async () => {
      const rows = (await asWorker(
        (tx) => tx`
          SELECT awcms_crm_follow_up_stop_covers(NULL, 'staff') AS no_kind,
                 awcms_crm_follow_up_stop_covers('reply_received', NULL) AS no_source,
                 awcms_crm_follow_up_stop_covers('reply_received', 'other') AS other,
                 awcms_crm_follow_up_stop_covers('reply_received', 'staff') AS reply
        `
      )) as Record<string, boolean>[];

      expect(rows[0]).toEqual({
        no_kind: true,
        no_source: true,
        other: true,
        reply: false
      });
    });
  });

  /** A staff task written past the operation, with one column changed at a time. */
  function rawStaffTask(
    tx: Tx | Bun.SQL,
    lead: string,
    over: Record<string, unknown> = {}
  ) {
    const row = {
      tenant_id: TENANT,
      lead_id: lead,
      source: "staff",
      title: TITLE,
      assignee_mode: "fixed_user",
      assignee_tenant_user_id: owner,
      created_by: owner,
      due_at: new Date(Date.now() + DAY),
      ...over
    };

    return tx`INSERT INTO awcms_crm_follow_up_tasks ${tx(row)} RETURNING id`;
  }

  describe("what the database refuses by itself", () => {
    test("a well-formed row goes in, and each malformed shape does not", async () => {
      const lead = await seedLead();

      await asApp((tx) => rawStaffTask(tx, lead));

      const uuid = crypto.randomUUID();
      const malformed: Record<string, Record<string, unknown>> = {
        "an unknown source": { source: "robot" },
        "a rule task without a rule": { source: "rule" },
        "a rule": { rule_id: uuid },
        "a revision": { rule_revision_id: uuid },
        "a source event": { source_event_id: uuid },
        "an event sequence": { source_event_sequence: 7 },
        "a trigger": { trigger_kind: "lead_created" },
        "an escalation": { escalate_at: new Date(Date.now() + 2 * DAY) },
        "no creator": { created_by: null },
        "no assignee": { assignee_tenant_user_id: null },
        "the owner of the lead as assignee": { assignee_mode: "lead_owner" },
        "no title": { title: null },
        "a blank title": { title: "   " },
        "a long title": { title: "x".repeat(121) },
        "a closed status": { status: "completed", outcome: "other" }
      };

      for (const [what, over] of Object.entries(malformed)) {
        await expectRefusedBy(
          asApp((tx) => rawStaffTask(tx, lead, over)),
          "23514",
          what
        );
      }

      expect(await tasksOf(lead)).toHaveLength(1);
    });

    test("a creator of another tenant is refused", async () => {
      const lead = await seedLead();
      const stranger = await seedUser("stranger", OTHER_TENANT);

      await expectRefusedBy(
        asApp((tx) => rawStaffTask(tx, lead, { created_by: stranger })),
        "23503",
        "a creator of another tenant"
      );
    });

    test("the unattended worker cannot make a staff task", async () => {
      const lead = await seedLead();

      await expectRefusedBy(
        asWorker((tx) => rawStaffTask(tx, lead)),
        "42501",
        "a staff task of the worker"
      );
    });

    test("the source, the creator and the words of a title never change; a supplied stamp is replaced", async () => {
      await newRule(owner);

      const lead = await seedLead();

      await leadEvent("created", lead, owner);

      const staff = await created(lead, owner);
      const [rule] = await tasksOf(lead, "rule");
      const change = (id: string, set: Record<string, unknown>) =>
        asApp(
          (tx) => tx`
            UPDATE awcms_crm_follow_up_tasks
            SET ${tx(set)}, version = version + 1, updated_at = now()
            WHERE id = ${id}
          `
        );

      for (const [what, id, set] of [
        ["another title", staff, { title: "Phone somebody else" }],
        ["another creator", staff, { created_by: colleague }],
        ["another source", rule!.id, { source: "staff" }],
        ["an emptied rule title", rule!.id, { title: null }]
      ] as [string, string, Record<string, unknown>][]) {
        await expectRefusedBy(change(id, set), "23514", what);
      }

      await change(staff, { title_erased_at: new Date(0) });
      expect(await tasksOf(lead, "staff")).toMatchObject([
        { title: TITLE, title_erased_at: null }
      ]);

      await change(staff, { title: null, title_erased_at: new Date(0) });

      const [row] = await tasksOf(lead, "staff");

      expect(row!.title).toBeNull();
      expect(Date.now() - row!.title_erased_at!.getTime()).toBeLessThan(
        5 * MINUTE
      );
    });

    test("security:readiness pins the worker's policy, the guards and the functions they ask", async () => {
      const db = getAdminSql();

      for (const pin of CRM_FOLLOW_UP_STAFF_TASK_POLICIES) {
        expect(await pinPolicyExpression(db, pin)).toBe(null);
      }
      for (const pin of CRM_FOLLOW_UP_STAFF_TASK_TRIGGERS) {
        expect(await pinTriggerFunction(db, pin)).toBe(null);
      }
      for (const pin of CRM_FOLLOW_UP_STAFF_TASK_FUNCTIONS) {
        expect(await pinInvokerFunction(db, pin)).toBe(null);
      }

      expect(
        CRM_FOLLOW_UP_STAFF_TASK_TRIGGERS.map((pin) => pin.trigger).sort()
      ).toEqual([
        "awcms_crm_follow_up_tasks_insert_guard",
        "awcms_crm_follow_up_tasks_title_erasure",
        "awcms_crm_follow_up_tasks_update_guard"
      ]);
      expect(
        CRM_FOLLOW_UP_STAFF_TASK_FUNCTIONS.map(
          (pin) => pin.signature.split("(")[0]
        ).sort()
      ).toEqual([
        "awcms_crm_follow_up_record_held",
        "awcms_crm_follow_up_stop_applies",
        "awcms_crm_follow_up_stop_covers"
      ]);
    });
  });

  describe("the title ends with the task", () => {
    test("completing and cancelling empty it, and the audit row names no title", async () => {
      const lead = await seedLead();
      const done = await created(lead, owner);
      const dropped = await created(lead, owner);

      const completed = await asApp((tx) =>
        completeTask(tx, TENANT, owner, done, {
          expectedVersion: 1,
          outcome: "reached"
        })
      );
      const cancelled = await asApp((tx) =>
        cancelTask(tx, TENANT, owner, dropped, 1)
      );

      for (const result of [completed, cancelled]) {
        // No reader of a closed task learns whether its title was emptied or kept.
        expect(result).toMatchObject({
          task: { title: null, titleErasedAt: null, source: "staff" }
        });
      }

      for (const row of await tasksOf(lead)) {
        expect(row.title).toBeNull();
        expect(row.title_erased_at).not.toBeNull();
      }

      expect(await textEverywhere()).not.toContain("Marigold");
    });

    test("a rule task keeps its title when it closes", async () => {
      await newRule(owner);

      const lead = await seedLead();

      await leadEvent("created", lead, owner);

      const [task] = await tasksOf(lead);

      expect(
        await asApp((tx) =>
          completeTask(tx, TENANT, owner, task!.id, {
            expectedVersion: 1,
            outcome: "reached"
          })
        )
      ).toMatchObject({ task: { title: "Call the new lead" } });
      expect(await tasksOf(lead)).toMatchObject([
        { title: "Call the new lead", title_erased_at: null }
      ]);
    });
  });

  describe("the daily step empties the title of a live task whose lead is erased or gone", () => {
    const erase = (
      hold: LegalHoldGuardPort = noHold,
      options: { pageSize?: number } = {}
    ) =>
      eraseStaffTaskTitles(
        getWorkerRoleSql(),
        TENANT,
        { leadPort: createCrmLeadPortAdapter(), legalHoldGuard: hold },
        options
      );

    test.each([
      ["a page smaller than the work", 1],
      ["one page with every kind of lead", 200]
    ])(
      "anonymized and gone: emptied, still open; open and soft-deleted: kept (%s)",
      async (_name, pageSize) => {
        const leads: Record<string, string> = {};

        for (const change of [
          "none",
          "anonymized",
          "gone",
          "soft_deleted"
        ] as const) {
          leads[change] = await seedLead();
          await created(leads[change]!, owner);
          if (change !== "none") await setLead(leads[change]!, change);
        }

        expect(await erase(noHold, { pageSize })).toEqual({
          erased: 2,
          held: false
        });

        const titles: Record<string, string | null> = {};

        for (const [change, lead] of Object.entries(leads)) {
          const [row] = await tasksOf(lead);

          expect(row!.status).toBe("open");
          titles[change] = row!.title;
        }

        expect(titles).toEqual({
          none: TITLE,
          anonymized: null,
          gone: null,
          soft_deleted: TITLE
        });

        const audits = (await getAdminSql()`
        SELECT severity, attributes::text AS attributes, to_jsonb(e)::text AS text
        FROM awcms_audit_events e
        WHERE action = 'crm_follow_up.task.titles_erased'
      `) as { severity: string; attributes: string; text: string }[];

        expect(audits.length).toBeGreaterThan(0);

        for (const audit of audits) {
          expect(audit.text).not.toContain("Marigold");
          for (const lead of Object.values(leads)) {
            expect(audit.text).not.toContain(lead);
          }
        }

        // Nothing left: a second run changes nothing and writes no audit row.
        expect(await erase()).toEqual({ erased: 0, held: false });
      }
    );

    test("a task whose title was emptied can still be completed", async () => {
      const lead = await seedLead();
      const task = await created(lead, owner);

      await setLead(lead, "anonymized");
      await erase();
      expect(
        await asApp((tx) =>
          completeTask(tx, TENANT, owner, task, {
            expectedVersion: 2,
            outcome: "other"
          })
        )
      ).toMatchObject({ outcome: "completed" });
    });

    test("a legal hold on the task record keeps the title", async () => {
      const lead = await seedLead();

      await created(lead, owner);
      await setLead(lead, "anonymized");
      expect(
        await erase({
          isDescriptorHeld: async (_tx, _tenant, key) =>
            key === "crm_follow_up.task_actions"
        })
      ).toEqual({ erased: 0, held: true });
      expect(await tasksOf(lead)).toMatchObject([{ title: TITLE }]);
    });

    test("the scheduled job runs it for every tenant, and the purge removes a closed staff task whole", async () => {
      const lead = await seedLead();

      await created(lead, owner);
      await setLead(lead, "anonymized");

      const old = await getAdminSql().begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;

        const at = new Date(Date.now() - 400 * DAY);
        const rows = (await rawStaffTask(tx, lead, {
          status: "completed",
          outcome: "reached",
          title: null,
          title_erased_at: at,
          closed_at: at,
          terminal_at: at,
          due_at: at,
          created_at: at
        })) as { id: string }[];

        await tx`
          INSERT INTO awcms_crm_follow_up_task_actions
            (tenant_id, task_id, action, to_status, reason, occurred_at)
          VALUES (${TENANT}, ${rows[0]!.id}, 'created', 'open', 'staff_created', ${at})
        `;

        return rows[0]!.id;
      });

      expect(
        await eraseStaffTitlesForAllTenants(getWorkerRoleSql(), "corr-2337")
      ).toEqual({ tenants: 2, titles: 1, heldTenants: 0, failedTenants: 0 });
      expect(
        await purgeAllTenants(getWorkerRoleSql(), "corr-2337")
      ).toMatchObject({ tasks: 1, actions: 1, failedTenants: 0 });
      expect((await tasksOf(lead)).map((row) => row.id)).not.toContain(old);
    });
  });

  /** Runs `first`, holds its transaction open until `second` waits, then lets both finish. */
  async function overlap<A, B>(
    first: (tx: Tx) => Promise<A>,
    second: (tx: Tx) => Promise<B>
  ): Promise<[A, B]> {
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const ready = new Promise<void>((resolve) => (entered = resolve));
    const one = asApp(async (tx) => {
      const result = await first(tx);

      entered();
      await gate;

      return result;
    });

    await ready;

    let settled = false;
    const two = asApp(second).finally(() => (settled = true));

    // The second waits for an advisory lock that the first holds.
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const waiting = (await getAdminSql()`
        SELECT count(*)::int AS n FROM pg_locks
        WHERE locktype = 'advisory' AND NOT granted
      `) as { n: number }[];

      if (waiting[0]!.n > 0) break;
      await Bun.sleep(10);
    }

    const waited = !settled;

    release();

    const results = await Promise.all([one, two]);

    expect(waited).toBe(true);

    return results;
  }

  describe("a legal hold on the follow-up records keeps the title (owner decision 18)", () => {
    const hold =
      (descriptorKey: string | null, tenant = TENANT) =>
      (tx: Tx) =>
        createLegalHold(tx, tenant, owner, {
          descriptorKey,
          scopeDescription: "The follow-up of one prospect",
          reason: "A dispute about what was agreed.",
          authorityReference: "CASE-2337",
          endsAt: null
        });
    const place = async (descriptorKey: string | null) => {
      const result = await asApp(hold(descriptorKey));

      if (!result.ok) throw new Error("the hold was refused");

      return result.hold.id;
    };
    const lift = (id: string) =>
      asApp((tx) =>
        releaseLegalHold(tx, TENANT, owner, id, {
          releaseReason: "The dispute is settled."
        })
      );
    const complete = (task: string) => (tx: Tx) =>
      completeTask(tx, TENANT, owner, task, {
        expectedVersion: 1,
        outcome: "reached"
      });
    const daily = () =>
      eraseStaffTitlesForAllTenants(getWorkerRoleSql(), "corr-2337");

    test.each([null, ...CRM_FOLLOW_UP_LIFECYCLE_KEYS])(
      "a hold on %p: a person and the worker close, the title stays and no reader shows it",
      async (key) => {
        await place(key);

        const lead = await seedLead();
        const done = await created(lead, owner, {
          assigneeTenantUserId: colleague
        });
        const dropped = await created(lead, owner);
        const stopped = await created(lead, owner);
        const answers = [
          await asApp(complete(done)),
          await asApp((tx) => cancelTask(tx, TENANT, owner, dropped, 1))
        ];

        // The consumer of lead events is the unattended worker.
        await leadEvent("lost", lead);

        for (const answer of answers) {
          expect(answer).toMatchObject({
            task: { title: null, titleErasedAt: null }
          });
        }

        const listed = await asApp((tx) =>
          listTasks(
            tx,
            TENANT,
            owner,
            {
              status: null,
              assignee: null,
              leadId: lead,
              overdue: false,
              cursor: null,
              limit: 10
            },
            null
          )
        );
        const detail = await asApp((tx) => fetchTaskDetail(tx, TENANT, done));

        expect(listed.items).toHaveLength(3);

        for (const task of [...listed.items, detail!.task]) {
          expect(task).toMatchObject({ title: null, titleErasedAt: null });
        }

        for (const row of await tasksOf(lead)) {
          expect(row).toMatchObject({ title: TITLE, title_erased_at: null });
          expect(row.status).toMatch(/^(completed|cancelled)$/);
        }

        // Its notices are settled like those of any closed task.
        for (const id of [done, dropped, stopped]) {
          for (const notice of await noticesOf(id)) {
            expect(notice.status).toBe("cancelled");
          }
        }

        await dispatchAt(new Date(Date.now() + 2 * DAY));
        expect(await mails()).toHaveLength(0);
        expect(await textEverywhere()).not.toContain("Marigold");

        // The daily step waits as long as the hold lasts.
        expect(await daily()).toMatchObject({ titles: 0, heldTenants: 1 });
        expect(await tasksOf(lead)).toMatchObject([
          { title: TITLE },
          { title: TITLE },
          { title: TITLE }
        ]);
      }
    );

    test("a hold on other records, of another tenant or already released keeps nothing", async () => {
      await place("logging.audit_events");
      await getAdminSql()`
        INSERT INTO awcms_data_lifecycle_legal_holds
          (tenant_id, descriptor_key, scope_description, reason,
           authority_reference, status, requested_by, approved_by, approved_at)
        VALUES (${OTHER_TENANT}, NULL, 'Another tenant', 'Another dispute.',
                'CASE-2', 'active', ${await seedUser("other", OTHER_TENANT)},
                NULL, NULL)
      `;
      await lift(await place(null));

      const lead = await seedLead();

      await asApp(complete(await created(lead, owner)));
      expect(await tasksOf(lead)).toMatchObject([
        { status: "completed", title: null }
      ]);
    });

    test("once the hold has ended, the daily step empties the title and changes nothing else", async () => {
      const id = await place("crm_follow_up.tasks");
      const lead = await seedLead();
      const live = await created(lead, owner);
      const task = await created(lead, owner);
      const row = async () =>
        plain(
          (await getAdminSql()`
            SELECT to_jsonb(t) - 'title' - 'title_erased_at' AS rest,
                   title, title_erased_at
            FROM awcms_crm_follow_up_tasks t WHERE id = ${task}
          `) as {
            rest: unknown;
            title: string | null;
            title_erased_at: Date | null;
          }[]
        )[0]!;

      await asApp(complete(task));

      const before = await row();
      const shown = await asApp((tx) => fetchTaskDetail(tx, TENANT, task));

      expect(before.title).toBe(TITLE);
      await lift(id);
      expect(await daily()).toMatchObject({ titles: 1, heldTenants: 0 });

      const after = await row();

      expect(after.title).toBeNull();
      expect(after.title_erased_at).not.toBeNull();
      // The version and the time of change too: a reader cannot tell that a hold
      // had kept the title.
      expect(after.rest).toEqual(before.rest);
      expect(await asApp((tx) => fetchTaskDetail(tx, TENANT, task))).toEqual(
        shown
      );
      // The lead is alive, so the open task keeps its title.
      expect(
        (await tasksOf(lead)).find((entry) => entry.id === live)
      ).toMatchObject({ status: "open", title: TITLE });

      const [audit] = (await getAdminSql()`
        SELECT message FROM awcms_audit_events
        WHERE action = 'crm_follow_up.task.titles_erased'
      `) as { message: string }[];

      expect(audit!.message).toContain("closed");
      expect(await daily()).toMatchObject({ titles: 0 });
    });

    test("a closed task stays frozen: only its title can be emptied, and nothing with it", async () => {
      const id = await place(null);
      const lead = await seedLead();
      const task = await created(lead, owner);

      await asApp(complete(task));
      await lift(id);

      const change = (set: Record<string, unknown>) =>
        asApp(
          (tx) => tx`
            UPDATE awcms_crm_follow_up_tasks
            SET ${tx(set)}
            WHERE id = ${task}
          `
        );

      for (const [what, set] of Object.entries({
        "a new version with the title": { title: null, version: 99 },
        "a new time of change with the title": {
          title: null,
          updated_at: new Date(0)
        },
        "another outcome": { outcome: "other" },
        "another outcome with the title": { title: null, outcome: "other" },
        "another title": { title: "Phone somebody else" },
        "a task opened again": { title: null, status: "open" },
        "another person who closed it": { title: null, closed_by: colleague }
      })) {
        await expectRefusedBy(change(set), "23514", what);
      }

      await change({ title: null });
      await expectRefusedBy(
        change({ title: null }),
        "23514",
        "a change once the title is gone"
      );
    });

    test("a hold that is being placed is waited for, and it wins", async () => {
      const lead = await seedLead();
      const task = await created(lead, owner);

      await overlap(hold("crm_follow_up.tasks"), complete(task));
      expect(await tasksOf(lead)).toMatchObject([
        { status: "completed", title: TITLE }
      ]);
    });

    test("a closing that came first ends the title before the hold exists", async () => {
      const lead = await seedLead();
      const task = await created(lead, owner);
      const [, placed] = await overlap(complete(task), hold(null));

      expect(placed.ok).toBe(true);
      expect(await tasksOf(lead)).toMatchObject([
        { status: "completed", title: null }
      ]);
    });

    test("the database asks for the lock and the descriptors that the sweeps use", async () => {
      const lead = await seedLead();
      const task = await created(lead, owner);
      const held = await asApp(async (tx) => {
        await complete(task)(tx);

        return (await tx`
          SELECT classid::text AS namespace, mode,
                 objid = (hashtext(${TENANT}::uuid::text)::bigint & 4294967295)::oid
                   AS this_tenant
          FROM pg_locks
          WHERE locktype = 'advisory' AND pid = pg_backend_pid()
            AND classid::bigint = ${TENANT_RETENTION_LOCK_NAMESPACE}
        `) as { namespace: string; mode: string; this_tenant: boolean }[];
      });

      expect(plain(held)).toEqual([
        {
          namespace: String(TENANT_RETENTION_LOCK_NAMESPACE),
          mode: "ShareLock",
          this_tenant: true
        }
      ]);
    });
  });

  describe("a stop and a creation at the same moment", () => {
    const makeTask = (lead: string) => (tx: Tx) =>
      createStaffTask(
        tx,
        TENANT,
        owner,
        lead,
        {
          title: TITLE,
          dueAt: new Date(Date.now() + DAY),
          assigneeTenantUserId: owner
        },
        deps()
      );
    const stop = (lead: string) => (tx: Tx) =>
      recordStopSignal(tx, TENANT, {
        leadId: lead,
        kind: "manual",
        source: "staff",
        sourceEventId: null,
        recordedBy: owner,
        occurredAt: new Date()
      });

    test("creation first: the stop finds the task and cancels it", async () => {
      const lead = await seedLead();
      const [task, stopped] = await overlap(makeTask(lead), stop(lead));

      expect(task.outcome).toBe("created");
      expect(stopped.cancelledTaskIds).toHaveLength(1);
      expect(await tasksOf(lead)).toMatchObject([{ status: "cancelled" }]);
    });

    test("stop first: the creation is refused", async () => {
      const lead = await seedLead();
      const [, task] = await overlap(stop(lead), makeTask(lead));

      expect(task).toEqual({ outcome: "refused", reason: "stopped" });
      expect(await tasksOf(lead)).toHaveLength(0);
    });
  });

  test("the lead port names the leads that are anonymized or gone, and nobody else", async () => {
    const open = await seedLead();
    const deleted = await seedLead({ deleted: true });
    const survivor = await seedLead();
    const merged = await seedLead({ status: "merged", mergedInto: survivor });
    const anonymized = await seedLead({ status: "anonymized" });
    const gone = crypto.randomUUID();
    const leadPort = createCrmLeadPortAdapter();
    const ask = (ids: string[], tenant = TENANT) =>
      asWorker((tx) => leadPort.listErasedLeadIds(tx, tenant, ids), tenant);

    expect(
      (await ask([open, deleted, merged, anonymized, gone, "not-an-id"])).sort()
    ).toEqual([anonymized, gone].sort());
    expect(await ask([])).toEqual([]);
  });
});
