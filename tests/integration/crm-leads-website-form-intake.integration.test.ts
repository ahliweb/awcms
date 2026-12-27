/**
 * The website-form lead intake, end to end on the least-privilege roles (Issue
 * #1674, sql/720, option A): a `website_engagement.submission.received` event
 * is dispatched as `awcms_worker`, and the lead is made ONLY by the SECURITY
 * DEFINER function under an enabled tenant rule.
 *
 *   * the event creates a lead (nameless, unowned, the rule's pipeline and legal
 *     basis, a first `website_form` touch keyed by the submission, a `created`
 *     transition) and publishes `lead.created` and writes one audit row, none of
 *     which carries an identifier; a second event for the same submission creates
 *     nothing;
 *   * no rule, a disabled rule, an unnamed kind, an interaction, a forged event,
 *     a submission nothing backs, a withdrawn one and the module switch off
 *     create nothing, and the delivery is still delivered (a skip is the design);
 *   * the planner and the database agree on every rule state (parity);
 *   * the created lead is shaped like one `createLead` makes, and the lifecycle
 *     count sees it;
 *   * the worker cannot INSERT a lead or read a rule, and the function refuses
 *     another tenant;
 *   * the readiness check passes, and fails when the owner role is widened, a
 *     floor is weakened or the worker is granted a write.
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
import { buildSubmissionReceivedPayload } from "../../src/modules/website-engagement/domain/engagement-events";
import {
  planWebsiteFormLead,
  type WebsiteFormRule
} from "../../src/modules/crm-leads/domain/website-form-intake";
import { checkCrmLeadWebsiteIntake } from "../../scripts/security-readiness";

const TENANT = "a1674000-0000-4000-8000-0000000000a1";
const OTHER = "a1674000-0000-4000-8000-0000000000b1";
const SOURCE = "a1674000-0000-4000-8000-0000000000c1";
const OTHER_SOURCE = "a1674000-0000-4000-8000-0000000000c2";
const CONSUMER = "crm_leads.website_form_intake";
const EVENT_TYPE = "awcms.website_engagement.submission.received";
const SECRET_NAME = "Prospect Privatename";

const admin = () => getAdminSql();
const worker = () =>
  workerRoleActivated ? getWorkerRoleSql() : getRuntimeSql();

let counter = 0;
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
  await seedTenant(TENANT, "web-intake-a");
  await seedTenant(OTHER, "web-intake-b");

  const profile = (await admin()`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${TENANT}, 'person', 'staff') RETURNING id
  `) as { id: string }[];
  const identity = (await admin()`
    INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${TENANT}, ${profile[0]!.id}, 'web-intake@example.test', 'x') RETURNING id
  `) as { id: string }[];
  const user = (await admin()`
    INSERT INTO awcms_tenant_users (tenant_id, identity_id)
    VALUES (${TENANT}, ${identity[0]!.id}) RETURNING id
  `) as { id: string }[];

  userId = user[0]!.id;

  const pipeline = (await admin()`
    INSERT INTO awcms_crm_pipelines (tenant_id, code, name, current_revision_number)
    VALUES (${TENANT}, 'web', 'Web', 1) RETURNING id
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

  for (const [id, code] of [
    [SOURCE, "web-a"],
    [OTHER_SOURCE, "web-b"]
  ] as const) {
    await admin()`
      INSERT INTO awcms_engagement_sources
        (id, tenant_id, code, name, consent_copy_version, token_hash, token_prefix)
      VALUES (${id}, ${TENANT}, ${code}, ${code}, 'v1', ${`h1:${"b".repeat(64)}`}, ${id.slice(0, 6)})
    `;
  }
}

type Kind = "lead" | "contact" | "interaction";

async function submission(
  kind: Kind = "lead",
  options: {
    source?: string;
    withdrawn?: boolean;
    seed?: boolean;
    /** Purposes of a submission that saw a notice (#2379); left out: a consent. */
    notice?: string[];
  } = {}
): Promise<string> {
  const id = crypto.randomUUID();

  if (options.seed === false) return id;

  const source = options.source ?? SOURCE;
  const event = `ev-${(counter += 1)}-${id.slice(0, 8)}`;

  if (kind === "interaction") {
    await admin()`
      INSERT INTO awcms_engagement_submissions
        (id, tenant_id, source_id, event_id, kind, interaction_type, privacy_class,
         occurred_at, origin_host, origin_via, challenge_outcome)
      VALUES (${id}, ${TENANT}, ${source}, ${event}, 'interaction', 'cta_click',
              'anonymous', now(), 'example.test', 'origin', 'not_required')
    `;
  } else {
    await admin()`
      INSERT INTO awcms_engagement_submissions
        (id, tenant_id, source_id, event_id, kind, privacy_class, occurred_at,
         origin_host, origin_via, challenge_outcome, contact_encrypted, email_hash,
         consent_mode, notice_lawful_basis, consent_purposes,
         consent_copy_version, consent_at,
         utm_source, utm_medium, utm_campaign, landing_path, referrer_host)
      VALUES (${id}, ${TENANT}, ${source}, ${event}, ${kind}, 'personal', now(),
              'example.test', 'origin', 'not_required', 'enc',
              ${`h1:${"a".repeat(64)}`},
              ${options.notice ? "notice" : "consent"},
              ${options.notice ? "public_task" : null},
              ${admin().array(options.notice ?? ["respond_to_inquiry"], "text")},
              'v1',
              ${options.notice?.length === 0 ? null : new Date()},
              'newsletter', 'email', 'spring', '/promo', 'search.example.test')
    `;
  }

  if (options.withdrawn) {
    await admin()`
      UPDATE awcms_engagement_submissions
      SET status = 'withdrawn', withdrawn_at = now(),
          withdrawal_reason = 'controller_decision',
          contact_encrypted = NULL, email_hash = NULL
      WHERE id = ${id}
    `;
  }

  return id;
}

async function setRule(
  patch: {
    enabled: boolean;
    kinds?: string[];
    basis?: string;
    source?: string;
  } | null
): Promise<void> {
  await admin()`DELETE FROM awcms_crm_lead_intake_rules WHERE tenant_id = ${TENANT}`;

  if (patch === null) return;

  await admin()`
    INSERT INTO awcms_crm_lead_intake_rules
      (tenant_id, source_kind, source_ref, pipeline_id, kinds, legal_basis, enabled)
    VALUES (${TENANT}, 'website_form', ${patch.source ?? SOURCE}, ${pipelineId},
            ${`{${(patch.kinds ?? ["lead"]).join(",")}}`}::text[],
            ${patch.basis ?? "legitimate_interest"}, ${patch.enabled})
  `;
}

function payloadFor(
  submissionId: string,
  kind: Kind,
  source = SOURCE,
  extra: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    ...buildSubmissionReceivedPayload({
      submissionId,
      sourceId: source,
      sourceCode: "web",
      clientEventId: `client-${submissionId.slice(0, 8)}`,
      kind,
      interactionType: kind === "interaction" ? "cta_click" : null,
      topic: null,
      locale: "id",
      occurredAt: new Date(Date.now() - 60_000),
      receivedAt: new Date(),
      originHost: "example.test",
      originVia: "origin",
      challenge: "not_required",
      consent: {
        mode: "consent",
        purposes: ["respond_to_inquiry"],
        copyVersion: "v1",
        pagePath: "/contact",
        consentAt: new Date()
      },
      attribution: {
        landingPath: "/promo",
        referrerHost: "search.example.test",
        utmSource: "newsletter",
        utmMedium: "email",
        utmCampaign: "spring",
        utmTerm: null,
        utmContent: null
      },
      identifiers: kind === "interaction" ? [] : ["email"],
      privacyClass: kind === "interaction" ? "anonymous" : "personal"
    }),
    ...extra
  };
}

/** Appends the event (as the producer would) and dispatches it as the worker; returns the delivery status. */
async function emit(
  submissionId: string,
  kind: Kind,
  options: {
    source?: string;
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
        aggregateType: "website_engagement.submission",
        aggregateId: submissionId,
        producerModule: options.producer ?? "website_engagement",
        correlationId: null,
        actorTenantUserId: null,
        payload: payloadFor(submissionId, kind, options.source, options.extra),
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

suite("crm_leads website-form intake (Issue #1674, sql/720)", () => {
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

  test("an enabled rule and a real submission create the lead; the event, the audit row and the replay carry no identifier and make no second lead", async () => {
    await setRule({ enabled: true });

    const id = await submission("lead");
    const first = await emit(id, "lead");

    expect(first.status).toBe("delivered");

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
             utm_source, utm_medium, utm_campaign, landing_path, referrer_host, touch_number
      FROM awcms_crm_lead_source_touches WHERE lead_id = ${made[0]!.id}
    `) as Record<string, unknown>[];

    expect(touches).toEqual([
      {
        source_kind: "website_form",
        channel_account_id: SOURCE,
        external_event_id: id,
        legal_basis: "legitimate_interest",
        utm_source: "newsletter",
        utm_medium: "email",
        utm_campaign: "spring",
        landing_path: "/promo",
        referrer_host: "search.example.test",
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

    const events = (await admin()`
      SELECT payload FROM awcms_domain_events
      WHERE producer_module = 'crm_leads' AND event_type = 'awcms.crm_leads.lead.created'
        AND aggregate_id = ${made[0]!.id}
    `) as { payload: Record<string, any> }[];

    expect(events).toHaveLength(1);
    // Ids only (#2335): the consumer joins on `submissionId`, and nothing the
    // visitor wrote travels with the event.
    expect(events[0]!.payload.source).toEqual({
      touchId: expect.any(String),
      kind: "website_form",
      channelAccountId: SOURCE,
      campaignRef: null,
      submissionId: id
    });
    expect(events[0]!.payload.contactPointKinds).toEqual([]);

    const audit = (await admin()`
      SELECT actor_tenant_user_id, attributes::text AS attributes FROM awcms_audit_events
      WHERE resource_id = ${made[0]!.id} AND action = 'crm_leads.lead.create'
    `) as { actor_tenant_user_id: string | null; attributes: string }[];

    expect(audit).toHaveLength(1);
    expect(audit[0]!.actor_tenant_user_id).toBeNull();
    expect(audit[0]!.attributes).toContain('"intake": "website_form"');

    const text = JSON.stringify([events, audit, touches]).toLowerCase();

    expect(text).not.toContain(SECRET_NAME.toLowerCase());
    expect(text).not.toContain('example.test"@');

    const replay = await emit(id, "lead");

    expect(replay.status).toBe("delivered");
    expect(await leads()).toHaveLength(1);
  });

  test("no rule, a disabled rule, an unnamed kind, another source's rule, an interaction, a forged event, an unbacked or withdrawn submission and the module switch off create nothing (and are still delivered)", async () => {
    const lead = await submission("lead");

    await setRule(null);
    expect((await emit(lead, "lead")).status).toBe("delivered");

    await setRule({ enabled: false });
    expect((await emit(await submission("lead"), "lead")).status).toBe(
      "delivered"
    );

    await setRule({ enabled: true, kinds: ["lead"] });
    expect((await emit(await submission("contact"), "contact")).status).toBe(
      "delivered"
    );
    expect(
      (await emit(await submission("interaction"), "interaction")).status
    ).toBe("delivered");
    expect(
      (
        await emit(await submission("lead", { source: OTHER_SOURCE }), "lead", {
          source: OTHER_SOURCE
        })
      ).status
    ).toBe("delivered");
    expect(
      (
        await emit(await submission("lead"), "lead", {
          producer: "omnichannel_inbox"
        })
      ).status
    ).toBe("delivered");
    expect(
      (await emit(await submission("lead", { seed: false }), "lead")).status
    ).toBe("delivered");
    expect(
      (await emit(await submission("lead", { withdrawn: true }), "lead")).status
    ).toBe("delivered");

    await admin()`UPDATE awcms_crm_leads_settings SET enabled = false WHERE tenant_id = ${TENANT}`;
    expect((await emit(await submission("lead"), "lead")).status).toBe(
      "delivered"
    );

    expect(await leads()).toHaveLength(0);
  });

  test("a submission received BEFORE the rule was enabled never becomes a lead; one received after does (no backfill)", async () => {
    const old = await submission("lead");

    await setRule({ enabled: true });

    const fresh = await submission("lead");

    expect((await emit(old, "lead")).status).toBe("delivered");
    expect(await leads()).toHaveLength(0);
    expect((await emit(fresh, "lead")).status).toBe("delivered");
    expect(await leads()).toHaveLength(1);

    // Switching the rule off and on again moves the line: what arrived while it
    // was off is not admitted either.
    await admin()`UPDATE awcms_crm_lead_intake_rules SET enabled = false WHERE tenant_id = ${TENANT}`;

    const meanwhile = await submission("lead");

    await admin()`UPDATE awcms_crm_lead_intake_rules SET enabled = true WHERE tenant_id = ${TENANT}`;

    expect((await emit(meanwhile, "lead")).status).toBe("delivered");
    expect(await leads()).toHaveLength(1);
  });

  test("enabled_at is the database's stamp: a client cannot set or move it", async () => {
    await setRule({ enabled: true });

    const before = (await admin()`
      SELECT enabled_at FROM awcms_crm_lead_intake_rules WHERE tenant_id = ${TENANT}
    `) as { enabled_at: Date }[];

    await withTenantOrThrow(
      getRuntimeSql(),
      TENANT,
      (tx) =>
        tx`UPDATE awcms_crm_lead_intake_rules SET enabled_at = '2000-01-01T00:00:00Z', version = version + 1
         WHERE tenant_id = ${TENANT}`
    );

    const after = (await admin()`
      SELECT enabled_at FROM awcms_crm_lead_intake_rules WHERE tenant_id = ${TENANT}
    `) as { enabled_at: Date }[];

    expect(new Date(after[0]!.enabled_at).getTime()).toBe(
      new Date(before[0]!.enabled_at).getTime()
    );
    await expect(
      admin()`UPDATE awcms_crm_lead_intake_rules SET enabled = false, enabled_at = now() WHERE tenant_id = ${TENANT}`
    ).resolves.toBeDefined();

    const off = (await admin()`
      SELECT enabled_at FROM awcms_crm_lead_intake_rules WHERE tenant_id = ${TENANT}
    `) as { enabled_at: Date | null }[];

    expect(off[0]!.enabled_at).toBeNull();
  });

  test("what the event or a caller says about the submission is not stored: the touch is filed from the submission row", async () => {
    await setRule({ enabled: true });

    const id = await submission("lead");

    await emit(id, "lead", {
      extra: {
        occurredAt: new Date(Date.now() - 3_600_000).toISOString(),
        attribution: {
          utmSource: "forged",
          landingPath: "/forged",
          referrerHost: "forged.example"
        }
      }
    });

    const touches = (await admin()`
      SELECT utm_source, landing_path, referrer_host, occurred_at,
             (SELECT s.occurred_at FROM awcms_engagement_submissions s WHERE s.id = ${id}) AS submitted_at
      FROM awcms_crm_lead_source_touches WHERE external_event_id = ${id}
    `) as Record<string, any>[];

    expect(touches).toHaveLength(1);
    expect(touches[0]).toMatchObject({
      utm_source: "newsletter",
      landing_path: "/promo",
      referrer_host: "search.example.test"
    });
    expect(new Date(touches[0]!.occurred_at).getTime()).toBe(
      new Date(touches[0]!.submitted_at).getTime()
    );

    // The old ten-argument shape does not exist: a caller cannot hand attribution in.
    await expect(
      withTenantOrThrow(
        worker(),
        TENANT,
        (tx) =>
          tx`SELECT * FROM awcms_crm_lead_website_intake(${TENANT}::uuid, ${SOURCE}::uuid, ${id}::uuid,
             'lead', 'forged', NULL, NULL, '/forged', 'forged.example', now())`
      )
    ).rejects.toThrow();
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

    expect((await emit(await submission("lead"), "lead")).status).toBe(
      "delivered"
    );
    expect(await leads()).toHaveLength(0);

    await admin()`
      UPDATE awcms_tenant_modules SET enabled = true
      WHERE tenant_id = ${TENANT} AND module_key = 'crm_leads'
    `;

    expect((await emit(await submission("lead"), "lead")).status).toBe(
      "delivered"
    );
    expect(await leads()).toHaveLength(1);
  });

  test("the planner and the database agree on every rule state (parity)", async () => {
    const states: {
      name: string;
      rule: Parameters<typeof setRule>[0];
      kinds: Kind[];
      notice?: string[];
    }[] = [
      { name: "none", rule: null, kinds: ["lead", "contact"] },
      {
        name: "disabled",
        rule: { enabled: false },
        kinds: ["lead", "contact"]
      },
      {
        name: "lead",
        rule: { enabled: true, kinds: ["lead"] },
        kinds: ["lead", "contact"]
      },
      {
        name: "both",
        rule: { enabled: true, kinds: ["lead", "contact"] },
        kinds: ["lead", "contact"]
      },
      {
        name: "other source",
        rule: { enabled: true, source: OTHER_SOURCE },
        kinds: ["lead"]
      },
      {
        name: "consent, asked",
        rule: { enabled: true, basis: "consent" },
        kinds: ["lead"]
      },
      {
        name: "consent, notice",
        rule: { enabled: true, basis: "consent" },
        kinds: ["lead"],
        notice: []
      },
      {
        name: "other basis, notice",
        rule: { enabled: true },
        kinds: ["lead"],
        notice: []
      }
    ];

    for (const state of states) {
      await setRule(state.rule);

      const ruleRow = (await admin()`
        SELECT tenant_id, source_ref, pipeline_id, kinds, legal_basis, enabled
        FROM awcms_crm_lead_intake_rules WHERE tenant_id = ${TENANT}
      `) as Record<string, any>[];
      const rule: WebsiteFormRule | null = ruleRow[0]
        ? {
            tenantId: ruleRow[0].tenant_id,
            sourceId: ruleRow[0].source_ref,
            pipelineId: ruleRow[0].pipeline_id,
            kinds: ruleRow[0].kinds,
            legalBasis: ruleRow[0].legal_basis,
            enabled: ruleRow[0].enabled
          }
        : null;

      for (const kind of state.kinds) {
        const id = await submission(kind, { notice: state.notice });
        const before = (await leads()).length;
        const planned = planWebsiteFormLead(
          {
            eventType: EVENT_TYPE,
            eventVersion: "1.0",
            producerModule: "website_engagement",
            payload: payloadFor(id, kind)
          },
          rule,
          {
            tenantId: TENANT,
            consentMode: state.notice ? "notice" : "consent"
          }
        );

        expect((await emit(id, kind)).status).toBe("delivered");
        expect((await leads()).length - before, `${state.name}/${kind}`).toBe(
          planned.outcome === "create" ? 1 : 0
        );
      }
    }
  });

  test("a rule that states consent makes no lead from a notice and says so in the audit log; another basis makes one and files that basis (#2379)", async () => {
    // The rule states consent, but the website asked for nothing.
    await setRule({ enabled: true, basis: "consent" });

    for (const notice of [[], ["marketing_follow_up"]]) {
      expect(
        (await emit(await submission("lead", { notice }), "lead")).status
      ).toBe("delivered");
    }

    expect(await leads()).toHaveLength(0);

    // Staff can find out why, without a value of the visitor in the record.
    const refused = (await admin()`
      SELECT severity, resource_type, resource_id::text AS resource_id,
             attributes
      FROM awcms_audit_events
      WHERE action = 'crm_leads.website_intake.notice_is_not_consent'
    `) as Record<string, unknown>[];

    expect(refused).toHaveLength(2);
    for (const entry of refused) {
      expect(entry).toMatchObject({
        severity: "warning",
        resource_type: "crm_leads_intake_rule",
        resource_id: null,
        attributes: { sourceRef: SOURCE }
      });
      expect(
        Object.keys(entry.attributes as Record<string, unknown>).sort()
      ).toEqual([
        "kind",
        "sourceEventId",
        "sourceKind",
        "sourceRef",
        "submissionId"
      ]);
    }

    // The same rule still takes a submission that was a consent.
    expect((await emit(await submission("lead"), "lead")).status).toBe(
      "delivered"
    );
    expect(await leads()).toHaveLength(1);

    // A rule with another basis takes the notice, and files that basis.
    await setRule({ enabled: true, basis: "contract_steps" });

    const purposes: Record<string, string[]> = {};

    for (const notice of [[], ["marketing_follow_up"]]) {
      const id = await submission("lead", { notice });

      purposes[id] = notice;
      expect((await emit(id, "lead")).status).toBe("delivered");
    }

    for (const [id, notice] of Object.entries(purposes)) {
      const rows = (await admin()`
        SELECT t.legal_basis, s.consent_mode, s.consent_purposes
        FROM awcms_crm_lead_source_touches t
        JOIN awcms_engagement_submissions s ON s.id::text = t.external_event_id
        WHERE t.external_event_id = ${id}
      `) as {
        legal_basis: string;
        consent_mode: string;
        consent_purposes: string[];
      }[];

      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        legal_basis: "contract_steps",
        consent_mode: "notice",
        consent_purposes: notice
      });
    }
  });

  test("the lead is shaped like one createLead makes, and the lifecycle count sees it", async () => {
    await setRule({ enabled: true });

    const id = await submission("lead");

    await emit(id, "lead");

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

    // A lead made the application's way (no name, no contact point either), for comparison.
    const revision = (await admin()`
      SELECT revision_id FROM awcms_crm_leads WHERE id = ${made!.id}
    `) as { revision_id: string }[];
    // The deferred consistency guard runs as its own role under RLS (sql/721), so
    // a writer outside the application sets the tenant like the application does.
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

    const id = await submission("lead");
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
          tx`SELECT * FROM awcms_crm_lead_website_intake(${OTHER}::uuid, ${SOURCE}::uuid, ${id}::uuid, 'lead')`
      )
    ).rejects.toThrow();
    expect(await leads()).toHaveLength(0);
  });

  test("an enabled rule cannot be written without a legal basis, a kind other than lead or contact, or a delete", async () => {
    await expect(
      admin()`INSERT INTO awcms_crm_lead_intake_rules (tenant_id, source_kind, source_ref, pipeline_id, enabled)
              VALUES (${TENANT}, 'website_form', ${SOURCE}, ${pipelineId}, true)`
    ).rejects.toThrow();
    await expect(
      admin()`INSERT INTO awcms_crm_lead_intake_rules (tenant_id, source_kind, source_ref, pipeline_id, kinds, legal_basis, enabled)
              VALUES (${TENANT}, 'website_form', ${SOURCE}, ${pipelineId}, ARRAY['interaction'], 'consent', true)`
    ).rejects.toThrow();
    await expect(
      admin()`INSERT INTO awcms_crm_lead_intake_rules (tenant_id, source_kind, source_ref, pipeline_id)
              VALUES (${TENANT}, 'inbound_message', ${SOURCE}, ${pipelineId})`
    ).rejects.toThrow();

    await setRule({ enabled: false });

    const rows = (await admin()`
      SELECT enabled, legal_basis FROM awcms_crm_lead_intake_rules WHERE tenant_id = ${TENANT}
    `) as { enabled: boolean; legal_basis: string }[];

    expect(rows[0]!.enabled).toBe(false);
    await expect(
      withTenantOrThrow(
        getRuntimeSql(),
        TENANT,
        (tx) =>
          tx`DELETE FROM awcms_crm_lead_intake_rules WHERE tenant_id = ${TENANT}`
      )
    ).rejects.toThrow();
  });

  describe("the deferred consistency guard refuses a committer under another tenant (sql/721)", () => {
    async function seedConvertedStage(): Promise<{ revision: string }> {
      const revision = (await admin()`
        SELECT id FROM awcms_crm_pipeline_revisions WHERE tenant_id = ${TENANT}
      `) as { id: string }[];

      await admin().begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`
          INSERT INTO awcms_crm_pipeline_stages (tenant_id, revision_id, stage_key, name, position, category)
          VALUES (${TENANT}, ${revision[0]!.id}, 'won', 'Won', 2, 'converted')
        `;
      });

      return { revision: revision[0]!.id };
    }

    const violation = (tx: Bun.SQL, revision: string) =>
      tx`INSERT INTO awcms_crm_leads (tenant_id, pipeline_id, revision_id, stage_key, stage_category)
         VALUES (${TENANT}, ${pipelineId}, ${revision}, 'won', 'converted')`;
    const setTenant = (tx: Bun.SQL, tenant: string) =>
      tx`SELECT set_config('app.current_tenant_id', ${tenant}, true)`;

    test("a converted lead without a conversion is refused under the right setting, and ALSO when the committer's setting names another tenant or none", async () => {
      const { revision } = await seedConvertedStage();

      // Positive control: the right setting refuses the violation (23514).
      await expect(
        admin().begin(async (tx) => {
          await setTenant(tx, TENANT);
          await violation(tx, revision);
        })
      ).rejects.toMatchObject({ errno: "23514" });

      // Another tenant's setting at COMMIT, as a superuser and as the app role:
      // refused, not silently committed.
      await expect(
        admin().begin(async (tx) => {
          await setTenant(tx, TENANT);
          await violation(tx, revision);
          await setTenant(tx, OTHER);
        })
      ).rejects.toMatchObject({ errno: "42501" });
      await expect(
        withTenantOrThrow(getRuntimeSql(), TENANT, async (tx) => {
          await violation(tx, revision);
          await setTenant(tx, OTHER);
        })
      ).rejects.toMatchObject({ errno: "42501" });

      // No setting at all is refused too.
      await expect(
        admin().begin(async (tx) => {
          await setTenant(tx, TENANT);
          await violation(tx, revision);
          await setTenant(tx, "");
        })
      ).rejects.toMatchObject({ errno: "42501" });

      expect(await leads()).toHaveLength(0);
    });

    test("a lawful lead still commits under its own tenant's setting, and is refused under another's", async () => {
      await seedConvertedStage();
      await setRule({ enabled: true });

      const lawful = await submission("lead");

      await emit(lawful, "lead");
      expect(await leads()).toHaveLength(1);

      const revision = (await admin()`
        SELECT revision_id FROM awcms_crm_leads WHERE tenant_id = ${TENANT}
      `) as { revision_id: string }[];

      await expect(
        admin().begin(async (tx) => {
          await setTenant(tx, TENANT);
          await tx`INSERT INTO awcms_crm_leads (tenant_id, pipeline_id, revision_id, stage_key, stage_category)
                   VALUES (${TENANT}, ${pipelineId}, ${revision[0]!.revision_id}, 'new_lead', 'new')`;
          await setTenant(tx, OTHER);
        })
      ).rejects.toMatchObject({ errno: "42501" });
      expect(await leads()).toHaveLength(1);
    });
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

    test("passes on the migrated schema, with the probe actually run", async () => {
      const result = await checkCrmLeadWebsiteIntake(sql());

      expect(result.status, result.evidence).toBe("pass");
      expect(result.evidence).toContain("behaviour probes passed");
    });

    test("widening the owner role (a column it may write) fails", async () => {
      await expectFail(
        "owner can write a name",
        () =>
          sql()`GRANT INSERT (display_name) ON awcms_crm_leads TO awcms_crm_lead_intaker`,
        () =>
          sql()`REVOKE INSERT (display_name) ON awcms_crm_leads FROM awcms_crm_lead_intaker`
      );
    });

    test("a worker write on the lead tables fails", async () => {
      await expectFail(
        "worker can insert leads",
        () => sql()`GRANT INSERT ON awcms_crm_leads TO awcms_worker`,
        () => sql()`REVOKE INSERT ON awcms_crm_leads FROM awcms_worker`
      );
    });

    test("weakening a floor (a lead may carry a name) fails, in the pin and in the probe", async () => {
      await expectFail(
        "floor without the name rule",
        () =>
          sql()`
          DROP POLICY awcms_crm_leads_intaker_floor_insert ON awcms_crm_leads;
          CREATE POLICY awcms_crm_leads_intaker_floor_insert
            ON awcms_crm_leads AS RESTRICTIVE FOR INSERT TO awcms_crm_lead_intaker
            WITH CHECK (true)`.simple(),
        () =>
          sql()`
          DROP POLICY awcms_crm_leads_intaker_floor_insert ON awcms_crm_leads;
          CREATE POLICY awcms_crm_leads_intaker_floor_insert
            ON awcms_crm_leads AS RESTRICTIVE FOR INSERT TO awcms_crm_lead_intaker
            WITH CHECK (
              display_name IS NULL AND owner_tenant_user_id IS NULL AND status = 'open'
              AND merged_into_lead_id IS NULL AND external_customer_ref IS NULL
              AND created_by IS NULL AND updated_by IS NULL
              AND EXISTS (
                SELECT 1 FROM awcms_crm_lead_intake_rules r
                WHERE r.tenant_id = awcms_crm_leads.tenant_id
                  AND r.pipeline_id = awcms_crm_leads.pipeline_id
                  AND r.source_kind = 'website_form' AND r.enabled
                  AND r.legal_basis <> 'not_stated'))`.simple()
      );
    });

    test("the consistency guard made SECURITY INVOKER again (the worker commits it) fails", async () => {
      await expectFail(
        "guard invoker",
        () =>
          sql()`ALTER FUNCTION awcms_crm_leads_conversion_consistency_guard() SECURITY INVOKER`,
        () =>
          sql()`ALTER FUNCTION awcms_crm_leads_conversion_consistency_guard() SECURITY DEFINER`
      );
    });

    test("widening the consistency role fails", async () => {
      await expectFail(
        "consistency role reads display_name",
        () =>
          sql()`GRANT SELECT (display_name) ON awcms_crm_leads TO awcms_crm_lead_consistency`,
        () =>
          sql()`REVOKE SELECT (display_name) ON awcms_crm_leads FROM awcms_crm_lead_consistency`
      );
    });

    test("disabling the enabled_at stamp trigger fails", async () => {
      await expectFail(
        "stamp trigger off",
        () =>
          sql()`ALTER TABLE awcms_crm_lead_intake_rules DISABLE TRIGGER awcms_crm_lead_intake_rules_enabled_at`,
        () =>
          sql()`ALTER TABLE awcms_crm_lead_intake_rules ENABLE TRIGGER awcms_crm_lead_intake_rules_enabled_at`
      );
    });

    test("an edited function body fails the pin", async () => {
      const body = (await sql()`
        SELECT pg_get_functiondef(p.oid) AS def FROM pg_proc p
        WHERE p.proname = 'awcms_crm_lead_website_intake'
      `) as { def: string }[];
      const original = body[0]!.def;
      const edited = original.replace("AND r.legal_basis <> 'not_stated'", "");

      expect(edited).not.toBe(original);

      await expectFail(
        "function without the legal-basis rule",
        () => sql().unsafe(edited),
        () => sql().unsafe(original)
      );
    });
  });
});
