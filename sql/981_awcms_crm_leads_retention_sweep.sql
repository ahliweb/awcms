-- crm_leads / data_lifecycle -- the autonomous retention sweep of leads
-- (Issue #1682, ADR-0153 O4, ADR-0189; owner decisions of 6 and 8 December
-- 2026). Forward-only; applied migrations are NOT edited.
--
-- ## What it does
--
--   unconverted lead, no stage change for 12 months      -> ANONYMISED
--   lost / disqualified lead, 6 months after it closed   -> ANONYMISED
--   merged lead, undo window closed and clock past      -> ANONYMISED (as above)
--   converted lead, 90 days after it converted           -> its FREE TEXT erased
--
-- "Anonymised" is exactly what the data subject's erasure does
-- (`anonymizeLead`): the display name, every contact point, the contact
-- reference of every contact link (the link is revoked), every transition
-- reason, conversion note, merge note, staff-note text, typed extension value
-- and milestone evidence reference are erased; the lead row, its stage, source
-- touches, transition facts, conversion facts and milestones are KEPT, so a
-- reported funnel does not change. A converted lead is NEVER anonymised or
-- deleted: only the free text of its transitions, conversion record, merge
-- records and staff notes goes (its contact points and display name are the
-- customer relationship's and stay; see the ADR's open decision).
--
-- ## Autonomous, so the floor is in the database
--
-- No checker decides (owner decision), so what bounds the sweep is the
-- database and not the function body: the functions are owned by the NOLOGIN,
-- memberless role `awcms_crm_lead_retainer`, whose privileges are column-scoped
-- and whose RESTRICTIVE row policies (below) allow it to SEE and to CHANGE
-- only the rows of a lead that is past its window, to write only the erasure
-- values, and never to touch a converted lead's own row. A function body that
-- is ever edited to reach further still cannot. The clock the floor rests on
-- (`stage_entered_at`, the legal-hold table, the tenant's windows) is not
-- writable by the role: it holds NO update grant on any of them.
--
-- Legal hold: an active hold that is tenant-wide, or names a `crm_leads.*`
-- descriptor, pauses the whole class (holds are per descriptor, not per person)
-- in the due function AND in every UPDATE floor.
--
-- `awcms_worker` gets EXECUTE on the two functions and NO table privilege.

-- 1. The owner role. NOLOGIN, no members, no bypass.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = 'awcms_crm_lead_retainer'
  ) THEN
    CREATE ROLE awcms_crm_lead_retainer
      NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
END
$$;

GRANT USAGE ON SCHEMA public TO awcms_crm_lead_retainer;

-- READ: the columns the due predicate, the policies and the guard triggers (which
-- run as this role while the function runs) look at.
GRANT SELECT (id, tenant_id, status, stage_category, stage_entered_at,
              external_customer_ref, display_name, merged_into_lead_id,
              anonymized_at, updated_at, updated_by, version)
  ON awcms_crm_leads TO awcms_crm_lead_retainer;
GRANT SELECT (id, tenant_id, lead_id, erased_at, value_encrypted, value_hash,
              value_masked)
  ON awcms_crm_lead_contact_points TO awcms_crm_lead_retainer;
GRANT SELECT (id, tenant_id, lead_id, contact_ref, erased_at, revoked_at,
              revoked_by, revoke_reason)
  ON awcms_contact_link_evidence TO awcms_crm_lead_retainer;
GRANT SELECT (id, tenant_id, lead_id, reason)
  ON awcms_crm_lead_transitions TO awcms_crm_lead_retainer;
GRANT SELECT (id, tenant_id, lead_id, note, reversed_at)
  ON awcms_crm_lead_conversions TO awcms_crm_lead_retainer;
GRANT SELECT (id, tenant_id, lead_id, body, erased_at, erased_by, erase_reason)
  ON awcms_crm_lead_notes TO awcms_crm_lead_retainer;
GRANT SELECT (id, tenant_id, lead_id, value_text, value_number, value_date,
              value_boolean, updated_at, updated_by)
  ON awcms_crm_lead_extensions TO awcms_crm_lead_retainer;
GRANT SELECT (id, tenant_id, survivor_lead_id, absorbed_lead_id, note)
  ON awcms_crm_lead_merges TO awcms_crm_lead_retainer;
GRANT SELECT (id, tenant_id, lead_id, evidence_ref)
  ON awcms_crm_lead_milestones TO awcms_crm_lead_retainer;
GRANT SELECT (tenant_id, retention_unconverted_months, retention_closed_months,
              retention_converted_text_days)
  ON awcms_crm_leads_settings TO awcms_crm_lead_retainer;
GRANT SELECT (tenant_id, descriptor_key, status)
  ON awcms_data_lifecycle_legal_holds TO awcms_crm_lead_retainer;
-- The stage guard trigger of a lead UPDATE reads the stage's category.
GRANT SELECT (tenant_id, revision_id, stage_key, category)
  ON awcms_crm_pipeline_stages TO awcms_crm_lead_retainer;

-- WRITE: exactly the columns an erasure overwrites. NEVER `stage_entered_at`,
-- `stage_category`, `stage_key`, `deleted_at`, or any settings column.
GRANT UPDATE (display_name, status, merged_into_lead_id, anonymized_at, version,
              updated_at, updated_by)
  ON awcms_crm_leads TO awcms_crm_lead_retainer;
GRANT UPDATE (value_encrypted, value_hash, value_masked, erased_at)
  ON awcms_crm_lead_contact_points TO awcms_crm_lead_retainer;
GRANT UPDATE (contact_ref, erased_at, revoked_at, revoke_reason)
  ON awcms_contact_link_evidence TO awcms_crm_lead_retainer;
GRANT UPDATE (reason)
  ON awcms_crm_lead_transitions TO awcms_crm_lead_retainer;
GRANT UPDATE (note)
  ON awcms_crm_lead_conversions TO awcms_crm_lead_retainer;
GRANT UPDATE (body, erased_at, erase_reason)
  ON awcms_crm_lead_notes TO awcms_crm_lead_retainer;
GRANT UPDATE (value_text, value_number, value_date, value_boolean, updated_at,
              updated_by)
  ON awcms_crm_lead_extensions TO awcms_crm_lead_retainer;
GRANT UPDATE (note)
  ON awcms_crm_lead_merges TO awcms_crm_lead_retainer;
GRANT UPDATE (evidence_ref)
  ON awcms_crm_lead_milestones TO awcms_crm_lead_retainer;

-- 2. The floors. RESTRICTIVE: they only ever narrow what the tenant-isolation
-- policy already allows. A child row is reachable only through a lead the
-- SELECT floor of `awcms_crm_leads` lets this role see (a lead past its window),
-- and every UPDATE adds the legal hold and the VALUES it may write (the erasure
-- values, `now()` stamps, and which lead class each kind of erasure belongs to).
-- No policy of `awcms_crm_leads` reads a child table, so none of them recurses.

DROP POLICY IF EXISTS awcms_crm_leads_retainer_floor_select ON awcms_crm_leads;
CREATE POLICY awcms_crm_leads_retainer_floor_select
  ON awcms_crm_leads AS RESTRICTIVE FOR SELECT TO awcms_crm_lead_retainer
  USING ((status IN ('open', 'anonymized') AND ((stage_category IN ('new', 'working', 'qualified') AND stage_entered_at <= now() - make_interval(months => GREATEST(LEAST(COALESCE((SELECT s.retention_unconverted_months FROM awcms_crm_leads_settings s WHERE s.tenant_id = awcms_crm_leads.tenant_id), 12), 12), 1))) OR (stage_category IN ('lost', 'disqualified') AND stage_entered_at <= now() - make_interval(months => GREATEST(LEAST(COALESCE((SELECT s.retention_closed_months FROM awcms_crm_leads_settings s WHERE s.tenant_id = awcms_crm_leads.tenant_id), 6), 6), 1))) OR (stage_category = 'converted' AND stage_entered_at <= now() - make_interval(days => GREATEST(LEAST(COALESCE((SELECT s.retention_converted_text_days FROM awcms_crm_leads_settings s WHERE s.tenant_id = awcms_crm_leads.tenant_id), 90), 90), 7))))) OR (status = 'merged' AND updated_at <= now() - interval '30 days' AND ((stage_category IN ('new', 'working', 'qualified') AND stage_entered_at <= now() - make_interval(months => GREATEST(LEAST(COALESCE((SELECT s.retention_unconverted_months FROM awcms_crm_leads_settings s WHERE s.tenant_id = awcms_crm_leads.tenant_id), 12), 12), 1))) OR (stage_category IN ('lost', 'disqualified') AND stage_entered_at <= now() - make_interval(months => GREATEST(LEAST(COALESCE((SELECT s.retention_closed_months FROM awcms_crm_leads_settings s WHERE s.tenant_id = awcms_crm_leads.tenant_id), 6), 6), 1))))));

DROP POLICY IF EXISTS awcms_crm_leads_retainer_floor_update ON awcms_crm_leads;
CREATE POLICY awcms_crm_leads_retainer_floor_update
  ON awcms_crm_leads AS RESTRICTIVE FOR UPDATE TO awcms_crm_lead_retainer
  USING (((status = 'open' AND ((stage_category IN ('new', 'working', 'qualified') AND stage_entered_at <= now() - make_interval(months => GREATEST(LEAST(COALESCE((SELECT s.retention_unconverted_months FROM awcms_crm_leads_settings s WHERE s.tenant_id = awcms_crm_leads.tenant_id), 12), 12), 1))) OR (stage_category IN ('lost', 'disqualified') AND stage_entered_at <= now() - make_interval(months => GREATEST(LEAST(COALESCE((SELECT s.retention_closed_months FROM awcms_crm_leads_settings s WHERE s.tenant_id = awcms_crm_leads.tenant_id), 6), 6), 1))) OR (stage_category = 'converted' AND stage_entered_at <= now() - make_interval(days => GREATEST(LEAST(COALESCE((SELECT s.retention_converted_text_days FROM awcms_crm_leads_settings s WHERE s.tenant_id = awcms_crm_leads.tenant_id), 90), 90), 7))))) OR (status = 'merged' AND updated_at <= now() - interval '30 days' AND ((stage_category IN ('new', 'working', 'qualified') AND stage_entered_at <= now() - make_interval(months => GREATEST(LEAST(COALESCE((SELECT s.retention_unconverted_months FROM awcms_crm_leads_settings s WHERE s.tenant_id = awcms_crm_leads.tenant_id), 12), 12), 1))) OR (stage_category IN ('lost', 'disqualified') AND stage_entered_at <= now() - make_interval(months => GREATEST(LEAST(COALESCE((SELECT s.retention_closed_months FROM awcms_crm_leads_settings s WHERE s.tenant_id = awcms_crm_leads.tenant_id), 6), 6), 1)))))) AND NOT EXISTS (SELECT 1 FROM awcms_data_lifecycle_legal_holds h WHERE h.tenant_id = awcms_crm_leads.tenant_id AND h.status = 'active' AND (h.descriptor_key IS NULL OR h.descriptor_key LIKE 'crm\_leads.%')))
  WITH CHECK (status = 'anonymized' AND display_name IS NULL AND merged_into_lead_id IS NULL AND anonymized_at = now() AND updated_at = now() AND updated_by IS NULL AND ((stage_category IN ('new', 'working', 'qualified') AND stage_entered_at <= now() - make_interval(months => GREATEST(LEAST(COALESCE((SELECT s.retention_unconverted_months FROM awcms_crm_leads_settings s WHERE s.tenant_id = awcms_crm_leads.tenant_id), 12), 12), 1))) OR (stage_category IN ('lost', 'disqualified') AND stage_entered_at <= now() - make_interval(months => GREATEST(LEAST(COALESCE((SELECT s.retention_closed_months FROM awcms_crm_leads_settings s WHERE s.tenant_id = awcms_crm_leads.tenant_id), 6), 6), 1)))));

DROP POLICY IF EXISTS awcms_crm_lead_contact_points_retainer_floor_select ON awcms_crm_lead_contact_points;
CREATE POLICY awcms_crm_lead_contact_points_retainer_floor_select
  ON awcms_crm_lead_contact_points AS RESTRICTIVE FOR SELECT TO awcms_crm_lead_retainer
  USING (EXISTS (SELECT 1 FROM awcms_crm_leads l WHERE l.tenant_id = awcms_crm_lead_contact_points.tenant_id AND l.id = awcms_crm_lead_contact_points.lead_id));

DROP POLICY IF EXISTS awcms_crm_lead_contact_points_retainer_floor_update ON awcms_crm_lead_contact_points;
CREATE POLICY awcms_crm_lead_contact_points_retainer_floor_update
  ON awcms_crm_lead_contact_points AS RESTRICTIVE FOR UPDATE TO awcms_crm_lead_retainer
  USING (EXISTS (SELECT 1 FROM awcms_crm_leads l WHERE l.tenant_id = awcms_crm_lead_contact_points.tenant_id AND l.id = awcms_crm_lead_contact_points.lead_id) AND NOT EXISTS (SELECT 1 FROM awcms_data_lifecycle_legal_holds h WHERE h.tenant_id = awcms_crm_lead_contact_points.tenant_id AND h.status = 'active' AND (h.descriptor_key IS NULL OR h.descriptor_key LIKE 'crm\_leads.%')))
  WITH CHECK (value_encrypted IS NULL AND value_hash IS NULL AND value_masked IS NULL AND erased_at = now() AND EXISTS (SELECT 1 FROM awcms_crm_leads l WHERE l.tenant_id = awcms_crm_lead_contact_points.tenant_id AND l.id = awcms_crm_lead_contact_points.lead_id AND l.stage_category <> 'converted'));

DROP POLICY IF EXISTS awcms_contact_link_evidence_retainer_floor_select ON awcms_contact_link_evidence;
CREATE POLICY awcms_contact_link_evidence_retainer_floor_select
  ON awcms_contact_link_evidence AS RESTRICTIVE FOR SELECT TO awcms_crm_lead_retainer
  USING (EXISTS (SELECT 1 FROM awcms_crm_leads l WHERE l.tenant_id = awcms_contact_link_evidence.tenant_id AND l.id = awcms_contact_link_evidence.lead_id));

DROP POLICY IF EXISTS awcms_contact_link_evidence_retainer_floor_update ON awcms_contact_link_evidence;
CREATE POLICY awcms_contact_link_evidence_retainer_floor_update
  ON awcms_contact_link_evidence AS RESTRICTIVE FOR UPDATE TO awcms_crm_lead_retainer
  USING (EXISTS (SELECT 1 FROM awcms_crm_leads l WHERE l.tenant_id = awcms_contact_link_evidence.tenant_id AND l.id = awcms_contact_link_evidence.lead_id) AND NOT EXISTS (SELECT 1 FROM awcms_data_lifecycle_legal_holds h WHERE h.tenant_id = awcms_contact_link_evidence.tenant_id AND h.status = 'active' AND (h.descriptor_key IS NULL OR h.descriptor_key LIKE 'crm\_leads.%')))
  WITH CHECK (contact_ref IS NULL AND erased_at = now() AND revoked_at IS NOT NULL AND (revoked_by IS NOT NULL OR revoked_at = now()) AND EXISTS (SELECT 1 FROM awcms_crm_leads l WHERE l.tenant_id = awcms_contact_link_evidence.tenant_id AND l.id = awcms_contact_link_evidence.lead_id AND l.stage_category <> 'converted'));

DROP POLICY IF EXISTS awcms_crm_lead_transitions_retainer_floor_select ON awcms_crm_lead_transitions;
CREATE POLICY awcms_crm_lead_transitions_retainer_floor_select
  ON awcms_crm_lead_transitions AS RESTRICTIVE FOR SELECT TO awcms_crm_lead_retainer
  USING (EXISTS (SELECT 1 FROM awcms_crm_leads l WHERE l.tenant_id = awcms_crm_lead_transitions.tenant_id AND l.id = awcms_crm_lead_transitions.lead_id));

DROP POLICY IF EXISTS awcms_crm_lead_transitions_retainer_floor_update ON awcms_crm_lead_transitions;
CREATE POLICY awcms_crm_lead_transitions_retainer_floor_update
  ON awcms_crm_lead_transitions AS RESTRICTIVE FOR UPDATE TO awcms_crm_lead_retainer
  USING (EXISTS (SELECT 1 FROM awcms_crm_leads l WHERE l.tenant_id = awcms_crm_lead_transitions.tenant_id AND l.id = awcms_crm_lead_transitions.lead_id) AND NOT EXISTS (SELECT 1 FROM awcms_data_lifecycle_legal_holds h WHERE h.tenant_id = awcms_crm_lead_transitions.tenant_id AND h.status = 'active' AND (h.descriptor_key IS NULL OR h.descriptor_key LIKE 'crm\_leads.%')))
  WITH CHECK (reason IS NULL AND EXISTS (SELECT 1 FROM awcms_crm_leads l WHERE l.tenant_id = awcms_crm_lead_transitions.tenant_id AND l.id = awcms_crm_lead_transitions.lead_id));

DROP POLICY IF EXISTS awcms_crm_lead_conversions_retainer_floor_select ON awcms_crm_lead_conversions;
CREATE POLICY awcms_crm_lead_conversions_retainer_floor_select
  ON awcms_crm_lead_conversions AS RESTRICTIVE FOR SELECT TO awcms_crm_lead_retainer
  USING (EXISTS (SELECT 1 FROM awcms_crm_leads l WHERE l.tenant_id = awcms_crm_lead_conversions.tenant_id AND l.id = awcms_crm_lead_conversions.lead_id));

DROP POLICY IF EXISTS awcms_crm_lead_conversions_retainer_floor_update ON awcms_crm_lead_conversions;
CREATE POLICY awcms_crm_lead_conversions_retainer_floor_update
  ON awcms_crm_lead_conversions AS RESTRICTIVE FOR UPDATE TO awcms_crm_lead_retainer
  USING (EXISTS (SELECT 1 FROM awcms_crm_leads l WHERE l.tenant_id = awcms_crm_lead_conversions.tenant_id AND l.id = awcms_crm_lead_conversions.lead_id) AND NOT EXISTS (SELECT 1 FROM awcms_data_lifecycle_legal_holds h WHERE h.tenant_id = awcms_crm_lead_conversions.tenant_id AND h.status = 'active' AND (h.descriptor_key IS NULL OR h.descriptor_key LIKE 'crm\_leads.%')))
  WITH CHECK (note IS NULL AND EXISTS (SELECT 1 FROM awcms_crm_leads l WHERE l.tenant_id = awcms_crm_lead_conversions.tenant_id AND l.id = awcms_crm_lead_conversions.lead_id));

DROP POLICY IF EXISTS awcms_crm_lead_notes_retainer_floor_select ON awcms_crm_lead_notes;
CREATE POLICY awcms_crm_lead_notes_retainer_floor_select
  ON awcms_crm_lead_notes AS RESTRICTIVE FOR SELECT TO awcms_crm_lead_retainer
  USING (EXISTS (SELECT 1 FROM awcms_crm_leads l WHERE l.tenant_id = awcms_crm_lead_notes.tenant_id AND l.id = awcms_crm_lead_notes.lead_id));

DROP POLICY IF EXISTS awcms_crm_lead_notes_retainer_floor_update ON awcms_crm_lead_notes;
CREATE POLICY awcms_crm_lead_notes_retainer_floor_update
  ON awcms_crm_lead_notes AS RESTRICTIVE FOR UPDATE TO awcms_crm_lead_retainer
  USING (EXISTS (SELECT 1 FROM awcms_crm_leads l WHERE l.tenant_id = awcms_crm_lead_notes.tenant_id AND l.id = awcms_crm_lead_notes.lead_id) AND NOT EXISTS (SELECT 1 FROM awcms_data_lifecycle_legal_holds h WHERE h.tenant_id = awcms_crm_lead_notes.tenant_id AND h.status = 'active' AND (h.descriptor_key IS NULL OR h.descriptor_key LIKE 'crm\_leads.%')))
  WITH CHECK (body IS NULL AND erased_at = now() AND erased_by IS NULL AND ((erase_reason = 'lead_anonymized' AND EXISTS (SELECT 1 FROM awcms_crm_leads l WHERE l.tenant_id = awcms_crm_lead_notes.tenant_id AND l.id = awcms_crm_lead_notes.lead_id AND l.status = 'anonymized')) OR (erase_reason = 'retention_sweep' AND EXISTS (SELECT 1 FROM awcms_crm_leads l WHERE l.tenant_id = awcms_crm_lead_notes.tenant_id AND l.id = awcms_crm_lead_notes.lead_id AND l.stage_category = 'converted'))));

DROP POLICY IF EXISTS awcms_crm_lead_extensions_retainer_floor_select ON awcms_crm_lead_extensions;
CREATE POLICY awcms_crm_lead_extensions_retainer_floor_select
  ON awcms_crm_lead_extensions AS RESTRICTIVE FOR SELECT TO awcms_crm_lead_retainer
  USING (EXISTS (SELECT 1 FROM awcms_crm_leads l WHERE l.tenant_id = awcms_crm_lead_extensions.tenant_id AND l.id = awcms_crm_lead_extensions.lead_id));

DROP POLICY IF EXISTS awcms_crm_lead_extensions_retainer_floor_update ON awcms_crm_lead_extensions;
CREATE POLICY awcms_crm_lead_extensions_retainer_floor_update
  ON awcms_crm_lead_extensions AS RESTRICTIVE FOR UPDATE TO awcms_crm_lead_retainer
  USING (EXISTS (SELECT 1 FROM awcms_crm_leads l WHERE l.tenant_id = awcms_crm_lead_extensions.tenant_id AND l.id = awcms_crm_lead_extensions.lead_id) AND NOT EXISTS (SELECT 1 FROM awcms_data_lifecycle_legal_holds h WHERE h.tenant_id = awcms_crm_lead_extensions.tenant_id AND h.status = 'active' AND (h.descriptor_key IS NULL OR h.descriptor_key LIKE 'crm\_leads.%')))
  WITH CHECK (value_text IS NULL AND value_number IS NULL AND value_date IS NULL AND value_boolean IS NULL AND updated_at = now() AND updated_by IS NULL AND EXISTS (SELECT 1 FROM awcms_crm_leads l WHERE l.tenant_id = awcms_crm_lead_extensions.tenant_id AND l.id = awcms_crm_lead_extensions.lead_id AND l.stage_category <> 'converted'));

DROP POLICY IF EXISTS awcms_crm_lead_merges_retainer_floor_select ON awcms_crm_lead_merges;
CREATE POLICY awcms_crm_lead_merges_retainer_floor_select
  ON awcms_crm_lead_merges AS RESTRICTIVE FOR SELECT TO awcms_crm_lead_retainer
  USING (EXISTS (SELECT 1 FROM awcms_crm_leads l WHERE l.tenant_id = awcms_crm_lead_merges.tenant_id AND l.id IN (awcms_crm_lead_merges.survivor_lead_id, awcms_crm_lead_merges.absorbed_lead_id)));

DROP POLICY IF EXISTS awcms_crm_lead_merges_retainer_floor_update ON awcms_crm_lead_merges;
CREATE POLICY awcms_crm_lead_merges_retainer_floor_update
  ON awcms_crm_lead_merges AS RESTRICTIVE FOR UPDATE TO awcms_crm_lead_retainer
  USING (EXISTS (SELECT 1 FROM awcms_crm_leads l WHERE l.tenant_id = awcms_crm_lead_merges.tenant_id AND l.id IN (awcms_crm_lead_merges.survivor_lead_id, awcms_crm_lead_merges.absorbed_lead_id)) AND NOT EXISTS (SELECT 1 FROM awcms_data_lifecycle_legal_holds h WHERE h.tenant_id = awcms_crm_lead_merges.tenant_id AND h.status = 'active' AND (h.descriptor_key IS NULL OR h.descriptor_key LIKE 'crm\_leads.%')))
  WITH CHECK (note IS NULL AND EXISTS (SELECT 1 FROM awcms_crm_leads l WHERE l.tenant_id = awcms_crm_lead_merges.tenant_id AND l.id IN (awcms_crm_lead_merges.survivor_lead_id, awcms_crm_lead_merges.absorbed_lead_id)));

DROP POLICY IF EXISTS awcms_crm_lead_milestones_retainer_floor_select ON awcms_crm_lead_milestones;
CREATE POLICY awcms_crm_lead_milestones_retainer_floor_select
  ON awcms_crm_lead_milestones AS RESTRICTIVE FOR SELECT TO awcms_crm_lead_retainer
  USING (EXISTS (SELECT 1 FROM awcms_crm_leads l WHERE l.tenant_id = awcms_crm_lead_milestones.tenant_id AND l.id = awcms_crm_lead_milestones.lead_id));

DROP POLICY IF EXISTS awcms_crm_lead_milestones_retainer_floor_update ON awcms_crm_lead_milestones;
CREATE POLICY awcms_crm_lead_milestones_retainer_floor_update
  ON awcms_crm_lead_milestones AS RESTRICTIVE FOR UPDATE TO awcms_crm_lead_retainer
  USING (EXISTS (SELECT 1 FROM awcms_crm_leads l WHERE l.tenant_id = awcms_crm_lead_milestones.tenant_id AND l.id = awcms_crm_lead_milestones.lead_id) AND NOT EXISTS (SELECT 1 FROM awcms_data_lifecycle_legal_holds h WHERE h.tenant_id = awcms_crm_lead_milestones.tenant_id AND h.status = 'active' AND (h.descriptor_key IS NULL OR h.descriptor_key LIKE 'crm\_leads.%')))
  WITH CHECK (evidence_ref IS NULL AND EXISTS (SELECT 1 FROM awcms_crm_leads l WHERE l.tenant_id = awcms_crm_lead_milestones.tenant_id AND l.id = awcms_crm_lead_milestones.lead_id AND l.status = 'anonymized'));


-- 3. "Due", defined once. READ ONLY.
CREATE OR REPLACE FUNCTION awcms_crm_lead_retention_due(
  p_tenant_id uuid,
  p_limit integer
)
RETURNS TABLE (action text, lead_id uuid, due_since timestamptz)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_context text := nullif(current_setting('app.current_tenant_id', true), '');
  v_unconverted integer;
  v_closed integer;
  v_text integer;
BEGIN
  -- Only the transaction's own tenant: a wrong argument is an error, not an
  -- empty answer that reads as "nothing is due".
  IF v_context IS NULL OR v_context::uuid IS DISTINCT FROM p_tenant_id THEN
    RAISE EXCEPTION 'lead retention is read only for the transaction tenant'
      USING ERRCODE = '42501';
  END IF;

  IF p_limit IS NULL OR p_limit < 1 THEN
    p_limit := 1;
  ELSIF p_limit > 1000 THEN
    p_limit := 1000;
  END IF;

  -- A legal hold that reaches the class pauses all of it (fail closed).
  IF EXISTS (
    SELECT 1
    FROM awcms_data_lifecycle_legal_holds h
    WHERE h.tenant_id = p_tenant_id
      AND h.status = 'active'
      AND (h.descriptor_key IS NULL OR h.descriptor_key LIKE 'crm\_leads.%')
  ) THEN
    RETURN;
  END IF;

  -- The tenant's windows, never longer than the platform's (the CHECKs say so
  -- too). No settings row, or a row never changed, is the platform limit.
  SELECT s.retention_unconverted_months, s.retention_closed_months,
         s.retention_converted_text_days
    INTO v_unconverted, v_closed, v_text
  FROM awcms_crm_leads_settings s
  WHERE s.tenant_id = p_tenant_id;

  v_unconverted := GREATEST(LEAST(COALESCE(v_unconverted, 12), 12), 1);
  v_closed := GREATEST(LEAST(COALESCE(v_closed, 6), 6), 1);
  v_text := GREATEST(LEAST(COALESCE(v_text, 90), 90), 7);

  RETURN QUERY
  (
    SELECT 'anonymize'::text, l.id, l.stage_entered_at
    FROM awcms_crm_leads l
    WHERE l.tenant_id = p_tenant_id
      AND l.status = 'open'
      AND (
        (
          l.stage_category IN ('new', 'working', 'qualified')
          AND l.stage_entered_at <= now() - make_interval(months => v_unconverted)
        )
        OR (
          l.stage_category IN ('lost', 'disqualified')
          AND l.stage_entered_at <= now() - make_interval(months => v_closed)
        )
      )
    ORDER BY l.stage_entered_at, l.id
    LIMIT p_limit
  )
  UNION ALL
  (
    -- A MERGED lead keeps its personal data like any other (merging a stale lead
    -- into a fresh one must not extend its retention). It is due on its OWN
    -- clock, once its merge can no longer be undone: the merge wrote the lead's
    -- `updated_at`, the undo window is at most 720 hours (sql/342 CHECK), so a
    -- lead not written for 30 days is past it. Any later write only delays.
    SELECT 'anonymize_merged'::text, l.id, l.stage_entered_at
    FROM awcms_crm_leads l
    WHERE l.tenant_id = p_tenant_id
      AND l.status = 'merged'
      AND l.updated_at <= now() - interval '30 days'
      AND (
        (
          l.stage_category IN ('new', 'working', 'qualified')
          AND l.stage_entered_at <= now() - make_interval(months => v_unconverted)
        )
        OR (
          l.stage_category IN ('lost', 'disqualified')
          AND l.stage_entered_at <= now() - make_interval(months => v_closed)
        )
      )
    ORDER BY l.stage_entered_at, l.id
    LIMIT p_limit
  )
  UNION ALL
  (
    -- A converted lead is due only while some free text is left on it, so a
    -- lead already cleaned is never counted, never starves one that is not,
    -- and a note written after the first clean is caught by the next pass.
    SELECT 'erase_text'::text, l.id, l.stage_entered_at
    FROM awcms_crm_leads l
    WHERE l.tenant_id = p_tenant_id
      AND l.status = 'open'
      AND l.stage_category = 'converted'
      AND l.stage_entered_at <= now() - make_interval(days => v_text)
      AND (
        EXISTS (
          SELECT 1 FROM awcms_crm_lead_transitions t
          WHERE t.tenant_id = l.tenant_id AND t.lead_id = l.id
            AND t.reason IS NOT NULL
        )
        OR EXISTS (
          SELECT 1 FROM awcms_crm_lead_conversions c
          WHERE c.tenant_id = l.tenant_id AND c.lead_id = l.id
            AND c.note IS NOT NULL
        )
        OR EXISTS (
          SELECT 1 FROM awcms_crm_lead_notes n
          WHERE n.tenant_id = l.tenant_id AND n.lead_id = l.id
            AND n.erased_at IS NULL
        )
        OR EXISTS (
          SELECT 1 FROM awcms_crm_lead_merges m
          WHERE m.tenant_id = l.tenant_id
            AND l.id IN (m.survivor_lead_id, m.absorbed_lead_id)
            AND m.note IS NOT NULL
        )
      )
    ORDER BY l.stage_entered_at, l.id
    LIMIT p_limit
  );
END;
$function$;

COMMENT ON FUNCTION awcms_crm_lead_retention_due(uuid, integer) IS
  'Issue #1682. The one definition of "this lead is due for the retention sweep": status open and no stage change for 12 months (unconverted) or 6 months (lost/disqualified), or the free text of a converted lead 90 days after it converted and some still left; each window shortened by the tenant at most (CHECKed), a legal hold on the tenant or a crm_leads descriptor pauses all. READ ONLY, refuses any tenant but the transaction tenant, oldest first, bounded per action (clamped to 1000). SECURITY DEFINER owned by awcms_crm_lead_retainer; EXECUTE for awcms_worker.';

-- "Is this tenant's retention paused by a legal hold?" -- so a dry run that counts
-- 0 can say it is the hold and not an empty backlog. READ ONLY.
CREATE OR REPLACE FUNCTION awcms_crm_lead_retention_held(p_tenant_id uuid)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_context text := nullif(current_setting('app.current_tenant_id', true), '');
BEGIN
  IF v_context IS NULL OR v_context::uuid IS DISTINCT FROM p_tenant_id THEN
    RAISE EXCEPTION 'lead retention is read only for the transaction tenant'
      USING ERRCODE = '42501';
  END IF;

  RETURN EXISTS (
    SELECT 1
    FROM awcms_data_lifecycle_legal_holds h
    WHERE h.tenant_id = p_tenant_id
      AND h.status = 'active'
      AND (h.descriptor_key IS NULL OR h.descriptor_key LIKE 'crm\_leads.%')
  );
END;
$function$;

COMMENT ON FUNCTION awcms_crm_lead_retention_held(uuid) IS
  'Issue #1682. True when an active legal hold on the tenant or on a crm_leads descriptor pauses the retention sweep. READ ONLY, refuses any tenant but the transaction tenant. SECURITY DEFINER owned by awcms_crm_lead_retainer; EXECUTE for awcms_worker.';

-- 4. The sweep. Erases exactly what `anonymizeLead` erases (and, for a converted
-- lead, only its free text), on exactly the leads the function above names,
-- matched by the lead's own id and re-validated under a row lock.
CREATE OR REPLACE FUNCTION awcms_crm_lead_retention_sweep(
  p_tenant_id uuid,
  p_limit integer
)
RETURNS TABLE (
  leads_anonymized integer,
  converted_texts_erased integer,
  merged_anonymized integer
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_context text := nullif(current_setting('app.current_tenant_id', true), '');
  v_candidates uuid[];
  v_text_candidates uuid[];
  v_anonymize uuid[];
  v_text uuid[];
  v_anonymized integer := 0;
  v_texts integer := 0;
  v_merged integer := 0;
BEGIN
  -- Only the transaction's own tenant, checked HERE and not left to the due
  -- function (see the profile sweep of sql/940 for why).
  IF v_context IS NULL OR v_context::uuid IS DISTINCT FROM p_tenant_id THEN
    RAISE EXCEPTION 'lead retention is applied only for the transaction tenant'
      USING ERRCODE = '42501';
  END IF;

  -- The guard triggers of the lead tables include two DEFERRED constraint
  -- triggers; run them inside this function (as the owner role) and not at
  -- commit (as the worker, which holds no table privilege).
  SET CONSTRAINTS awcms_crm_leads_conversion_consistency,
                  awcms_crm_lead_conversions_consistency IMMEDIATE;

  SELECT coalesce(array_agg(d.lead_id) FILTER (WHERE d.action IN ('anonymize', 'anonymize_merged')), '{}'),
         coalesce(array_agg(d.lead_id) FILTER (WHERE d.action = 'erase_text'), '{}')
    INTO v_candidates, v_text_candidates
  FROM awcms_crm_lead_retention_due(p_tenant_id, p_limit) d;

  -- Lock the rows and re-check them: the SELECT ... FOR UPDATE goes through the
  -- UPDATE floor, so a lead that moved stage (or was anonymised by a person)
  -- since the list was read is no longer returned and nothing is erased for it.
  SELECT coalesce(array_agg(x.id), '{}'),
         count(*) FILTER (WHERE x.status = 'merged')::integer
    INTO v_anonymize, v_merged
  FROM (
    SELECT l.id, l.status FROM awcms_crm_leads l
    WHERE l.tenant_id = p_tenant_id AND l.id = ANY (v_candidates)
      AND l.status IN ('open', 'merged') AND l.stage_category <> 'converted'
    ORDER BY l.id
    FOR UPDATE
  ) x;

  SELECT coalesce(array_agg(x.id), '{}') INTO v_text
  FROM (
    SELECT l.id FROM awcms_crm_leads l
    WHERE l.tenant_id = p_tenant_id AND l.id = ANY (v_text_candidates)
      AND l.status = 'open' AND l.stage_category = 'converted'
    ORDER BY l.id
    FOR UPDATE
  ) x;

  IF cardinality(v_anonymize) > 0 THEN
    UPDATE awcms_crm_lead_contact_points
    SET value_encrypted = NULL, value_hash = NULL, value_masked = NULL,
        erased_at = now()
    WHERE tenant_id = p_tenant_id AND lead_id = ANY (v_anonymize)
      AND erased_at IS NULL;

    -- The contact link is revoked (no person revokes it: `revoked_by` stays
    -- NULL, which sql/980 allows for this one code) and its reference erased.
    UPDATE awcms_contact_link_evidence
    SET contact_ref = NULL, erased_at = now(),
        revoked_at = COALESCE(revoked_at, now()),
        revoke_reason = COALESCE(revoke_reason, 'lead_anonymized')
    WHERE tenant_id = p_tenant_id AND lead_id = ANY (v_anonymize)
      AND erased_at IS NULL;

    UPDATE awcms_crm_lead_extensions
    SET value_text = NULL, value_number = NULL, value_date = NULL,
        value_boolean = NULL, updated_at = now(), updated_by = NULL
    WHERE tenant_id = p_tenant_id AND lead_id = ANY (v_anonymize)
      AND num_nonnulls(value_text, value_number, value_date, value_boolean) > 0;
  END IF;

  IF cardinality(v_text) > 0 THEN
    UPDATE awcms_crm_lead_notes
    SET body = NULL, erased_at = now(), erase_reason = 'retention_sweep'
    WHERE tenant_id = p_tenant_id AND lead_id = ANY (v_text)
      AND erased_at IS NULL;
  END IF;

  IF cardinality(v_anonymize) + cardinality(v_text) > 0 THEN
    UPDATE awcms_crm_lead_transitions
    SET reason = NULL
    WHERE tenant_id = p_tenant_id
      AND lead_id = ANY (v_anonymize || v_text)
      AND reason IS NOT NULL;

    UPDATE awcms_crm_lead_conversions
    SET note = NULL
    WHERE tenant_id = p_tenant_id
      AND lead_id = ANY (v_anonymize || v_text)
      AND note IS NOT NULL;

    UPDATE awcms_crm_lead_merges
    SET note = NULL
    WHERE tenant_id = p_tenant_id
      AND (survivor_lead_id = ANY (v_anonymize || v_text)
        OR absorbed_lead_id = ANY (v_anonymize || v_text))
      AND note IS NOT NULL;
  END IF;

  IF cardinality(v_anonymize) > 0 THEN
    -- A merged lead keeps its pointer only while it is `merged`; an erased lead
    -- is never a rollback target (as in the person's own erasure).
    WITH done AS (
      UPDATE awcms_crm_leads
      SET display_name = NULL, status = 'anonymized', merged_into_lead_id = NULL,
          anonymized_at = now(), version = version + 1, updated_at = now(),
          updated_by = NULL
      WHERE tenant_id = p_tenant_id AND id = ANY (v_anonymize)
        AND status IN ('open', 'merged')
      RETURNING 1
    )
    SELECT count(*)::integer INTO v_anonymized FROM done;

    -- AFTER the lead says `anonymized`: the milestone guard (sql/821) and the
    -- floor of the notes allow these changes only for an anonymised lead.
    UPDATE awcms_crm_lead_notes
    SET body = NULL, erased_at = now(), erase_reason = 'lead_anonymized'
    WHERE tenant_id = p_tenant_id AND lead_id = ANY (v_anonymize)
      AND erased_at IS NULL;

    UPDATE awcms_crm_lead_milestones
    SET evidence_ref = NULL
    WHERE tenant_id = p_tenant_id AND lead_id = ANY (v_anonymize)
      AND evidence_ref IS NOT NULL;
  END IF;

  v_texts := cardinality(v_text);

  -- A hold placed by another session while this pass ran makes the floors refuse
  -- the writes that came after it: the pass would then have erased the contact
  -- points of a lead it did not anonymise. Roll the whole transaction back
  -- (serialization_failure) rather than commit half an erasure; with a hold
  -- present from the start the due list is empty and nothing reaches here.
  IF cardinality(v_candidates) + cardinality(v_text_candidates) > 0 AND EXISTS (
    SELECT 1
    FROM awcms_data_lifecycle_legal_holds h
    WHERE h.tenant_id = p_tenant_id
      AND h.status = 'active'
      AND (h.descriptor_key IS NULL OR h.descriptor_key LIKE 'crm\_leads.%')
  ) THEN
    RAISE EXCEPTION 'a legal hold appeared while the lead retention pass ran'
      USING ERRCODE = '40001';
  END IF;

  SET CONSTRAINTS awcms_crm_leads_conversion_consistency,
                  awcms_crm_lead_conversions_consistency DEFERRED;

  RETURN QUERY SELECT v_anonymized, v_texts, v_merged;
END;
$function$;

COMMENT ON FUNCTION awcms_crm_lead_retention_sweep(uuid, integer) IS
  'Issue #1682. Anonymises (exactly what the data subject''s erasure does) each due unconverted/lost/disqualified lead and erases the free text (transition reasons, conversion note, merge notes, staff-note text) of each converted lead 90 days after conversion, at most p_limit of each kind, oldest first, and returns the two counts. Takes a tenant id and a batch size and nothing else, so no caller-supplied value is ever written. Locks the lead rows and re-checks them through the UPDATE floor. Idempotent. The database floors (RESTRICTIVE policies of awcms_crm_lead_retainer) bound it even if this body is edited. EXECUTE restricted to awcms_worker.';

REVOKE ALL ON FUNCTION awcms_crm_lead_retention_due(uuid, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION awcms_crm_lead_retention_sweep(uuid, integer) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION awcms_crm_lead_retention_due(uuid, integer)
  TO awcms_worker, awcms_crm_lead_retainer;
REVOKE ALL ON FUNCTION awcms_crm_lead_retention_held(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION awcms_crm_lead_retention_held(uuid) TO awcms_worker;
GRANT EXECUTE ON FUNCTION awcms_crm_lead_retention_sweep(uuid, integer)
  TO awcms_worker;

-- Reassign so SECURITY DEFINER really runs as that role (a superuser at
-- migration time, an invariant this repo already demands).
ALTER FUNCTION awcms_crm_lead_retention_due(uuid, integer)
  OWNER TO awcms_crm_lead_retainer;
ALTER FUNCTION awcms_crm_lead_retention_sweep(uuid, integer)
  OWNER TO awcms_crm_lead_retainer;
ALTER FUNCTION awcms_crm_lead_retention_held(uuid)
  OWNER TO awcms_crm_lead_retainer;
