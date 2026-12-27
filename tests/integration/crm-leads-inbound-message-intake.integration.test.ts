/**
 * The inbound-message lead intake, end to end on the least-privilege roles (Issue
 * #1674, sql/945; owner decision of 16 December 2026): a
 * `telegram_engagement.interaction.received` event is dispatched as
 * `awcms_worker`, and the lead is made ONLY by the SECURITY DEFINER function
 * under an enabled tenant rule, once per CONTACT.
 *
 *   * the first QUALIFYING message of a contact (after the rule was enabled)
 *     creates a lead (nameless, unowned, no
 *     contact point, the rule's pipeline and legal basis, a first
 *     `inbound_message` touch keyed by account and contact, a `created`
 *     transition) and publishes `lead.created` and one audit row, none of which
 *     carries an identifier; a second message of the same contact, and a replay
 *     of the first, create nothing;
 *   * no rule, a disabled rule, another account's rule, a `/start`, a membership
 *     update, a forged event, a message no receipt backs, a stopped, blocked or
 *     erased contact, a message received before the rule was enabled and the
 *     module switch off create nothing, and the delivery is still delivered (a
 *     skip is the design, and it is final);
 *   * the planner and the database agree on every rule state (parity);
 *   * the created lead is shaped like one `createLead` makes, and the lifecycle
 *     count sees it;
 *   * the worker cannot INSERT a lead or read a rule, and the function refuses
 *     another tenant;
 *   * the rule table refuses a rule that names the wrong kinds for its source;
 *   * the readiness check passes, and fails when the function body is edited, a
 *     floor is weakened, the owner role is widened or the worker is granted a
 *     write.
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
import { fetchLeadHistory } from "../../src/modules/crm-leads/application/lead-directory";
import { buildInteractionReceivedPayload } from "../../src/modules/telegram-engagement/domain/telegram-engagement-events";
import {
  planInboundMessageLead,
  type InboundMessageRule
} from "../../src/modules/crm-leads/domain/inbound-message-intake";
import { checkCrmLeadWebsiteIntake } from "../../scripts/security-readiness";

const TENANT = "a1674000-0000-4000-8000-0000000001a1";
const OTHER = "a1674000-0000-4000-8000-0000000001b1";
const ACCOUNT = "a1674000-0000-4000-8000-0000000001c1";
const OTHER_ACCOUNT = "a1674000-0000-4000-8000-0000000001c2";
const CONSUMER = "crm_leads.inbound_message_intake";
const EVENT_TYPE = "awcms.telegram_engagement.interaction.received";
const SECRET_NAME = "Prospect Privatename";

const admin = () => getAdminSql();
const worker = () =>
  workerRoleActivated ? getWorkerRoleSql() : getRuntimeSql();

let updateCounter = 100;
let pipelineId = "";
let userId = "";
let savedEnabled: string | undefined;

async function seedTenant(id: string, code: string): Promise<void> {
  await admin()`
    INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
    VALUES (${id}, ${code}, ${code})
  `;
}

async function seedWorld(): Promise<void> {
  await seedTenant(TENANT, "inbound-intake-a");
  await seedTenant(OTHER, "inbound-intake-b");

  const profile = (await admin()`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${TENANT}, 'person', 'staff') RETURNING id
  `) as { id: string }[];
  const identity = (await admin()`
    INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${TENANT}, ${profile[0]!.id}, 'inbound-intake@example.test', 'x') RETURNING id
  `) as { id: string }[];
  const user = (await admin()`
    INSERT INTO awcms_tenant_users (tenant_id, identity_id)
    VALUES (${TENANT}, ${identity[0]!.id}) RETURNING id
  `) as { id: string }[];

  userId = user[0]!.id;

  const pipeline = (await admin()`
    INSERT INTO awcms_crm_pipelines (tenant_id, code, name, current_revision_number)
    VALUES (${TENANT}, 'chat', 'Chat', 1) RETURNING id
  `) as { id: string }[];

  pipelineId = pipeline[0]!.id;

  await admin().begin(async (tx) => {
    await tx`SET LOCAL session_replication_role = replica`;

    const revision = (await tx`
      INSERT INTO awcms_crm_pipeline_revisions
        (tenant_id, pipeline_id, revision_number, initial_stage_key, definition_hash, published_by)
      VALUES (${TENANT}, ${pipelineId}, 1, 'new_lead', ${"0".repeat(64)}, ${userId})
      RETURNING id
    `) as { id: string }[];

    await tx`
      INSERT INTO awcms_crm_pipeline_stages
        (tenant_id, revision_id, stage_key, name, position, category)
      VALUES (${TENANT}, ${revision[0]!.id}, 'new_lead', 'New', 1, 'new')
    `;
  });

  await admin()`
    INSERT INTO awcms_crm_leads_settings (tenant_id, enabled) VALUES (${TENANT}, true)
  `;
}

type ContactState = "started" | "stopped" | "blocked" | "ended";
type Message = { contactId: string; updateId: number };

/** A contact row, written past the FK checks (the fixture accounts are not real bots), never past the table's own CHECKs. */
async function contact(
  state: ContactState = "started",
  account = ACCOUNT
): Promise<string> {
  const id = crypto.randomUUID();

  await admin().begin(async (tx) => {
    await tx`SET LOCAL session_replication_role = replica`;
    await tx`
      INSERT INTO awcms_telegram_engagement_contacts
        (id, tenant_id, account_id, contact_hash, chat_ciphertext, masked_label, state, ended_at)
      VALUES (${id}, ${TENANT}, ${account},
              ${`k1:${id.replaceAll("-", "").padEnd(64, "0")}`},
              ${state === "ended" ? null : "v2:k1:AAAA:BBBB:CCCC"},
              ${state === "ended" ? null : "tg-1234"}, ${state},
              ${state === "ended" ? new Date() : null})
    `;
  });

  return id;
}

/** The receipt the ingest writes beside the event: what the function verifies. */
async function receipt(
  contactId: string,
  options: {
    kind?: string;
    outcome?: string;
    account?: string;
    seed?: boolean;
    receivedAt?: Date;
  } = {}
): Promise<Message> {
  const updateId = (updateCounter += 1);

  // The default is the database's clock, as for a rule's `enabled_at`. A
  // JavaScript date is cut to the millisecond, so a message stored in the same
  // millisecond as the rule would seem to be older than the rule.
  if (options.seed !== false) {
    await admin().begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`
        INSERT INTO awcms_telegram_engagement_inbound
          (tenant_id, account_id, endpoint_id, update_id, update_kind, outcome,
           contact_id, privacy_class, payload_hash, received_at)
        VALUES (${TENANT}, ${options.account ?? ACCOUNT}, ${crypto.randomUUID()}, ${updateId},
                ${options.kind ?? "message"}, ${options.outcome ?? "published"},
                ${contactId}, 'conversation_meta', ${`sha256:${"d".repeat(64)}`},
                COALESCE(${options.receivedAt ?? null}::timestamptz, clock_timestamp()))
      `;
    });
  }

  return { contactId, updateId };
}

async function setRule(
  patch: {
    enabled: boolean;
    kinds?: string[];
    basis?: string;
    account?: string;
  } | null
): Promise<void> {
  await admin()`DELETE FROM awcms_crm_lead_intake_rules WHERE tenant_id = ${TENANT}`;

  if (patch === null) return;

  await admin()`
    INSERT INTO awcms_crm_lead_intake_rules
      (tenant_id, source_kind, source_ref, pipeline_id, kinds, legal_basis, enabled)
    VALUES (${TENANT}, 'inbound_message', ${patch.account ?? ACCOUNT}, ${pipelineId},
            ${`{${(patch.kinds ?? ["message"]).join(",")}}`}::text[],
            ${patch.basis ?? "legitimate_interest"}, ${patch.enabled})
  `;
}

function payloadFor(
  message: Message,
  eventKind: "message" | "command" | "membership" = "message",
  account = ACCOUNT,
  extra: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    ...buildInteractionReceivedPayload({
      channelAccountId: account,
      contactId: message.contactId,
      updateId: message.updateId,
      eventKind,
      contentKinds: ["text"],
      forwarded: false,
      occurredAt: new Date(Date.now() - 60_000),
      receivedAt: new Date(),
      correlationId: crypto.randomUUID(),
      privacyClass: "conversation_meta"
    }),
    ...extra
  };
}

/** Appends the event (as the producer would) and dispatches it as the worker; returns the delivery status. */
async function emit(
  message: Message,
  options: {
    eventKind?: "message" | "command" | "membership";
    account?: string;
    producer?: string;
    extra?: Record<string, unknown>;
  } = {}
): Promise<{ eventId: string; status: string | undefined }> {
  const eventId = await withTenantOrThrow(
    getRuntimeSql(),
    TENANT,
    async (tx) => {
      const appended = await appendDomainEvent(tx, TENANT, {
        eventType: EVENT_TYPE,
        eventVersion: "1.0",
        aggregateType: "telegram_engagement.contact",
        aggregateId: message.contactId,
        producerModule: options.producer ?? "telegram_engagement",
        correlationId: null,
        actorTenantUserId: null,
        payload: payloadFor(
          message,
          options.eventKind,
          options.account,
          options.extra
        ),
        occurredAt: new Date()
      });

      return appended.eventId;
    }
  );

  await dispatchDomainEventsForTenant(worker(), TENANT, { now: new Date() });

  const rows = (await admin()`
    SELECT status FROM awcms_domain_event_deliveries
    WHERE event_id = ${eventId} AND consumer_name = ${CONSUMER}
  `) as { status: string }[];

  return { eventId, status: rows[0]?.status };
}

async function leads(): Promise<
  {
    id: string;
    pipeline_id: string;
    display_name: string | null;
    owner_tenant_user_id: string | null;
    created_by: string | null;
  }[]
> {
  return (await admin()`
    SELECT id, pipeline_id, display_name, owner_tenant_user_id, created_by
    FROM awcms_crm_leads WHERE tenant_id = ${TENANT} ORDER BY created_at
  `) as never;
}

const suite = integrationEnabled ? describe : describe.skip;

suite("crm_leads inbound-message intake (Issue #1674, sql/945)", () => {
  beforeAll(async () => {
    savedEnabled = process.env.CRM_LEADS_ENABLED;
    process.env.CRM_LEADS_ENABLED = "true";
    await setupIntegrationDatabase();
  });

  afterAll(async () => {
    if (savedEnabled === undefined) delete process.env.CRM_LEADS_ENABLED;
    else process.env.CRM_LEADS_ENABLED = savedEnabled;

    await teardownIntegrationDatabase();
  });

  beforeEach(async () => {
    await resetDatabase();
    await seedWorld();
  });

  test("the first qualifying message of a started contact creates ONE lead; the event, the audit row and the replay carry no identifier and a second message makes no second lead", async () => {
    await setRule({ enabled: true });

    const contactId = await contact();
    const first = await receipt(contactId);
    const result = await emit(first);

    expect(result.status).toBe("delivered");

    const made = await leads();

    expect(made).toHaveLength(1);
    expect(made[0]).toMatchObject({
      pipeline_id: pipelineId,
      display_name: null,
      owner_tenant_user_id: null,
      created_by: null
    });

    const touches = (await admin()`
      SELECT source_kind, channel_account_id, external_event_id, legal_basis,
             utm_source, landing_path, referrer_host, touch_number
      FROM awcms_crm_lead_source_touches WHERE lead_id = ${made[0]!.id}
    `) as Record<string, unknown>[];

    expect(touches).toEqual([
      {
        source_kind: "inbound_message",
        channel_account_id: ACCOUNT,
        external_event_id: contactId,
        legal_basis: "legitimate_interest",
        utm_source: null,
        landing_path: null,
        referrer_host: null,
        touch_number: 1
      }
    ]);

    const transitions = (await admin()`
      SELECT kind, sequence, from_stage_key, to_stage_key FROM awcms_crm_lead_transitions
      WHERE lead_id = ${made[0]!.id}
    `) as Record<string, unknown>[];

    expect(transitions).toEqual([
      {
        kind: "created",
        sequence: 1,
        from_stage_key: null,
        to_stage_key: "new_lead"
      }
    ]);

    const noContactPoints = (await admin()`
      SELECT count(*)::int AS n FROM awcms_crm_lead_contact_points WHERE lead_id = ${made[0]!.id}
    `) as { n: number }[];
    const noLinks = (await admin()`
      SELECT count(*)::int AS n FROM awcms_contact_link_evidence WHERE tenant_id = ${TENANT}
    `) as { n: number }[];

    expect(noContactPoints[0]!.n).toBe(0);
    expect(noLinks[0]!.n).toBe(0);

    const events = (await admin()`
      SELECT payload FROM awcms_domain_events
      WHERE producer_module = 'crm_leads' AND event_type = 'awcms.crm_leads.lead.created'
        AND aggregate_id = ${made[0]!.id}
    `) as { payload: Record<string, any> }[];

    expect(events).toHaveLength(1);
    expect(events[0]!.payload.source).toMatchObject({
      kind: "inbound_message",
      channelAccountId: ACCOUNT
    });
    // Only a lead from a form names a submission (#2335).
    expect(events[0]!.payload.source).not.toHaveProperty("submissionId");
    expect(events[0]!.payload.contactPointKinds).toEqual([]);

    const audit = (await admin()`
      SELECT actor_tenant_user_id, attributes::text AS attributes FROM awcms_audit_events
      WHERE resource_id = ${made[0]!.id} AND action = 'crm_leads.lead.create'
    `) as { actor_tenant_user_id: string | null; attributes: string }[];

    expect(audit).toHaveLength(1);
    expect(audit[0]!.actor_tenant_user_id).toBeNull();
    expect(audit[0]!.attributes).toContain('"intake": "inbound_message"');

    const text = JSON.stringify([events, audit, touches]).toLowerCase();

    expect(text).not.toContain(SECRET_NAME.toLowerCase());

    // A replay of the first message and a SECOND message of the same contact.
    expect((await emit(first)).status).toBe("delivered");
    expect((await emit(await receipt(contactId))).status).toBe("delivered");
    expect(await leads()).toHaveLength(1);

    // Another contact of the same account is another lead.
    expect((await emit(await receipt(await contact()))).status).toBe(
      "delivered"
    );
    expect(await leads()).toHaveLength(2);
  });

  test("no rule, a disabled rule, another account's rule, a /start, a membership update, a forged event, an unbacked message, a stopped, blocked or erased contact and the module switch off create nothing (and are still delivered)", async () => {
    const started = await contact();

    await setRule(null);
    expect((await emit(await receipt(started))).status).toBe("delivered");

    await setRule({ enabled: false });
    expect((await emit(await receipt(started))).status).toBe("delivered");

    await setRule({ enabled: true, account: OTHER_ACCOUNT });
    expect((await emit(await receipt(started))).status).toBe("delivered");

    await setRule({ enabled: true });

    // A /start and a membership update, even with a receipt behind them.
    expect(
      (
        await emit(await receipt(started, { kind: "command" }), {
          eventKind: "command"
        })
      ).status
    ).toBe("delivered");
    expect(
      (
        await emit(await receipt(started, { kind: "membership" }), {
          eventKind: "membership"
        })
      ).status
    ).toBe("delivered");

    // A forged producer, and a message the ledger does not hold.
    expect(
      (await emit(await receipt(started), { producer: "omnichannel_inbox" }))
        .status
    ).toBe("delivered");
    expect((await emit(await receipt(started, { seed: false }))).status).toBe(
      "delivered"
    );

    // A receipt the ingest wrote for an ignored update (a stopped contact's) is
    // not a message that was published.
    expect(
      (await emit(await receipt(started, { outcome: "ignored" }))).status
    ).toBe("delivered");

    for (const state of ["stopped", "blocked", "ended"] as const) {
      expect(
        (await emit(await receipt(await contact(state)))).status,
        state
      ).toBe("delivered");
    }

    await admin()`UPDATE awcms_crm_leads_settings SET enabled = false WHERE tenant_id = ${TENANT}`;
    expect((await emit(await receipt(started))).status).toBe("delivered");

    expect(await leads()).toHaveLength(0);
  });

  test("a contact that stops BEFORE its message is processed creates nothing, finally; a started one still does", async () => {
    await setRule({ enabled: true });

    const contactId = await contact();
    const message = await receipt(contactId);

    await admin()`
      UPDATE awcms_telegram_engagement_contacts
      SET state = 'stopped', stopped_at = now() WHERE id = ${contactId}
    `;
    expect((await emit(message)).status).toBe("delivered");
    expect(await leads()).toHaveLength(0);

    // The skip is final: the contact starting again does not replay the event.
    await admin()`
      UPDATE awcms_telegram_engagement_contacts
      SET state = 'started', stopped_at = NULL WHERE id = ${contactId}
    `;
    expect(await leads()).toHaveLength(0);

    // A NEW message of the same contact is a new decision.
    expect((await emit(await receipt(contactId))).status).toBe("delivered");
    expect(await leads()).toHaveLength(1);
  });

  test("a message received BEFORE the rule was enabled never becomes a lead; one received after does (no backfill)", async () => {
    const contactId = await contact();
    const old = await receipt(contactId, {
      receivedAt: new Date(Date.now() - 3_600_000)
    });

    await setRule({ enabled: true });

    const fresh = await receipt(contactId);

    expect((await emit(old)).status).toBe("delivered");
    expect(await leads()).toHaveLength(0);
    expect((await emit(fresh)).status).toBe("delivered");
    expect(await leads()).toHaveLength(1);

    // Switching the rule off and on again moves the line.
    await admin()`UPDATE awcms_crm_lead_intake_rules SET enabled = false WHERE tenant_id = ${TENANT}`;

    const another = await contact();
    const meanwhile = await receipt(another, {
      receivedAt: new Date(Date.now() - 1_000)
    });

    await admin()`UPDATE awcms_crm_lead_intake_rules SET enabled = true WHERE tenant_id = ${TENANT}`;

    expect((await emit(meanwhile)).status).toBe("delivered");
    expect(await leads()).toHaveLength(1);
  });

  test("what the event or a caller says about the message is not stored: the touch is filed from the receipt and the rule", async () => {
    await setRule({ enabled: true, basis: "contract_steps" });

    const contactId = await contact();
    // The instant is the receipt's (after the rule was enabled), not the event's.
    const receivedAt = new Date(Date.now() + 120_000);
    const message = await receipt(contactId, {
      receivedAt
    });

    await emit(message, {
      extra: {
        occurredAt: new Date(Date.now() - 3_600_000).toISOString(),
        legalBasis: "consent",
        username: "privatename",
        text: SECRET_NAME
      }
    });

    const touches = (await admin()`
      SELECT legal_basis, occurred_at, channel_account_id, external_event_id
      FROM awcms_crm_lead_source_touches WHERE external_event_id = ${contactId}
    `) as Record<string, any>[];

    expect(touches).toHaveLength(1);
    expect(touches[0]).toMatchObject({
      legal_basis: "contract_steps",
      channel_account_id: ACCOUNT
    });
    expect(new Date(touches[0]!.occurred_at).getTime()).toBe(
      receivedAt.getTime()
    );

    // A caller cannot name the instant, the legal basis or the pipeline: the
    // six-argument shape does not exist (PostgreSQL 42883, undefined function).
    await expect(
      withTenantOrThrow(
        worker(),
        TENANT,
        (tx) =>
          tx`SELECT * FROM awcms_crm_lead_inbound_intake(${TENANT}::uuid, ${ACCOUNT}::uuid,
             ${contactId}::uuid, ${message.updateId}::bigint, now(), 'consent')`
      )
    ).rejects.toMatchObject({ errno: "42883" });
  });

  /** A row of the consent ledger, in order (the ledger orders by its own identity). */
  async function consent(
    contactId: string,
    purpose: "support" | "marketing" | "transactional",
    action: "opt_in" | "opt_out",
    method: string
  ): Promise<void> {
    await admin()`
      INSERT INTO awcms_telegram_engagement_consents
        (tenant_id, contact_id, purpose, action, method, notice_version, occurred_at)
      VALUES (${TENANT}, ${contactId}, ${purpose}, ${action}, ${method},
              ${action === "opt_in" && method === "consent_button" ? "v1" : null}, now())
    `;
  }

  test("a started contact with ANY opt-out in the consent ledger gets no lead (a consent-button withdrawal of one purpose is enough); a later opt-in of that purpose lifts it", async () => {
    await setRule({ enabled: true });

    const contactId = await contact();

    // /start grants support; the contact then withdraws MARKETING through the button.
    await consent(contactId, "support", "opt_in", "start_command");
    await consent(contactId, "marketing", "opt_in", "consent_button");
    await consent(contactId, "marketing", "opt_out", "withdraw_button");

    expect((await emit(await receipt(contactId))).status).toBe("delivered");
    expect(await leads()).toHaveLength(0);

    // The skip is final for that message; the contact opts marketing in again and
    // the NEXT qualifying message makes the lead.
    await consent(contactId, "marketing", "opt_in", "consent_button");
    expect((await emit(await receipt(contactId))).status).toBe("delivered");
    expect(await leads()).toHaveLength(1);
  });

  test("the inline opt-out read agrees with the sql/972 port on every ledger state", async () => {
    await setRule({ enabled: true });

    type Step = [
      "support" | "marketing" | "transactional",
      "opt_in" | "opt_out",
      string
    ];
    const states: { name: string; steps: Step[] }[] = [
      { name: "no row", steps: [] },
      {
        name: "support opt-in only",
        steps: [["support", "opt_in", "start_command"]]
      },
      {
        name: "marketing opt-out",
        steps: [
          ["support", "opt_in", "start_command"],
          ["marketing", "opt_out", "withdraw_button"]
        ]
      },
      {
        name: "transactional opt-out then opt-in",
        steps: [
          ["transactional", "opt_out", "withdraw_button"],
          ["transactional", "opt_in", "consent_button"]
        ]
      },
      {
        name: "support opt-out then marketing opt-in (support still out)",
        steps: [
          ["support", "opt_out", "stop_command"],
          ["marketing", "opt_in", "consent_button"]
        ]
      },
      {
        name: "opt-in, opt-out, opt-in of one purpose",
        steps: [
          ["marketing", "opt_in", "consent_button"],
          ["marketing", "opt_out", "withdraw_button"],
          ["marketing", "opt_in", "consent_button"]
        ]
      }
    ];

    for (const state of states) {
      const contactId = await contact();

      for (const [purpose, action, method] of state.steps) {
        await consent(contactId, purpose, action, method);
      }

      const message = await receipt(contactId);
      const answers = await withTenantOrThrow(worker(), TENANT, async (tx) => ({
        port: (
          (await tx`SELECT awcms_telegram_engagement_contact_opted_out(
              ${TENANT}::uuid, ${ACCOUNT}::uuid, ${contactId}::text) AS blocked`) as {
            blocked: boolean;
          }[]
        )[0]!.blocked,
        writer: (
          (await tx`SELECT o_outcome FROM awcms_crm_lead_inbound_intake(
              ${TENANT}::uuid, ${ACCOUNT}::uuid, ${contactId}::uuid, ${message.updateId}::bigint)`) as {
            o_outcome: string;
          }[]
        )[0]!.o_outcome
      }));

      expect(answers.writer === "opted_out", state.name).toBe(answers.port);
      expect(
        answers.writer === "opted_out" || answers.writer === "created"
      ).toBe(true);
    }
  });

  test("the lead history returns the contact reference of an inbound touch MASKED; the key stays in the table", async () => {
    await setRule({ enabled: true });

    const contactId = await contact();

    await emit(await receipt(contactId));

    const [made] = await leads();
    const history = await withTenantOrThrow(getRuntimeSql(), TENANT, (tx) =>
      fetchLeadHistory(tx, TENANT, made!.id)
    );
    const key = history.touches[0]!.externalEventId as string;

    expect(history.touches).toHaveLength(1);
    expect(history.touches[0]!.sourceKind).toBe("inbound_message");
    expect(key).toBe(
      `${"*".repeat(contactId.length - 4)}${contactId.slice(-4)}`
    );
    expect(JSON.stringify(history)).not.toContain(contactId);

    const stored = (await admin()`
      SELECT external_event_id FROM awcms_crm_lead_source_touches WHERE lead_id = ${made!.id}
    `) as { external_event_id: string }[];

    expect(stored[0]!.external_event_id).toBe(contactId);
  });

  test("the module switched off for the tenant in Module Management creates nothing, and back on it does", async () => {
    await setRule({ enabled: true });
    await admin()`
      INSERT INTO awcms_modules (module_key, module_name)
      VALUES ('crm_leads', 'CRM leads') ON CONFLICT (module_key) DO NOTHING
    `;
    await admin()`
      INSERT INTO awcms_tenant_modules (tenant_id, module_key, enabled)
      VALUES (${TENANT}, 'crm_leads', false)
    `;

    expect((await emit(await receipt(await contact()))).status).toBe(
      "delivered"
    );
    expect(await leads()).toHaveLength(0);

    await admin()`
      UPDATE awcms_tenant_modules SET enabled = true
      WHERE tenant_id = ${TENANT} AND module_key = 'crm_leads'
    `;

    expect((await emit(await receipt(await contact()))).status).toBe(
      "delivered"
    );
    expect(await leads()).toHaveLength(1);
  });

  test("the planner and the database agree on every rule state (parity)", async () => {
    const states: {
      name: string;
      rule: Parameters<typeof setRule>[0];
      kinds: ("message" | "command" | "membership")[];
    }[] = [
      { name: "none", rule: null, kinds: ["message", "command"] },
      {
        name: "disabled",
        rule: { enabled: false },
        kinds: ["message", "command"]
      },
      {
        name: "message",
        rule: { enabled: true },
        kinds: ["message", "command", "membership"]
      },
      {
        name: "other account",
        rule: { enabled: true, account: OTHER_ACCOUNT },
        kinds: ["message"]
      }
    ];

    for (const state of states) {
      await setRule(state.rule);

      const ruleRow = (await admin()`
        SELECT tenant_id, source_ref, pipeline_id, kinds, legal_basis, enabled
        FROM awcms_crm_lead_intake_rules WHERE tenant_id = ${TENANT}
      `) as Record<string, any>[];
      const rule: InboundMessageRule | null = ruleRow[0]
        ? {
            tenantId: ruleRow[0].tenant_id,
            accountId: ruleRow[0].source_ref,
            pipelineId: ruleRow[0].pipeline_id,
            kinds: ruleRow[0].kinds,
            legalBasis: ruleRow[0].legal_basis,
            enabled: ruleRow[0].enabled
          }
        : null;

      for (const kind of state.kinds) {
        const contactId = await contact();
        const message = await receipt(contactId, { kind });
        const before = (await leads()).length;
        const planned = planInboundMessageLead(
          {
            eventType: EVENT_TYPE,
            eventVersion: "1.0",
            producerModule: "telegram_engagement",
            payload: payloadFor(message, kind)
          },
          rule,
          { tenantId: TENANT }
        );

        expect((await emit(message, { eventKind: kind })).status).toBe(
          "delivered"
        );
        expect((await leads()).length - before, `${state.name}/${kind}`).toBe(
          planned.outcome === "create" ? 1 : 0
        );
      }
    }
  });

  test("the lead is shaped like one createLead makes, and the lifecycle count sees it", async () => {
    await setRule({ enabled: true });
    await emit(await receipt(await contact()));

    const [made] = await leads();
    const shape = async (leadId: string) =>
      (await admin()`
        SELECT l.status, l.version, l.stage_key, l.stage_category, l.revision_id,
               (l.stage_entered_at IS NOT NULL) AS clock, l.deleted_at IS NULL AS live,
               (SELECT count(*)::int FROM awcms_crm_lead_source_touches t WHERE t.lead_id = l.id AND t.touch_number = 1) AS first_touches,
               (SELECT count(*)::int FROM awcms_crm_lead_transitions r WHERE r.lead_id = l.id AND r.kind = 'created' AND r.sequence = 1) AS created_transitions,
               (SELECT count(*)::int FROM awcms_crm_lead_contact_points c WHERE c.lead_id = l.id) AS contact_points
        FROM awcms_crm_leads l WHERE l.id = ${leadId}
      `) as Record<string, unknown>[];
    const revision = (await admin()`
      SELECT revision_id FROM awcms_crm_leads WHERE id = ${made!.id}
    `) as { revision_id: string }[];
    // A lead made the application's way (no name, no contact point either), for comparison.
    const other = await admin().begin(async (tx) => {
      await tx`SELECT set_config('app.current_tenant_id', ${TENANT}, true)`;

      const rows = (await tx`
        INSERT INTO awcms_crm_leads (tenant_id, pipeline_id, revision_id, stage_key, stage_category, created_by)
        VALUES (${TENANT}, ${pipelineId}, ${revision[0]!.revision_id}, 'new_lead', 'new', ${userId})
        RETURNING id
      `) as { id: string }[];

      await tx`
        INSERT INTO awcms_crm_lead_source_touches (tenant_id, lead_id, touch_number, source_kind, legal_basis, occurred_at)
        VALUES (${TENANT}, ${rows[0]!.id}, 1, 'manual', 'not_stated', now())
      `;
      await tx`
        INSERT INTO awcms_crm_lead_transitions (tenant_id, lead_id, sequence, kind, pipeline_id, revision_id, to_stage_key, to_category, occurred_at)
        VALUES (${TENANT}, ${rows[0]!.id}, 1, 'created', ${pipelineId}, ${revision[0]!.revision_id}, 'new_lead', 'new', now())
      `;

      return rows;
    });

    expect(await shape(made!.id)).toEqual(await shape(other[0]!.id));

    const counted = await withTenantOrThrow(
      worker(),
      TENANT,
      async (tx) =>
        (await tx`
        SELECT awcms_crm_leads_lifecycle_eligible_count('awcms_crm_leads', ${TENANT}::uuid, now() + interval '100 years') AS n
      `) as { n: number }[]
    );

    expect(Number(counted[0]!.n)).toBe(2);
  });

  test("the worker cannot INSERT a lead or read a rule, and the function refuses another tenant", async () => {
    await setRule({ enabled: true });

    const message = await receipt(await contact());
    const revision = (await admin()`
      SELECT id FROM awcms_crm_pipeline_revisions WHERE tenant_id = ${TENANT}
    `) as { id: string }[];

    await expect(
      withTenantOrThrow(
        worker(),
        TENANT,
        (tx) =>
          tx`INSERT INTO awcms_crm_leads (tenant_id, pipeline_id, revision_id, stage_key, stage_category)
           VALUES (${TENANT}, ${pipelineId}, ${revision[0]!.id}, 'new_lead', 'new')`
      )
    ).rejects.toThrow();
    await expect(
      withTenantOrThrow(
        worker(),
        TENANT,
        (tx) => tx`SELECT 1 FROM awcms_crm_lead_intake_rules`
      )
    ).rejects.toThrow();
    await expect(
      withTenantOrThrow(
        worker(),
        TENANT,
        (tx) =>
          tx`SELECT * FROM awcms_crm_lead_inbound_intake(${OTHER}::uuid, ${ACCOUNT}::uuid,
             ${message.contactId}::uuid, ${message.updateId}::bigint)`
      )
    ).rejects.toThrow();
    expect(await leads()).toHaveLength(0);
  });

  test("another tenant's receipt, contact and rule are invisible to the function", async () => {
    // The same ids under TENANT's rule but a receipt that belongs to OTHER.
    await setRule({ enabled: true });

    const contactId = crypto.randomUUID();
    const updateId = (updateCounter += 1);

    await admin().begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`
        INSERT INTO awcms_telegram_engagement_contacts
          (id, tenant_id, account_id, contact_hash, chat_ciphertext, masked_label)
        VALUES (${contactId}, ${OTHER}, ${ACCOUNT}, ${`k1:${"1".repeat(64)}`}, 'v2:k1:AAAA:BBBB:CCCC', 'tg-1234')
      `;
      await tx`
        INSERT INTO awcms_telegram_engagement_inbound
          (tenant_id, account_id, endpoint_id, update_id, update_kind, outcome,
           contact_id, privacy_class, payload_hash)
        VALUES (${OTHER}, ${ACCOUNT}, ${crypto.randomUUID()}, ${updateId}, 'message', 'published',
                ${contactId}, 'conversation_meta', ${`sha256:${"d".repeat(64)}`})
      `;
    });

    const rows = await withTenantOrThrow(
      worker(),
      TENANT,
      async (tx) =>
        (await tx`
          SELECT o_outcome FROM awcms_crm_lead_inbound_intake(
            ${TENANT}::uuid, ${ACCOUNT}::uuid, ${contactId}::uuid, ${updateId}::bigint)
        `) as { o_outcome: string }[]
    );

    expect(rows[0]!.o_outcome).toBe("message_not_found");
    expect(await leads()).toHaveLength(0);
  });

  test("the rule table ties the kinds to the source kind, and an enabled rule still needs a legal basis and cannot be deleted", async () => {
    await expect(
      admin()`INSERT INTO awcms_crm_lead_intake_rules (tenant_id, source_kind, source_ref, pipeline_id, kinds, legal_basis)
              VALUES (${TENANT}, 'inbound_message', ${ACCOUNT}, ${pipelineId}, ARRAY['lead'], 'consent')`
    ).rejects.toThrow();
    await expect(
      admin()`INSERT INTO awcms_crm_lead_intake_rules (tenant_id, source_kind, source_ref, pipeline_id, kinds, legal_basis)
              VALUES (${TENANT}, 'inbound_message', ${ACCOUNT}, ${pipelineId}, ARRAY['lead', 'message'], 'consent')`
    ).rejects.toThrow();
    await expect(
      admin()`INSERT INTO awcms_crm_lead_intake_rules (tenant_id, source_kind, source_ref, pipeline_id, kinds, legal_basis)
              VALUES (${TENANT}, 'website_form', ${ACCOUNT}, ${pipelineId}, ARRAY['message'], 'consent')`
    ).rejects.toThrow();
    await expect(
      admin()`INSERT INTO awcms_crm_lead_intake_rules (tenant_id, source_kind, source_ref, pipeline_id, kinds, enabled)
              VALUES (${TENANT}, 'inbound_message', ${ACCOUNT}, ${pipelineId}, ARRAY['message'], true)`
    ).rejects.toThrow();
    await expect(
      admin()`INSERT INTO awcms_crm_lead_intake_rules (tenant_id, source_kind, source_ref, pipeline_id, kinds, legal_basis)
              VALUES (${TENANT}, 'import', ${ACCOUNT}, ${pipelineId}, ARRAY['message'], 'consent')`
    ).rejects.toThrow();

    await setRule({ enabled: false });

    const rows = (await admin()`
      SELECT enabled, enabled_at FROM awcms_crm_lead_intake_rules WHERE tenant_id = ${TENANT}
    `) as { enabled: boolean; enabled_at: Date | null }[];

    expect(rows[0]).toMatchObject({ enabled: false, enabled_at: null });
    await expect(
      withTenantOrThrow(
        getRuntimeSql(),
        TENANT,
        (tx) =>
          tx`DELETE FROM awcms_crm_lead_intake_rules WHERE tenant_id = ${TENANT}`
      )
    ).rejects.toThrow();
  });

  describe("security:readiness pins the writer", () => {
    const sql = () => admin();
    const expectFail = async (
      label: string,
      change: () => Promise<unknown>,
      restore: () => Promise<unknown>
    ) => {
      const clean = await checkCrmLeadWebsiteIntake(sql());

      expect(clean.status, `${label}: baseline ${clean.evidence}`).toBe("pass");

      await change();

      try {
        const result = await checkCrmLeadWebsiteIntake(sql());

        expect(result.status, `${label}: ${result.evidence}`).toBe("fail");
      } finally {
        await restore();
      }

      expect((await checkCrmLeadWebsiteIntake(sql())).status).toBe("pass");
    };

    test("passes on the migrated schema, with both probes actually run", async () => {
      const result = await checkCrmLeadWebsiteIntake(sql());

      expect(result.status, result.evidence).toBe("pass");
      expect(result.evidence).toContain("behaviour probes passed");
      expect(result.evidence).toContain("awcms_crm_lead_inbound_intake");
    });

    test("an edited inbound function body fails the pin (the contact-state rule removed)", async () => {
      const body = (await sql()`
        SELECT pg_get_functiondef(p.oid) AS def FROM pg_proc p
        WHERE p.proname = 'awcms_crm_lead_inbound_intake'
      `) as { def: string }[];
      const original = body[0]!.def;
      const edited = original.replace(
        "IF v_contact_state IS DISTINCT FROM 'started' THEN",
        "IF false THEN"
      );

      expect(edited).not.toBe(original);

      await expectFail(
        "function without the contact-state rule",
        () => sql().unsafe(edited),
        () => sql().unsafe(original)
      );
    });

    test("granting either owner role more than its reviewed columns fails", async () => {
      await expectFail(
        "inbound role reads the contact hash",
        () =>
          sql()`GRANT SELECT (contact_hash) ON awcms_telegram_engagement_contacts TO awcms_crm_lead_inbound_intaker`,
        () =>
          sql()`REVOKE SELECT (contact_hash) ON awcms_telegram_engagement_contacts FROM awcms_crm_lead_inbound_intaker`
      );
      await expectFail(
        "inbound role reads the payload hash",
        () =>
          sql()`GRANT SELECT (payload_hash) ON awcms_telegram_engagement_inbound TO awcms_crm_lead_inbound_intaker`,
        () =>
          sql()`REVOKE SELECT (payload_hash) ON awcms_telegram_engagement_inbound FROM awcms_crm_lead_inbound_intaker`
      );
      await expectFail(
        "inbound role may write a utm column",
        () =>
          sql()`GRANT INSERT (utm_source) ON awcms_crm_lead_source_touches TO awcms_crm_lead_inbound_intaker`,
        () =>
          sql()`REVOKE INSERT (utm_source) ON awcms_crm_lead_source_touches FROM awcms_crm_lead_inbound_intaker`
      );
      // The website role never reads a Telegram table (it ends sql/945 with
      // exactly its pre-945 privileges).
      await expectFail(
        "website role reads the Telegram contacts",
        () =>
          sql()`GRANT SELECT (id) ON awcms_telegram_engagement_contacts TO awcms_crm_lead_intaker`,
        () =>
          sql()`REVOKE SELECT (id) ON awcms_telegram_engagement_contacts FROM awcms_crm_lead_intaker`
      );
      await expectFail(
        "inbound role reads the website submissions",
        () =>
          sql()`GRANT SELECT (id) ON awcms_engagement_submissions TO awcms_crm_lead_inbound_intaker`,
        () =>
          sql()`REVOKE SELECT (id) ON awcms_engagement_submissions FROM awcms_crm_lead_inbound_intaker`
      );
    });

    test("the inbound role must stay NOLOGIN, memberless and without bypass", async () => {
      await expectFail(
        "inbound role can log in",
        () => sql()`ALTER ROLE awcms_crm_lead_inbound_intaker LOGIN`,
        () => sql()`ALTER ROLE awcms_crm_lead_inbound_intaker NOLOGIN`
      );
      await expectFail(
        "inbound role has a member",
        () =>
          sql()`GRANT awcms_crm_lead_inbound_intaker TO awcms_crm_lead_consistency`,
        () =>
          sql()`REVOKE awcms_crm_lead_inbound_intaker FROM awcms_crm_lead_consistency`
      );
    });

    test("weakening a floor of the inbound role fails", async () => {
      const policy =
        "awcms_crm_lead_source_touches_inbound_intaker_floor_insert";
      const original = (await sql()`
        SELECT pg_get_expr(p.polwithcheck, p.polrelid) AS expression
        FROM pg_policy p WHERE p.polname = ${policy}
      `) as { expression: string }[];
      const create = (check: string) =>
        sql().unsafe(
          `DROP POLICY ${policy} ON awcms_crm_lead_source_touches;
           CREATE POLICY ${policy} ON awcms_crm_lead_source_touches AS RESTRICTIVE
             FOR INSERT TO awcms_crm_lead_inbound_intaker WITH CHECK (${check})`
        );

      await expectFail(
        "inbound touch floor admits anything",
        () => create("true"),
        () => create(original[0]!.expression)
      );
    });

    test("widening the WEBSITE role's touch floor to the inbound kind fails (sql/945 leaves it website-only)", async () => {
      const policy = "awcms_crm_lead_source_touches_intaker_floor_select";
      const create = (check: string) =>
        sql().unsafe(
          `DROP POLICY ${policy} ON awcms_crm_lead_source_touches;
           CREATE POLICY ${policy} ON awcms_crm_lead_source_touches AS RESTRICTIVE
             FOR SELECT TO awcms_crm_lead_intaker USING (${check})`
        );

      await expectFail(
        "website touch floor admits inbound_message",
        () => create("source_kind IN ('website_form', 'inbound_message')"),
        () => create("source_kind = 'website_form'")
      );
    });

    test("each owner role writes and reads its own kind only, even when both rules are enabled", async () => {
      await setRule({ enabled: true });
      // A website rule for another source, enabled in the same tenant and
      // pipeline: the website role's lead floor is satisfied.
      await admin()`
        INSERT INTO awcms_crm_lead_intake_rules
          (tenant_id, source_kind, source_ref, pipeline_id, kinds, legal_basis, enabled)
        VALUES (${TENANT}, 'website_form', ${OTHER_ACCOUNT}, ${pipelineId}, ARRAY['lead'], 'consent', true)
      `;

      const revision = (await admin()`
        SELECT id FROM awcms_crm_pipeline_revisions WHERE tenant_id = ${TENANT}
      `) as { id: string }[];
      // Runs `fn` as `role` in a transaction that is always rolled back.
      const attempt = async (
        role: string,
        fn: (tx: Bun.SQL) => Promise<unknown>
      ): Promise<boolean> => {
        const rollback = new Error("rollback");
        let ok = true;

        try {
          await admin().begin(async (tx) => {
            await tx`SELECT set_config('app.current_tenant_id', ${TENANT}, true)`;
            await tx`SELECT set_config('role', ${role}, true)`;

            try {
              await tx.savepoint(async (sp) => {
                await fn(sp);
              });
            } catch {
              ok = false;
            }

            throw rollback;
          });
        } catch (error) {
          if (error !== rollback) throw error;
        }

        return ok;
      };
      // No RETURNING: it would apply the (RESTRICTIVE, false) SELECT floor to the
      // new row, and the id is ours to choose anyway.
      const lead = async (sp: Bun.SQL) => {
        const id = crypto.randomUUID();

        await sp`INSERT INTO awcms_crm_leads (id, tenant_id, pipeline_id, revision_id, stage_key, stage_category)
                 VALUES (${id}, ${TENANT}, ${pipelineId}, ${revision[0]!.id}, 'new_lead', 'new')`;

        return id;
      };
      const filing = (
        role: string,
        kind: "website_form" | "inbound_message",
        account: string
      ) =>
        attempt(role, async (sp) => {
          const id = await lead(sp);

          await sp`INSERT INTO awcms_crm_lead_source_touches
                   (tenant_id, lead_id, touch_number, source_kind, channel_account_id, external_event_id, legal_basis, occurred_at)
                   VALUES (${TENANT}, ${id}, 1, ${kind}, ${account},
                           'x-cross-1', ${kind === "inbound_message" ? "legitimate_interest" : "consent"}, now())`;
        });

      // Positive controls: each role files its own kind under its own rule.
      expect(
        await filing(
          "awcms_crm_lead_inbound_intaker",
          "inbound_message",
          ACCOUNT
        )
      ).toBe(true);
      expect(
        await filing("awcms_crm_lead_intaker", "website_form", OTHER_ACCOUNT)
      ).toBe(true);

      // Neither files the other's kind, whichever source it names.
      for (const account of [ACCOUNT, OTHER_ACCOUNT]) {
        expect(
          await filing(
            "awcms_crm_lead_inbound_intaker",
            "website_form",
            account
          ),
          `inbound role / website touch / ${account}`
        ).toBe(false);
        expect(
          await filing("awcms_crm_lead_intaker", "inbound_message", account),
          `website role / inbound touch / ${account}`
        ).toBe(false);
      }

      // Neither reads the other kind's source tables.
      expect(
        await attempt(
          "awcms_crm_lead_intaker",
          (sp) => sp`SELECT 1 FROM awcms_telegram_engagement_inbound LIMIT 1`
        )
      ).toBe(false);
      expect(
        await attempt(
          "awcms_crm_lead_intaker",
          (sp) => sp`SELECT 1 FROM awcms_telegram_engagement_contacts LIMIT 1`
        )
      ).toBe(false);
      expect(
        await attempt(
          "awcms_crm_lead_inbound_intaker",
          (sp) => sp`SELECT 1 FROM awcms_engagement_submissions LIMIT 1`
        )
      ).toBe(false);
      // Each can read its own (positive controls).
      expect(
        await attempt(
          "awcms_crm_lead_inbound_intaker",
          (sp) => sp`SELECT 1 FROM awcms_telegram_engagement_inbound LIMIT 1`
        )
      ).toBe(true);
      expect(
        await attempt(
          "awcms_crm_lead_intaker",
          (sp) => sp`SELECT 1 FROM awcms_engagement_submissions LIMIT 1`
        )
      ).toBe(true);

      // Neither reads a lead.
      for (const role of [
        "awcms_crm_lead_inbound_intaker",
        "awcms_crm_lead_intaker"
      ]) {
        expect(
          await attempt(role, async (sp) => {
            const rows =
              (await sp`SELECT id FROM awcms_crm_leads`) as unknown[];

            if (rows.length > 0) throw new Error("a lead is visible");
          }),
          role
        ).toBe(true);
      }
    });

    test("the dispatcher's COMMIT of an inbound lead runs the consistency guard (sql/721) and is not affected by the writer's role", async () => {
      await setRule({ enabled: true });

      const message = await receipt(await contact());

      expect((await emit(message)).status).toBe("delivered");
      expect(await leads()).toHaveLength(1);

      // The guard is still the definer of sql/721 and still refuses a violation
      // under another tenant's setting at commit.
      const guard = (await admin()`
        SELECT pg_get_userbyid(p.proowner) AS owner, p.prosecdef AS definer
        FROM pg_proc p WHERE p.proname = 'awcms_crm_leads_conversion_consistency_guard'
      `) as { owner: string; definer: boolean }[];

      expect(guard[0]).toEqual({
        owner: "awcms_crm_lead_consistency",
        definer: true
      });
    });

    test("a worker write on the lead tables fails", async () => {
      await expectFail(
        "worker can insert leads",
        () => sql()`GRANT INSERT ON awcms_crm_leads TO awcms_worker`,
        () => sql()`REVOKE INSERT ON awcms_crm_leads FROM awcms_worker`
      );
    });
  });
});
