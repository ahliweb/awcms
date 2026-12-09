-- crm_leads -- the website-form intake: the tenant's intake RULE (O8) and the
-- one narrow writer that turns a `website_engagement.submission.received` event
-- into a lead (Issue #1674, ADR-0153 section 4, ADR-0155; owner decision of 9
-- December 2026: option A, a SECURITY DEFINER function). Forward-only.
--
-- ## Why a definer function
--
-- The event dispatcher runs every consumer as `awcms_worker`, which by design
-- holds NO privilege on any `crm_leads` table. This migration does not change
-- that. The worker gets EXECUTE on ONE function and nothing else; the function
-- is owned by the NOLOGIN, memberless role `awcms_crm_lead_intaker`, whose
-- privileges are column-scoped and whose INSERT floors (RESTRICTIVE policies)
-- bound the VALUES it may write, so a function body that is ever edited to
-- reach further still cannot.
--
-- What the function decides, and the caller cannot:
--   * the tenant is the transaction's tenant (`app.current_tenant_id`), and an
--     argument naming another is an error, never an empty answer;
--   * the SUBMISSION exists for that tenant, that source and that kind and has
--     not been withdrawn (an event the dispatcher was handed that no submission
--     backs creates nothing);
--   * the RULE: an ENABLED rule for the source that names the kind and states a
--     legal basis other than `not_stated` (no rule, no lead); the pipeline and
--     the legal basis come from the RULE row, never from an argument;
--   * the submission was RECEIVED AFTER the rule was enabled (`enabled_at`,
--     stamped by the database, never by a client): enabling a rule does not turn
--     an old backlog into leads, and a compromised worker cannot flood leads
--     from submissions that predate the controller's decision. No backfill: a
--     controller who wants one asks for it as a decision of its own;
--   * the attribution (utm, landing path, referrer host) and the instant are
--     READ from the submission row, never taken from an argument, so a caller
--     cannot file a forged source under a real submission id;
--   * the tenant switch of the module is on, the pipeline is active;
--   * idempotency: the intake key (website_form, source, submission) under the
--     same advisory lock the application uses, so a replay answers `duplicate`.
-- What it writes: one lead (no name, no owner, no creator), its FIRST source
-- touch and its `created` transition. The `lead.created` event and the audit row
-- are written by the consumer in the same transaction.

-- 1. The rule. Disabled by default; an enabled rule states its legal basis.
CREATE TABLE IF NOT EXISTS awcms_crm_lead_intake_rules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES awcms_tenants (id),
  source_kind text NOT NULL,
  -- The website_engagement source id: an OPAQUE reference, not a foreign key
  -- (the lead module must work with that module off, ADR-0153 L12).
  source_ref uuid NOT NULL,
  pipeline_id uuid NOT NULL,
  -- The submission kinds that create a lead; `interaction` never does.
  kinds text[] NOT NULL DEFAULT ARRAY['lead']::text[],
  -- The controller's statement for this source (ADR-0153 section 5).
  legal_basis text NOT NULL DEFAULT 'not_stated',
  enabled boolean NOT NULL DEFAULT false,
  -- Stamped by the trigger below when the rule goes disabled -> enabled (NULL
  -- while it is off); the intake function admits only submissions received at or
  -- after it.
  enabled_at timestamptz,
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid,
  CONSTRAINT awcms_crm_lead_intake_rules_tenant_id_key UNIQUE (tenant_id, id),
  CONSTRAINT awcms_crm_lead_intake_rules_source_key
    UNIQUE (tenant_id, source_kind, source_ref),
  CONSTRAINT awcms_crm_lead_intake_rules_pipeline_fk
    FOREIGN KEY (tenant_id, pipeline_id)
    REFERENCES awcms_crm_pipelines (tenant_id, id),
  CONSTRAINT awcms_crm_lead_intake_rules_created_by_fk
    FOREIGN KEY (tenant_id, created_by)
    REFERENCES awcms_tenant_users (tenant_id, id),
  CONSTRAINT awcms_crm_lead_intake_rules_updated_by_fk
    FOREIGN KEY (tenant_id, updated_by)
    REFERENCES awcms_tenant_users (tenant_id, id),
  CONSTRAINT awcms_crm_lead_intake_rules_kind_check
    CHECK (source_kind = 'website_form'),
  CONSTRAINT awcms_crm_lead_intake_rules_kinds_check
    CHECK (cardinality(kinds) BETWEEN 1 AND 2 AND kinds <@ ARRAY['lead', 'contact']::text[]),
  CONSTRAINT awcms_crm_lead_intake_rules_basis_check
    CHECK (legal_basis IN ('consent', 'contract_steps', 'legitimate_interest', 'not_stated')),
  CONSTRAINT awcms_crm_lead_intake_rules_enabled_basis_check
    CHECK (NOT enabled OR legal_basis <> 'not_stated'),
  CONSTRAINT awcms_crm_lead_intake_rules_enabled_at_check
    CHECK (enabled = (enabled_at IS NOT NULL)),
  CONSTRAINT awcms_crm_lead_intake_rules_version_check CHECK (version >= 1)
);

-- `enabled_at` is the database's own stamp: whatever a client sends is
-- overwritten, and it moves only on a disabled -> enabled transition.
CREATE OR REPLACE FUNCTION awcms_crm_lead_intake_rules_enabled_at_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $function$
BEGIN
  IF NEW.enabled THEN
    IF TG_OP = 'INSERT' OR NOT OLD.enabled THEN
      NEW.enabled_at := now();
    ELSE
      NEW.enabled_at := OLD.enabled_at;
    END IF;
  ELSE
    NEW.enabled_at := NULL;
  END IF;

  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS awcms_crm_lead_intake_rules_enabled_at
  ON awcms_crm_lead_intake_rules;
CREATE TRIGGER awcms_crm_lead_intake_rules_enabled_at
  BEFORE INSERT OR UPDATE ON awcms_crm_lead_intake_rules
  FOR EACH ROW EXECUTE FUNCTION awcms_crm_lead_intake_rules_enabled_at_guard();

CREATE INDEX IF NOT EXISTS awcms_crm_lead_intake_rules_pipeline_idx
  ON awcms_crm_lead_intake_rules (tenant_id, pipeline_id);
CREATE INDEX IF NOT EXISTS awcms_crm_lead_intake_rules_created_by_idx
  ON awcms_crm_lead_intake_rules (tenant_id, created_by);
CREATE INDEX IF NOT EXISTS awcms_crm_lead_intake_rules_updated_by_idx
  ON awcms_crm_lead_intake_rules (tenant_id, updated_by);

ALTER TABLE awcms_crm_lead_intake_rules ENABLE ROW LEVEL SECURITY;
ALTER TABLE awcms_crm_lead_intake_rules FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS awcms_crm_lead_intake_rules_tenant_isolation
  ON awcms_crm_lead_intake_rules;
CREATE POLICY awcms_crm_lead_intake_rules_tenant_isolation
  ON awcms_crm_lead_intake_rules
  USING (tenant_id = current_setting('app.current_tenant_id')::uuid)
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id')::uuid);

-- A rule is switched off, never deleted.
GRANT SELECT, INSERT, UPDATE ON awcms_crm_lead_intake_rules TO awcms_app;
REVOKE DELETE, TRUNCATE ON awcms_crm_lead_intake_rules FROM awcms_app;
REVOKE ALL ON awcms_crm_lead_intake_rules FROM awcms_worker;

-- 2. The owner role. NOLOGIN, no members, no bypass.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = 'awcms_crm_lead_intaker'
  ) THEN
    CREATE ROLE awcms_crm_lead_intaker
      NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
END
$$;

GRANT USAGE ON SCHEMA public TO awcms_crm_lead_intaker;

-- READ: what the function and the floors look at.
GRANT SELECT (tenant_id, source_kind, source_ref, pipeline_id, kinds,
              legal_basis, enabled, enabled_at)
  ON awcms_crm_lead_intake_rules TO awcms_crm_lead_intaker;
GRANT SELECT (tenant_id, id, status, current_revision_number)
  ON awcms_crm_pipelines TO awcms_crm_lead_intaker;
GRANT SELECT (tenant_id, id, pipeline_id, revision_number, initial_stage_key)
  ON awcms_crm_pipeline_revisions TO awcms_crm_lead_intaker;
GRANT SELECT (tenant_id, revision_id, stage_key, category)
  ON awcms_crm_pipeline_stages TO awcms_crm_lead_intaker;
GRANT SELECT (tenant_id, enabled)
  ON awcms_crm_leads_settings TO awcms_crm_lead_intaker;
GRANT SELECT (tenant_id, id, source_id, kind, status, received_at,
              occurred_at, utm_source, utm_medium, utm_campaign, landing_path,
              referrer_host)
  ON awcms_engagement_submissions TO awcms_crm_lead_intaker;
GRANT SELECT (tenant_id, lead_id, source_kind, channel_account_id,
              external_event_id)
  ON awcms_crm_lead_source_touches TO awcms_crm_lead_intaker;
-- The columns the INSERT floor of a lead looks at (the floor on SELECT below
-- makes every lead row invisible to this role).
GRANT SELECT (tenant_id, id, pipeline_id, display_name,
              owner_tenant_user_id, status, merged_into_lead_id,
              external_customer_ref, created_by, updated_by)
  ON awcms_crm_leads TO awcms_crm_lead_intaker;
GRANT SELECT (tenant_id, lead_id, sequence, kind, from_stage_key,
              from_category, reason, actor_tenant_user_id, idempotency_key,
              corrects_transition_id)
  ON awcms_crm_lead_transitions TO awcms_crm_lead_intaker;
GRANT SELECT (tenant_id, lead_id, touch_number, recorded_by, campaign_ref,
              legal_basis)
  ON awcms_crm_lead_source_touches TO awcms_crm_lead_intaker;

-- WRITE: exactly the columns the function names, INSERT only.
GRANT INSERT (id, tenant_id, pipeline_id, revision_id, stage_key, stage_category)
  ON awcms_crm_leads TO awcms_crm_lead_intaker;
GRANT INSERT (tenant_id, lead_id, touch_number, source_kind, channel_account_id,
              external_event_id, utm_source, utm_medium, utm_campaign,
              landing_path, referrer_host, legal_basis, occurred_at)
  ON awcms_crm_lead_source_touches TO awcms_crm_lead_intaker;
GRANT INSERT (tenant_id, lead_id, sequence, kind, pipeline_id, revision_id,
              to_stage_key, to_category, occurred_at)
  ON awcms_crm_lead_transitions TO awcms_crm_lead_intaker;

-- 3. The floors. RESTRICTIVE: they only ever narrow what the tenant-isolation
-- policy allows.
--   * a lead is invisible to this role (it never reads one);
--   * a lead it inserts has no name, no owner, no creator, is open and belongs
--     to a pipeline some ENABLED website rule of the tenant points to;
--   * a touch it inserts is the first touch, of kind website_form, filed under
--     a source that has an enabled rule stating exactly that legal basis;
--   * a transition it inserts is the `created` one, with nothing else set.

DROP POLICY IF EXISTS awcms_crm_leads_intaker_floor_select ON awcms_crm_leads;
CREATE POLICY awcms_crm_leads_intaker_floor_select
  ON awcms_crm_leads AS RESTRICTIVE FOR SELECT TO awcms_crm_lead_intaker
  USING (false);

DROP POLICY IF EXISTS awcms_crm_leads_intaker_floor_insert ON awcms_crm_leads;
CREATE POLICY awcms_crm_leads_intaker_floor_insert
  ON awcms_crm_leads AS RESTRICTIVE FOR INSERT TO awcms_crm_lead_intaker
  WITH CHECK (
    display_name IS NULL
    AND owner_tenant_user_id IS NULL
    AND status = 'open'
    AND merged_into_lead_id IS NULL
    AND external_customer_ref IS NULL
    AND created_by IS NULL
    AND updated_by IS NULL
    AND EXISTS (
      SELECT 1 FROM awcms_crm_lead_intake_rules r
      WHERE r.tenant_id = awcms_crm_leads.tenant_id
        AND r.pipeline_id = awcms_crm_leads.pipeline_id
        AND r.source_kind = 'website_form'
        AND r.enabled
        AND r.legal_basis <> 'not_stated'
    )
  );

DROP POLICY IF EXISTS awcms_crm_lead_source_touches_intaker_floor_select
  ON awcms_crm_lead_source_touches;
CREATE POLICY awcms_crm_lead_source_touches_intaker_floor_select
  ON awcms_crm_lead_source_touches AS RESTRICTIVE FOR SELECT
  TO awcms_crm_lead_intaker
  USING (source_kind = 'website_form');

DROP POLICY IF EXISTS awcms_crm_lead_source_touches_intaker_floor_insert
  ON awcms_crm_lead_source_touches;
CREATE POLICY awcms_crm_lead_source_touches_intaker_floor_insert
  ON awcms_crm_lead_source_touches AS RESTRICTIVE FOR INSERT
  TO awcms_crm_lead_intaker
  WITH CHECK (
    source_kind = 'website_form'
    AND touch_number = 1
    AND campaign_ref IS NULL
    AND recorded_by IS NULL
    AND EXISTS (
      SELECT 1 FROM awcms_crm_lead_intake_rules r
      WHERE r.tenant_id = awcms_crm_lead_source_touches.tenant_id
        AND r.source_kind = 'website_form'
        AND r.source_ref = awcms_crm_lead_source_touches.channel_account_id
        AND r.enabled
        AND r.legal_basis = awcms_crm_lead_source_touches.legal_basis
        AND r.legal_basis <> 'not_stated'
    )
  );

DROP POLICY IF EXISTS awcms_crm_lead_transitions_intaker_floor_select
  ON awcms_crm_lead_transitions;
CREATE POLICY awcms_crm_lead_transitions_intaker_floor_select
  ON awcms_crm_lead_transitions AS RESTRICTIVE FOR SELECT
  TO awcms_crm_lead_intaker
  USING (false);

DROP POLICY IF EXISTS awcms_crm_lead_transitions_intaker_floor_insert
  ON awcms_crm_lead_transitions;
CREATE POLICY awcms_crm_lead_transitions_intaker_floor_insert
  ON awcms_crm_lead_transitions AS RESTRICTIVE FOR INSERT
  TO awcms_crm_lead_intaker
  WITH CHECK (
    kind = 'created'
    AND sequence = 1
    AND from_stage_key IS NULL
    AND from_category IS NULL
    AND reason IS NULL
    AND actor_tenant_user_id IS NULL
    AND idempotency_key IS NULL
    AND corrects_transition_id IS NULL
  );

-- 4. The function.
CREATE OR REPLACE FUNCTION awcms_crm_lead_website_intake(
  p_tenant_id uuid,
  p_source_id uuid,
  p_submission_id uuid,
  p_kind text
)
RETURNS TABLE (
  o_outcome text,
  o_lead_id uuid,
  o_touch_id uuid,
  o_pipeline_id uuid,
  o_revision_id uuid,
  o_stage_key text,
  o_stage_category text,
  o_legal_basis text,
  o_occurred_at timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_pipeline_id uuid;
  v_basis text;
  v_status text;
  v_revision_id uuid;
  v_stage_key text;
  v_stage_category text;
  v_lead_id uuid;
  v_touch_id uuid;
  v_received_at timestamptz;
  v_occurred_at timestamptz;
  v_enabled_at timestamptz;
  v_utm_source text;
  v_utm_medium text;
  v_utm_campaign text;
  v_landing_path text;
  v_referrer_host text;
BEGIN
  IF p_tenant_id IS NULL OR p_source_id IS NULL OR p_submission_id IS NULL
     OR p_tenant_id IS DISTINCT FROM NULLIF(current_setting('app.current_tenant_id', true), '')::uuid THEN
    RAISE EXCEPTION 'awcms_crm_lead_website_intake: the tenant is not the transaction tenant'
      USING ERRCODE = '42501';
  END IF;

  IF p_kind IS NULL OR p_kind NOT IN ('lead', 'contact') THEN
    RETURN QUERY SELECT 'kind_not_ruled'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::timestamptz;
    RETURN;
  END IF;

  SELECT s.received_at, s.occurred_at, s.utm_source, s.utm_medium,
         s.utm_campaign, s.landing_path, s.referrer_host
    INTO v_received_at, v_occurred_at, v_utm_source, v_utm_medium,
         v_utm_campaign, v_landing_path, v_referrer_host
  FROM awcms_engagement_submissions s
  WHERE s.tenant_id = p_tenant_id AND s.id = p_submission_id
    AND s.source_id = p_source_id AND s.kind = p_kind
    AND s.status = 'received';

  IF NOT FOUND THEN
    RETURN QUERY SELECT 'submission_not_found'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::timestamptz;
    RETURN;
  END IF;

  IF NOT COALESCE((SELECT st.enabled FROM awcms_crm_leads_settings st WHERE st.tenant_id = p_tenant_id), false) THEN
    RETURN QUERY SELECT 'tenant_disabled'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::timestamptz;
    RETURN;
  END IF;

  SELECT r.pipeline_id, r.legal_basis, r.enabled_at INTO v_pipeline_id, v_basis, v_enabled_at
  FROM awcms_crm_lead_intake_rules r
  WHERE r.tenant_id = p_tenant_id AND r.source_kind = 'website_form'
    AND r.source_ref = p_source_id AND r.enabled
    AND r.legal_basis <> 'not_stated' AND p_kind = ANY (r.kinds);

  IF NOT FOUND THEN
    RETURN QUERY SELECT 'no_rule'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::timestamptz;
    RETURN;
  END IF;

  IF v_enabled_at IS NULL OR v_received_at < v_enabled_at THEN
    RETURN QUERY SELECT 'before_activation'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::timestamptz;
    RETURN;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(
    'crm_leads:intake:' || p_tenant_id::text || ':website_form:' || p_source_id::text || ':' || p_submission_id::text, 0));

  SELECT t.lead_id INTO v_lead_id
  FROM awcms_crm_lead_source_touches t
  WHERE t.tenant_id = p_tenant_id AND t.source_kind = 'website_form'
    AND t.channel_account_id = p_source_id
    AND t.external_event_id = p_submission_id::text;

  IF FOUND THEN
    RETURN QUERY SELECT 'duplicate'::text, v_lead_id, NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::timestamptz;
    RETURN;
  END IF;

  SELECT p.status INTO v_status
  FROM awcms_crm_pipelines p
  WHERE p.tenant_id = p_tenant_id AND p.id = v_pipeline_id;

  IF v_status IS DISTINCT FROM 'active' THEN
    RETURN QUERY SELECT 'pipeline_unavailable'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::timestamptz;
    RETURN;
  END IF;

  SELECT rev.id, rev.initial_stage_key, stg.category
    INTO v_revision_id, v_stage_key, v_stage_category
  FROM awcms_crm_pipelines p
  JOIN awcms_crm_pipeline_revisions rev
    ON rev.tenant_id = p.tenant_id AND rev.pipeline_id = p.id
   AND rev.revision_number = p.current_revision_number
  JOIN awcms_crm_pipeline_stages stg
    ON stg.tenant_id = rev.tenant_id AND stg.revision_id = rev.id
   AND stg.stage_key = rev.initial_stage_key
  WHERE p.tenant_id = p_tenant_id AND p.id = v_pipeline_id;

  IF v_revision_id IS NULL THEN
    RETURN QUERY SELECT 'pipeline_unavailable'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::timestamptz;
    RETURN;
  END IF;

  -- A lead may not be born in a converted stage (a converted lead has a live
  -- conversion, which this path never writes).
  IF v_stage_category = 'converted' THEN
    RETURN QUERY SELECT 'pipeline_unavailable'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::timestamptz;
    RETURN;
  END IF;

  v_lead_id := gen_random_uuid();

  INSERT INTO awcms_crm_leads
    (id, tenant_id, pipeline_id, revision_id, stage_key, stage_category)
  VALUES
    (v_lead_id, p_tenant_id, v_pipeline_id, v_revision_id, v_stage_key, v_stage_category);

  INSERT INTO awcms_crm_lead_source_touches
    (tenant_id, lead_id, touch_number, source_kind, channel_account_id,
     external_event_id, utm_source, utm_medium, utm_campaign, landing_path,
     referrer_host, legal_basis, occurred_at)
  VALUES
    (p_tenant_id, v_lead_id, 1, 'website_form', p_source_id,
     p_submission_id::text,
     CASE WHEN v_utm_source ~ '^[A-Za-z0-9._~+-]{1,100}$' THEN v_utm_source END,
     CASE WHEN v_utm_medium ~ '^[A-Za-z0-9._~+-]{1,100}$' THEN v_utm_medium END,
     CASE WHEN v_utm_campaign ~ '^[A-Za-z0-9._~+-]{1,100}$' THEN v_utm_campaign END,
     CASE WHEN v_landing_path ~ '^/[^?#%@[:space:]]*$' AND char_length(v_landing_path) <= 200 THEN v_landing_path END,
     CASE WHEN v_referrer_host ~ '^[a-z0-9.-]{1,253}$' THEN v_referrer_host END,
     v_basis, v_occurred_at);

  INSERT INTO awcms_crm_lead_transitions
    (tenant_id, lead_id, sequence, kind, pipeline_id, revision_id,
     to_stage_key, to_category, occurred_at)
  VALUES
    (p_tenant_id, v_lead_id, 1, 'created', v_pipeline_id, v_revision_id,
     v_stage_key, v_stage_category, v_occurred_at);

  SELECT t.id INTO v_touch_id
  FROM awcms_crm_lead_source_touches t
  WHERE t.tenant_id = p_tenant_id AND t.lead_id = v_lead_id AND t.touch_number = 1;

  RETURN QUERY SELECT 'created'::text, v_lead_id, v_touch_id, v_pipeline_id,
    v_revision_id, v_stage_key, v_stage_category, v_basis, v_occurred_at;
END;
$function$;

REVOKE ALL ON FUNCTION awcms_crm_lead_website_intake(
  uuid, uuid, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION awcms_crm_lead_website_intake(
  uuid, uuid, uuid, text) TO awcms_worker;

-- The touch id is read back, so the role needs `id`.
GRANT SELECT (id) ON awcms_crm_lead_source_touches TO awcms_crm_lead_intaker;

-- Reassign so SECURITY DEFINER really runs as that role (a superuser at
-- migration time would otherwise own it).
ALTER FUNCTION awcms_crm_lead_website_intake(
  uuid, uuid, uuid, text)
  OWNER TO awcms_crm_lead_intaker;

COMMENT ON FUNCTION awcms_crm_lead_website_intake(
  uuid, uuid, uuid, text) IS
  'Issue #1674 / ADR-0153 section 4. The ONLY way the event dispatcher creates a lead: for the transaction tenant, from a submission that exists for that source and kind and is not withdrawn, under an ENABLED rule that names the kind and states a legal basis; pipeline and legal basis come from the rule. Idempotent on (website_form, source, submission). SECURITY DEFINER owned by awcms_crm_lead_intaker; EXECUTE for awcms_worker only.';
