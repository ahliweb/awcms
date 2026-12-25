/**
 * An opt-out in ANY registered consent ledger holds a follow-up cadence, not
 * only one in Telegram's (Issue #2325, ADR-0187 addendum of 26 December 2026,
 * `sql/1020`).
 *
 * A module of the app that owns a consent ledger adds one CHECK constraint to
 * the domain `awcms_crm_follow_up_contactable`, in its own migration. This suite
 * plays such a module: a test ledger, its NOLOGIN owner and its definer
 * function, created here and dropped afterwards. No upstream file or function is
 * edited for it, which is the point.
 *
 *   * the hold, the stop predicate, the insert guard and the dispatch re-check
 *     all see the opt-out, and a later opt-in lifts it;
 *   * a ledger that fails, a check violation of its own included, is an error
 *     and never an opt-out; one that answers NULL holds; no ledger at all fails;
 *   * the database refuses a constraint on a function that cannot answer and
 *     refuses to drop a function a constraint names;
 *   * the runtime roles cannot change the list;
 *   * the audit row of a stop names the module that called the port;
 *   * the list and the hold survive `pg_dump` and `pg_restore`.
 *
 * Runs as the real `awcms_worker` role. Gated on `DATABASE_URL`; the last part
 * needs `pg_dump` and `pg_restore` on PATH, as the restore drill does.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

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
  adminUrlForDatabase,
  assertRejected,
  EPHEMERAL_DATABASE_NAME,
  getAdminSql,
  getRuntimeSql,
  getWorkerRoleSql,
  integrationEnabled,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase,
  workerRoleActivated,
  workerRoleUrlForDatabase
} from "./harness";
import { grantTasksReadTenantWide } from "./crm-follow-up-key-grant";
import { pinConsentLedgers } from "../../scripts/lib/crm-follow-up-consent-ledger-guards";
import {
  dumpDatabase,
  parseConnection,
  restoreDatabase
} from "../../scripts/lib/restore-drill";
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
const DOMAIN = "awcms_crm_follow_up_contactable";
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

/** What a module's migration writes to register its ledger. */
const registerSql = (moduleKey: string, functionName: string) => `
  ALTER DOMAIN ${DOMAIN} ADD CONSTRAINT ${moduleKey} CHECK (
    ${functionName}((VALUE).tenant_id, (VALUE).account_id, (VALUE).contact_ref)
    IS FALSE)`;

async function register(
  moduleKey = MODULE,
  functionName = LEDGER_FUNCTION
): Promise<void> {
  await admin().unsafe(registerSql(moduleKey, functionName));
}

async function unregister(moduleKey = MODULE): Promise<void> {
  await admin().unsafe(
    `ALTER DOMAIN ${DOMAIN} DROP CONSTRAINT IF EXISTS ${moduleKey}`
  );
}

async function ledgers(
  sql: Bun.SQL
): Promise<{ name: string; definition: string }[]> {
  return [
    ...((await sql`
      SELECT conname::text AS name, pg_get_constraintdef(oid) AS definition
        FROM pg_constraint WHERE contypid = ${DOMAIN}::regtype ORDER BY conname
    `) as { name: string; definition: string }[])
  ];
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

    await unregister();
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
    await unregister();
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

  /** A consent row in Telegram's own ledger, with the contact it belongs to. */
  const telegram = async (contact: string, action: "opt_in" | "opt_out") =>
    admin().begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`
        INSERT INTO awcms_channel_accounts
          (id, tenant_id, provider, account_kind, external_id, display_name,
           auth_mode, status)
        VALUES (${TELEGRAM_ACCOUNT}, ${TENANT}, 'telegram', 'bot', '1002325',
                'Test bot', 'bot_token', 'disabled')
        ON CONFLICT (id) DO NOTHING
      `;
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

  const optedOut = (lead: string, sql = worker()) =>
    withTenantOrThrow(sql, TENANT, async (tx) => {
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

  describe("a ledger that does not answer true or false", () => {
    /** The trigger fails with `message`; nothing is created and nothing is called an opt-out. */
    async function expectFailure(lead: string, message: string, errno: string) {
      const error = await assertRejected(triggerCadence(lead), message);

      expect(String(error)).toContain(message);
      expect((error as { errno?: string }).errno).toBe(errno);
      expect(await taskStatuses(lead)).toEqual([]);
      expect(await audits("crm_follow_up.cadence.held")).toHaveLength(0);
    }

    const raise = (message: string, using: string) => ({
      body: `RAISE EXCEPTION '${message}' USING ${using};`
    });

    test("NULL holds the cadence and is audited as a hold", async () => {
      const { lead } = await linkedLead();

      await installFunction({ body: "RETURN NULL;" });
      await triggerCadence(lead);

      expect(await taskStatuses(lead)).toEqual([]);
      expect(await audits("crm_follow_up.cadence.held")).toHaveLength(1);
    });

    test("an error is the caller's error, and the event can be replayed once the ledger is repaired", async () => {
      const { lead } = await linkedLead();

      await installFunction(raise("ledger is broken", "ERRCODE = '55000'"));
      await expectFailure(lead, "ledger is broken", "55000");

      await installFunction();
      await triggerCadence(lead);
      expect(await taskStatuses(lead)).toEqual(["open"]);
    });

    test("a check violation the ledger raises itself is an error, not an opt-out", async () => {
      const { lead } = await linkedLead();

      await installFunction(
        raise("ledger's own check".replace("'", "''"), "ERRCODE = '23514'")
      );
      await expectFailure(lead, "ledger's own check", "23514");
    });

    test("a check violation of ANOTHER domain inside the ledger is an error, not an opt-out", async () => {
      const { lead } = await linkedLead();

      await admin().unsafe(
        `CREATE DOMAIN test_messaging_label AS text CONSTRAINT ${MODULE} CHECK (VALUE <> 'bad')`
      );

      try {
        await installFunction({
          body: "RETURN 'bad'::test_messaging_label IS NULL;"
        });
        await expectFailure(lead, "test_messaging_label", "23514");
      } finally {
        await installFunction();
        await admin().unsafe("DROP DOMAIN test_messaging_label");
      }
    });

    test.each([
      [
        "this domain, a constraint it does not have",
        `ERRCODE = '23514', SCHEMA = 'public', DATATYPE = '${DOMAIN}', CONSTRAINT = 'nobody'`
      ],
      [
        "a domain of the same name in another schema",
        `ERRCODE = '23514', SCHEMA = 'elsewhere', DATATYPE = '${DOMAIN}', CONSTRAINT = '${MODULE}'`
      ]
    ])("a check violation that names %s is an error", async (_label, using) => {
      const { lead } = await linkedLead();

      await installFunction(raise("not this list", using));
      await expectFailure(lead, "not this list", "23514");
    });

    test("no ledger registered at all, Telegram's included, fails", async () => {
      const { lead } = await linkedLead();
      const telegramLedger = (await ledgers(admin())).find(
        (row) => row.name === "telegram_engagement"
      )!;

      await unregister();
      await unregister("telegram_engagement");

      try {
        await expectFailure(
          lead,
          "CRM_FOLLOW_UP_CONSENT_LEDGER_UNUSABLE",
          "55000"
        );

        // A NOT NULL of the domain is a row of pg_constraint too: not a ledger.
        await admin().unsafe(`ALTER DOMAIN ${DOMAIN} SET NOT NULL`);
        await expectFailure(
          lead,
          "CRM_FOLLOW_UP_CONSENT_LEDGER_UNUSABLE",
          "55000"
        );
      } finally {
        await admin().unsafe(`ALTER DOMAIN ${DOMAIN} DROP NOT NULL`);
        await admin().unsafe(
          `ALTER DOMAIN ${DOMAIN} ADD CONSTRAINT telegram_engagement ${telegramLedger.definition}`
        );
      }
    });

    test("a dispatch pass with a due notice for a linked lead fails and mails nothing; the notice goes out after the repair", async () => {
      const { lead } = await linkedLead();
      const mails = async () =>
        (
          (await admin()`
            SELECT count(*)::int AS n FROM awcms_email_messages
            WHERE tenant_id = ${TENANT}
          `) as { n: number }[]
        )[0]!.n;

      await triggerCadence(lead);
      await installFunction(raise("ledger is broken", "ERRCODE = '23514'"));

      const error = await assertRejected(
        dispatch(),
        "a pass with a broken ledger"
      );

      expect(String(error)).toContain("ledger is broken");
      expect(await mails()).toBe(0);

      await installFunction();
      expect((await dispatch()).enqueued).toBe(1);
      expect(await mails()).toBe(1);
    });

    test("a lead with no linked contact asks no ledger and is not affected", async () => {
      const lead = await newLead();

      await installFunction(raise("ledger is broken", "ERRCODE = '55000'"));
      await triggerCadence(lead);

      expect(await taskStatuses(lead)).toEqual(["open"]);
    });
  });

  describe("registration", () => {
    test("the migration registers Telegram's ledger and nothing else", async () => {
      await unregister();

      expect(await ledgers(admin())).toEqual([
        {
          name: "telegram_engagement",
          definition:
            "CHECK ((awcms_telegram_engagement_contact_opted_out((VALUE).tenant_id, (VALUE).account_id, (VALUE).contact_ref) IS FALSE))"
        }
      ]);
    });

    test("a module that follows the README passes the readiness pin", async () => {
      expect(await pinConsentLedgers(admin())).toEqual([]);
    });

    test("a registered function cannot be dropped", async () => {
      const error = await assertRejected(
        admin().unsafe(
          `DROP FUNCTION ${LEDGER_FUNCTION}${SIGNATURE}`
        ) as Promise<unknown>,
        "dropping a registered ledger function"
      );

      expect((error as { errno?: string }).errno).toBe("2BP01");
    });

    test("a function that is missing or does not answer a boolean, and a second ledger under one name, are refused", async () => {
      await admin().unsafe(`
        CREATE OR REPLACE FUNCTION test_messaging_text(uuid, uuid, text)
        RETURNS text LANGUAGE sql STABLE AS $f$ SELECT 'no'::text $f$`);

      try {
        for (const [moduleKey, functionName, errno] of [
          ["test_messaging_two", "test_messaging_absent", "42883"],
          ["test_messaging_two", "test_messaging_text", "42804"],
          [MODULE, LEDGER_FUNCTION, "42710"]
        ] as const) {
          const error = await assertRejected(
            register(moduleKey, functionName),
            functionName
          );

          expect((error as { errno?: string }).errno, functionName).toBe(errno);
        }
      } finally {
        await admin().unsafe("DROP FUNCTION test_messaging_text");
      }
    });

    test("awcms_app and awcms_worker cannot change the list", async () => {
      const before = await ledgers(admin());

      for (const [role, sql] of [
        ["awcms_app", getRuntimeSql()],
        ["awcms_worker", worker()]
      ] as const) {
        const who = (await sql`SELECT current_user::text AS who`) as {
          who: string;
        }[];

        expect(who[0]!.who).toBe(role);

        for (const statement of [
          registerSql("forged", LEDGER_FUNCTION),
          `ALTER DOMAIN ${DOMAIN} DROP CONSTRAINT ${MODULE}`,
          `DROP DOMAIN ${DOMAIN} CASCADE`,
          `ALTER DOMAIN ${DOMAIN} OWNER TO ${role}`,
          "ALTER TYPE awcms_crm_follow_up_linked_contact DROP ATTRIBUTE tenant_id CASCADE"
        ]) {
          const error = await assertRejected(
            sql.unsafe(statement) as Promise<unknown>,
            `${role}: ${statement}`
          );

          expect((error as { errno?: string }).errno, statement).toBe("42501");
        }
      }

      expect(await ledgers(admin())).toEqual(before);
    });
  });

  describe("pg_dump and pg_restore into an empty database", () => {
    const target = `awcms_it_ledgers_${process.pid}`;

    test("keep every ledger, a clean readiness pin and the hold itself", async () => {
      const [optedOutHere, optedOutOnTelegram, neither] = [
        await linkedLead(),
        await linkedLead(),
        await linkedLead()
      ];
      const telegramContact = crypto.randomUUID();

      await record(optedOutHere!.contact, "marketing", "opt_out");
      await link(optedOutOnTelegram!.lead, telegramContact, TELEGRAM_ACCOUNT);
      await telegram(telegramContact, "opt_out");

      const workDir = await mkdtemp(path.join(tmpdir(), "awcms-ledgers-"));
      const dumpFile = path.join(workDir, "ledgers.dump");
      const root = new Bun.SQL(adminUrlForDatabase("postgres"), { max: 1 });
      const opened = [root];

      try {
        await root.unsafe(`DROP DATABASE IF EXISTS ${target} WITH (FORCE)`);
        await root.unsafe(`CREATE DATABASE ${target}`);
        await admin().begin(async (tx) => {
          await tx.unsafe("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");

          const snapshot = (await tx`
            SELECT pg_export_snapshot() AS id
          `) as { id: string }[];

          await dumpDatabase(
            parseConnection(adminUrlForDatabase(EPHEMERAL_DATABASE_NAME)),
            dumpFile,
            snapshot[0]!.id
          );
        });
        await restoreDatabase(
          parseConnection(adminUrlForDatabase(target)),
          dumpFile
        );

        const restored = new Bun.SQL(adminUrlForDatabase(target), { max: 1 });
        const restoredWorker = new Bun.SQL(workerRoleUrlForDatabase(target), {
          max: 1
        });

        opened.push(restored, restoredWorker);

        expect(await ledgers(restored)).toEqual(await ledgers(admin()));
        expect(await ledgers(restored)).toHaveLength(2);
        expect(await pinConsentLedgers(restored)).toEqual([]);

        for (const [lead, held] of [
          [optedOutHere!.lead, true],
          [optedOutOnTelegram!.lead, true],
          [neither!.lead, false]
        ] as const) {
          expect(await optedOut(lead, restoredWorker)).toBe(held);
        }
      } finally {
        for (const sql of opened.slice(1)) await sql.close({ timeout: 1 });
        await root.unsafe(`DROP DATABASE IF EXISTS ${target} WITH (FORCE)`);
        await root.close({ timeout: 1 });
        await rm(workDir, { recursive: true, force: true });
      }
    });
  });
});
