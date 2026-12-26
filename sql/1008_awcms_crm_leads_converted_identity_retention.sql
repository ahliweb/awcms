-- crm_leads -- the name and the contact points of a CONVERTED lead go after a
-- period the tenant sets (Issue #2338, ADR-0189 amendment of 26 December 2026;
-- owner decisions of the same day). Forward-only; sql/980 and sql/981 are applied
-- and are NOT edited.
--
-- ## What it does
--
-- Until now a converted lead kept its name and contact points for ever. A
-- tenant may now set a period. It is OFF until then, and it counts only from an
-- end of the relationship that the module owning the relationship REPORTED
-- (port `crm_lead`, `recordRelationshipEnd`). No report, no erasure: there is no
-- fallback to the conversion date, because that would erase the name of a
-- customer who is still active.
--
-- What goes is the display name and every contact point, and NOTHING else (the
-- owner's decision). Extension values, evidence references, the conversation
-- links and the profile link stay, so this lead is NOT an anonymised one: its
-- status stays `open`, and `identity_erased_at` says what happened.
--
-- ## Thirty days to correct a mistake
--
-- An end date is the first clock of this sweep that a caller supplies, and it
-- may lie in the past. One wrong date, or 1 typed for 12, would otherwise erase
-- at the next daily pass and nothing brings that back. So a lead is due only
-- when the report AND the setting have both stood for 30 days. The two stamps
-- are written by triggers, whoever writes the row, and the sweep role can write
-- neither them nor the dates.
--
-- ## The floor
--
-- The SELECT and USING floors of sql/981 do not change, so this role still sees
-- a converted lead only after its text window. Two WITH CHECKs gain one branch
-- each. The setting is compared as it is, never through COALESCE or GREATEST:
-- GREATEST(NULL, 1) is 1, which would switch the erasure on for every tenant.

-- 1. The tenant's period. NULL = off.
ALTER TABLE awcms_crm_leads_settings
  ADD COLUMN IF NOT EXISTS retention_converted_identity_months integer;
ALTER TABLE awcms_crm_leads_settings
  ADD COLUMN IF NOT EXISTS retention_converted_identity_changed_at timestamptz;

ALTER TABLE awcms_crm_leads_settings
  ADD CONSTRAINT awcms_crm_leads_settings_retention_identity_check
    CHECK (
      (retention_converted_identity_months IS NULL
       OR retention_converted_identity_months BETWEEN 1 AND 120)
      AND (retention_converted_identity_months IS NULL)
        = (retention_converted_identity_changed_at IS NULL)
    );

COMMENT ON COLUMN awcms_crm_leads_settings.retention_converted_identity_months IS
  'Issue #2338. Months after the REPORTED end of the customer relationship after which the display name and the contact points of a converted lead are erased. NULL = off (the default). CHECK 1..120.';
COMMENT ON COLUMN awcms_crm_leads_settings.retention_converted_identity_changed_at IS
  'Issue #2338. When the period was switched on or shortened (trigger-stamped, whoever writes). Nothing is erased under it for 30 days after that.';

CREATE FUNCTION awcms_crm_leads_settings_identity_stamp()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $function$
BEGIN
  IF NEW.retention_converted_identity_months IS NULL THEN
    NEW.retention_converted_identity_changed_at := NULL;
  ELSIF TG_OP = 'INSERT'
     OR OLD.retention_converted_identity_months IS NULL
     OR NEW.retention_converted_identity_months < OLD.retention_converted_identity_months THEN
    NEW.retention_converted_identity_changed_at := now();
  ELSE
    -- Unchanged or longer: nothing becomes due sooner.
    NEW.retention_converted_identity_changed_at := OLD.retention_converted_identity_changed_at;
  END IF;

  RETURN NEW;
END;
$function$;

CREATE TRIGGER awcms_crm_leads_settings_identity_stamp
  BEFORE INSERT OR UPDATE ON awcms_crm_leads_settings
  FOR EACH ROW EXECUTE FUNCTION awcms_crm_leads_settings_identity_stamp();

-- 2. The reported end, on the LEAD: a policy of the leads table that reads the
-- conversions recurses (ADR-0189, Decision 1).
ALTER TABLE awcms_crm_leads ADD COLUMN IF NOT EXISTS relationship_ended_at timestamptz;
ALTER TABLE awcms_crm_leads ADD COLUMN IF NOT EXISTS relationship_end_recorded_at timestamptz;
ALTER TABLE awcms_crm_leads ADD COLUMN IF NOT EXISTS relationship_end_change_ref text;
ALTER TABLE awcms_crm_leads ADD COLUMN IF NOT EXISTS relationship_end_occurred_at timestamptz;
ALTER TABLE awcms_crm_leads ADD COLUMN IF NOT EXISTS identity_erased_at timestamptz;

COMMENT ON COLUMN awcms_crm_leads.relationship_ended_at IS
  'Issue #2338. When the customer relationship ended, as reported through the crm_lead port. NULL = active, or never reported. Cleared when the lead leaves the converted stage or is anonymised.';
COMMENT ON COLUMN awcms_crm_leads.relationship_end_recorded_at IS
  'Issue #2338. When that end was stored (trigger-stamped, whoever writes). Nothing is erased on it for 30 days after that.';
COMMENT ON COLUMN awcms_crm_leads.relationship_end_change_ref IS
  'Issue #2338. The replay key of the last report. An opaque id of the reporting module.';
COMMENT ON COLUMN awcms_crm_leads.relationship_end_occurred_at IS
  'Issue #2338. When the last reported change happened: an older report delivered late is refused.';
COMMENT ON COLUMN awcms_crm_leads.identity_erased_at IS
  'Issue #2338. When the retention sweep erased the name and the contact points of this converted lead. NULL again once the relationship is reported active. The lead is NOT anonymised: other data about the person stays.';

-- It changes only the row being written and reads no other.
CREATE FUNCTION awcms_crm_leads_relationship_end_stamp()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $function$
BEGIN
  IF NEW.stage_category <> 'converted' OR NEW.status = 'anonymized' THEN
    -- A report is about a live conversion. After a reversal the next conversion
    -- starts with none, and an anonymised lead carries no reference.
    NEW.relationship_ended_at := NULL;
    NEW.relationship_end_change_ref := NULL;
    NEW.relationship_end_occurred_at := NULL;
  END IF;

  IF NEW.relationship_ended_at IS NULL THEN
    NEW.relationship_end_recorded_at := NULL;
    NEW.identity_erased_at := NULL;
  ELSIF TG_OP = 'INSERT'
     OR OLD.relationship_ended_at IS DISTINCT FROM NEW.relationship_ended_at THEN
    NEW.relationship_end_recorded_at := now();
  ELSE
    NEW.relationship_end_recorded_at := OLD.relationship_end_recorded_at;
  END IF;

  RETURN NEW;
END;
$function$;

CREATE TRIGGER awcms_crm_leads_relationship_end_stamp
  BEFORE INSERT OR UPDATE ON awcms_crm_leads
  FOR EACH ROW EXECUTE FUNCTION awcms_crm_leads_relationship_end_stamp();

ALTER TABLE awcms_crm_leads
  ADD CONSTRAINT awcms_crm_leads_relationship_end_shape
    CHECK (
      (relationship_end_change_ref IS NULL
       OR relationship_end_change_ref ~ '^[A-Za-z0-9._:-]{1,128}$')
      AND (relationship_end_change_ref IS NULL) = (relationship_end_occurred_at IS NULL)
      AND (relationship_ended_at IS NULL) = (relationship_end_recorded_at IS NULL)
      AND (relationship_ended_at IS NULL OR relationship_end_change_ref IS NOT NULL)
      AND (relationship_ended_at IS NULL OR stage_category = 'converted')
      AND (identity_erased_at IS NULL OR relationship_ended_at IS NOT NULL)
    );

-- The sweep reads the reported ends of one tenant, oldest first.
CREATE INDEX IF NOT EXISTS awcms_crm_leads_relationship_end_idx
  ON awcms_crm_leads (tenant_id, relationship_ended_at, id)
  WHERE relationship_ended_at IS NOT NULL;

-- 3. The sweep role reads the dates and the setting, and writes only the marker.
GRANT SELECT (relationship_ended_at, relationship_end_recorded_at, identity_erased_at)
  ON awcms_crm_leads TO awcms_crm_lead_retainer;
GRANT UPDATE (identity_erased_at)
  ON awcms_crm_leads TO awcms_crm_lead_retainer;
GRANT SELECT (retention_converted_identity_months, retention_converted_identity_changed_at)
  ON awcms_crm_leads_settings TO awcms_crm_lead_retainer;

ALTER POLICY awcms_crm_leads_retainer_floor_update
  ON awcms_crm_leads
  WITH CHECK ((status = 'anonymized' AND display_name IS NULL AND merged_into_lead_id IS NULL AND anonymized_at = now() AND updated_at = now() AND updated_by IS NULL AND ((stage_category IN ('new', 'working', 'qualified') AND stage_entered_at <= now() - make_interval(months => GREATEST(LEAST(COALESCE((SELECT s.retention_unconverted_months FROM awcms_crm_leads_settings s WHERE s.tenant_id = awcms_crm_leads.tenant_id), 12), 12), 1))) OR (stage_category IN ('lost', 'disqualified') AND stage_entered_at <= now() - make_interval(months => GREATEST(LEAST(COALESCE((SELECT s.retention_closed_months FROM awcms_crm_leads_settings s WHERE s.tenant_id = awcms_crm_leads.tenant_id), 6), 6), 1))))) OR (status = 'open' AND stage_category = 'converted' AND display_name IS NULL AND merged_into_lead_id IS NULL AND anonymized_at IS NULL AND identity_erased_at = now() AND updated_at = now() AND updated_by IS NULL AND EXISTS (SELECT 1 FROM awcms_crm_leads_settings s WHERE s.tenant_id = awcms_crm_leads.tenant_id AND s.retention_converted_identity_months BETWEEN 1 AND 120 AND s.retention_converted_identity_changed_at <= now() - interval '30 days' AND awcms_crm_leads.relationship_end_recorded_at <= now() - interval '30 days' AND awcms_crm_leads.relationship_ended_at <= now() - make_interval(months => s.retention_converted_identity_months))));

ALTER POLICY awcms_crm_lead_contact_points_retainer_floor_update
  ON awcms_crm_lead_contact_points
  WITH CHECK (value_encrypted IS NULL AND value_hash IS NULL AND value_masked IS NULL AND erased_at = now() AND EXISTS (SELECT 1 FROM awcms_crm_leads l WHERE l.tenant_id = awcms_crm_lead_contact_points.tenant_id AND l.id = awcms_crm_lead_contact_points.lead_id AND (l.stage_category <> 'converted' OR (l.status = 'open' AND EXISTS (SELECT 1 FROM awcms_crm_leads_settings s WHERE s.tenant_id = l.tenant_id AND s.retention_converted_identity_months BETWEEN 1 AND 120 AND s.retention_converted_identity_changed_at <= now() - interval '30 days' AND l.relationship_end_recorded_at <= now() - interval '30 days' AND l.relationship_ended_at <= now() - make_interval(months => s.retention_converted_identity_months))))));

-- 4. "Due", still defined once. The first three branches are those of sql/981.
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
  )
  UNION ALL
  (
    -- The NAME and the CONTACT POINTS of a converted lead (Issue #2338). Off
    -- until the tenant sets a period, and never without a reported end of the
    -- relationship. No COALESCE and no GREATEST around the setting: either would
    -- turn "off" (NULL) into a number. Only once the text window has passed too,
    -- because the floors do not show the lead to this role before that. A
    -- REVOKED contact point still holds its value, so what counts is `erased_at`.
    SELECT 'erase_identity'::text, l.id, l.relationship_ended_at
    FROM awcms_crm_leads l
    WHERE l.tenant_id = p_tenant_id
      AND l.status = 'open'
      AND l.stage_category = 'converted'
      AND l.stage_entered_at <= now() - make_interval(days => v_text)
      AND EXISTS (
        SELECT 1 FROM awcms_crm_leads_settings s
        WHERE s.tenant_id = l.tenant_id
          AND s.retention_converted_identity_months BETWEEN 1 AND 120
          AND s.retention_converted_identity_changed_at <= now() - interval '30 days'
          AND l.relationship_end_recorded_at <= now() - interval '30 days'
          AND l.relationship_ended_at
              <= now() - make_interval(months => s.retention_converted_identity_months)
      )
      AND (
        l.display_name IS NOT NULL
        OR EXISTS (
          SELECT 1 FROM awcms_crm_lead_contact_points c
          WHERE c.tenant_id = l.tenant_id AND c.lead_id = l.id
            AND c.erased_at IS NULL
        )
      )
    ORDER BY l.relationship_ended_at, l.id
    LIMIT p_limit
  );
END;
$function$;

COMMENT ON FUNCTION awcms_crm_lead_retention_due(uuid, integer) IS
  'Issue #1682, Issue #2338. The one definition of "this lead is due for the retention sweep": see sql/981 for the first three actions. erase_identity: a converted lead whose relationship was REPORTED as ended longer ago than the tenant''s own period (off by default), with the report and the setting both older than 30 days and a name or an unerased contact point left. A legal hold pauses all. READ ONLY, refuses any tenant but the transaction tenant, bounded per action. SECURITY DEFINER owned by awcms_crm_lead_retainer; EXECUTE for awcms_worker.';

-- 5. The sweep returns one more count, so it is dropped and created again.
DROP FUNCTION awcms_crm_lead_retention_sweep(uuid, integer);

CREATE FUNCTION awcms_crm_lead_retention_sweep(
  p_tenant_id uuid,
  p_limit integer
)
RETURNS TABLE (
  leads_anonymized integer,
  converted_texts_erased integer,
  merged_anonymized integer,
  converted_identities_erased integer
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_context text := nullif(current_setting('app.current_tenant_id', true), '');
  v_candidates uuid[];
  v_text_candidates uuid[];
  v_identity_candidates uuid[];
  v_anonymize uuid[];
  v_text uuid[];
  v_identity uuid[];
  v_anonymized integer := 0;
  v_texts integer := 0;
  v_merged integer := 0;
  v_identities integer := 0;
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
         coalesce(array_agg(d.lead_id) FILTER (WHERE d.action = 'erase_text'), '{}'),
         coalesce(array_agg(d.lead_id) FILTER (WHERE d.action = 'erase_identity'), '{}')
    INTO v_candidates, v_text_candidates, v_identity_candidates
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

  -- The same lock for the name and the contact points, with the WHOLE condition
  -- repeated: a relationship reported as active again since the list was read is
  -- skipped here, instead of failing the pass at the floor.
  SELECT coalesce(array_agg(x.id), '{}') INTO v_identity
  FROM (
    SELECT l.id FROM awcms_crm_leads l
    WHERE l.tenant_id = p_tenant_id AND l.id = ANY (v_identity_candidates)
      AND l.status = 'open' AND l.stage_category = 'converted'
      AND EXISTS (
        SELECT 1 FROM awcms_crm_leads_settings s
        WHERE s.tenant_id = l.tenant_id
          AND s.retention_converted_identity_months BETWEEN 1 AND 120
          AND s.retention_converted_identity_changed_at <= now() - interval '30 days'
          AND l.relationship_end_recorded_at <= now() - interval '30 days'
          AND l.relationship_ended_at
              <= now() - make_interval(months => s.retention_converted_identity_months)
      )
    ORDER BY l.id
    FOR UPDATE
  ) x;

  IF cardinality(v_identity) > 0 THEN
    UPDATE awcms_crm_lead_contact_points
    SET value_encrypted = NULL, value_hash = NULL, value_masked = NULL,
        erased_at = now()
    WHERE tenant_id = p_tenant_id AND lead_id = ANY (v_identity)
      AND erased_at IS NULL;

    -- The lead stays open and converted: the stage, the conversion and every
    -- funnel fact are untouched. `identity_erased_at` says what happened.
    WITH done AS (
      UPDATE awcms_crm_leads
      SET display_name = NULL, identity_erased_at = now(),
          version = version + 1, updated_at = now(), updated_by = NULL
      WHERE tenant_id = p_tenant_id AND id = ANY (v_identity)
      RETURNING 1
    )
    SELECT count(*)::integer INTO v_identities FROM done;
  END IF;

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
  IF cardinality(v_candidates) + cardinality(v_text_candidates)
       + cardinality(v_identity_candidates) > 0 AND EXISTS (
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

  RETURN QUERY SELECT v_anonymized, v_texts, v_merged, v_identities;
END;
$function$;

COMMENT ON FUNCTION awcms_crm_lead_retention_sweep(uuid, integer) IS
  'Issue #1682, Issue #2338. As in sql/981, and it erases the display name and the contact points of each converted lead that is due for erase_identity (the lead stays open and converted). At most p_limit of each kind, oldest first. No caller-supplied value is ever written. Locks the lead rows and re-checks them through the UPDATE floor. Idempotent. EXECUTE restricted to awcms_worker.';

REVOKE ALL ON FUNCTION awcms_crm_lead_retention_sweep(uuid, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION awcms_crm_lead_retention_sweep(uuid, integer)
  TO awcms_worker;
ALTER FUNCTION awcms_crm_lead_retention_sweep(uuid, integer)
  OWNER TO awcms_crm_lead_retainer;
