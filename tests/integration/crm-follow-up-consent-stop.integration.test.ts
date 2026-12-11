/**
 * The consent producer of the automatic follow-up stop, on the least-privilege
 * roles (Issue #1485 O2, ADR-0187 slice S3, owner decision 2): a contact linked
 * to a lead withdraws consent for ANY purpose, or blocks the sender, and the
 * staff cadence of that lead stops.
 *
 *   * every purpose (support, marketing, transactional) and every `opt_out`
 *     method stops; `opt_in` never does; a block or a provider refusal is
 *     `sender_blocked`, every other withdrawal `consent_withdrawn`;
 *   * contact to lead ONLY through ACTIVE link evidence (none, revoked, another
 *     account, another tenant: nothing stops, and it is not an error);
 *   * the CURRENT consent state decides (owner decision of 9 December 2026): an
 *     opt-out in force holds a cadence that would start, a consent stop applies
 *     only while it is in force, an opt-in that leaves no purpose opted out lifts
 *     it for the next cadence; an opt-out ordered before a started cadence writes
 *     nothing;
 *   * the sweep runs BEFORE the notices of its own pass, so a notice of a
 *     withdrawn contact's lead is cancelled, not handed to the e-mail outbox;
 *   * bounded and starvation-free: more events than one batch are all handled,
 *     and events that will never be processed do not occupy the batch;
 *   * one event that cannot be handled neither stops the others nor the
 *     tenant's notices, and stays pending until it can;
 *   * a forged event (another producer, a payload that names another contact
 *     than its own aggregate, garbage) stops nothing and breaks nothing;
 *   * the database CHECK (sql/971) admits exactly the two new kinds.
 *
 * Everything runs as the real `awcms_worker` role (never a superuser). Gated on
 * `DATABASE_URL` (harness section Gating).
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
import { grantTasksReadTenantWide } from "./crm-follow-up-key-grant";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import type { DomainEventForHandler } from "../../src/modules/_shared/domain-event-consumer-contract";
import { appendDomainEvent } from "../../src/modules/domain-event-runtime/application/append-domain-event";
import { createEmailWorkflowNotificationAdapter } from "../../src/modules/email/application/workflow-notification-port-adapter";
import { DEFAULT_EMAIL_TEMPLATES } from "../../src/modules/email/domain/email-default-templates";
import { createCrmLeadPortAdapter } from "../../src/modules/crm-leads/application/crm-lead-port-adapter";
import {
  runCrmFollowUpDispatch,
  runFollowUpDispatchPass
} from "../../src/modules/crm-follow-up/application/follow-up-dispatch";
import { simulateRevision } from "../../src/modules/crm-follow-up/application/simulation";
import { createCrmFollowUpDispatchComposition } from "../../scripts/lib/crm-follow-up-dispatch-composition";
import { countPendingConsentStops } from "../../src/modules/crm-follow-up/application/consent-withdrawal-sweep";
import { handleLeadSignal } from "../../src/modules/crm-follow-up/application/lead-event-consumer";
import { createRule } from "../../src/modules/crm-follow-up/application/rule-directory";
import { CONSENT_SWEEP_BATCH } from "../../src/modules/crm-follow-up/domain/crm-follow-up-constants";
import type { RuleDefinition } from "../../src/modules/crm-follow-up/domain/rule-definition";
import { buildConsentChangedPayload } from "../../src/modules/telegram-engagement/domain/telegram-engagement-events";

setDefaultTimeout(120_000);

const TENANT_A = "a1485300-0000-4000-8000-00000000000a";
const TENANT_B = "a1485300-0000-4000-8000-00000000000b";
const ACCOUNT = "a1485300-0000-4000-8000-0000000000c1";
const OTHER_ACCOUNT = "a1485300-0000-4000-8000-0000000000c2";
const CONSENT_TYPE = "awcms.telegram_engagement.consent.changed";
const port = createEmailWorkflowNotificationAdapter();
const deps = { leadPort: createCrmLeadPortAdapter() };

let counter = 0;
let savedEnabled: string | undefined;

const app = () => getRuntimeSql();
const worker = () => getWorkerRoleSql();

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
    VALUES (${tenantId}, 'person', ${`Staff ${tag}-${counter}`}) RETURNING id
  `) as { id: string }[];
  const identity = (await sql`
    INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${tenantId}, ${profile[0]!.id}, ${`s${counter}-${tag}@example.com`}, 'x')
    RETURNING id
  `) as { id: string }[];
  const user = (await sql`
    INSERT INTO awcms_tenant_users (tenant_id, identity_id)
    VALUES (${tenantId}, ${identity[0]!.id}) RETURNING id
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

async function newRule(tenantId: string, actor: string): Promise<void> {
  counter += 1;
  const result = await withTenantOrThrow(app(), tenantId, (tx) =>
    createRule(tx, tenantId, actor, {
      code: `rule-${counter}`,
      name: "Rule",
      definition: definition()
    })
  );

  expect(result.outcome).toBe("created");
}

type Pipeline = { pipelineId: string; revisionId: string };

async function seedPipeline(
  tenantId: string,
  actor: string
): Promise<Pipeline> {
  return getAdminSql().begin(async (tx) => {
    await tx`SET LOCAL session_replication_role = replica`;

    counter += 1;

    const pipeline = (await tx`
      INSERT INTO awcms_crm_pipelines (tenant_id, code, name, current_revision_number)
      VALUES (${tenantId}, ${`pipe-${counter}`}, 'Pipeline', 1) RETURNING id
    `) as { id: string }[];
    const revision = (await tx`
      INSERT INTO awcms_crm_pipeline_revisions
        (tenant_id, pipeline_id, revision_number, initial_stage_key,
         definition_hash, published_by)
      VALUES (${tenantId}, ${pipeline[0]!.id}, 1, 'new_lead', ${"0".repeat(64)}, ${actor})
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

async function seedLead(tenantId: string, pipe: Pipeline): Promise<string> {
  return getAdminSql().begin(async (tx) => {
    await tx`SET LOCAL session_replication_role = replica`;

    const rows = (await tx`
      INSERT INTO awcms_crm_leads
        (tenant_id, pipeline_id, revision_id, stage_key, stage_category, status)
      VALUES (${tenantId}, ${pipe.pipelineId}, ${pipe.revisionId}, 'new_lead', 'new', 'open')
      RETURNING id
    `) as { id: string }[];

    return rows[0]!.id;
  });
}

async function link(
  tenantId: string,
  leadId: string,
  contact: string,
  actor: string,
  over: { account?: string; revoked?: boolean } = {}
): Promise<void> {
  await getAdminSql().begin(async (tx) => {
    await tx`SET LOCAL session_replication_role = replica`;
    await tx`
      INSERT INTO awcms_contact_link_evidence
        (tenant_id, lead_id, channel_account_id, contact_ref, method,
         provenance_ref, occurred_at, recorded_by, revoked_at, revoked_by,
         revoke_reason)
      VALUES (${tenantId}, ${leadId}, ${over.account ?? ACCOUNT}, ${contact},
              'first_party_form', 'form:1', now(), ${actor},
              ${over.revoked ? new Date() : null},
              ${over.revoked ? actor : null},
              ${over.revoked ? "wrong_person" : null})
    `;
  });
}

type Appended = { id: string; sequence: string };

async function append(
  tenantId: string,
  eventType: string,
  aggregateType: string,
  aggregateId: string,
  producerModule: string,
  payload: Record<string, unknown>
): Promise<Appended> {
  const result = await withTenantOrThrow(app(), tenantId, (tx) =>
    appendDomainEvent(tx, tenantId, {
      eventType,
      eventVersion: "1.0",
      aggregateType,
      aggregateId,
      producerModule,
      payload
    })
  );

  return { id: result.eventId, sequence: String(result.eventSequence) };
}

let contactSerial = 0;

/**
 * The AUTHORITATIVE fact: a row of the consent ledger (what `recordConsent`
 * writes), for a contact of `account`. The contact row is created on first use.
 * Written past FK checks (the fixture accounts are not real bots), never past the
 * ledger's own CHECKs.
 */
async function ledger(
  tenantId: string,
  contact: string,
  account: string,
  purpose: string,
  action: "opt_in" | "opt_out"
): Promise<void> {
  await getAdminSql().begin(async (tx) => {
    await tx`SET LOCAL session_replication_role = replica`;
    contactSerial += 1;
    await tx`
      INSERT INTO awcms_telegram_engagement_contacts
        (id, tenant_id, account_id, contact_hash, chat_ciphertext, masked_label)
      VALUES (${contact}, ${tenantId}, ${account},
              ${`k1:${contact.replaceAll("-", "").padEnd(64, "0")}`},
              'v2:k1:AAAA:BBBB:CCCC', 'tg-1234')
      ON CONFLICT (id) DO NOTHING
    `;
    await tx`
      INSERT INTO awcms_telegram_engagement_consents
        (tenant_id, contact_id, purpose, action, method, notice_version, occurred_at)
      VALUES (${tenantId}, ${contact}, ${purpose}, ${action},
              ${action === "opt_out" ? "stop_command" : "consent_button"},
              ${action === "opt_in" ? "v1" : null}, now())
    `;
  });
}

/**
 * The consent envelope, built by the producer's OWN payload builder, AFTER the
 * ledger row it announces (as `recordConsent` does). `over.ledger = false` writes
 * the EVENT only, which is what a forged event is.
 */
async function consent(
  tenantId: string,
  contact: string,
  over: {
    purpose?: "support" | "marketing" | "transactional";
    action?: "opt_in" | "opt_out";
    method?: string;
    account?: string;
    producer?: string;
    payload?: Record<string, unknown>;
    aggregate?: string;
    ledger?: boolean;
  } = {}
): Promise<Appended> {
  const action = over.action ?? "opt_out";

  if (over.ledger !== false && (action === "opt_in" || action === "opt_out")) {
    await ledger(
      tenantId,
      contact,
      over.account ?? ACCOUNT,
      over.purpose ?? "marketing",
      action
    );
  }

  return append(
    tenantId,
    CONSENT_TYPE,
    "telegram_engagement_contact",
    over.aggregate ?? contact,
    over.producer ?? "telegram_engagement",
    {
      ...buildConsentChangedPayload({
        channelAccountId: over.account ?? ACCOUNT,
        contactId: contact,
        purpose: over.purpose ?? "marketing",
        action,
        method: (over.method ?? "stop_command") as never,
        noticeVersion: null,
        occurredAt: new Date()
      }),
      ...over.payload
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

function handlerEvent(
  leadId: string,
  appended: Appended
): DomainEventForHandler {
  return {
    id: appended.id,
    eventType: "awcms.crm_leads.lead.created",
    eventVersion: "1.0",
    aggregateType: "crm_leads.lead",
    aggregateId: leadId,
    orderKey: `crm_leads.lead:${leadId}`,
    correlationId: null,
    causationId: null,
    producerModule: "crm_leads",
    eventSequence: appended.sequence,
    payload: {},
    occurredAt: new Date(),
    recordedAt: new Date()
  };
}

/** The cadence of a lead STARTS: its lead event is processed as the worker. */
async function startCadence(
  tenantId: string,
  leadId: string,
  owner: string
): Promise<Appended> {
  const created = await leadCreated(tenantId, leadId, owner);
  // The consumer reads the payload it was handed: use the real stored one.
  const stored = (await getAdminSql()`
    SELECT payload FROM awcms_domain_events WHERE id = ${created.id}
  `) as { payload: Record<string, unknown> }[];

  await withTenantOrThrow(worker(), tenantId, (tx) =>
    handleLeadSignal(tx, tenantId, {
      ...handlerEvent(leadId, created),
      payload: stored[0]!.payload
    })
  );

  return created;
}

function passAsWorker(tenantId: string) {
  return withTenantOrThrow(worker(), tenantId, (tx) =>
    runFollowUpDispatchPass(
      tx,
      tenantId,
      port,
      deps,
      new Date(Date.now() + 60_000)
    )
  );
}

async function tasksOf(tenantId: string, leadId: string) {
  return (await getAdminSql()`
    SELECT status, cancel_reason FROM awcms_crm_follow_up_tasks
    WHERE tenant_id = ${tenantId} AND lead_id = ${leadId}
  `) as { status: string; cancel_reason: string | null }[];
}

async function stopsOf(tenantId: string, leadId: string) {
  return (await getAdminSql()`
    SELECT kind, source FROM awcms_crm_follow_up_stop_signals
    WHERE tenant_id = ${tenantId} AND lead_id = ${leadId}
    ORDER BY recorded_at, id
  `) as { kind: string; source: string }[];
}

async function stopAudits() {
  return (await getAdminSql()`
    SELECT severity, message, attributes::text AS attributes
    FROM awcms_audit_events
    WHERE action = 'crm_follow_up.stop_signal.recorded'
  `) as { severity: string; message: string; attributes: string }[];
}

async function queuedMails(tenantId: string) {
  return (await getAdminSql()`
    SELECT template_key FROM awcms_email_messages
    WHERE tenant_id = ${tenantId} AND template_key LIKE 'crm.follow_up_%'
  `) as { template_key: string }[];
}

const suite = integrationEnabled ? describe : describe.skip;

suite(
  "crm_follow_up consent stop on the least-privilege roles (#1485 O2, S3)",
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
      expect(
        workerRoleActivated,
        "awcms_worker must exist: the point of this suite is its grants"
      ).toBe(true);
      await resetDatabase();
      await getAdminSql()`
      INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
      VALUES (${TENANT_A}, 'cons-a', 'Consent stop A'),
             (${TENANT_B}, 'cons-b', 'Consent stop B')
    `;
      owner = await seedUser(TENANT_A, "owner");
      ownerB = await seedUser(TENANT_B, "owner-b");
      await enable(TENANT_A);
      await enable(TENANT_B);
      await seedTemplates(TENANT_A, owner);
      pipe = await seedPipeline(TENANT_A, owner);
      await newRule(TENANT_A, owner);
    });

    /** A linked lead whose cadence has STARTED. */
    async function liveLead(contact = crypto.randomUUID()) {
      const lead = await seedLead(TENANT_A, pipe);

      await link(TENANT_A, lead, contact, owner);
      await startCadence(TENANT_A, lead, owner);

      return { lead, contact };
    }

    describe("owner decision 2: an opt_out of ANY purpose stops the cadence", () => {
      for (const purpose of [
        "support",
        "marketing",
        "transactional"
      ] as const) {
        test(`an opt_out of ${purpose} cancels the task, records ONE consent_withdrawn stop and audits it at warning without the contact`, async () => {
          const { lead, contact } = await liveLead();

          expect(await tasksOf(TENANT_A, lead)).toEqual([
            { status: "open", cancel_reason: null }
          ]);
          await consent(TENANT_A, contact, { purpose });

          const pass = await passAsWorker(TENANT_A);

          expect(pass.stopped).toBe(1);
          expect(await tasksOf(TENANT_A, lead)).toEqual([
            { status: "cancelled", cancel_reason: "stop_consent_withdrawn" }
          ]);
          expect(await stopsOf(TENANT_A, lead)).toEqual([
            { kind: "consent_withdrawn", source: "inbound_event" }
          ]);

          const audits = await stopAudits();

          expect(audits).toHaveLength(1);
          expect(audits[0]!.severity).toBe("warning");
          expect(audits[0]!.attributes).toContain("telegram_engagement");
          expect(audits[0]!.attributes).not.toContain(contact);
          expect(audits[0]!.message).not.toContain(contact);
        });
      }

      test("a block or a provider refusal is sender_blocked; every other withdrawal method is consent_withdrawn", async () => {
        const kinds: Record<string, string> = {
          bot_blocked: "sender_blocked",
          provider_forbidden: "sender_blocked",
          stop_command: "consent_withdrawn",
          withdraw_button: "consent_withdrawn",
          operator_withdrawal: "consent_withdrawn"
        };

        for (const [method, kind] of Object.entries(kinds)) {
          const { lead, contact } = await liveLead();

          await consent(TENANT_A, contact, { method });
          await passAsWorker(TENANT_A);

          expect(
            (await stopsOf(TENANT_A, lead)).map((stop) => stop.kind),
            method
          ).toEqual([kind]);
        }
      });

      test("an opt_in never stops a cadence (a withdrawal is permanent, a re-opt-in restarts nothing)", async () => {
        const { lead, contact } = await liveLead();

        await consent(TENANT_A, contact, {
          action: "opt_in",
          method: "start_command"
        });
        await passAsWorker(TENANT_A);

        expect(await stopsOf(TENANT_A, lead)).toHaveLength(0);
        expect(await tasksOf(TENANT_A, lead)).toEqual([
          { status: "open", cancel_reason: null }
        ]);

        await consent(TENANT_A, contact);
        await passAsWorker(TENANT_A);
        await consent(TENANT_A, contact, {
          action: "opt_in",
          method: "consent_button"
        });
        await passAsWorker(TENANT_A);

        expect(await tasksOf(TENANT_A, lead)).toEqual([
          { status: "cancelled", cancel_reason: "stop_consent_withdrawn" }
        ]);
      });

      test("a /stop that withdraws every purpose (one event per purpose) cancels once and every event is accounted for; a second pass writes nothing", async () => {
        const { lead, contact } = await liveLead();

        for (const purpose of [
          "support",
          "marketing",
          "transactional"
        ] as const) {
          await consent(TENANT_A, contact, { purpose });
        }

        const first = await passAsWorker(TENANT_A);
        const again = await passAsWorker(TENANT_A);

        expect(first.stopped).toBe(3);
        expect(again.stopped).toBe(0);
        expect(await stopsOf(TENANT_A, lead)).toHaveLength(3);
        expect(await tasksOf(TENANT_A, lead)).toHaveLength(1);
      });
    });

    describe("contact to lead: only through ACTIVE link evidence", () => {
      test("no link, a revoked link, another channel account, a soft-deleted lead: nothing stops, and no error", async () => {
        const unlinked = await seedLead(TENANT_A, pipe);
        const revoked = await seedLead(TENANT_A, pipe);
        const otherAccount = await seedLead(TENANT_A, pipe);
        const contactRevoked = crypto.randomUUID();
        const contactOther = crypto.randomUUID();
        const contactNone = crypto.randomUUID();

        const deleted = await seedLead(TENANT_A, pipe);
        const contactDeleted = crypto.randomUUID();

        await link(TENANT_A, deleted, contactDeleted, owner);
        await getAdminSql().begin(async (tx) => {
          await tx`SET LOCAL session_replication_role = replica`;
          await tx`UPDATE awcms_crm_leads SET deleted_at = now() WHERE id = ${deleted}`;
        });
        await link(TENANT_A, revoked, contactRevoked, owner, { revoked: true });
        await link(TENANT_A, otherAccount, contactOther, owner, {
          account: OTHER_ACCOUNT
        });

        for (const lead of [unlinked, revoked, otherAccount]) {
          await startCadence(TENANT_A, lead, owner);
        }

        await consent(TENANT_A, contactNone);
        await consent(TENANT_A, contactRevoked);
        await consent(TENANT_A, contactOther);

        const pass = await passAsWorker(TENANT_A);

        expect(pass.stopped).toBe(0);
        expect(pass.stopFailed).toBe(0);

        for (const lead of [unlinked, revoked, otherAccount]) {
          expect(await stopsOf(TENANT_A, lead)).toHaveLength(0);
          expect(await tasksOf(TENANT_A, lead)).toEqual([
            { status: "open", cancel_reason: null }
          ]);
        }
      });

      test("a link and an event of ANOTHER tenant never cross: the same account and contact in tenant B stop only tenant B's lead", async () => {
        const contact = crypto.randomUUID();
        const { lead } = await liveLead(contact);
        const pipeB = await seedPipeline(TENANT_B, ownerB);
        const leadB = await seedLead(TENANT_B, pipeB);

        await link(TENANT_B, leadB, contact, ownerB);
        await consent(TENANT_B, contact);

        expect((await passAsWorker(TENANT_A)).stopped).toBe(0);
        expect(await stopsOf(TENANT_A, lead)).toHaveLength(0);
        expect((await passAsWorker(TENANT_B)).stopped).toBe(1);
        expect(await stopsOf(TENANT_B, leadB)).toHaveLength(1);
        expect(await stopsOf(TENANT_A, lead)).toHaveLength(0);
      });
    });

    describe("the CURRENT consent state decides (owner decision 9 Dec 2026): an active opt-out holds a cadence", () => {
      const PURPOSES = ["support", "marketing", "transactional"] as const;
      const optIn = (contact: string, purpose: (typeof PURPOSES)[number]) =>
        consent(TENANT_A, contact, {
          purpose,
          action: "opt_in",
          method: "consent_button"
        });

      for (const purpose of PURPOSES) {
        test(`an opt-out of ${purpose} IN FORCE when a cadence would start holds it: no task, a warning audit row, no stop row`, async () => {
          const contact = crypto.randomUUID();
          const lead = await seedLead(TENANT_A, pipe);

          await link(TENANT_A, lead, contact, owner);
          await consent(TENANT_A, contact, { purpose });
          await startCadence(TENANT_A, lead, owner);

          expect(await tasksOf(TENANT_A, lead)).toHaveLength(0);
          expect(await stopsOf(TENANT_A, lead)).toHaveLength(0);
          expect(await queuedMails(TENANT_A)).toHaveLength(0);

          const held = (await getAdminSql()`
            SELECT severity, attributes::text AS attributes FROM awcms_audit_events
            WHERE action = 'crm_follow_up.cadence.held'
          `) as { severity: string; attributes: string }[];

          expect(held).toHaveLength(1);
          expect(held[0]!.severity).toBe("warning");
          expect(held[0]!.attributes).toContain("consent_withdrawn");
          expect(held[0]!.attributes).not.toContain(contact);
        });
      }

      test("a later opt-in that leaves NO purpose opted out lets the NEXT cadence start; the held one never existed", async () => {
        const contact = crypto.randomUUID();
        const lead = await seedLead(TENANT_A, pipe);

        await link(TENANT_A, lead, contact, owner);

        for (const purpose of PURPOSES) {
          await consent(TENANT_A, contact, { purpose });
        }

        await startCadence(TENANT_A, lead, owner);
        expect(await tasksOf(TENANT_A, lead)).toHaveLength(0);

        // Two of three purposes opted back in: the third still holds.
        await optIn(contact, "support");
        await optIn(contact, "marketing");
        await startCadence(TENANT_A, lead, owner);
        expect(await tasksOf(TENANT_A, lead)).toHaveLength(0);

        await optIn(contact, "transactional");
        await startCadence(TENANT_A, lead, owner);
        expect(await tasksOf(TENANT_A, lead)).toEqual([
          { status: "open", cancel_reason: null }
        ]);
      });

      test("a contact with no consent event at all, or a revoked link, holds nothing", async () => {
        const fresh = crypto.randomUUID();
        const freshLead = await seedLead(TENANT_A, pipe);
        const revoked = crypto.randomUUID();
        const revokedLead = await seedLead(TENANT_A, pipe);

        await link(TENANT_A, freshLead, fresh, owner);
        await link(TENANT_A, revokedLead, revoked, owner, { revoked: true });
        await consent(TENANT_A, revoked);
        await startCadence(TENANT_A, freshLead, owner);
        await startCadence(TENANT_A, revokedLead, owner);

        expect(await tasksOf(TENANT_A, freshLead)).toHaveLength(1);
        expect(await tasksOf(TENANT_A, revokedLead)).toHaveLength(1);
      });

      test("an opt-out BEFORE a started cadence that was lifted by an opt-in stops nothing; one AFTER the start stops it", async () => {
        const contact = crypto.randomUUID();
        const lead = await seedLead(TENANT_A, pipe);

        await link(TENANT_A, lead, contact, owner);
        await consent(TENANT_A, contact, { purpose: "marketing" });
        await optIn(contact, "marketing");
        await startCadence(TENANT_A, lead, owner);

        const before = await passAsWorker(TENANT_A);

        expect(before.stopped).toBe(0);
        expect(await stopsOf(TENANT_A, lead)).toHaveLength(0);
        expect(await stopAudits()).toHaveLength(0);
        expect(await tasksOf(TENANT_A, lead)).toEqual([
          { status: "open", cancel_reason: null }
        ]);

        await consent(TENANT_A, contact, { purpose: "support" });

        expect((await passAsWorker(TENANT_A)).stopped).toBe(1);
        expect(await tasksOf(TENANT_A, lead)).toEqual([
          { status: "cancelled", cancel_reason: "stop_consent_withdrawn" }
        ]);
      });

      test("a running cadence stopped by an opt-out stays stopped WHILE it is in force, and the stop is lifted by an opt-in for the next cadence; cancelled tasks stay cancelled", async () => {
        const { lead, contact } = await liveLead();

        await consent(TENANT_A, contact, { purpose: "marketing" });
        await passAsWorker(TENANT_A);
        await startCadence(TENANT_A, lead, owner);

        // Still opted out: the permanent-while-in-force stop (or the hold) blocks.
        expect(await tasksOf(TENANT_A, lead)).toEqual([
          { status: "cancelled", cancel_reason: "stop_consent_withdrawn" }
        ]);

        await optIn(contact, "marketing");
        await startCadence(TENANT_A, lead, owner);

        const tasks = await tasksOf(TENANT_A, lead);

        expect(tasks).toHaveLength(2);
        expect(tasks.map((task) => task.status).sort()).toEqual([
          "cancelled",
          "open"
        ]);
      });

      test("only a consent stop from an INBOUND event lifts: a staff stop of the same kind, a reply stop and a lead-event stop stay permanent", async () => {
        for (const stop of [
          { kind: "consent_withdrawn", source: "staff" },
          { kind: "reply_received", source: "inbound_event" },
          { kind: "lost", source: "lead_event" }
        ]) {
          const contact = crypto.randomUUID();
          const lead = await seedLead(TENANT_A, pipe);

          await link(TENANT_A, lead, contact, owner);
          await consent(TENANT_A, contact);
          await optIn(contact, "marketing");
          await getAdminSql()`
            INSERT INTO awcms_crm_follow_up_stop_signals
              (tenant_id, lead_id, kind, source, source_event_id,
               source_event_sequence, recorded_by, occurred_at)
            VALUES (${TENANT_A}, ${lead}, ${stop.kind}, ${stop.source},
                    ${stop.source === "staff" ? null : crypto.randomUUID()},
                    ${stop.source === "inbound_event" ? "9000000000000000000" : null}::bigint,
                    ${stop.source === "staff" ? owner : null}, now())
          `;
          await startCadence(TENANT_A, lead, owner);

          expect(await tasksOf(TENANT_A, lead), stop.kind).toHaveLength(0);
        }
      });

      test("(audit of #1904, MEDIUM-A) a FORGED opt-in EVENT (no ledger row) does not lift the hold; the legitimate opt-in, a ledger row, does", async () => {
        const contact = crypto.randomUUID();
        const lead = await seedLead(TENANT_A, pipe);

        await link(TENANT_A, lead, contact, owner);
        await consent(TENANT_A, contact, { purpose: "marketing" });
        // Appended by anyone who may append the event type, as the dispatcher
        // role may (its policy bounds the type and the producer, not the payload).
        await consent(TENANT_A, contact, {
          purpose: "marketing",
          action: "opt_in",
          method: "consent_button",
          ledger: false
        });
        await startCadence(TENANT_A, lead, owner);

        expect(await tasksOf(TENANT_A, lead)).toHaveLength(0);

        await optIn(contact, "marketing");
        await startCadence(TENANT_A, lead, owner);

        expect(await tasksOf(TENANT_A, lead)).toEqual([
          { status: "open", cancel_reason: null }
        ]);
      });

      test("(audit of #1904, MEDIUM-A) a FORGED opt-out EVENT (no ledger row) stops nothing: the sweep keeps a candidate only while the ledger says opted out", async () => {
        const { lead, contact } = await liveLead();

        await consent(TENANT_A, contact, { ledger: false });

        const pass = await passAsWorker(TENANT_A);

        expect(pass.stopped).toBe(0);
        expect(await stopsOf(TENANT_A, lead)).toHaveLength(0);
        expect(await tasksOf(TENANT_A, lead)).toEqual([
          { status: "open", cancel_reason: null }
        ]);
      });

      test("(audit of #1904, LOW-A) a running cadence whose opt-out is ordered BEFORE its start (the link was recorded later) mails nothing: the dispatch re-check asks the state", async () => {
        const contact = crypto.randomUUID();
        const lead = await seedLead(TENANT_A, pipe);

        await consent(TENANT_A, contact, { purpose: "marketing" });
        // No link yet: the cadence starts (nothing is known to hold it).
        await startCadence(TENANT_A, lead, owner);
        expect(await tasksOf(TENANT_A, lead)).toHaveLength(1);

        await link(TENANT_A, lead, contact, owner);

        const done = await passAsWorker(TENANT_A);

        // The event is ordered before the cadence start, so the sweep records
        // nothing; the re-check does the work.
        expect(done.stopped).toBe(0);
        expect(done.cancelled).toBe(1);
        expect(await queuedMails(TENANT_A)).toHaveLength(0);
      });

      test("(audit of #1904, LOW-B) the sweep keeps only events PRODUCED by telegram_engagement: an opted-out ledger and a foreign producer's event stop nothing", async () => {
        const { lead, contact } = await liveLead();

        await consent(TENANT_A, contact, { producer: "crm_leads" });

        expect((await passAsWorker(TENANT_A)).stopped).toBe(0);
        expect(await stopsOf(TENANT_A, lead)).toHaveLength(0);
      });

      test("(audit of #1904, LOW-B) the sweep keeps only events whose payload account is the LINK's account: an opted-out ledger and an event naming another account stop nothing", async () => {
        const { lead, contact } = await liveLead();

        await consent(TENANT_A, contact, {
          payload: { channelAccountId: OTHER_ACCOUNT }
        });

        expect((await passAsWorker(TENANT_A)).stopped).toBe(0);
        expect(await stopsOf(TENANT_A, lead)).toHaveLength(0);
      });

      test("(#1931 LOW-2) beside a genuine opt-out, an event of another producer and one naming another channel account are left untouched: exactly one stop, sourced from the genuine event", async () => {
        const { lead, contact } = await liveLead();

        // Order matters: the foreign events come FIRST, so a sweep that lost the
        // producer or the account clause would pick one of them up before the
        // genuine one. The ledger holds the opt-out (written by `consent`).
        const foreignProducer = await consent(TENANT_A, contact, {
          producer: "crm_leads"
        });
        const otherAccount = await consent(TENANT_A, contact, {
          payload: { channelAccountId: OTHER_ACCOUNT }
        });
        const genuine = await consent(TENANT_A, contact);

        expect(
          await withTenantOrThrow(worker(), TENANT_A, (tx) =>
            countPendingConsentStops(tx, TENANT_A, deps.leadPort)
          )
        ).toBe(1);

        const pass = await passAsWorker(TENANT_A);
        const sources = (await getAdminSql()`
          SELECT source_event_id::text AS id FROM awcms_crm_follow_up_stop_signals
          WHERE tenant_id = ${TENANT_A} AND lead_id = ${lead}
        `) as { id: string }[];

        expect(pass.stopped).toBe(1);
        expect(sources.map((row) => row.id)).toEqual([genuine.id]);
        expect(sources.map((row) => row.id)).not.toContain(foreignProducer.id);
        expect(sources.map((row) => row.id)).not.toContain(otherAccount.id);
      });

      test("(audit of #1904, LOW-B) the stop predicate counts a consent stop from an inbound event ONLY while the contact is opted out; a reply stop always counts", async () => {
        const contact = crypto.randomUUID();
        const lead = await seedLead(TENANT_A, pipe);
        const applies = async (): Promise<boolean> =>
          (
            (await withTenantOrThrow(
              worker(),
              TENANT_A,
              (tx) =>
                tx`SELECT awcms_crm_follow_up_stop_applies(
                     ${TENANT_A}::uuid, ${lead}::uuid, false, NULL::bigint) AS applies`
            )) as { applies: boolean }[]
          )[0]!.applies;
        const stop = (kind: string) =>
          getAdminSql()`
            INSERT INTO awcms_crm_follow_up_stop_signals
              (tenant_id, lead_id, kind, source, source_event_id,
               source_event_sequence, occurred_at)
            VALUES (${TENANT_A}, ${lead}, ${kind}, 'inbound_event',
                    ${crypto.randomUUID()}, 9000000000000000000, now())
          `;

        await link(TENANT_A, lead, contact, owner);
        await consent(TENANT_A, contact);
        await stop("consent_withdrawn");
        expect(await applies()).toBe(true);

        await optIn(contact, "marketing");
        expect(await applies()).toBe(false);

        await stop("reply_received");
        expect(await applies()).toBe(true);
      });

      test("(audit of #1904, LOW-B) the task INSERT guard refuses a task for a lead whose contact is opted out, whatever path inserts it (fail-closed in the database)", async () => {
        const { lead: running } = await liveLead();
        const contact = crypto.randomUUID();
        const held = await seedLead(TENANT_A, pipe);

        await link(TENANT_A, held, contact, owner);
        await consent(TENANT_A, contact);

        const error = await assertRejected(
          withTenantOrThrow(
            worker(),
            TENANT_A,
            (tx) =>
              tx`INSERT INTO awcms_crm_follow_up_tasks
                   (tenant_id, lead_id, rule_id, rule_revision_id, source_event_id,
                    source_event_sequence, trigger_kind, title, assignee_mode, due_at)
                 SELECT tenant_id, ${held}, rule_id, rule_revision_id,
                        gen_random_uuid(), source_event_sequence + 1000,
                        trigger_kind, title, assignee_mode, due_at
                   FROM awcms_crm_follow_up_tasks
                  WHERE tenant_id = ${TENANT_A} AND lead_id = ${running}` as Promise<unknown>
          ),
          "a task for a lead whose contact is opted out"
        );

        expect(String((error as Error).message)).toContain(
          "CRM_FOLLOW_UP_CONSENT_HOLD"
        );
      });

      test("the simulation answers as the engine: a lead whose cadence an opt-out holds is reported stopped", async () => {
        const contact = crypto.randomUUID();
        const lead = await seedLead(TENANT_A, pipe);

        await link(TENANT_A, lead, contact, owner);
        await consent(TENANT_A, contact);

        const simulate = () =>
          withTenantOrThrow(app(), TENANT_A, (tx) =>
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

        expect((await simulate()).lead?.stopped).toBe(true);
        await optIn(contact, "marketing");
        expect((await simulate()).lead?.stopped).toBe(false);
      });
    });

    describe("the notices of the SAME pass", () => {
      test("a withdrawal recorded before the pass cancels the lead's notice (lead_stopped) and nothing is handed to the e-mail outbox", async () => {
        const { lead, contact } = await liveLead();

        await consent(TENANT_A, contact);

        // The pass sweeps FIRST, then dispatches: the pending 'assigned' notice
        // of the live task is cancelled by the stop that same pass recorded.
        await passAsWorker(TENANT_A);

        const notices = (await getAdminSql()`
        SELECT n.status, n.settle_reason
        FROM awcms_crm_follow_up_notifications n
        JOIN awcms_crm_follow_up_tasks t ON t.id = n.task_id
        WHERE t.lead_id = ${lead}
      `) as { status: string; settle_reason: string | null }[];

        expect(notices).toHaveLength(1);
        expect(notices[0]!.status).toBe("cancelled");
        expect(await queuedMails(TENANT_A)).toHaveLength(0);
      });

      test("without a withdrawal the same notice IS handed over (the control)", async () => {
        await liveLead();
        await passAsWorker(TENANT_A);

        expect(await queuedMails(TENANT_A)).toHaveLength(1);
      });
    });

    describe("bounded, and every row is eventually reached", () => {
      test(`more than one batch (${CONSENT_SWEEP_BATCH + 15} events) is fully handled by the job's pass loop, as the worker`, async () => {
        const total = CONSENT_SWEEP_BATCH + 15;
        const leads: string[] = [];

        for (let index = 0; index < total; index += 1) {
          const { lead, contact } = await liveLead();

          leads.push(lead);
          await consent(TENANT_A, contact);
        }

        const first = await passAsWorker(TENANT_A);

        expect(first.stopped).toBe(CONSENT_SWEEP_BATCH);

        const run = await runCrmFollowUpDispatch(
          worker(),
          { dryRun: false },
          port,
          deps
        );

        expect(run.failedTenants).toHaveLength(0);
        expect(run.totals.stopped).toBe(total - CONSENT_SWEEP_BATCH);

        for (const lead of leads) {
          expect(await stopsOf(TENANT_A, lead)).toHaveLength(1);
        }
      });

      test("events that will never be processed (ordered before the cadence) do not occupy the batch: the one real event behind them is handled in the FIRST pass", async () => {
        const stale = CONSENT_SWEEP_BATCH + 10;

        for (let index = 0; index < stale; index += 1) {
          const contact = crypto.randomUUID();
          const lead = await seedLead(TENANT_A, pipe);

          await link(TENANT_A, lead, contact, owner);
          await consent(TENANT_A, contact);
          await consent(TENANT_A, contact, {
            action: "opt_in",
            method: "consent_button"
          });
          await startCadence(TENANT_A, lead, owner);
        }

        const { lead, contact } = await liveLead();

        await consent(TENANT_A, contact);

        const pass = await passAsWorker(TENANT_A);

        expect(pass.stopped).toBe(1);
        expect(await stopsOf(TENANT_A, lead)).toHaveLength(1);
      });

      test("events of a contact whose link is revoked (or whose lead is gone) do not occupy the batch either", async () => {
        const dead = (CONSENT_SWEEP_BATCH + 5) * 2;

        for (let index = 0; index < dead; index += 1) {
          const contact = crypto.randomUUID();
          const lead = await seedLead(TENANT_A, pipe);

          if (index % 2 === 0) {
            await link(TENANT_A, lead, contact, owner, { revoked: true });
          } else {
            await link(TENANT_A, lead, contact, owner);
            await getAdminSql().begin(async (tx) => {
              await tx`SET LOCAL session_replication_role = replica`;
              await tx`UPDATE awcms_crm_leads SET deleted_at = now() WHERE id = ${lead}`;
            });
          }

          await consent(TENANT_A, contact);
        }

        const { lead, contact } = await liveLead();

        await consent(TENANT_A, contact);

        const pass = await passAsWorker(TENANT_A);

        expect(pass.stopped).toBe(1);
        expect(await stopsOf(TENANT_A, lead)).toHaveLength(1);
      });

      test("--dry-run counts what is owed and records nothing", async () => {
        const { lead, contact } = await liveLead();

        await consent(TENANT_A, contact);

        const dry = await runCrmFollowUpDispatch(
          worker(),
          { dryRun: true },
          port,
          deps
        );

        expect(dry.totals.enqueued).toBeGreaterThanOrEqual(1);
        expect(await stopsOf(TENANT_A, lead)).toHaveLength(0);
      });
    });

    describe("failure isolation", () => {
      test("one event that cannot be handled stays pending and stops neither the other stops nor the tenant's notices; it is handled once it can", async () => {
        const poison = await liveLead();
        const healthy = await liveLead();
        await liveLead(); // the bystander: a cadence whose contact never opted out

        await consent(TENANT_A, poison.contact);
        await consent(TENANT_A, healthy.contact);
        await getAdminSql().unsafe(`
        CREATE OR REPLACE FUNCTION test_poison_consent_stop() RETURNS trigger AS $f$
        BEGIN
          IF NEW.lead_id = '${poison.lead}' THEN RAISE EXCEPTION 'poison stop'; END IF;
          RETURN NEW;
        END $f$ LANGUAGE plpgsql;
        CREATE TRIGGER test_poison_consent_stop BEFORE INSERT ON awcms_crm_follow_up_stop_signals
          FOR EACH ROW EXECUTE FUNCTION test_poison_consent_stop();
      `);

        try {
          const pass = await passAsWorker(TENANT_A);

          expect(pass.stopped).toBe(1);
          expect(pass.stopFailed).toBe(1);
          expect(await stopsOf(TENANT_A, healthy.lead)).toHaveLength(1);
          expect(await stopsOf(TENANT_A, poison.lead)).toHaveLength(0);
          // The poison lead's own notice is cancelled by the hold re-check (its
          // opt-out is in force even though its stop could not be written yet),
          // the healthy one's by its stop; the bystander's, whose contact never
          // opted out, IS handed over: the failure did not stop the pass.
          expect(await queuedMails(TENANT_A)).toHaveLength(1);
        } finally {
          await getAdminSql().unsafe(
            "DROP TRIGGER IF EXISTS test_poison_consent_stop ON awcms_crm_follow_up_stop_signals; DROP FUNCTION IF EXISTS test_poison_consent_stop();"
          );
        }

        const retry = await passAsWorker(TENANT_A);

        expect(retry.stopped).toBe(1);
        expect(retry.stopFailed).toBe(0);
        expect(await stopsOf(TENANT_A, poison.lead)).toHaveLength(1);
      });
    });

    describe("a head of failing events cannot starve the healthy ones behind it (audit of #1904, LOW-1)", () => {
      test(`${CONSENT_SWEEP_BATCH} events that keep failing and one healthy event behind them: the healthy one is stopped in the FIRST pass, the failing ones stay pending and are retried`, async () => {
        const poisoned: string[] = [];

        for (let index = 0; index < CONSENT_SWEEP_BATCH; index += 1) {
          const bad = await liveLead();

          poisoned.push(bad.lead);
          await consent(TENANT_A, bad.contact);
        }

        const healthy = await liveLead();

        await consent(TENANT_A, healthy.contact);
        await getAdminSql().unsafe(`
          CREATE OR REPLACE FUNCTION test_poison_many() RETURNS trigger AS $f$
          BEGIN
            IF NEW.lead_id = ANY('{${poisoned.join(",")}}'::uuid[]) THEN
              RAISE EXCEPTION 'poison stop';
            END IF;
            RETURN NEW;
          END $f$ LANGUAGE plpgsql;
          CREATE TRIGGER test_poison_many BEFORE INSERT ON awcms_crm_follow_up_stop_signals
            FOR EACH ROW EXECUTE FUNCTION test_poison_many();
        `);

        try {
          const first = await passAsWorker(TENANT_A);

          expect(first.stopped).toBe(1);
          expect(first.stopFailed).toBe(CONSENT_SWEEP_BATCH);
          expect(await stopsOf(TENANT_A, healthy.lead)).toHaveLength(1);

          // Retried (and still failing) next pass; the healthy one is done.
          const second = await passAsWorker(TENANT_A);

          expect(second.stopped).toBe(0);
          expect(second.stopFailed).toBe(CONSENT_SWEEP_BATCH);
        } finally {
          await getAdminSql().unsafe(
            "DROP TRIGGER IF EXISTS test_poison_many ON awcms_crm_follow_up_stop_signals; DROP FUNCTION IF EXISTS test_poison_many();"
          );
        }

        const third = await passAsWorker(TENANT_A);

        expect(third.stopFailed).toBe(0);
        expect(third.stopped).toBe(CONSENT_SWEEP_BATCH);

        for (const lead of poisoned) {
          expect(await stopsOf(TENANT_A, lead)).toHaveLength(1);
        }
      });
    });

    describe("the production wiring of the job runs the consent sweep (audit of #1904, MEDIUM-1)", () => {
      test("runCrmFollowUpDispatch with the composition the SCHEDULED JOB uses records the consent stop, as the worker", async () => {
        const { lead, contact } = await liveLead();

        await consent(TENANT_A, contact);

        const composition = createCrmFollowUpDispatchComposition();
        const run = await runCrmFollowUpDispatch(
          worker(),
          { dryRun: false },
          composition.port,
          composition.contactStop
        );

        expect(run.failedTenants).toHaveLength(0);
        expect(run.totals.stopped).toBe(1);
        expect(await stopsOf(TENANT_A, lead)).toHaveLength(1);
      });
    });

    describe("a forged or malformed consent event stops nothing and breaks nothing", () => {
      test("another producer, a payload that names another contact than its aggregate, an unknown action and garbage", async () => {
        const { lead, contact } = await liveLead();
        const victim = await liveLead();

        await consent(TENANT_A, contact, { producer: "crm_leads" });
        await consent(TENANT_A, contact, {
          payload: { contactRef: crypto.randomUUID() }
        });
        await consent(TENANT_A, contact, { payload: { action: "revoke" } });
        await consent(TENANT_A, contact, {
          payload: { channelAccountId: "not-a-uuid" }
        });
        await consent(TENANT_A, contact, {
          payload: { channelAccountId: null }
        });

        const pass = await passAsWorker(TENANT_A);

        expect(pass.stopped).toBe(0);
        expect(pass.stopFailed).toBe(0);
        expect(await stopsOf(TENANT_A, lead)).toHaveLength(0);

        // A real withdrawal of ANOTHER contact still works in the same tenant.
        await consent(TENANT_A, victim.contact);

        expect((await passAsWorker(TENANT_A)).stopped).toBe(1);
        expect(await stopsOf(TENANT_A, lead)).toHaveLength(0);
        expect(await stopsOf(TENANT_A, victim.lead)).toHaveLength(1);
      });

      test("the sweep is inert when the deployment switch is off", async () => {
        const { lead, contact } = await liveLead();

        await consent(TENANT_A, contact);
        process.env.CRM_FOLLOW_UP_ENABLED = "false";

        try {
          const run = await runCrmFollowUpDispatch(
            worker(),
            { dryRun: false },
            port,
            deps
          );

          expect(run.tenantsChecked).toBe(0);
        } finally {
          process.env.CRM_FOLLOW_UP_ENABLED = "true";
        }

        expect(await stopsOf(TENANT_A, lead)).toHaveLength(0);
      });
    });

    describe("the database CHECK of sql/971", () => {
      const insert = (
        tenantId: string,
        lead: string,
        kind: string,
        source: string,
        sequence: string | null,
        by: string | null = null
      ) =>
        getAdminSql()`
        INSERT INTO awcms_crm_follow_up_stop_signals
          (tenant_id, lead_id, kind, source, source_event_id,
           source_event_sequence, recorded_by, occurred_at)
        VALUES (${tenantId}, ${lead}, ${kind}, ${source},
                ${source === "staff" ? null : crypto.randomUUID()},
                ${sequence}::bigint, ${by}, now())
      `;

      test("inbound_event admits reply_received, consent_withdrawn and sender_blocked with a sequence, and nothing else", async () => {
        const lead = await seedLead(TENANT_A, pipe);

        for (const kind of [
          "reply_received",
          "consent_withdrawn",
          "sender_blocked"
        ]) {
          await insert(TENANT_A, lead, kind, "inbound_event", "5");
        }

        for (const kind of ["converted", "lost", "merged", "manual"]) {
          await assertRejected(
            Promise.resolve(insert(TENANT_A, lead, kind, "inbound_event", "5")),
            `inbound_event must refuse ${kind}`
          );
        }

        await assertRejected(
          Promise.resolve(
            insert(TENANT_A, lead, "consent_withdrawn", "inbound_event", null)
          ),
          "inbound_event needs a sequence"
        );
        await assertRejected(
          Promise.resolve(
            insert(TENANT_A, lead, "consent_withdrawn", "lead_event", "5")
          ),
          "a lead-event stop refuses a sequence and the consent kinds"
        );
      });

      test("AS the worker role: it may write the two consent kinds as an inbound_event stop and no other kind, and no stop without a sequence", async () => {
        const lead = await seedLead(TENANT_A, pipe);
        const write = (kind: string, sequence: string | null) =>
          withTenantOrThrow(
            worker(),
            TENANT_A,
            (tx) => tx`
              INSERT INTO awcms_crm_follow_up_stop_signals
                (tenant_id, lead_id, kind, source, source_event_id,
                 source_event_sequence, occurred_at)
              VALUES (${TENANT_A}, ${lead}, ${kind}, 'inbound_event',
                      ${crypto.randomUUID()}, ${sequence}::bigint, now())
            `
          );

        await write("consent_withdrawn", "7");
        await write("sender_blocked", "8");

        for (const kind of ["converted", "lost", "merged", "manual"]) {
          await assertRejected(
            write(kind, "9"),
            `the worker must not write an inbound_event stop of kind ${kind}`
          );
        }

        await assertRejected(
          write("consent_withdrawn", null),
          "the worker must not write an inbound_event stop without a sequence"
        );
      });
    });
  }
);
