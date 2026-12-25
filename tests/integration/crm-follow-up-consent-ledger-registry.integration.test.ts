/**
 * An opt-out in ANY registered consent ledger holds a follow-up cadence, not
 * only one in Telegram's (Issue #2325, ADR-0187 amendment of 26 December 2026,
 * `sql/1020`).
 *
 * A module of the app that owns a consent ledger registers one read function in
 * `awcms_crm_follow_up_consent_ledgers`, in its own migration. This suite plays
 * such a module: a test ledger, its NOLOGIN owner and its definer function,
 * created here and dropped afterwards. No upstream file or function is edited
 * for it, which is the point.
 *
 *   * the hold, the stop predicate, the insert guard and the dispatch re-check
 *     all see the opt-out, and a later opt-in lifts it;
 *   * a ledger that cannot answer (dropped, changed, NULL, an empty registry)
 *     fails loudly and creates nothing;
 *   * a function that breaks the contract cannot be registered;
 *   * the runtime roles can read the registry and never write it;
 *   * the audit row of a stop names the module that called the port.
 *
 * Runs as the real `awcms_worker` role. Gated on `DATABASE_URL`.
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
import { createCrmLeadPortAdapter } from "../../src/modules/crm-leads/application/crm-lead-port-adapter";
import { createCrmFollowUpStopPortAdapter } from "../../src/modules/crm-follow-up/application/contact-stop";
import { runFollowUpDispatchPass } from "../../src/modules/crm-follow-up/application/follow-up-dispatch";
import { handleLeadSignal } from "../../src/modules/crm-follow-up/application/lead-event-consumer";
import { createRule } from "../../src/modules/crm-follow-up/application/rule-directory";
import { appendDomainEvent } from "../../src/modules/domain-event-runtime/application/append-domain-event";
import { createEmailWorkflowNotificationAdapter } from "../../src/modules/email/application/workflow-notification-port-adapter";
import { DEFAULT_EMAIL_TEMPLATES } from "../../src/modules/email/domain/email-default-templates";

setDefaultTimeout(120_000);

const TENANT = "a2325000-0000-4000-8000-00000000000a";
const OTHER_TENANT = "a2325000-0000-4000-8000-00000000000b";
const ACCOUNT = "a2325000-0000-4000-8000-0000000000c1";
const TELEGRAM_ACCOUNT = "a2325000-0000-4000-8000-0000000000c2";
const REGISTRY = "awcms_crm_follow_up_consent_ledgers";
const MODULE = "test_messaging";
const LEDGER_FUNCTION = "test_messaging_contact_opted_out";
const LEDGER_OWNER = "awcms_test_messaging_reader";
const SIGNATURE = "(uuid, uuid, text)";
const PURPOSES = ["support", "marketing", "transactional"] as const;

const admin = () => getAdminSql();
const worker = () => getWorkerRoleSql();
const leadPort = createCrmLeadPortAdapter();
const stopPort = createCrmFollowUpStopPortAdapter({ leadPort });
const emailPort = createEmailWorkflowNotificationAdapter();

let savedEnabled: string | undefined;

/** The module's read function: the latest row of each purpose decides. */
function ledgerFunctionSql(
  over: { name?: string; body?: string; attributes?: string } = {}
): string {
  return `
    CREATE OR REPLACE FUNCTION ${over.name ?? LEDGER_FUNCTION}(
      p_tenant_id uuid, p_account_id uuid, p_contact_ref text)
    RETURNS boolean LANGUAGE plpgsql
    ${over.attributes ?? "STABLE SECURITY DEFINER SET search_path = public, pg_temp"}
    AS $f$ BEGIN ${
      over.body ??
      `RETURN COALESCE((
         SELECT bool_or(latest.action = 'opt_out') FROM (
           SELECT DISTINCT ON (c.purpose) c.action
             FROM test_messaging_consents c
            WHERE c.tenant_id = p_tenant_id
              AND c.account_id = p_account_id
              AND c.contact_ref = p_contact_ref
            ORDER BY c.purpose, c.seq DESC) latest), false);`
    } END $f$`;
}

async function installFunction(
  over: Parameters<typeof ledgerFunctionSql>[0] = {}
): Promise<void> {
  const signature = `${over.name ?? LEDGER_FUNCTION}${SIGNATURE}`;

  await admin().unsafe(ledgerFunctionSql(over));
  await admin().unsafe(`REVOKE ALL ON FUNCTION ${signature} FROM PUBLIC`);
  await admin().unsafe(`ALTER FUNCTION ${signature} OWNER TO ${LEDGER_OWNER}`);
  await admin().unsafe(
    `GRANT EXECUTE ON FUNCTION ${signature} TO awcms_app, awcms_worker`
  );
}

/** Red phase only: without the registry nothing can be registered. */
async function registryExists(): Promise<boolean> {
  const rows = (await admin()`
    SELECT to_regclass(${REGISTRY}) IS NOT NULL AS present
  `) as { present: boolean }[];

  return rows[0]!.present;
}

async function register(
  moduleKey = MODULE,
  functionName = LEDGER_FUNCTION
): Promise<void> {
  if (!(await registryExists())) return;

  await admin().unsafe(
    `INSERT INTO ${REGISTRY} (module_key, function_name) VALUES ($1, $2)`,
    [moduleKey, functionName]
  );
}

async function unregisterTestLedgers(): Promise<void> {
  if (!(await registryExists())) return;

  await admin().unsafe(
    `DELETE FROM ${REGISTRY} WHERE module_key <> 'telegram_engagement'`
  );
}

async function record(
  contact: string,
  purpose: string,
  action: "opt_in" | "opt_out",
  tenantId = TENANT
): Promise<void> {
  await admin()`
    INSERT INTO test_messaging_consents
      (tenant_id, account_id, contact_ref, purpose, action)
    VALUES (${tenantId}, ${ACCOUNT}, ${contact}, ${purpose}, ${action})
  `;
}

async function seedStaff(tenantId: string): Promise<string> {
  const tag = crypto.randomUUID().slice(0, 8);
  const profile = (await admin()`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${tenantId}, 'person', ${`Staff ${tag}`}) RETURNING id
  `) as { id: string }[];
  const identity = (await admin()`
    INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${tenantId}, ${profile[0]!.id}, ${`${tag}@example.com`}, 'x') RETURNING id
  `) as { id: string }[];
  const user = (await admin()`
    INSERT INTO awcms_tenant_users (tenant_id, identity_id)
    VALUES (${tenantId}, ${identity[0]!.id}) RETURNING id
  `) as { id: string }[];

  await grantTasksReadTenantWide(admin(), tenantId, user[0]!.id);

  return user[0]!.id;
}

async function seedPipeline(actor: string) {
  return admin().begin(async (tx) => {
    await tx`SET LOCAL session_replication_role = replica`;

    const pipeline = (await tx`
      INSERT INTO awcms_crm_pipelines (tenant_id, code, name, current_revision_number)
      VALUES (${TENANT}, 'pipe', 'Pipeline', 1) RETURNING id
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

const suite = integrationEnabled ? describe : describe.skip;

suite("an opt-out in any registered consent ledger (#2325)", () => {
  let owner = "";
  let pipe = { pipelineId: "", revisionId: "" };

  beforeAll(async () => {
    savedEnabled = process.env.CRM_FOLLOW_UP_ENABLED;
    process.env.CRM_FOLLOW_UP_ENABLED = "true";
    await setupIntegrationDatabase();
    await admin().unsafe(`
      DO $$ BEGIN
        IF to_regrole('${LEDGER_OWNER}') IS NULL THEN
          CREATE ROLE ${LEDGER_OWNER} NOLOGIN NOSUPERUSER NOBYPASSRLS;
        END IF;
      END $$;
      CREATE TABLE IF NOT EXISTS test_messaging_consents (
        seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        tenant_id uuid NOT NULL, account_id uuid NOT NULL,
        contact_ref text NOT NULL, purpose text NOT NULL, action text NOT NULL);
      REVOKE ALL ON test_messaging_consents FROM awcms_app;
      GRANT USAGE ON SCHEMA public TO ${LEDGER_OWNER};
      GRANT SELECT ON test_messaging_consents TO ${LEDGER_OWNER};
    `);
  });

  afterAll(async () => {
    if (savedEnabled === undefined) delete process.env.CRM_FOLLOW_UP_ENABLED;
    else process.env.CRM_FOLLOW_UP_ENABLED = savedEnabled;

    await unregisterTestLedgers();
    await admin().unsafe(`
      DROP TABLE IF EXISTS test_messaging_consents;
      DROP OWNED BY ${LEDGER_OWNER};
      DROP ROLE ${LEDGER_OWNER};
    `);
    await teardownIntegrationDatabase();
  });

  beforeEach(async () => {
    expect(workerRoleActivated).toBe(true);
    await resetDatabase();
    await unregisterTestLedgers();
    await admin()`DELETE FROM test_messaging_consents`;
    await installFunction();
    await register();
    await admin()`
      INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
      VALUES (${TENANT}, 'ledger-a', 'Ledger A'),
             (${OTHER_TENANT}, 'ledger-b', 'Ledger B')
    `;
    owner = await seedStaff(TENANT);
    await admin()`
      INSERT INTO awcms_crm_follow_up_settings (tenant_id, enabled)
      VALUES (${TENANT}, true)
    `;

    for (const template of DEFAULT_EMAIL_TEMPLATES.filter((entry) =>
      entry.templateKey.startsWith("crm.follow_up_")
    )) {
      await admin()`
        INSERT INTO awcms_email_templates
          (tenant_id, template_key, name, subject_template, text_body_template,
           created_by, updated_by)
        VALUES (${TENANT}, ${template.templateKey}, ${template.name},
                ${template.subjectTemplate}, ${template.textBodyTemplate},
                ${owner}, ${owner})
      `;
    }

    pipe = await seedPipeline(owner);

    const rule = await withTenantOrThrow(getRuntimeSql(), TENANT, (tx) =>
      createRule(tx, TENANT, owner, {
        code: "call",
        name: "Call",
        definition: {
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
          calendar: {
            timeZone: "UTC",
            workingDays: [1, 2, 3, 4, 5, 6, 7],
            workStartMinute: 0,
            workEndMinute: 1440,
            holidays: []
          }
        }
      })
    );

    expect(rule.outcome).toBe("created");
  });

  async function newLead(): Promise<string> {
    return admin().begin(async (tx) => {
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
    lead: string,
    contact: string,
    account = ACCOUNT
  ): Promise<void> {
    await admin().begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`
        INSERT INTO awcms_contact_link_evidence
          (tenant_id, lead_id, channel_account_id, contact_ref, method,
           provenance_ref, occurred_at, recorded_by)
        VALUES (${TENANT}, ${lead}, ${account}, ${contact}, 'first_party_form',
                'form:1', now(), ${owner})
      `;
    });
  }

  /** A contact reference that is NOT a uuid: Telegram's ledger knows no such contact. */
  const newContact = () => `msisdn:${crypto.randomUUID().slice(0, 12)}`;

  async function linkedLead(contact = newContact()) {
    const lead = await newLead();

    await link(lead, contact);

    return { lead, contact };
  }

  /** The lead event that would start a cadence, handled as the worker. */
  async function triggerCadence(lead: string): Promise<void> {
    const payload = {
      leadId: lead,
      pipelineId: crypto.randomUUID(),
      revisionId: crypto.randomUUID(),
      stageKey: "new",
      stageCategory: "new",
      ownerTenantUserId: owner,
      occurredAt: new Date().toISOString(),
      recordedAt: new Date().toISOString()
    };
    const appended = await withTenantOrThrow(getRuntimeSql(), TENANT, (tx) =>
      appendDomainEvent(tx, TENANT, {
        eventType: "awcms.crm_leads.lead.created",
        eventVersion: "1.0",
        aggregateType: "crm_leads.lead",
        aggregateId: lead,
        producerModule: "crm_leads",
        payload
      })
    );

    await withTenantOrThrow(worker(), TENANT, (tx) =>
      handleLeadSignal(tx, TENANT, {
        id: appended.eventId,
        eventType: "awcms.crm_leads.lead.created",
        eventVersion: "1.0",
        aggregateType: "crm_leads.lead",
        aggregateId: lead,
        orderKey: `crm_leads.lead:${lead}`,
        correlationId: null,
        causationId: null,
        producerModule: "crm_leads",
        eventSequence: String(appended.eventSequence),
        payload,
        occurredAt: new Date(),
        recordedAt: new Date()
      })
    );
  }

  async function taskStatuses(lead: string): Promise<string[]> {
    const rows = (await admin()`
      SELECT status FROM awcms_crm_follow_up_tasks
      WHERE tenant_id = ${TENANT} AND lead_id = ${lead} ORDER BY created_at, id
    `) as { status: string }[];

    return rows.map((row) => row.status);
  }

  async function audits(action: string) {
    const rows = (await admin()`
      SELECT severity, attributes::text AS attributes, message
      FROM awcms_audit_events WHERE action = ${action}
    `) as { severity: string; attributes: string; message: string }[];

    return rows;
  }

  function stopRequest(contact: string, producerModule?: string) {
    return {
      channelAccountId: ACCOUNT,
      contactRef: contact,
      kind: "consent_withdrawn" as const,
      sourceEventId: crypto.randomUUID(),
      sourceSequence: "9000000000000000000",
      occurredAt: new Date(),
      ...(producerModule === undefined ? {} : { producerModule })
    };
  }

  const recordStop = (contact: string, producerModule?: string) =>
    withTenantOrThrow(worker(), TENANT, (tx) =>
      stopPort.recordContactStop(
        tx,
        TENANT,
        stopRequest(contact, producerModule)
      )
    );

  const dispatch = () =>
    withTenantOrThrow(worker(), TENANT, (tx) =>
      runFollowUpDispatchPass(
        tx,
        TENANT,
        emailPort,
        { leadPort },
        new Date(Date.now() + 60_000)
      )
    );

  const optedOut = (lead: string) =>
    withTenantOrThrow(worker(), TENANT, async (tx) => {
      const rows = (await tx`
        SELECT awcms_crm_follow_up_contact_opted_out(
          ${TENANT}::uuid, ${lead}::uuid) AS held
      `) as { held: boolean }[];

      return rows[0]!.held;
    });

  describe("the hold", () => {
    for (const purpose of PURPOSES) {
      test(`an opt-out of ${purpose} in the module's ledger holds the cadence: no task, and one warning audit row without the contact`, async () => {
        const { lead, contact } = await linkedLead();

        await record(contact, purpose, "opt_out");
        await triggerCadence(lead);

        expect(await taskStatuses(lead)).toEqual([]);

        const held = await audits("crm_follow_up.cadence.held");

        expect(held).toHaveLength(1);
        expect(held[0]!.severity).toBe("warning");
        expect(held[0]!.attributes + held[0]!.message).not.toContain(contact);
      });
    }

    test("an opt-in that leaves a purpose opted out still holds; one that leaves none lets the next cadence start", async () => {
      const { lead, contact } = await linkedLead();

      await record(contact, "marketing", "opt_out");
      await record(contact, "support", "opt_out");
      await record(contact, "marketing", "opt_in");
      await triggerCadence(lead);
      expect(await taskStatuses(lead)).toEqual([]);

      await record(contact, "support", "opt_in");
      await triggerCadence(lead);
      expect(await taskStatuses(lead)).toEqual(["open"]);
    });

    test("a contact the ledger does not know, and the same contact opted out in ANOTHER tenant, hold nothing", async () => {
      const { lead, contact } = await linkedLead();

      await record(contact, "marketing", "opt_out", OTHER_TENANT);
      await triggerCadence(lead);

      expect(await taskStatuses(lead)).toEqual(["open"]);
    });

    test("every ledger is asked: opted in on Telegram and out in the module's ledger holds, and so does the reverse", async () => {
      const telegram = async (contact: string, action: "opt_in" | "opt_out") =>
        admin().begin(async (tx) => {
          await tx`SET LOCAL session_replication_role = replica`;
          await tx`
            INSERT INTO awcms_telegram_engagement_contacts
              (id, tenant_id, account_id, contact_hash, chat_ciphertext, masked_label)
            VALUES (${contact}, ${TENANT}, ${TELEGRAM_ACCOUNT},
                    ${`k1:${contact.replaceAll("-", "").padEnd(64, "0")}`},
                    'v2:k1:AAAA:BBBB:CCCC', 'tg-1234')
          `;
          await tx`
            INSERT INTO awcms_telegram_engagement_consents
              (tenant_id, contact_id, purpose, action, method, notice_version, occurred_at)
            VALUES (${TENANT}, ${contact}, 'marketing', ${action},
                    ${action === "opt_out" ? "stop_command" : "consent_button"},
                    ${action === "opt_in" ? "v1" : null}, now())
          `;
        });

      for (const [onTelegram, inModule, held] of [
        ["opt_in", "opt_out", true],
        ["opt_out", "opt_in", true],
        ["opt_in", "opt_in", false]
      ] as const) {
        const { lead, contact } = await linkedLead();
        const telegramContact = crypto.randomUUID();

        await link(lead, telegramContact, TELEGRAM_ACCOUNT);
        await telegram(telegramContact, onTelegram);
        await record(contact, "marketing", inModule);

        expect(await optedOut(lead), `${onTelegram}/${inModule}`).toBe(held);
      }
    });

    test("the task INSERT guard refuses the task whatever path inserts it", async () => {
      const { lead: running } = await linkedLead();
      const { lead: held, contact } = await linkedLead();

      await triggerCadence(running);
      await record(contact, "marketing", "opt_out");

      const error = await assertRejected(
        withTenantOrThrow(
          worker(),
          TENANT,
          (tx) =>
            tx`INSERT INTO awcms_crm_follow_up_tasks
                 (tenant_id, lead_id, rule_id, rule_revision_id, source_event_id,
                  source_event_sequence, trigger_kind, title, assignee_mode, due_at)
               SELECT tenant_id, ${held}, rule_id, rule_revision_id,
                      gen_random_uuid(), source_event_sequence + 1000,
                      trigger_kind, title, assignee_mode, due_at
                 FROM awcms_crm_follow_up_tasks
                WHERE tenant_id = ${TENANT} AND lead_id = ${running}` as Promise<unknown>
        ),
        "a task for a lead whose contact opted out in the module's ledger"
      );

      expect(String(error)).toContain("CRM_FOLLOW_UP_CONSENT_HOLD");
    });

    test("the dispatch re-check mails nothing for a contact that opted out after the task was created", async () => {
      const { lead, contact } = await linkedLead();

      await triggerCadence(lead);
      await record(contact, "marketing", "opt_out");

      expect((await dispatch()).cancelled).toBe(1);

      const mails = (await admin()`
        SELECT id FROM awcms_email_messages WHERE tenant_id = ${TENANT}
      `) as { id: string }[];

      expect(mails).toHaveLength(0);
    });
  });

  describe("a stop the module records through the port", () => {
    test("it cancels the running task, holds the next cadence while the opt-out is in force, and is lifted by the opt-in", async () => {
      const { lead, contact } = await linkedLead();

      await triggerCadence(lead);
      await record(contact, "marketing", "opt_out");
      expect(await recordStop(contact, MODULE)).toMatchObject({ stopped: 1 });
      expect(await taskStatuses(lead)).toEqual(["cancelled"]);

      await triggerCadence(lead);
      expect(await taskStatuses(lead)).toEqual(["cancelled"]);

      await record(contact, "marketing", "opt_in");
      await triggerCadence(lead);
      expect((await taskStatuses(lead)).sort()).toEqual(["cancelled", "open"]);
    });

    test("the audit row names the module that called the port", async () => {
      const { lead, contact } = await linkedLead();

      await triggerCadence(lead);
      await recordStop(contact, MODULE);

      const rows = await audits("crm_follow_up.stop_signal.recorded");

      expect(rows).toHaveLength(1);
      expect(JSON.parse(rows[0]!.attributes)).toMatchObject({ source: MODULE });
    });

    test("a caller that does not name itself is audited as unspecified, never as another module", async () => {
      const { lead, contact } = await linkedLead();

      await triggerCadence(lead);
      await recordStop(contact);

      const rows = await audits("crm_follow_up.stop_signal.recorded");

      expect(JSON.parse(rows[0]!.attributes)).toMatchObject({
        source: "unspecified"
      });
    });

    test("a name that is not a module key is refused and writes nothing", async () => {
      const { lead, contact } = await linkedLead();

      await triggerCadence(lead);

      for (const name of ["", "Not A Key", "a".repeat(64), "x\ny"]) {
        const error = await assertRejected(
          recordStop(contact, name),
          `producerModule ${JSON.stringify(name)}`
        );

        expect(String(error)).toContain("producerModule");
      }

      expect(await taskStatuses(lead)).toEqual(["open"]);
    });
  });

  describe("a ledger that cannot answer fails loudly and creates nothing", () => {
    async function expectUnusable(lead: string, reason: string) {
      const error = await assertRejected(triggerCadence(lead), reason);

      expect(String(error)).toContain("CRM_FOLLOW_UP_CONSENT_LEDGER_UNUSABLE");
      expect(await taskStatuses(lead)).toEqual([]);
      expect(await audits("crm_follow_up.cadence.held")).toHaveLength(0);
    }

    test("its function was dropped: the trigger fails and can be replayed once the function is back", async () => {
      const { lead } = await linkedLead();

      await admin().unsafe(`DROP FUNCTION ${LEDGER_FUNCTION}${SIGNATURE}`);
      await expectUnusable(lead, "a dropped ledger function");

      await installFunction();
      await triggerCadence(lead);
      expect(await taskStatuses(lead)).toEqual(["open"]);
    });

    test("its function answers NULL", async () => {
      const { lead } = await linkedLead();

      await installFunction({ body: "RETURN NULL;" });
      await expectUnusable(lead, "a NULL answer");
    });

    test("its function lost its definer rights", async () => {
      const { lead } = await linkedLead();

      await admin().unsafe(
        `ALTER FUNCTION ${LEDGER_FUNCTION}${SIGNATURE} SECURITY INVOKER`
      );
      await expectUnusable(lead, "an invoker function");
    });

    test("the registry is empty, Telegram's row included", async () => {
      const { lead } = await linkedLead();

      try {
        await admin().unsafe(`DELETE FROM ${REGISTRY}`);
        await expectUnusable(lead, "an empty registry");
      } finally {
        await admin().unsafe(
          `INSERT INTO ${REGISTRY} (module_key, function_name)
           VALUES ('telegram_engagement', 'awcms_telegram_engagement_contact_opted_out')`
        );
      }
    });

    test("a lead with no linked contact asks no ledger and is not affected", async () => {
      const lead = await newLead();

      await admin().unsafe(`DROP FUNCTION ${LEDGER_FUNCTION}${SIGNATURE}`);
      await triggerCadence(lead);

      expect(await taskStatuses(lead)).toEqual(["open"]);
    });
  });

  describe("registration", () => {
    test("the migration registers Telegram's ledger and nothing else", async () => {
      await unregisterTestLedgers();

      const rows = (await admin().unsafe(
        `SELECT module_key, function_name FROM ${REGISTRY}`
      )) as { module_key: string; function_name: string }[];

      expect([...rows]).toEqual([
        {
          module_key: "telegram_engagement",
          function_name: "awcms_telegram_engagement_contact_opted_out"
        }
      ]);
    });

    const other = "test_messaging_other";
    const otherSignature = `${other}${SIGNATURE}`;

    test.each([
      ["a function that does not exist", null, "missing"],
      [
        "a function that is not SECURITY DEFINER",
        `ALTER FUNCTION ${otherSignature} SECURITY INVOKER`,
        "not_security_definer"
      ],
      [
        "a VOLATILE function",
        `ALTER FUNCTION ${otherSignature} VOLATILE`,
        "volatile"
      ],
      [
        "a function without a pinned search_path",
        `ALTER FUNCTION ${otherSignature} RESET search_path`,
        "search_path"
      ],
      [
        "a search_path that does not end in pg_temp",
        `ALTER FUNCTION ${otherSignature} SET search_path = public`,
        "search_path"
      ],
      [
        "a function owned by a superuser",
        `ALTER FUNCTION ${otherSignature} OWNER TO CURRENT_USER`,
        "privileged_owner"
      ],
      [
        "a function PUBLIC may execute",
        `GRANT EXECUTE ON FUNCTION ${otherSignature} TO PUBLIC`,
        "public_execute"
      ],
      [
        "a function the worker may not execute",
        `REVOKE EXECUTE ON FUNCTION ${otherSignature} FROM awcms_worker`,
        "not_executable"
      ]
    ] as const)("refuses %s", async (_label, mutation, fault) => {
      await admin().unsafe(`DROP FUNCTION IF EXISTS ${otherSignature}`);

      if (mutation !== null) {
        await installFunction({ name: other });
        await admin().unsafe(mutation);
      }

      try {
        const error = await assertRejected(
          register("test_messaging_two", other),
          fault
        );

        expect(String(error)).toContain("CRM_FOLLOW_UP_CONSENT_LEDGER_INVALID");
        expect(String(error)).toContain(fault);
      } finally {
        await admin().unsafe(`DROP FUNCTION IF EXISTS ${otherSignature}`);
      }
    });

    test("refuses a function of the same name that returns something else", async () => {
      await admin().unsafe(`DROP FUNCTION IF EXISTS ${otherSignature}`);
      await admin().unsafe(`
        CREATE FUNCTION ${other}(uuid, uuid, text) RETURNS text
        LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp
        AS $f$ SELECT 'no'::text $f$`);

      try {
        const error = await assertRejected(
          register("test_messaging_two", other),
          "a text answer"
        );

        expect(String(error)).toContain("wrong_result");
      } finally {
        await admin().unsafe(`DROP FUNCTION IF EXISTS ${otherSignature}`);
      }
    });

    test("refuses a name that is not a plain identifier, so no text of the registry can become SQL", async () => {
      for (const name of [
        "f(); DROP TABLE x; --",
        "public.f",
        'f"',
        "F",
        "",
        "pg_catalog.now"
      ]) {
        const error = await assertRejected(
          register("test_messaging_two", name),
          name
        );

        expect((error as { errno?: string }).errno, name).toBe("23514");
      }
    });

    test("an UPDATE is held to the same rule", async () => {
      const error = await assertRejected(
        admin().unsafe(
          `UPDATE ${REGISTRY} SET function_name = 'test_messaging_absent' WHERE module_key = '${MODULE}'`
        ) as Promise<unknown>,
        "an update to a missing function"
      );

      expect(String(error)).toContain("missing");
    });

    test("awcms_app and awcms_worker can read the registry and never write it", async () => {
      for (const [role, sql] of [
        ["awcms_app", getRuntimeSql()],
        ["awcms_worker", worker()]
      ] as const) {
        const rows = (await sql.unsafe(
          `SELECT current_user::text AS who, count(*)::int AS n FROM ${REGISTRY}`
        )) as { who: string; n: number }[];

        expect(rows[0]).toEqual({ who: role, n: 2 });

        for (const statement of [
          `INSERT INTO ${REGISTRY} (module_key, function_name) VALUES ('forged', '${LEDGER_FUNCTION}')`,
          `UPDATE ${REGISTRY} SET function_name = '${LEDGER_FUNCTION}'`,
          `DELETE FROM ${REGISTRY}`,
          `TRUNCATE ${REGISTRY}`
        ]) {
          const error = await assertRejected(
            sql.unsafe(statement) as Promise<unknown>,
            `${role}: ${statement}`
          );

          expect((error as { errno?: string }).errno, statement).toBe("42501");
        }
      }
    });
  });
});
