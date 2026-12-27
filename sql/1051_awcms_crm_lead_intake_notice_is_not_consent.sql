-- crm_leads -- a submission that only saw a notice never becomes a lead with the
-- legal basis `consent` (Issue #2379, ADR-0155 addendum of 27 December 2026).
-- Forward-only.
--
-- ## Why
--
-- The intake writer of `sql/720` files a lead with the legal basis of the
-- tenant's rule. Since `sql/1050` a website may show a notice and ask for no
-- consent. A rule that states `consent` would then file a consent which nobody
-- gave.
--
-- ## What changes
--
-- The writer reads one more column of the submission, `consent_mode`. When the
-- rule states `consent` and the submission is a `notice`, it answers
-- `notice_is_not_consent` and writes nothing. Everything else is the function of
-- `sql/720`, unchanged; CREATE OR REPLACE keeps its owner and its EXECUTE grant.
--
-- A rule with another legal basis makes a lead from a notice, as from any other
-- submission.
--
-- ## Rollback
--
-- A later migration re-creates the function of `sql/720` and revokes the column.

GRANT SELECT (consent_mode)
  ON awcms_engagement_submissions TO awcms_crm_lead_intaker;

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
  v_consent_mode text;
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
         s.utm_campaign, s.landing_path, s.referrer_host, s.consent_mode
    INTO v_received_at, v_occurred_at, v_utm_source, v_utm_medium,
         v_utm_campaign, v_landing_path, v_referrer_host, v_consent_mode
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

  -- The website showed a notice and asked for nothing (Issue #2379), so a rule
  -- that states consent does not fit this submission.
  IF v_basis = 'consent' AND v_consent_mode = 'notice' THEN
    RETURN QUERY SELECT 'notice_is_not_consent'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::timestamptz;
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
