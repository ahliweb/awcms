/**
 * The readiness pins of the website-form intake writer (sql/720, Issue #1674,
 * owner decision of 9 December 2026: option A). Data and probes only; the check
 * that runs them lives in `security-readiness.ts` (it owns the pin helpers).
 *
 * Why this exists: the event dispatcher runs as `awcms_worker`, which holds no
 * privilege on any lead table. The ONE way it makes a lead is the SECURITY
 * DEFINER function below, owned by the NOLOGIN, memberless role
 * `awcms_crm_lead_intaker` whose privileges are column-scoped INSERTs bounded
 * by RESTRICTIVE floors. A reviewer who widens any of it must change a pin here,
 * and the behavioural probe proves the FLOORS and the FUNCTION, not their text.
 */

import { skipProbe } from "./readiness-probe-skips";

export const CRM_LEAD_INTAKER_ROLE = "awcms_crm_lead_intaker";

/** Column privileges of the owner role, exactly (a privilege not here is a finding; one missing is a finding). */
export const CRM_LEAD_INTAKER_COLUMN_GRANTS: Readonly<
  Record<string, Readonly<Record<"SELECT" | "INSERT", readonly string[]>>>
> = {
  awcms_crm_lead_intake_rules: {
    SELECT: [
      "enabled",
      "enabled_at",
      "kinds",
      "legal_basis",
      "pipeline_id",
      "source_kind",
      "source_ref",
      "tenant_id"
    ],
    INSERT: []
  },
  awcms_crm_pipelines: {
    SELECT: ["current_revision_number", "id", "status", "tenant_id"],
    INSERT: []
  },
  awcms_crm_pipeline_revisions: {
    SELECT: [
      "id",
      "initial_stage_key",
      "pipeline_id",
      "revision_number",
      "tenant_id"
    ],
    INSERT: []
  },
  awcms_crm_pipeline_stages: {
    SELECT: ["category", "revision_id", "stage_key", "tenant_id"],
    INSERT: []
  },
  awcms_crm_leads_settings: { SELECT: ["enabled", "tenant_id"], INSERT: [] },
  awcms_engagement_submissions: {
    SELECT: [
      "consent_mode",
      "id",
      "kind",
      "landing_path",
      "occurred_at",
      "received_at",
      "referrer_host",
      "source_id",
      "status",
      "tenant_id",
      "utm_campaign",
      "utm_medium",
      "utm_source"
    ],
    INSERT: []
  },
  awcms_crm_leads: {
    SELECT: [
      "created_by",
      "display_name",
      "external_customer_ref",
      "id",
      "merged_into_lead_id",
      "owner_tenant_user_id",
      "pipeline_id",
      "status",
      "tenant_id",
      "updated_by"
    ],
    INSERT: [
      "id",
      "pipeline_id",
      "revision_id",
      "stage_category",
      "stage_key",
      "tenant_id"
    ]
  },
  awcms_crm_lead_source_touches: {
    SELECT: [
      "campaign_ref",
      "channel_account_id",
      "external_event_id",
      "id",
      "lead_id",
      "legal_basis",
      "recorded_by",
      "source_kind",
      "tenant_id",
      "touch_number"
    ],
    INSERT: [
      "channel_account_id",
      "external_event_id",
      "landing_path",
      "lead_id",
      "legal_basis",
      "occurred_at",
      "referrer_host",
      "source_kind",
      "tenant_id",
      "touch_number",
      "utm_campaign",
      "utm_medium",
      "utm_source"
    ]
  },
  awcms_crm_lead_transitions: {
    SELECT: [
      "actor_tenant_user_id",
      "corrects_transition_id",
      "from_category",
      "from_stage_key",
      "idempotency_key",
      "kind",
      "lead_id",
      "reason",
      "sequence",
      "tenant_id"
    ],
    INSERT: [
      "kind",
      "lead_id",
      "occurred_at",
      "pipeline_id",
      "revision_id",
      "sequence",
      "tenant_id",
      "to_category",
      "to_stage_key"
    ]
  }
};

export const CRM_LEAD_INTAKE_FUNCTION = {
  signature: "awcms_crm_lead_website_intake(uuid,uuid,uuid,text)",
  owner: CRM_LEAD_INTAKER_ROLE,
  volatility: "v" as const,
  returns: "set" as const,
  body: "DECLARE v_pipeline_id uuid; v_basis text; v_status text; v_revision_id uuid; v_stage_key text; v_stage_category text; v_lead_id uuid; v_touch_id uuid; v_received_at timestamptz; v_occurred_at timestamptz; v_enabled_at timestamptz; v_consent_mode text; v_utm_source text; v_utm_medium text; v_utm_campaign text; v_landing_path text; v_referrer_host text; BEGIN IF p_tenant_id IS NULL OR p_source_id IS NULL OR p_submission_id IS NULL OR p_tenant_id IS DISTINCT FROM NULLIF(current_setting('app.current_tenant_id', true), '')::uuid THEN RAISE EXCEPTION 'awcms_crm_lead_website_intake: the tenant is not the transaction tenant' USING ERRCODE = '42501'; END IF; IF p_kind IS NULL OR p_kind NOT IN ('lead', 'contact') THEN RETURN QUERY SELECT 'kind_not_ruled'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::timestamptz; RETURN; END IF; SELECT s.received_at, s.occurred_at, s.utm_source, s.utm_medium, s.utm_campaign, s.landing_path, s.referrer_host, s.consent_mode INTO v_received_at, v_occurred_at, v_utm_source, v_utm_medium, v_utm_campaign, v_landing_path, v_referrer_host, v_consent_mode FROM awcms_engagement_submissions s WHERE s.tenant_id = p_tenant_id AND s.id = p_submission_id AND s.source_id = p_source_id AND s.kind = p_kind AND s.status = 'received'; IF NOT FOUND THEN RETURN QUERY SELECT 'submission_not_found'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::timestamptz; RETURN; END IF; IF NOT COALESCE((SELECT st.enabled FROM awcms_crm_leads_settings st WHERE st.tenant_id = p_tenant_id), false) THEN RETURN QUERY SELECT 'tenant_disabled'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::timestamptz; RETURN; END IF; SELECT r.pipeline_id, r.legal_basis, r.enabled_at INTO v_pipeline_id, v_basis, v_enabled_at FROM awcms_crm_lead_intake_rules r WHERE r.tenant_id = p_tenant_id AND r.source_kind = 'website_form' AND r.source_ref = p_source_id AND r.enabled AND r.legal_basis <> 'not_stated' AND p_kind = ANY (r.kinds); IF NOT FOUND THEN RETURN QUERY SELECT 'no_rule'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::timestamptz; RETURN; END IF; IF v_enabled_at IS NULL OR v_received_at < v_enabled_at THEN RETURN QUERY SELECT 'before_activation'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::timestamptz; RETURN; END IF; -- The website showed a notice and asked for nothing (Issue #2379), so a rule -- that states consent does not fit this submission. IF v_basis = 'consent' AND v_consent_mode = 'notice' THEN RETURN QUERY SELECT 'notice_is_not_consent'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::timestamptz; RETURN; END IF; PERFORM pg_advisory_xact_lock(hashtextextended( 'crm_leads:intake:' || p_tenant_id::text || ':website_form:' || p_source_id::text || ':' || p_submission_id::text, 0)); SELECT t.lead_id INTO v_lead_id FROM awcms_crm_lead_source_touches t WHERE t.tenant_id = p_tenant_id AND t.source_kind = 'website_form' AND t.channel_account_id = p_source_id AND t.external_event_id = p_submission_id::text; IF FOUND THEN RETURN QUERY SELECT 'duplicate'::text, v_lead_id, NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::timestamptz; RETURN; END IF; SELECT p.status INTO v_status FROM awcms_crm_pipelines p WHERE p.tenant_id = p_tenant_id AND p.id = v_pipeline_id; IF v_status IS DISTINCT FROM 'active' THEN RETURN QUERY SELECT 'pipeline_unavailable'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::timestamptz; RETURN; END IF; SELECT rev.id, rev.initial_stage_key, stg.category INTO v_revision_id, v_stage_key, v_stage_category FROM awcms_crm_pipelines p JOIN awcms_crm_pipeline_revisions rev ON rev.tenant_id = p.tenant_id AND rev.pipeline_id = p.id AND rev.revision_number = p.current_revision_number JOIN awcms_crm_pipeline_stages stg ON stg.tenant_id = rev.tenant_id AND stg.revision_id = rev.id AND stg.stage_key = rev.initial_stage_key WHERE p.tenant_id = p_tenant_id AND p.id = v_pipeline_id; IF v_revision_id IS NULL THEN RETURN QUERY SELECT 'pipeline_unavailable'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::timestamptz; RETURN; END IF; -- A lead may not be born in a converted stage (a converted lead has a live -- conversion, which this path never writes). IF v_stage_category = 'converted' THEN RETURN QUERY SELECT 'pipeline_unavailable'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::timestamptz; RETURN; END IF; v_lead_id := gen_random_uuid(); INSERT INTO awcms_crm_leads (id, tenant_id, pipeline_id, revision_id, stage_key, stage_category) VALUES (v_lead_id, p_tenant_id, v_pipeline_id, v_revision_id, v_stage_key, v_stage_category); INSERT INTO awcms_crm_lead_source_touches (tenant_id, lead_id, touch_number, source_kind, channel_account_id, external_event_id, utm_source, utm_medium, utm_campaign, landing_path, referrer_host, legal_basis, occurred_at) VALUES (p_tenant_id, v_lead_id, 1, 'website_form', p_source_id, p_submission_id::text, CASE WHEN v_utm_source ~ '^[A-Za-z0-9._~+-]{1,100}$' THEN v_utm_source END, CASE WHEN v_utm_medium ~ '^[A-Za-z0-9._~+-]{1,100}$' THEN v_utm_medium END, CASE WHEN v_utm_campaign ~ '^[A-Za-z0-9._~+-]{1,100}$' THEN v_utm_campaign END, CASE WHEN v_landing_path ~ '^/[^?#%@[:space:]]*$' AND char_length(v_landing_path) <= 200 THEN v_landing_path END, CASE WHEN v_referrer_host ~ '^[a-z0-9.-]{1,253}$' THEN v_referrer_host END, v_basis, v_occurred_at); INSERT INTO awcms_crm_lead_transitions (tenant_id, lead_id, sequence, kind, pipeline_id, revision_id, to_stage_key, to_category, occurred_at) VALUES (p_tenant_id, v_lead_id, 1, 'created', v_pipeline_id, v_revision_id, v_stage_key, v_stage_category, v_occurred_at); SELECT t.id INTO v_touch_id FROM awcms_crm_lead_source_touches t WHERE t.tenant_id = p_tenant_id AND t.lead_id = v_lead_id AND t.touch_number = 1; RETURN QUERY SELECT 'created'::text, v_lead_id, v_touch_id, v_pipeline_id, v_revision_id, v_stage_key, v_stage_category, v_basis, v_occurred_at; END;"
};

/**
 * sql/945 (Issue #1674, owner decision of 16 December 2026): the inbound-message
 * writer has its OWN owner role. The website role above keeps exactly its
 * pre-945 privileges and floors; this role holds the column-scoped reads of the
 * two Telegram tables, which the website role never holds, and floors that admit
 * only `inbound_message`.
 */
export const CRM_LEAD_INBOUND_INTAKER_ROLE = "awcms_crm_lead_inbound_intaker";

export const CRM_LEAD_INBOUND_INTAKER_COLUMN_GRANTS: Readonly<
  Record<string, Readonly<Record<"SELECT" | "INSERT", readonly string[]>>>
> = {
  awcms_crm_lead_intake_rules: {
    SELECT: [
      "enabled",
      "enabled_at",
      "kinds",
      "legal_basis",
      "pipeline_id",
      "source_kind",
      "source_ref",
      "tenant_id"
    ],
    INSERT: []
  },
  awcms_crm_pipelines: {
    SELECT: ["current_revision_number", "id", "status", "tenant_id"],
    INSERT: []
  },
  awcms_crm_pipeline_revisions: {
    SELECT: [
      "id",
      "initial_stage_key",
      "pipeline_id",
      "revision_number",
      "tenant_id"
    ],
    INSERT: []
  },
  awcms_crm_pipeline_stages: {
    SELECT: ["category", "revision_id", "stage_key", "tenant_id"],
    INSERT: []
  },
  awcms_crm_leads_settings: { SELECT: ["enabled", "tenant_id"], INSERT: [] },
  // The receipt ledger and the contacts: what the decision needs, nothing else
  // (no hash, ciphertext, label or body).
  awcms_telegram_engagement_inbound: {
    SELECT: [
      "account_id",
      "contact_id",
      "outcome",
      "received_at",
      "tenant_id",
      "update_id",
      "update_kind"
    ],
    INSERT: []
  },
  awcms_telegram_engagement_contacts: {
    SELECT: ["account_id", "id", "state", "tenant_id"],
    INSERT: []
  },
  // The consent ledger, read inline with the semantics of the sql/972 port
  // `awcms_telegram_engagement_contact_opted_out` (any opt-out blocks): the
  // port is created by a later migration, so it cannot be granted from sql/945.
  awcms_telegram_engagement_consents: {
    SELECT: ["action", "contact_id", "evidence_seq", "purpose", "tenant_id"],
    INSERT: []
  },
  awcms_crm_leads: {
    SELECT: [
      "created_by",
      "display_name",
      "external_customer_ref",
      "id",
      "merged_into_lead_id",
      "owner_tenant_user_id",
      "pipeline_id",
      "status",
      "tenant_id",
      "updated_by"
    ],
    INSERT: [
      "id",
      "pipeline_id",
      "revision_id",
      "stage_category",
      "stage_key",
      "tenant_id"
    ]
  },
  awcms_crm_lead_source_touches: {
    SELECT: [
      "campaign_ref",
      "channel_account_id",
      "external_event_id",
      "id",
      "lead_id",
      "legal_basis",
      "recorded_by",
      "source_kind",
      "tenant_id",
      "touch_number"
    ],
    // A message carries no attribution: no utm, landing path or referrer.
    INSERT: [
      "channel_account_id",
      "external_event_id",
      "lead_id",
      "legal_basis",
      "occurred_at",
      "source_kind",
      "tenant_id",
      "touch_number"
    ]
  },
  awcms_crm_lead_transitions: {
    SELECT: [
      "actor_tenant_user_id",
      "corrects_transition_id",
      "from_category",
      "from_stage_key",
      "idempotency_key",
      "kind",
      "lead_id",
      "reason",
      "sequence",
      "tenant_id"
    ],
    INSERT: [
      "kind",
      "lead_id",
      "occurred_at",
      "pipeline_id",
      "revision_id",
      "sequence",
      "tenant_id",
      "to_category",
      "to_stage_key"
    ]
  }
};

/** The six floors of the inbound role: the same shape as the website role's, admitting `inbound_message` only. */
export const CRM_LEAD_INBOUND_INTAKER_FLOOR_POLICIES: readonly {
  table: string;
  policy: string;
  role: string;
  command: "r" | "a";
  expression: string;
  withCheck?: string;
}[] = [
  {
    table: "awcms_crm_lead_source_touches",
    policy: "awcms_crm_lead_source_touches_inbound_intaker_floor_insert",
    role: CRM_LEAD_INBOUND_INTAKER_ROLE,
    command: "a",
    expression: "",
    withCheck:
      "((source_kind = 'inbound_message'::text) AND (touch_number = 1) AND (campaign_ref IS NULL) AND (recorded_by IS NULL) AND (EXISTS ( SELECT 1 FROM awcms_crm_lead_intake_rules r WHERE ((r.tenant_id = awcms_crm_lead_source_touches.tenant_id) AND (r.source_kind = 'inbound_message'::text) AND (r.source_ref = awcms_crm_lead_source_touches.channel_account_id) AND r.enabled AND (r.legal_basis = awcms_crm_lead_source_touches.legal_basis) AND (r.legal_basis <> 'not_stated'::text)))))"
  },
  {
    table: "awcms_crm_lead_source_touches",
    policy: "awcms_crm_lead_source_touches_inbound_intaker_floor_select",
    role: CRM_LEAD_INBOUND_INTAKER_ROLE,
    command: "r",
    expression: "(source_kind = 'inbound_message'::text)"
  },
  {
    table: "awcms_crm_lead_transitions",
    policy: "awcms_crm_lead_transitions_inbound_intaker_floor_insert",
    role: CRM_LEAD_INBOUND_INTAKER_ROLE,
    command: "a",
    expression: "",
    withCheck:
      "((kind = 'created'::text) AND (sequence = 1) AND (from_stage_key IS NULL) AND (from_category IS NULL) AND (reason IS NULL) AND (actor_tenant_user_id IS NULL) AND (idempotency_key IS NULL) AND (corrects_transition_id IS NULL))"
  },
  {
    table: "awcms_crm_lead_transitions",
    policy: "awcms_crm_lead_transitions_inbound_intaker_floor_select",
    role: CRM_LEAD_INBOUND_INTAKER_ROLE,
    command: "r",
    expression: "false"
  },
  {
    table: "awcms_crm_leads",
    policy: "awcms_crm_leads_inbound_intaker_floor_insert",
    role: CRM_LEAD_INBOUND_INTAKER_ROLE,
    command: "a",
    expression: "",
    withCheck:
      "((display_name IS NULL) AND (owner_tenant_user_id IS NULL) AND (status = 'open'::text) AND (merged_into_lead_id IS NULL) AND (external_customer_ref IS NULL) AND (created_by IS NULL) AND (updated_by IS NULL) AND (EXISTS ( SELECT 1 FROM awcms_crm_lead_intake_rules r WHERE ((r.tenant_id = awcms_crm_leads.tenant_id) AND (r.pipeline_id = awcms_crm_leads.pipeline_id) AND (r.source_kind = 'inbound_message'::text) AND r.enabled AND (r.legal_basis <> 'not_stated'::text)))))"
  },
  {
    table: "awcms_crm_leads",
    policy: "awcms_crm_leads_inbound_intaker_floor_select",
    role: CRM_LEAD_INBOUND_INTAKER_ROLE,
    command: "r",
    expression: "false"
  }
];

export const CRM_LEAD_INBOUND_INTAKE_FUNCTION = {
  signature: "awcms_crm_lead_inbound_intake(uuid,uuid,uuid,bigint)",
  owner: CRM_LEAD_INBOUND_INTAKER_ROLE,
  volatility: "v" as const,
  returns: "set" as const,
  body: "DECLARE v_pipeline_id uuid; v_basis text; v_status text; v_revision_id uuid; v_stage_key text; v_stage_category text; v_lead_id uuid; v_touch_id uuid; v_received_at timestamptz; v_enabled_at timestamptz; v_contact_state text; v_opted_out boolean; v_inserted integer; BEGIN IF p_tenant_id IS NULL OR p_account_id IS NULL OR p_contact_ref IS NULL OR p_update_id IS NULL OR p_update_id < 0 OR p_tenant_id IS DISTINCT FROM NULLIF(current_setting('app.current_tenant_id', true), '')::uuid THEN RAISE EXCEPTION 'awcms_crm_lead_inbound_intake: the tenant is not the transaction tenant' USING ERRCODE = '42501'; END IF; SELECT i.received_at INTO v_received_at FROM awcms_telegram_engagement_inbound i WHERE i.tenant_id = p_tenant_id AND i.account_id = p_account_id AND i.update_id = p_update_id AND i.update_kind = 'message' AND i.outcome = 'published' AND i.contact_id = p_contact_ref; IF NOT FOUND THEN RETURN QUERY SELECT 'message_not_found'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::timestamptz; RETURN; END IF; SELECT c.state INTO v_contact_state FROM awcms_telegram_engagement_contacts c WHERE c.tenant_id = p_tenant_id AND c.id = p_contact_ref AND c.account_id = p_account_id; IF v_contact_state IS DISTINCT FROM 'started' THEN RETURN QUERY SELECT 'contact_unavailable'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::timestamptz; RETURN; END IF; SELECT COALESCE(bool_or(latest.action = 'opt_out'), false) INTO v_opted_out FROM ( SELECT DISTINCT ON (c.purpose) c.action FROM awcms_telegram_engagement_consents c WHERE c.tenant_id = p_tenant_id AND c.contact_id = p_contact_ref ORDER BY c.purpose, c.evidence_seq DESC ) latest; IF v_opted_out THEN RETURN QUERY SELECT 'opted_out'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::timestamptz; RETURN; END IF; IF NOT COALESCE((SELECT st.enabled FROM awcms_crm_leads_settings st WHERE st.tenant_id = p_tenant_id), false) THEN RETURN QUERY SELECT 'tenant_disabled'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::timestamptz; RETURN; END IF; SELECT r.pipeline_id, r.legal_basis, r.enabled_at INTO v_pipeline_id, v_basis, v_enabled_at FROM awcms_crm_lead_intake_rules r WHERE r.tenant_id = p_tenant_id AND r.source_kind = 'inbound_message' AND r.source_ref = p_account_id AND r.enabled AND r.legal_basis <> 'not_stated' AND 'message' = ANY (r.kinds); IF NOT FOUND THEN RETURN QUERY SELECT 'no_rule'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::timestamptz; RETURN; END IF; IF v_enabled_at IS NULL OR v_received_at < v_enabled_at THEN RETURN QUERY SELECT 'before_activation'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::timestamptz; RETURN; END IF; PERFORM pg_advisory_xact_lock(hashtextextended( 'crm_leads:intake:' || p_tenant_id::text || ':inbound_message:' || p_account_id::text || ':' || p_contact_ref::text, 0)); SELECT t.lead_id INTO v_lead_id FROM awcms_crm_lead_source_touches t WHERE t.tenant_id = p_tenant_id AND t.source_kind = 'inbound_message' AND t.channel_account_id = p_account_id AND t.external_event_id = p_contact_ref::text; IF FOUND THEN RETURN QUERY SELECT 'duplicate'::text, v_lead_id, NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::timestamptz; RETURN; END IF; SELECT p.status INTO v_status FROM awcms_crm_pipelines p WHERE p.tenant_id = p_tenant_id AND p.id = v_pipeline_id; IF v_status IS DISTINCT FROM 'active' THEN RETURN QUERY SELECT 'pipeline_unavailable'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::timestamptz; RETURN; END IF; SELECT rev.id, rev.initial_stage_key, stg.category INTO v_revision_id, v_stage_key, v_stage_category FROM awcms_crm_pipelines p JOIN awcms_crm_pipeline_revisions rev ON rev.tenant_id = p.tenant_id AND rev.pipeline_id = p.id AND rev.revision_number = p.current_revision_number JOIN awcms_crm_pipeline_stages stg ON stg.tenant_id = rev.tenant_id AND stg.revision_id = rev.id AND stg.stage_key = rev.initial_stage_key WHERE p.tenant_id = p_tenant_id AND p.id = v_pipeline_id; IF v_revision_id IS NULL OR v_stage_category = 'converted' THEN RETURN QUERY SELECT 'pipeline_unavailable'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::timestamptz; RETURN; END IF; v_lead_id := gen_random_uuid(); INSERT INTO awcms_crm_leads (id, tenant_id, pipeline_id, revision_id, stage_key, stage_category) VALUES (v_lead_id, p_tenant_id, v_pipeline_id, v_revision_id, v_stage_key, v_stage_category); INSERT INTO awcms_crm_lead_source_touches (tenant_id, lead_id, touch_number, source_kind, channel_account_id, external_event_id, legal_basis, occurred_at) VALUES (p_tenant_id, v_lead_id, 1, 'inbound_message', p_account_id, p_contact_ref::text, v_basis, v_received_at) ON CONFLICT (tenant_id, source_kind, COALESCE(channel_account_id, '00000000-0000-0000-0000-000000000000'::uuid), external_event_id) WHERE external_event_id IS NOT NULL DO NOTHING; GET DIAGNOSTICS v_inserted = ROW_COUNT; IF v_inserted <> 1 THEN RAISE EXCEPTION 'awcms_crm_lead_inbound_intake: the intake key was taken concurrently' USING ERRCODE = '40001'; END IF; INSERT INTO awcms_crm_lead_transitions (tenant_id, lead_id, sequence, kind, pipeline_id, revision_id, to_stage_key, to_category, occurred_at) VALUES (p_tenant_id, v_lead_id, 1, 'created', v_pipeline_id, v_revision_id, v_stage_key, v_stage_category, v_received_at); SELECT t.id INTO v_touch_id FROM awcms_crm_lead_source_touches t WHERE t.tenant_id = p_tenant_id AND t.lead_id = v_lead_id AND t.touch_number = 1; RETURN QUERY SELECT 'created'::text, v_lead_id, v_touch_id, v_pipeline_id, v_revision_id, v_stage_key, v_stage_category, v_basis, v_received_at; END;"
};

/**
 * The CHECK constraints of the rule table, exactly (sql/720, widened by sql/945:
 * the second source kind, the `message` kind, and the tie of the kinds to the
 * source kind). Pinned from the catalog, so they are covered even where the
 * superuser-only behaviour probes are skipped.
 */
export const CRM_LEAD_INTAKE_RULE_CHECKS: Readonly<Record<string, string>> = {
  awcms_crm_lead_intake_rules_basis_check:
    "CHECK ((legal_basis = ANY (ARRAY['consent'::text, 'contract_steps'::text, 'legitimate_interest'::text, 'not_stated'::text])))",
  awcms_crm_lead_intake_rules_enabled_at_check:
    "CHECK ((enabled = (enabled_at IS NOT NULL)))",
  awcms_crm_lead_intake_rules_enabled_basis_check:
    "CHECK (((NOT enabled) OR (legal_basis <> 'not_stated'::text)))",
  awcms_crm_lead_intake_rules_kind_check:
    "CHECK ((source_kind = ANY (ARRAY['website_form'::text, 'inbound_message'::text])))",
  awcms_crm_lead_intake_rules_kinds_by_source_check:
    "CHECK ((((source_kind = 'website_form'::text) AND (kinds <@ ARRAY['lead'::text, 'contact'::text])) OR ((source_kind = 'inbound_message'::text) AND (kinds = ARRAY['message'::text]))))",
  awcms_crm_lead_intake_rules_kinds_check:
    "CHECK ((((cardinality(kinds) >= 1) AND (cardinality(kinds) <= 2)) AND (kinds <@ ARRAY['lead'::text, 'contact'::text, 'message'::text])))",
  awcms_crm_lead_intake_rules_version_check: "CHECK ((version >= 1))"
};

/** The rule table carries exactly the pinned CHECK constraints, with exactly their definitions. */
export async function checkCrmLeadIntakeRuleChecks(
  db: Bun.SQL,
  normalize: (expression: string) => string
): Promise<string[]> {
  const rows = (await db`
    SELECT c.conname AS name, pg_get_constraintdef(c.oid) AS definition
    FROM pg_constraint c
    WHERE c.conrelid = to_regclass('awcms_crm_lead_intake_rules') AND c.contype = 'c'
  `) as { name: string; definition: string }[];
  const actual = new Map(rows.map((r) => [r.name, normalize(r.definition)]));
  const findings: string[] = [];

  for (const [name, definition] of Object.entries(
    CRM_LEAD_INTAKE_RULE_CHECKS
  )) {
    const held = actual.get(name);

    if (held === undefined) {
      findings.push(`awcms_crm_lead_intake_rules lost its CHECK ${name}`);
    } else if (held !== normalize(definition)) {
      findings.push(
        `awcms_crm_lead_intake_rules CHECK ${name} is no longer the reviewed one (${held})`
      );
    }
  }

  for (const name of actual.keys()) {
    if (!(name in CRM_LEAD_INTAKE_RULE_CHECKS)) {
      findings.push(
        `awcms_crm_lead_intake_rules has an unreviewed CHECK ${name}`
      );
    }
  }

  return findings;
}

/** sql/721: the deferred consistency guard of a lead, run as its own narrow role whoever commits. */
export const CRM_LEAD_CONSISTENCY_ROLE = "awcms_crm_lead_consistency";

export const CRM_LEAD_CONSISTENCY_COLUMN_GRANTS: Readonly<
  Record<string, Readonly<Record<"SELECT", readonly string[]>>>
> = {
  awcms_crm_leads: {
    SELECT: ["external_customer_ref", "id", "stage_category", "tenant_id"]
  },
  awcms_crm_lead_conversions: {
    SELECT: ["lead_id", "reversed_at", "tenant_id"]
  }
};

export const CRM_LEAD_CONSISTENCY_FUNCTION = {
  signature: "awcms_crm_leads_conversion_consistency_guard()",
  owner: CRM_LEAD_CONSISTENCY_ROLE,
  volatility: "v" as const,
  returns: "trigger" as const,
  body: "DECLARE target_lead uuid; lead_category text; lead_customer_ref text; has_live_conversion boolean; BEGIN -- The tenant of the row must be the transaction's tenant. Under RLS this role -- sees only the transaction tenant's rows, so a COMMIT whose -- `app.current_tenant_id` names ANOTHER tenant would find nothing and pass a -- violation through (`NOT FOUND` below). An unset or empty setting is refused -- the same way, so the check cannot be skipped by the settings of the committer. IF NEW.tenant_id IS DISTINCT FROM NULLIF(current_setting('app.current_tenant_id', true), '')::uuid THEN RAISE EXCEPTION 'awcms_crm_leads_conversion_consistency_guard: the row is not of the transaction tenant' USING ERRCODE = '42501'; END IF; IF TG_TABLE_NAME = 'awcms_crm_leads' THEN target_lead := NEW.id; ELSE target_lead := NEW.lead_id; END IF; SELECT stage_category, external_customer_ref INTO lead_category, lead_customer_ref FROM awcms_crm_leads WHERE tenant_id = NEW.tenant_id AND id = target_lead; IF NOT FOUND THEN RETURN NULL; END IF; has_live_conversion := EXISTS ( SELECT 1 FROM awcms_crm_lead_conversions WHERE tenant_id = NEW.tenant_id AND lead_id = target_lead AND reversed_at IS NULL ); IF (lead_category = 'converted') IS DISTINCT FROM has_live_conversion THEN RAISE EXCEPTION 'a lead is in a converted stage if and only if it has a live conversion record' USING ERRCODE = '23514'; END IF; IF lead_customer_ref IS NOT NULL AND NOT has_live_conversion THEN RAISE EXCEPTION 'a lead carries an external customer reference only while it has a live conversion' USING ERRCODE = '23514'; END IF; RETURN NULL; END;"
};

/**
 * sql/720, replaced by sql/1000 (Issue #1943): the database's own stamp of when
 * a rule went on, which also restarts when the basis, kinds or pipeline of an
 * enabled rule change.
 */
export const CRM_LEAD_INTAKE_RULES_ENABLED_AT_TRIGGER = {
  table: "awcms_crm_lead_intake_rules",
  trigger: "awcms_crm_lead_intake_rules_enabled_at",
  fn: "awcms_crm_lead_intake_rules_enabled_at_guard",
  body: "BEGIN IF NEW.enabled THEN IF TG_OP = 'INSERT' OR NOT OLD.enabled THEN NEW.enabled_at := now(); ELSIF NEW.legal_basis IS DISTINCT FROM OLD.legal_basis OR NEW.pipeline_id IS DISTINCT FROM OLD.pipeline_id OR (SELECT COALESCE(array_agg(k ORDER BY k), ARRAY[]::text[]) FROM unnest(NEW.kinds) AS k) IS DISTINCT FROM (SELECT COALESCE(array_agg(k ORDER BY k), ARRAY[]::text[]) FROM unnest(OLD.kinds) AS k) THEN NEW.enabled_at := now(); ELSE NEW.enabled_at := OLD.enabled_at; END IF; ELSE NEW.enabled_at := NULL; END IF; RETURN NEW; END;"
};

/** The six floors, to their canonical expressions. */
export const CRM_LEAD_INTAKER_FLOOR_POLICIES: readonly {
  table: string;
  policy: string;
  role: string;
  command: "r" | "a";
  expression: string;
  withCheck?: string;
}[] = [
  {
    table: "awcms_crm_lead_source_touches",
    policy: "awcms_crm_lead_source_touches_intaker_floor_insert",
    role: CRM_LEAD_INTAKER_ROLE,
    command: "a",
    expression: "",
    withCheck:
      "((source_kind = 'website_form'::text) AND (touch_number = 1) AND (campaign_ref IS NULL) AND (recorded_by IS NULL) AND (EXISTS ( SELECT 1 FROM awcms_crm_lead_intake_rules r WHERE ((r.tenant_id = awcms_crm_lead_source_touches.tenant_id) AND (r.source_kind = 'website_form'::text) AND (r.source_ref = awcms_crm_lead_source_touches.channel_account_id) AND r.enabled AND (r.legal_basis = awcms_crm_lead_source_touches.legal_basis) AND (r.legal_basis <> 'not_stated'::text)))))"
  },
  {
    table: "awcms_crm_lead_source_touches",
    policy: "awcms_crm_lead_source_touches_intaker_floor_select",
    role: CRM_LEAD_INTAKER_ROLE,
    command: "r",
    expression: "(source_kind = 'website_form'::text)"
  },
  {
    table: "awcms_crm_lead_transitions",
    policy: "awcms_crm_lead_transitions_intaker_floor_insert",
    role: CRM_LEAD_INTAKER_ROLE,
    command: "a",
    expression: "",
    withCheck:
      "((kind = 'created'::text) AND (sequence = 1) AND (from_stage_key IS NULL) AND (from_category IS NULL) AND (reason IS NULL) AND (actor_tenant_user_id IS NULL) AND (idempotency_key IS NULL) AND (corrects_transition_id IS NULL))"
  },
  {
    table: "awcms_crm_lead_transitions",
    policy: "awcms_crm_lead_transitions_intaker_floor_select",
    role: CRM_LEAD_INTAKER_ROLE,
    command: "r",
    expression: "false"
  },
  {
    table: "awcms_crm_leads",
    policy: "awcms_crm_leads_intaker_floor_insert",
    role: CRM_LEAD_INTAKER_ROLE,
    command: "a",
    expression: "",
    withCheck:
      "((display_name IS NULL) AND (owner_tenant_user_id IS NULL) AND (status = 'open'::text) AND (merged_into_lead_id IS NULL) AND (external_customer_ref IS NULL) AND (created_by IS NULL) AND (updated_by IS NULL) AND (EXISTS ( SELECT 1 FROM awcms_crm_lead_intake_rules r WHERE ((r.tenant_id = awcms_crm_leads.tenant_id) AND (r.pipeline_id = awcms_crm_leads.pipeline_id) AND (r.source_kind = 'website_form'::text) AND r.enabled AND (r.legal_basis <> 'not_stated'::text)))))"
  },
  {
    table: "awcms_crm_leads",
    policy: "awcms_crm_leads_intaker_floor_select",
    role: CRM_LEAD_INTAKER_ROLE,
    command: "r",
    expression: "false"
  }
];

const WORKER_ROLE = "awcms_worker";
const LEAD_WRITE_TABLES = [
  "awcms_crm_leads",
  "awcms_crm_lead_source_touches",
  "awcms_crm_lead_transitions",
  "awcms_crm_lead_intake_rules"
] as const;

/**
 * The catalogue half: the owner role holds exactly the reviewed column
 * privileges and no table-level one, every policy that reaches it is one of the
 * pinned RESTRICTIVE floors, every PERMISSIVE policy that reaches it on those
 * tables is the table's tenant isolation exactly, it is NOLOGIN, memberless and
 * without BYPASSRLS, and `awcms_worker` holds no privilege at all on the rule
 * table and no INSERT or UPDATE on the lead tables (its only way in is EXECUTE).
 */
export async function checkCrmLeadIntakerPrivileges(
  db: Bun.SQL,
  normalize: (expression: string) => string
): Promise<string[]> {
  const findings: string[] = [];

  for (const spec of INTAKER_ROLE_SPECS) {
    findings.push(...(await checkIntakerRole(db, normalize, spec)));
  }

  const workerWrites = (await db`
    SELECT table_name, privilege_type
    FROM information_schema.role_table_grants
    WHERE grantee = ${WORKER_ROLE} AND table_schema = current_schema()
      AND table_name = ANY (${db.array([...LEAD_WRITE_TABLES], "text")})
      AND (privilege_type <> 'SELECT' OR table_name = 'awcms_crm_lead_intake_rules')
    UNION ALL
    SELECT table_name, privilege_type
    FROM information_schema.column_privileges
    WHERE grantee = ${WORKER_ROLE} AND table_schema = current_schema()
      AND table_name = ANY (${db.array([...LEAD_WRITE_TABLES], "text")})
      AND (privilege_type <> 'SELECT' OR table_name = 'awcms_crm_lead_intake_rules')
  `) as { table_name: string; privilege_type: string }[];

  for (const row of workerWrites) {
    findings.push(
      `${WORKER_ROLE} holds ${row.privilege_type} on ${row.table_name}; its only way to make a lead is EXECUTE on an intake function`
    );
  }

  // Neither writer role may reach the other kind's source tables: the website
  // role reads no Telegram table, and the inbound role reads no submission.
  const crossed = (await db`
    SELECT grantee, table_name, column_name
    FROM information_schema.column_privileges
    WHERE table_schema = current_schema()
      AND (
        (grantee = ${CRM_LEAD_INTAKER_ROLE} AND table_name LIKE 'awcms_telegram_engagement_%')
        OR (grantee = ${CRM_LEAD_INBOUND_INTAKER_ROLE} AND table_name = 'awcms_engagement_submissions')
      )
  `) as { grantee: string; table_name: string; column_name: string }[];

  for (const row of crossed) {
    findings.push(
      `${row.grantee} holds a privilege on ${row.table_name}.${row.column_name}, a source table of the OTHER intake kind`
    );
  }

  return findings;
}

type IntakerRoleSpec = {
  role: string;
  grants: Readonly<
    Record<string, Readonly<Record<"SELECT" | "INSERT", readonly string[]>>>
  >;
  floors: readonly { policy: string }[];
};

const INTAKER_ROLE_SPECS: readonly IntakerRoleSpec[] = [
  {
    role: CRM_LEAD_INTAKER_ROLE,
    grants: CRM_LEAD_INTAKER_COLUMN_GRANTS,
    floors: CRM_LEAD_INTAKER_FLOOR_POLICIES
  },
  {
    role: CRM_LEAD_INBOUND_INTAKER_ROLE,
    grants: CRM_LEAD_INBOUND_INTAKER_COLUMN_GRANTS,
    floors: CRM_LEAD_INBOUND_INTAKER_FLOOR_POLICIES
  }
];

async function checkIntakerRole(
  db: Bun.SQL,
  normalize: (expression: string) => string,
  spec: IntakerRoleSpec
): Promise<string[]> {
  const findings: string[] = [];
  const intakerRole = spec.role;
  const role = (await db`
    SELECT rolcanlogin, rolsuper, rolbypassrls,
           (SELECT count(*)::int FROM pg_auth_members m WHERE m.roleid = r.oid) AS members,
           (SELECT count(*)::int FROM pg_auth_members m WHERE m.member = r.oid) AS memberships
    FROM pg_roles r WHERE rolname = ${intakerRole}
  `) as {
    rolcanlogin: boolean;
    rolsuper: boolean;
    rolbypassrls: boolean;
    members: number;
    memberships: number;
  }[];

  if (!role[0]) return [`${intakerRole} does not exist`];

  if (
    role[0].rolcanlogin ||
    role[0].rolsuper ||
    role[0].rolbypassrls ||
    role[0].members > 0 ||
    role[0].memberships > 0
  ) {
    findings.push(
      `${intakerRole} must be NOLOGIN, NOSUPERUSER, NOBYPASSRLS, with no members and no memberships`
    );
  }

  const held = (await db`
    SELECT table_name, column_name, privilege_type
    FROM information_schema.column_privileges
    WHERE grantee = ${intakerRole} AND table_schema = current_schema()
  `) as { table_name: string; column_name: string; privilege_type: string }[];
  const tableLevel = (await db`
    SELECT table_name, privilege_type
    FROM information_schema.role_table_grants
    WHERE grantee = ${intakerRole} AND table_schema = current_schema()
  `) as { table_name: string; privilege_type: string }[];

  if (tableLevel.length > 0) {
    findings.push(
      `${intakerRole} holds table-level privileges (${tableLevel.map((r) => `${r.privilege_type} on ${r.table_name}`).join(", ")}); every privilege must be column-scoped`
    );
  }

  const expected = new Set<string>();

  for (const [table, grants] of Object.entries(spec.grants)) {
    for (const [privilege, columns] of Object.entries(grants)) {
      for (const column of columns)
        expected.add(`${privilege} ${table}.${column}`);
    }
  }

  const actual = new Set(
    held.map((r) => `${r.privilege_type} ${r.table_name}.${r.column_name}`)
  );

  for (const grant of actual) {
    if (!expected.has(grant)) {
      findings.push(
        `${intakerRole} holds ${grant}, which is not a reviewed privilege`
      );
    }
  }

  for (const grant of expected) {
    if (!actual.has(grant)) {
      findings.push(`${intakerRole} lost the reviewed privilege ${grant}`);
    }
  }

  const reached = (await db`
    SELECT c.relname AS table_name, p.polname AS policy, p.polpermissive AS permissive
    FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid
    WHERE to_regrole(${intakerRole})::oid = ANY (p.polroles)
  `) as { table_name: string; policy: string; permissive: boolean }[];
  const pinned = new Set(spec.floors.map((p) => p.policy));

  for (const row of reached) {
    if (row.permissive || !pinned.has(row.policy)) {
      findings.push(
        `${row.table_name} policy ${row.policy} names ${intakerRole} and is ${row.permissive ? "PERMISSIVE" : "not a reviewed floor"}`
      );
    }
  }

  const tenantIsolation =
    "(tenant_id = (current_setting('app.current_tenant_id'::text))::uuid)";
  const permissive = (await db`
    SELECT c.relname AS table_name, p.polname AS policy, p.polcmd::text AS command,
           pg_get_expr(p.polqual, p.polrelid) AS expression
    FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid
    WHERE p.polpermissive
      AND c.relname = ANY (${db.array(Object.keys(spec.grants), "text")})
      AND (0::oid = ANY (p.polroles)
           OR to_regrole(${intakerRole})::oid = ANY (p.polroles))
  `) as {
    table_name: string;
    policy: string;
    command: string;
    expression: string | null;
  }[];

  for (const row of permissive) {
    if (
      row.policy !== `${row.table_name}_tenant_isolation` ||
      row.command !== "*" ||
      normalize(row.expression ?? "") !== tenantIsolation
    ) {
      findings.push(
        `${row.table_name} has a PERMISSIVE policy ${row.policy} that reaches ${intakerRole} and is not the table's tenant isolation exactly; the floors only narrow, so this widens the role`
      );
    }
  }

  return findings;
}

type Probe = { ran: boolean; finding?: string };

/**
 * The behavioural half, in ONE transaction that is always rolled back (needs a
 * superuser; otherwise `ran: false`). It proves the FUNCTION and the FLOORS, with
 * positive controls so a function that refuses everything does not pass:
 *
 *   as awcms_worker: no rule -> `no_rule` (no lead); a disabled rule -> `no_rule`;
 *     an enabled rule without a submission -> `submission_not_found`; a withdrawn
 *     submission and one of another source/kind -> `submission_not_found`; the
 *     module switch off -> `tenant_disabled`; an `interaction` -> `kind_not_ruled`;
 *     an enabled rule and a real submission -> `created` (one lead, unowned,
 *     nameless, the rule's pipeline and basis, one first touch, one `created`
 *     transition); the same submission again -> `duplicate` (still one lead); a
 *     tenant argument that is not the transaction tenant RAISES; a direct INSERT
 *     into a lead table, and a read of the rule table, are denied;
 *   as awcms_crm_lead_intaker: it can read no lead, and every INSERT that
 *     steps outside a floor (a name, an owner, a creator, a pipeline no enabled
 *     rule points to, a touch of another kind or legal basis, a `moved`
 *     transition) is refused.
 */
export async function probeCrmLeadWebsiteIntake(db: Bun.SQL): Promise<Probe> {
  const can = (await db`
    SELECT rolsuper AS can FROM pg_roles WHERE rolname = current_user
  `) as { can: boolean }[];

  if (!can[0]?.can) {
    return skipProbe("probeCrmLeadWebsiteIntake", { ran: false });
  }

  const unexpected: string[] = [];
  const ROLLBACK = new Error("rollback");

  try {
    await db.begin(async (tx) => {
      const tenant = crypto.randomUUID();
      const other = crypto.randomUUID();
      const source = crypto.randomUUID();
      const otherSource = crypto.randomUUID();
      const expect = (ok: boolean, message: string) => {
        if (!ok) unexpected.push(message);
      };

      await tx`SET LOCAL session_replication_role = replica`;

      for (const id of [tenant, other]) {
        await tx`
          INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
          VALUES (${id}, ${`probe-${id.slice(0, 8)}`}, 'probe')
        `;
      }

      const profile = (await tx`
        INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
        VALUES (${tenant}, 'person', 'probe staff') RETURNING id
      `) as { id: string }[];
      const identity = (await tx`
        INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
        VALUES (${tenant}, ${profile[0]!.id}, ${`probe-${crypto.randomUUID()}`}, 'x')
        RETURNING id
      `) as { id: string }[];
      const user = (await tx`
        INSERT INTO awcms_tenant_users (tenant_id, identity_id)
        VALUES (${tenant}, ${identity[0]!.id}) RETURNING id
      `) as { id: string }[];
      const pipeline = (await tx`
        INSERT INTO awcms_crm_pipelines (tenant_id, code, name, current_revision_number)
        VALUES (${tenant}, 'probe', 'probe', 1) RETURNING id
      `) as { id: string }[];
      const revision = (await tx`
        INSERT INTO awcms_crm_pipeline_revisions
          (tenant_id, pipeline_id, revision_number, initial_stage_key,
           definition_hash, published_by)
        VALUES (${tenant}, ${pipeline[0]!.id}, 1, 'new_lead', ${"0".repeat(64)}, ${user[0]!.id})
        RETURNING id
      `) as { id: string }[];

      await tx`
        INSERT INTO awcms_crm_pipeline_stages
          (tenant_id, revision_id, stage_key, name, position, category)
        VALUES (${tenant}, ${revision[0]!.id}, 'new_lead', 'New', 1, 'new')
      `;
      await tx`
        INSERT INTO awcms_crm_pipeline_stages
          (tenant_id, revision_id, stage_key, name, position, category)
        VALUES (${tenant}, ${revision[0]!.id}, 'won', 'Won', 2, 'converted')
      `;
      await tx`
        INSERT INTO awcms_crm_leads_settings (tenant_id, enabled)
        VALUES (${tenant}, true)
      `;

      for (const [id, code] of [
        [source, "probe-a"],
        [otherSource, "probe-b"]
      ] as const) {
        await tx`
          INSERT INTO awcms_engagement_sources
            (id, tenant_id, code, name, consent_copy_version, token_hash, token_prefix)
          VALUES (${id}, ${tenant}, ${code}, ${code}, 'v1', ${`h1:${"b".repeat(64)}`}, ${id.slice(0, 6)})
        `;
      }

      const submission = async (
        sourceId: string,
        kind: "lead" | "contact" | "interaction",
        status: "received" | "withdrawn" = "received",
        receivedDaysAgo = 0
      ): Promise<string> => {
        const id = crypto.randomUUID();

        if (kind === "interaction") {
          await tx`
            INSERT INTO awcms_engagement_submissions
              (id, tenant_id, source_id, event_id, kind, interaction_type, privacy_class,
               occurred_at, origin_host, origin_via, challenge_outcome)
            VALUES (${id}, ${tenant}, ${sourceId}, ${`ev-${id.slice(0, 12)}`}, 'interaction',
                    'cta_click', 'anonymous', now(), 'example.test', 'origin', 'not_required')
          `;
        } else {
          await tx`
            INSERT INTO awcms_engagement_submissions
              (id, tenant_id, source_id, event_id, kind, privacy_class, occurred_at,
               origin_host, origin_via, challenge_outcome, contact_encrypted, email_hash,
               consent_purposes, consent_copy_version, consent_at,
               utm_source, landing_path, referrer_host, received_at)
            VALUES (${id}, ${tenant}, ${sourceId}, ${`ev-${id.slice(0, 12)}`}, ${kind}, 'personal',
                    now(), 'example.test', 'origin', 'not_required', 'enc',
                    ${`h1:${"a".repeat(64)}`}, ARRAY['respond_to_inquiry'], 'v1', now(),
                    'probe-utm', '/probe', 'probe.example.test',
                    now() - make_interval(days => ${receivedDaysAgo}))
          `;
        }

        if (status === "withdrawn") {
          await tx`
            UPDATE awcms_engagement_submissions
            SET status = 'withdrawn', withdrawn_at = now(),
                withdrawal_reason = 'controller_decision',
                contact_encrypted = NULL, email_hash = NULL
            WHERE id = ${id}
          `;
        }

        return id;
      };

      const setRule = async (patch: {
        enabled: boolean;
        kinds?: string[];
        basis?: string;
      }) => {
        await tx`DELETE FROM awcms_crm_lead_intake_rules WHERE tenant_id = ${tenant}`;
        await tx`
          INSERT INTO awcms_crm_lead_intake_rules
            (tenant_id, source_kind, source_ref, pipeline_id, kinds, legal_basis, enabled, enabled_at)
          VALUES (${tenant}, 'website_form', ${source}, ${pipeline[0]!.id},
                  ${`{${(patch.kinds ?? ["lead"]).join(",")}}`}::text[],
                  ${patch.basis ?? "legitimate_interest"}, ${patch.enabled},
                  ${patch.enabled ? "2000-01-01T00:00:00Z" : null}::timestamptz)
        `;
      };

      // The probe runs with RLS in force: leave the replica mode before the roles act.
      await tx`SET LOCAL session_replication_role = origin`;
      await tx`SELECT set_config('app.current_tenant_id', ${tenant}, true)`;

      const sub = {
        lead: await submission(source, "lead"),
        contact: await submission(source, "contact"),
        interaction: await submission(source, "interaction"),
        withdrawn: await submission(source, "lead", "withdrawn"),
        otherSource: await submission(otherSource, "lead")
      };

      const call = async (
        submissionId: string,
        sourceId: string,
        kind: string,
        tenantArg: string = tenant
      ) => {
        const rows = (await tx`
          SELECT o_outcome, o_lead_id FROM awcms_crm_lead_website_intake(
            ${tenantArg}::uuid, ${sourceId}::uuid, ${submissionId}::uuid, ${kind}::text)
        `) as { o_outcome: string; o_lead_id: string | null }[];

        return rows[0]!;
      };
      const asRole = async <T>(
        roleName: string,
        fn: () => Promise<T>
      ): Promise<T> => {
        await tx`SELECT set_config('role', ${roleName}, true)`;

        try {
          return await fn();
        } finally {
          await tx`RESET ROLE`;
        }
      };
      const denied = async (
        label: string,
        role: string,
        fn: (sp: Bun.SQL) => Promise<unknown>
      ) => {
        let refused = false;

        try {
          await asRole(role, () =>
            tx.savepoint(async (sp) => {
              await fn(sp);
            })
          );
        } catch {
          refused = true;
        }

        expect(refused, `${label} was NOT refused`);
      };
      const leadCount = async () =>
        (
          (await tx`SELECT count(*)::int AS n FROM awcms_crm_leads WHERE tenant_id = ${tenant}`) as {
            n: number;
          }[]
        )[0]!.n;

      // The function, as the worker.
      const asWorker = (
        submissionId: string,
        sourceId: string,
        kind: string,
        tenantArg?: string
      ) =>
        asRole(WORKER_ROLE, () =>
          call(submissionId, sourceId, kind, tenantArg)
        );

      expect(
        (await asWorker(sub.lead, source, "lead")).o_outcome === "no_rule",
        "no rule did not answer no_rule"
      );
      await setRule({ enabled: false });
      expect(
        (await asWorker(sub.lead, source, "lead")).o_outcome === "no_rule",
        "a disabled rule did not answer no_rule"
      );
      await setRule({ enabled: true });
      expect(
        (await asWorker(sub.interaction, source, "interaction")).o_outcome ===
          "kind_not_ruled",
        "an interaction did not answer kind_not_ruled"
      );
      expect(
        (await asWorker(sub.contact, source, "contact")).o_outcome ===
          "no_rule",
        "a kind the rule does not name did not answer no_rule"
      );
      const stamped = (await tx`
        SELECT enabled_at > '2001-01-01'::timestamptz AS stamped
        FROM awcms_crm_lead_intake_rules WHERE tenant_id = ${tenant}
      `) as { stamped: boolean }[];

      expect(
        stamped[0]?.stamped === true,
        "a client-sent enabled_at was not overwritten by the database stamp"
      );

      const old = await submission(source, "lead", "received", 1);

      expect(
        (await asWorker(old, source, "lead")).o_outcome === "before_activation",
        "a submission received before the rule was enabled did not answer before_activation"
      );

      expect(
        (await asWorker(crypto.randomUUID(), source, "lead")).o_outcome ===
          "submission_not_found",
        "an unknown submission did not answer submission_not_found"
      );
      expect(
        (await asWorker(sub.withdrawn, source, "lead")).o_outcome ===
          "submission_not_found",
        "a withdrawn submission did not answer submission_not_found"
      );
      expect(
        (await asWorker(sub.otherSource, source, "lead")).o_outcome ===
          "submission_not_found",
        "a submission of another source did not answer submission_not_found"
      );
      expect(
        (await asWorker(sub.lead, source, "contact")).o_outcome ===
          "submission_not_found",
        "a submission of another kind did not answer submission_not_found"
      );
      expect((await leadCount()) === 0, "a refused call left a lead behind");

      await tx`UPDATE awcms_crm_leads_settings SET enabled = false WHERE tenant_id = ${tenant}`;
      expect(
        (await asWorker(sub.lead, source, "lead")).o_outcome ===
          "tenant_disabled",
        "the module switch off did not answer tenant_disabled"
      );
      await tx`UPDATE awcms_crm_leads_settings SET enabled = true WHERE tenant_id = ${tenant}`;

      const created = await asWorker(sub.lead, source, "lead");

      expect(
        created.o_outcome === "created" && created.o_lead_id !== null,
        "an enabled rule and a real submission did not answer created"
      );

      const lead = (await tx`
        SELECT l.pipeline_id, l.display_name, l.owner_tenant_user_id, l.created_by, l.status,
               (SELECT count(*)::int FROM awcms_crm_lead_source_touches t WHERE t.lead_id = l.id
                  AND t.source_kind = 'website_form' AND t.touch_number = 1
                  AND t.channel_account_id = ${source} AND t.external_event_id = ${sub.lead}
                  AND t.legal_basis = 'legitimate_interest' AND t.utm_source = 'probe-utm'
                  AND t.landing_path = '/probe' AND t.referrer_host = 'probe.example.test') AS touches,
               (SELECT count(*)::int FROM awcms_crm_lead_transitions r WHERE r.lead_id = l.id
                  AND r.kind = 'created' AND r.sequence = 1) AS transitions
        FROM awcms_crm_leads l WHERE l.id = ${created.o_lead_id}
      `) as {
        pipeline_id: string;
        display_name: string | null;
        owner_tenant_user_id: string | null;
        created_by: string | null;
        status: string;
        touches: number;
        transitions: number;
      }[];

      expect(
        lead[0]?.pipeline_id === pipeline[0]!.id &&
          lead[0]!.display_name === null &&
          lead[0]!.owner_tenant_user_id === null &&
          lead[0]!.created_by === null &&
          lead[0]!.status === "open" &&
          lead[0]!.touches === 1 &&
          lead[0]!.transitions === 1,
        "the created lead is not the nameless, unowned lead of the rule's pipeline with one first touch and one created transition"
      );

      const again = await asWorker(sub.lead, source, "lead");

      expect(
        again.o_outcome === "duplicate" &&
          again.o_lead_id === created.o_lead_id &&
          (await leadCount()) === 1,
        "the same submission did not answer duplicate"
      );

      let raised = false;

      try {
        await asRole(WORKER_ROLE, () =>
          tx.savepoint(async () => {
            await call(sub.lead, source, "lead", other);
          })
        );
      } catch {
        raised = true;
      }

      expect(
        raised,
        "a tenant argument other than the transaction tenant did not raise"
      );

      await denied(
        "a direct INSERT of a lead as the worker",
        WORKER_ROLE,
        (sp) =>
          sp`INSERT INTO awcms_crm_leads (tenant_id, pipeline_id, revision_id, stage_key, stage_category)
           VALUES (${tenant}, ${pipeline[0]!.id}, ${revision[0]!.id}, 'new_lead', 'new')`
      );
      await denied(
        "a read of the rule table as the worker",
        WORKER_ROLE,
        (sp) => sp`SELECT 1 FROM awcms_crm_lead_intake_rules LIMIT 1`
      );

      // The owner role and its floors.
      const visible = await asRole(
        CRM_LEAD_INTAKER_ROLE,
        async () =>
          (
            (await tx`SELECT count(*)::int AS n FROM awcms_crm_leads`) as {
              n: number;
            }[]
          )[0]!.n
      );

      expect(visible === 0, "the owner role can read a lead");

      const lead2 = (cols: string) => cols;
      void lead2;
      const insertLead =
        (
          extra: "name" | "owner" | "creator" | "none",
          pipelineId = pipeline[0]!.id
        ) =>
        (sp: Bun.SQL) =>
          extra === "name"
            ? sp`INSERT INTO awcms_crm_leads (tenant_id, pipeline_id, revision_id, stage_key, stage_category, display_name)
                 VALUES (${tenant}, ${pipelineId}, ${revision[0]!.id}, 'new_lead', 'new', 'x')`
            : extra === "owner"
              ? sp`INSERT INTO awcms_crm_leads (tenant_id, pipeline_id, revision_id, stage_key, stage_category, owner_tenant_user_id)
                   VALUES (${tenant}, ${pipelineId}, ${revision[0]!.id}, 'new_lead', 'new', ${user[0]!.id})`
              : extra === "creator"
                ? sp`INSERT INTO awcms_crm_leads (tenant_id, pipeline_id, revision_id, stage_key, stage_category, created_by)
                     VALUES (${tenant}, ${pipelineId}, ${revision[0]!.id}, 'new_lead', 'new', ${user[0]!.id})`
                : sp`INSERT INTO awcms_crm_leads (tenant_id, pipeline_id, revision_id, stage_key, stage_category)
                     VALUES (${tenant}, ${pipelineId}, ${revision[0]!.id}, 'new_lead', 'new')`;

      await denied(
        "a lead with a name",
        CRM_LEAD_INTAKER_ROLE,
        insertLead("name")
      );
      await denied(
        "a lead with an owner",
        CRM_LEAD_INTAKER_ROLE,
        insertLead("owner")
      );
      await denied(
        "a lead with a creator",
        CRM_LEAD_INTAKER_ROLE,
        insertLead("creator")
      );
      await tx`UPDATE awcms_crm_lead_intake_rules SET enabled = false, legal_basis = legal_basis WHERE tenant_id = ${tenant}`;
      await denied(
        "a lead of a pipeline no ENABLED rule points to",
        CRM_LEAD_INTAKER_ROLE,
        insertLead("none")
      );
      await tx`UPDATE awcms_crm_lead_intake_rules SET enabled = true WHERE tenant_id = ${tenant}`;

      // Positive control: the same insert with the rule enabled is allowed.
      let allowed = true;

      try {
        await asRole(CRM_LEAD_INTAKER_ROLE, () =>
          tx.savepoint(async (sp) => {
            await insertLead("none")(sp);
          })
        );
      } catch {
        allowed = false;
      }

      expect(
        allowed,
        "the owner role cannot insert a plain lead under an enabled rule (positive control)"
      );

      await denied(
        "a touch of another kind",
        CRM_LEAD_INTAKER_ROLE,
        (sp) =>
          sp`INSERT INTO awcms_crm_lead_source_touches
             (tenant_id, lead_id, touch_number, source_kind, channel_account_id, external_event_id, legal_basis, occurred_at)
           VALUES (${tenant}, ${created.o_lead_id}, 2, 'manual', ${source}, 'x-probe-1', 'legitimate_interest', now())`
      );
      await denied(
        "a touch with another legal basis",
        CRM_LEAD_INTAKER_ROLE,
        (sp) =>
          sp`INSERT INTO awcms_crm_lead_source_touches
             (tenant_id, lead_id, touch_number, source_kind, channel_account_id, external_event_id, legal_basis, occurred_at)
           VALUES (${tenant}, ${created.o_lead_id}, 1, 'website_form', ${source}, 'x-probe-2', 'consent', now())`
      );
      await denied(
        "a transition that is not the created one",
        CRM_LEAD_INTAKER_ROLE,
        (sp) =>
          sp`INSERT INTO awcms_crm_lead_transitions
             (tenant_id, lead_id, sequence, kind, pipeline_id, revision_id, to_stage_key, to_category, occurred_at)
           VALUES (${tenant}, ${created.o_lead_id}, 2, 'moved', ${pipeline[0]!.id}, ${revision[0]!.id}, 'new_lead', 'new', now())`
      );

      // The deferred consistency guard (sql/721): a violation (a lead in a
      // converted stage with no conversion) is refused `23514` under the right
      // tenant setting, and a COMMIT whose setting names ANOTHER tenant, or none,
      // is refused `42501` (RLS alone would hide the lead and let it pass).
      const guardCode = async (
        setting: string
      ): Promise<string | undefined> => {
        try {
          await tx.savepoint(async (sp) => {
            await sp`SELECT set_config('app.current_tenant_id', ${tenant}, true)`;
            await sp`
              INSERT INTO awcms_crm_leads (tenant_id, pipeline_id, revision_id, stage_key, stage_category)
              VALUES (${tenant}, ${pipeline[0]!.id}, ${revision[0]!.id}, 'won', 'converted')`;
            await sp`SELECT set_config('app.current_tenant_id', ${setting}, true)`;
            await sp`SET CONSTRAINTS awcms_crm_leads_conversion_consistency IMMEDIATE`;
          });
        } catch (error) {
          const e = error as { errno?: string; code?: string };

          return e.errno ?? e.code;
        }

        return undefined;
      };

      expect(
        (await guardCode(tenant)) === "23514",
        "the consistency guard did not refuse a converted lead without a conversion under the right tenant (positive control)"
      );
      expect(
        (await guardCode(other)) === "42501",
        "the consistency guard let a violation commit under ANOTHER tenant's setting"
      );
      expect(
        (await guardCode("")) === "42501",
        "the consistency guard let a violation commit with no tenant setting"
      );

      throw ROLLBACK;
    });
  } catch (error) {
    if (error !== ROLLBACK) {
      return {
        ran: true,
        finding: `the website intake probe failed to run: ${error instanceof Error ? error.message : String(error)}`
      };
    }
  }

  return unexpected.length === 0
    ? { ran: true }
    : { ran: true, finding: unexpected.join("; ") };
}

/**
 * The behavioural half of the INBOUND-message writer (sql/945), in ONE
 * transaction that is always rolled back (needs a superuser; otherwise
 * `ran: false`). Positive controls included, so a function that refuses
 * everything does not pass:
 *
 *   as awcms_worker: no rule and a disabled rule -> `no_rule`; a command receipt,
 *     an ignored receipt, a wrong contact, a wrong account and an unknown update
 *     -> `message_not_found`; a stopped, a blocked and an erased contact ->
 *     `contact_unavailable`; a started contact with an opt-out for one purpose
 *     -> `opted_out`; the module switch off -> `tenant_disabled`; a
 *     message received before the rule was enabled -> `before_activation`; an
 *     enabled rule and a real message of a started contact -> `created` (one
 *     lead, unowned, nameless, the rule's pipeline and basis, one first touch
 *     filed under the account with the contact as its key, one `created`
 *     transition); a SECOND message of the same contact -> `duplicate` (still one
 *     lead); a tenant argument that is not the transaction tenant RAISES;
 *   the rule table refuses a website rule that names `message` and an inbound
 *     rule that names `lead`;
 *   as awcms_crm_lead_inbound_intaker and as awcms_crm_lead_intaker, each its
 *     own kind only: a lead and a touch under a matching rule are allowed
 *     (positive controls); a touch of the other kind, a touch with another legal
 *     basis, a lead under a rule of the other kind only, and a read of the other
 *     kind's source tables are refused.
 */
export async function probeCrmLeadInboundIntake(db: Bun.SQL): Promise<Probe> {
  const can = (await db`
    SELECT rolsuper AS can FROM pg_roles WHERE rolname = current_user
  `) as { can: boolean }[];

  if (!can[0]?.can) {
    return skipProbe("probeCrmLeadInboundIntake", { ran: false });
  }

  const unexpected: string[] = [];
  const ROLLBACK = new Error("rollback");

  try {
    await db.begin(async (tx) => {
      const tenant = crypto.randomUUID();
      const other = crypto.randomUUID();
      const account = crypto.randomUUID();
      const otherAccount = crypto.randomUUID();
      const endpoint = crypto.randomUUID();
      const expect = (ok: boolean, message: string) => {
        if (!ok) unexpected.push(message);
      };

      await tx`SET LOCAL session_replication_role = replica`;

      for (const id of [tenant, other]) {
        await tx`
          INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
          VALUES (${id}, ${`probe-${id.slice(0, 8)}`}, 'probe')
        `;
      }

      const pipeline = (await tx`
        INSERT INTO awcms_crm_pipelines (tenant_id, code, name, current_revision_number)
        VALUES (${tenant}, 'probe', 'probe', 1) RETURNING id
      `) as { id: string }[];
      const revision = (await tx`
        INSERT INTO awcms_crm_pipeline_revisions
          (tenant_id, pipeline_id, revision_number, initial_stage_key,
           definition_hash, published_by)
        VALUES (${tenant}, ${pipeline[0]!.id}, 1, 'new_lead', ${"0".repeat(64)}, ${crypto.randomUUID()})
        RETURNING id
      `) as { id: string }[];

      await tx`
        INSERT INTO awcms_crm_pipeline_stages
          (tenant_id, revision_id, stage_key, name, position, category)
        VALUES (${tenant}, ${revision[0]!.id}, 'new_lead', 'New', 1, 'new')
      `;
      await tx`
        INSERT INTO awcms_crm_leads_settings (tenant_id, enabled)
        VALUES (${tenant}, true)
      `;

      let sequence = 0;
      const contact = async (
        state: "started" | "stopped" | "blocked" | "ended",
        accountId = account
      ): Promise<string> => {
        const id = crypto.randomUUID();
        const hash = `k1:${(sequence += 1).toString(16).padStart(64, "0")}`;

        await tx`
          INSERT INTO awcms_telegram_engagement_contacts
            (id, tenant_id, account_id, contact_hash, chat_ciphertext,
             masked_label, state, ended_at)
          VALUES (${id}, ${tenant}, ${accountId}, ${hash},
                  ${state === "ended" ? null : "v2:k1:aaaa:bbbb:cccc"},
                  ${state === "ended" ? null : "tg-probe"}, ${state},
                  ${state === "ended" ? new Date() : null})
        `;

        return id;
      };
      const receipt = async (
        contactId: string,
        options: {
          kind?: string;
          outcome?: string;
          accountId?: string;
          daysAgo?: number;
        } = {}
      ): Promise<number> => {
        const updateId = (sequence += 1) + 1000;

        await tx`
          INSERT INTO awcms_telegram_engagement_inbound
            (tenant_id, account_id, endpoint_id, update_id, update_kind, outcome,
             contact_id, privacy_class, payload_hash, received_at)
          VALUES (${tenant}, ${options.accountId ?? account}, ${endpoint}, ${updateId},
                  ${options.kind ?? "message"}, ${options.outcome ?? "published"},
                  ${contactId}, 'conversation_meta', ${`sha256:${"c".repeat(64)}`},
                  now() - make_interval(days => ${options.daysAgo ?? 0}))
        `;

        return updateId;
      };
      const setRule = async (patch: {
        enabled: boolean;
        kind?: "inbound_message" | "website_form";
        basis?: string;
      }) => {
        await tx`DELETE FROM awcms_crm_lead_intake_rules WHERE tenant_id = ${tenant}`;
        await tx`
          INSERT INTO awcms_crm_lead_intake_rules
            (tenant_id, source_kind, source_ref, pipeline_id, kinds, legal_basis, enabled)
          VALUES (${tenant}, ${patch.kind ?? "inbound_message"}, ${account}, ${pipeline[0]!.id},
                  ${(patch.kind ?? "inbound_message") === "inbound_message" ? "{message}" : "{lead}"}::text[],
                  ${patch.basis ?? "legitimate_interest"}, ${patch.enabled})
        `;
      };

      // The probe runs with RLS in force: leave the replica mode before the roles act.
      const started = await contact("started");
      const stopped = await contact("stopped");
      const blocked = await contact("blocked");
      const ended = await contact("ended");
      const secondStarted = await contact("started");
      const otherAccountContact = await contact("started", otherAccount);
      // A started contact with an opt-out for ONE purpose in the consent ledger.
      const optedOutContact = await contact("started");

      await tx`
        INSERT INTO awcms_telegram_engagement_consents
          (tenant_id, contact_id, purpose, action, method, occurred_at)
        VALUES (${tenant}, ${optedOutContact}, 'marketing', 'opt_out',
                'withdraw_button', now())
      `;

      const updates = {
        first: await receipt(started),
        second: await receipt(started),
        command: await receipt(started, { kind: "command" }),
        ignored: await receipt(started, { outcome: "ignored" }),
        optedOut: await receipt(optedOutContact),
        stopped: await receipt(stopped),
        blocked: await receipt(blocked),
        ended: await receipt(ended),
        old: await receipt(secondStarted, { daysAgo: 1 }),
        otherAccount: await receipt(otherAccountContact, {
          accountId: otherAccount
        })
      };

      await tx`SET LOCAL session_replication_role = origin`;
      await tx`SELECT set_config('app.current_tenant_id', ${tenant}, true)`;

      const call = async (
        accountId: string,
        contactId: string,
        updateId: number,
        tenantArg: string = tenant
      ) => {
        const rows = (await tx`
          SELECT o_outcome, o_lead_id FROM awcms_crm_lead_inbound_intake(
            ${tenantArg}::uuid, ${accountId}::uuid, ${contactId}::uuid, ${updateId}::bigint)
        `) as { o_outcome: string; o_lead_id: string | null }[];

        return rows[0]!;
      };
      const asRole = async <T>(
        roleName: string,
        fn: () => Promise<T>
      ): Promise<T> => {
        await tx`SELECT set_config('role', ${roleName}, true)`;

        try {
          return await fn();
        } finally {
          await tx`RESET ROLE`;
        }
      };
      const asWorker = (
        contactId: string,
        updateId: number,
        accountId: string = account
      ) => asRole(WORKER_ROLE, () => call(accountId, contactId, updateId));
      const refused = async (
        role: string | null,
        fn: (sp: Bun.SQL) => Promise<unknown>
      ): Promise<boolean> => {
        const run = () =>
          tx.savepoint(async (sp) => {
            await fn(sp);
          });

        try {
          if (role === null) await run();
          else await asRole(role, run);
        } catch {
          return true;
        }

        return false;
      };
      const leadCount = async () =>
        (
          (await tx`SELECT count(*)::int AS n FROM awcms_crm_leads WHERE tenant_id = ${tenant}`) as {
            n: number;
          }[]
        )[0]!.n;

      expect(
        (await asWorker(started, updates.first)).o_outcome === "no_rule",
        "no rule did not answer no_rule"
      );
      await setRule({ enabled: false });
      expect(
        (await asWorker(started, updates.first)).o_outcome === "no_rule",
        "a disabled rule did not answer no_rule"
      );

      // The rule table agrees with the function about what a rule may name.
      expect(
        await refused(
          null,
          (sp) =>
            sp`INSERT INTO awcms_crm_lead_intake_rules
               (tenant_id, source_kind, source_ref, pipeline_id, kinds, legal_basis)
             VALUES (${tenant}, 'inbound_message', ${otherAccount}, ${pipeline[0]!.id}, ARRAY['lead'], 'consent')`
        ),
        "an inbound rule naming lead was not refused by the rule table"
      );
      expect(
        await refused(
          null,
          (sp) =>
            sp`INSERT INTO awcms_crm_lead_intake_rules
               (tenant_id, source_kind, source_ref, pipeline_id, kinds, legal_basis)
             VALUES (${tenant}, 'website_form', ${otherAccount}, ${pipeline[0]!.id}, ARRAY['message'], 'consent')`
        ),
        "a website rule naming message was not refused by the rule table"
      );

      await setRule({ enabled: true });

      expect(
        (await asWorker(started, updates.command)).o_outcome ===
          "message_not_found",
        "a command receipt did not answer message_not_found"
      );
      expect(
        (await asWorker(started, updates.ignored)).o_outcome ===
          "message_not_found",
        "an ignored receipt did not answer message_not_found"
      );
      expect(
        (await asWorker(secondStarted, updates.first)).o_outcome ===
          "message_not_found",
        "a message of another contact did not answer message_not_found"
      );
      expect(
        (await asWorker(otherAccountContact, updates.otherAccount))
          .o_outcome === "message_not_found",
        "a message of another account, called under this account, did not answer message_not_found"
      );
      expect(
        (await asWorker(started, 999_999_999)).o_outcome ===
          "message_not_found",
        "an unknown update did not answer message_not_found"
      );

      for (const [label, contactId, updateId] of [
        ["stopped", stopped, updates.stopped],
        ["blocked", blocked, updates.blocked],
        ["erased", ended, updates.ended]
      ] as const) {
        expect(
          (await asWorker(contactId, updateId)).o_outcome ===
            "contact_unavailable",
          `a ${label} contact did not answer contact_unavailable`
        );
      }

      expect(
        (await asWorker(optedOutContact, updates.optedOut)).o_outcome ===
          "opted_out",
        "a started contact with an opt-out in the consent ledger did not answer opted_out"
      );

      expect(
        (await asWorker(secondStarted, updates.old)).o_outcome ===
          "before_activation",
        "a message received before the rule was enabled did not answer before_activation"
      );
      expect((await leadCount()) === 0, "a refused call left a lead behind");

      await tx`UPDATE awcms_crm_leads_settings SET enabled = false WHERE tenant_id = ${tenant}`;
      expect(
        (await asWorker(started, updates.first)).o_outcome ===
          "tenant_disabled",
        "the module switch off did not answer tenant_disabled"
      );
      await tx`UPDATE awcms_crm_leads_settings SET enabled = true WHERE tenant_id = ${tenant}`;

      const created = await asWorker(started, updates.first);

      expect(
        created.o_outcome === "created" && created.o_lead_id !== null,
        "an enabled rule and a real message of a started contact did not answer created"
      );

      const lead = (await tx`
        SELECT l.pipeline_id, l.display_name, l.owner_tenant_user_id, l.created_by, l.status,
               (SELECT count(*)::int FROM awcms_crm_lead_source_touches t WHERE t.lead_id = l.id
                  AND t.source_kind = 'inbound_message' AND t.touch_number = 1
                  AND t.channel_account_id = ${account}
                  AND t.external_event_id = ${started}
                  AND t.legal_basis = 'legitimate_interest'
                  AND t.utm_source IS NULL AND t.landing_path IS NULL) AS touches,
               (SELECT count(*)::int FROM awcms_crm_lead_transitions r WHERE r.lead_id = l.id
                  AND r.kind = 'created' AND r.sequence = 1) AS transitions,
               (SELECT count(*)::int FROM awcms_crm_lead_contact_points c WHERE c.lead_id = l.id) AS contact_points
        FROM awcms_crm_leads l WHERE l.id = ${created.o_lead_id}
      `) as {
        pipeline_id: string;
        display_name: string | null;
        owner_tenant_user_id: string | null;
        created_by: string | null;
        status: string;
        touches: number;
        transitions: number;
        contact_points: number;
      }[];

      expect(
        lead[0]?.pipeline_id === pipeline[0]!.id &&
          lead[0]!.display_name === null &&
          lead[0]!.owner_tenant_user_id === null &&
          lead[0]!.created_by === null &&
          lead[0]!.status === "open" &&
          lead[0]!.touches === 1 &&
          lead[0]!.transitions === 1 &&
          lead[0]!.contact_points === 0,
        "the created lead is not the nameless, unowned, contact-less lead of the rule's pipeline with one first touch keyed by the contact and one created transition"
      );

      const again = await asWorker(started, updates.second);

      expect(
        again.o_outcome === "duplicate" &&
          again.o_lead_id === created.o_lead_id &&
          (await leadCount()) === 1,
        "a second message of the same contact did not answer duplicate"
      );

      expect(
        await refused(WORKER_ROLE, () =>
          call(account, started, updates.first, other)
        ),
        "a tenant argument other than the transaction tenant did not raise"
      );

      // The two owner roles, each admitting its own kind only. A lead insert is
      // the first half of every probe below, so a refusal of the touch proves the
      // TOUCH floor and not the lead floor (the positive controls show both halves
      // are allowed under a matching rule).
      const newLead = async (sp: Bun.SQL) => {
        const id = crypto.randomUUID();

        await sp`INSERT INTO awcms_crm_leads (id, tenant_id, pipeline_id, revision_id, stage_key, stage_category)
                 VALUES (${id}, ${tenant}, ${pipeline[0]!.id}, ${revision[0]!.id}, 'new_lead', 'new')`;

        return id;
      };
      const touch = (
        sp: Bun.SQL,
        leadId: string,
        kind: string,
        basis: string,
        key: string
      ) =>
        sp`INSERT INTO awcms_crm_lead_source_touches
           (tenant_id, lead_id, touch_number, source_kind, channel_account_id, external_event_id, legal_basis, occurred_at)
           VALUES (${tenant}, ${leadId}, 1, ${kind}, ${account}, ${key}, ${basis}, now())`;
      const lawful = async (role: string, kind: string, key: string) => {
        try {
          await asRole(role, () =>
            tx.savepoint(async (sp) => {
              await touch(
                sp,
                await newLead(sp),
                kind,
                "legitimate_interest",
                key
              );
            })
          );
        } catch {
          return false;
        }

        return true;
      };
      const unlawful = (
        role: string,
        kind: string,
        basis: string,
        key: string
      ) =>
        refused(role, async (sp) => {
          await touch(sp, await newLead(sp), kind, basis, key);
        });

      // Under an enabled INBOUND rule.
      expect(
        await lawful(
          CRM_LEAD_INBOUND_INTAKER_ROLE,
          "inbound_message",
          "x-probe-1"
        ),
        "the inbound role cannot file an inbound touch under a matching inbound rule (positive control)"
      );
      expect(
        await unlawful(
          CRM_LEAD_INBOUND_INTAKER_ROLE,
          "inbound_message",
          "consent",
          "x-probe-2"
        ),
        "an inbound touch with another legal basis was not refused"
      );
      expect(
        await unlawful(
          CRM_LEAD_INBOUND_INTAKER_ROLE,
          "website_form",
          "legitimate_interest",
          "x-probe-3"
        ),
        "the inbound role filed a website_form touch"
      );
      expect(
        await refused(CRM_LEAD_INTAKER_ROLE, async (sp) => {
          await newLead(sp);
        }),
        "the website role inserted a lead under an inbound rule only"
      );
      expect(
        await refused(
          CRM_LEAD_INTAKER_ROLE,
          (sp) => sp`SELECT 1 FROM awcms_telegram_engagement_inbound LIMIT 1`
        ),
        "the website role can read the Telegram receipt ledger"
      );
      expect(
        await refused(
          CRM_LEAD_INTAKER_ROLE,
          (sp) => sp`SELECT 1 FROM awcms_telegram_engagement_contacts LIMIT 1`
        ),
        "the website role can read the Telegram contacts"
      );
      expect(
        await refused(
          CRM_LEAD_INBOUND_INTAKER_ROLE,
          (sp) => sp`SELECT 1 FROM awcms_engagement_submissions LIMIT 1`
        ),
        "the inbound role can read the website submissions"
      );

      // Under an enabled WEBSITE rule for the same pipeline.
      await tx`UPDATE awcms_crm_lead_intake_rules SET kinds = ARRAY['lead'], source_kind = 'website_form' WHERE tenant_id = ${tenant}`;
      expect(
        await refused(CRM_LEAD_INBOUND_INTAKER_ROLE, async (sp) => {
          await newLead(sp);
        }),
        "the inbound role inserted a lead under a website rule only"
      );
      expect(
        await unlawful(
          CRM_LEAD_INBOUND_INTAKER_ROLE,
          "inbound_message",
          "legitimate_interest",
          "x-probe-4"
        ),
        "the inbound role filed an inbound touch under a rule of the WEBSITE kind"
      );
      expect(
        await lawful(CRM_LEAD_INTAKER_ROLE, "website_form", "x-probe-5"),
        "the website role cannot file a website touch under a matching website rule (positive control)"
      );
      expect(
        await unlawful(
          CRM_LEAD_INTAKER_ROLE,
          "inbound_message",
          "legitimate_interest",
          "x-probe-6"
        ),
        "the website role filed an inbound_message touch"
      );
      await tx`UPDATE awcms_crm_lead_intake_rules SET source_kind = 'inbound_message', kinds = ARRAY['message'] WHERE tenant_id = ${tenant}`;

      throw ROLLBACK;
    });
  } catch (error) {
    if (error !== ROLLBACK) {
      return {
        ran: true,
        finding: `the inbound intake probe failed to run: ${error instanceof Error ? error.message : String(error)}`
      };
    }
  }

  return unexpected.length === 0
    ? { ran: true }
    : { ran: true, finding: unexpected.join("; ") };
}

/**
 * sql/721: the owner of the lead consistency guard is NOLOGIN, memberless,
 * without BYPASSRLS, holds exactly the reviewed column SELECTs and no
 * table-level privilege and no write.
 */
export async function checkCrmLeadConsistencyRole(
  db: Bun.SQL
): Promise<string[]> {
  const findings: string[] = [];
  const role = (await db`
    SELECT rolcanlogin, rolsuper, rolbypassrls,
           (SELECT count(*)::int FROM pg_auth_members m WHERE m.roleid = r.oid) AS members,
           (SELECT count(*)::int FROM pg_auth_members m WHERE m.member = r.oid) AS memberships
    FROM pg_roles r WHERE rolname = ${CRM_LEAD_CONSISTENCY_ROLE}
  `) as {
    rolcanlogin: boolean;
    rolsuper: boolean;
    rolbypassrls: boolean;
    members: number;
    memberships: number;
  }[];

  if (!role[0]) return [`${CRM_LEAD_CONSISTENCY_ROLE} does not exist`];

  if (
    role[0].rolcanlogin ||
    role[0].rolsuper ||
    role[0].rolbypassrls ||
    role[0].members > 0 ||
    role[0].memberships > 0
  ) {
    findings.push(
      `${CRM_LEAD_CONSISTENCY_ROLE} must be NOLOGIN, NOSUPERUSER, NOBYPASSRLS, with no members and no memberships`
    );
  }

  const tableLevel = (await db`
    SELECT table_name, privilege_type FROM information_schema.role_table_grants
    WHERE grantee = ${CRM_LEAD_CONSISTENCY_ROLE} AND table_schema = current_schema()
  `) as { table_name: string; privilege_type: string }[];

  if (tableLevel.length > 0) {
    findings.push(
      `${CRM_LEAD_CONSISTENCY_ROLE} holds table-level privileges (${tableLevel.map((r) => `${r.privilege_type} on ${r.table_name}`).join(", ")})`
    );
  }

  const held = (await db`
    SELECT table_name, column_name, privilege_type FROM information_schema.column_privileges
    WHERE grantee = ${CRM_LEAD_CONSISTENCY_ROLE} AND table_schema = current_schema()
  `) as { table_name: string; column_name: string; privilege_type: string }[];
  const expected = new Set<string>();

  for (const [table, grants] of Object.entries(
    CRM_LEAD_CONSISTENCY_COLUMN_GRANTS
  )) {
    for (const column of grants.SELECT)
      expected.add(`SELECT ${table}.${column}`);
  }

  const actual = new Set(
    held.map((r) => `${r.privilege_type} ${r.table_name}.${r.column_name}`)
  );

  for (const grant of actual) {
    if (!expected.has(grant)) {
      findings.push(
        `${CRM_LEAD_CONSISTENCY_ROLE} holds ${grant}, which is not a reviewed privilege`
      );
    }
  }

  for (const grant of expected) {
    if (!actual.has(grant)) {
      findings.push(
        `${CRM_LEAD_CONSISTENCY_ROLE} lost the reviewed privilege ${grant}`
      );
    }
  }

  return findings;
}
