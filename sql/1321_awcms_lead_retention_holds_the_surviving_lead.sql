-- Issue #2463 (ADR-0203 section 7): the lead retention sweep and its notice
-- also leave out the SURVIVOR of a merge when only a lead merged into it is
-- linked to a person whose processing is restricted, or asked to be. A merge
-- keeps the profile link on the lead it was made for, so sql/1311 held that
-- lead and not the one that answers for both.
--
-- The merge records (`awcms_crm_lead_merges`, sql/342) decide, not the absorbed
-- lead's own pointer: the pointer is cleared when that lead is erased, and the
-- owner roles see only the leads that are due. A reverted merge (`reverted_at`)
-- holds nothing. One step is enough: a lead that absorbed another cannot itself
-- be absorbed while that merge is live.
--
-- Additive: column grants to the two owner roles and to awcms_worker, and two
-- replaced functions.
-- The retainer already reads the other three columns (sql/981).

GRANT SELECT (reverted_at)
  ON awcms_crm_lead_merges TO awcms_crm_lead_retainer;
GRANT SELECT (tenant_id, survivor_lead_id, absorbed_lead_id, reverted_at)
  ON awcms_crm_lead_merges TO awcms_crm_lead_notice_reader;

-- `crm-follow-up:retention:purge` asks the same of the merge records, in its
-- hold port. No snapshot and no note.
GRANT SELECT (tenant_id, survivor_lead_id, absorbed_lead_id, reverted_at)
  ON awcms_crm_lead_merges TO awcms_worker;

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
      AND NOT EXISTS (
        SELECT 1 FROM awcms_profile_entity_links k
        JOIN awcms_processing_restrictions pr
          ON pr.tenant_id = k.tenant_id AND pr.profile_id = k.profile_id
        WHERE k.tenant_id = l.tenant_id
          AND k.module_key = 'crm_leads' AND k.entity_type = 'lead'
          AND (
            k.entity_id IN (l.id, l.merged_into_lead_id)
            OR EXISTS (
              SELECT 1 FROM awcms_crm_lead_merges m
              WHERE m.tenant_id = l.tenant_id
                AND m.survivor_lead_id = l.id
                AND m.absorbed_lead_id = k.entity_id
                AND m.reverted_at IS NULL
            )
          )
          AND pr.status IN ('requested', 'applied')
      )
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
      AND NOT EXISTS (
        SELECT 1 FROM awcms_profile_entity_links k
        JOIN awcms_processing_restrictions pr
          ON pr.tenant_id = k.tenant_id AND pr.profile_id = k.profile_id
        WHERE k.tenant_id = l.tenant_id
          AND k.module_key = 'crm_leads' AND k.entity_type = 'lead'
          AND (
            k.entity_id IN (l.id, l.merged_into_lead_id)
            OR EXISTS (
              SELECT 1 FROM awcms_crm_lead_merges m
              WHERE m.tenant_id = l.tenant_id
                AND m.survivor_lead_id = l.id
                AND m.absorbed_lead_id = k.entity_id
                AND m.reverted_at IS NULL
            )
          )
          AND pr.status IN ('requested', 'applied')
      )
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
      AND NOT EXISTS (
        SELECT 1 FROM awcms_profile_entity_links k
        JOIN awcms_processing_restrictions pr
          ON pr.tenant_id = k.tenant_id AND pr.profile_id = k.profile_id
        WHERE k.tenant_id = l.tenant_id
          AND k.module_key = 'crm_leads' AND k.entity_type = 'lead'
          AND (
            k.entity_id IN (l.id, l.merged_into_lead_id)
            OR EXISTS (
              SELECT 1 FROM awcms_crm_lead_merges m
              WHERE m.tenant_id = l.tenant_id
                AND m.survivor_lead_id = l.id
                AND m.absorbed_lead_id = k.entity_id
                AND m.reverted_at IS NULL
            )
          )
          AND pr.status IN ('requested', 'applied')
      )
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
      AND NOT EXISTS (
        SELECT 1 FROM awcms_profile_entity_links k
        JOIN awcms_processing_restrictions pr
          ON pr.tenant_id = k.tenant_id AND pr.profile_id = k.profile_id
        WHERE k.tenant_id = l.tenant_id
          AND k.module_key = 'crm_leads' AND k.entity_type = 'lead'
          AND (
            k.entity_id IN (l.id, l.merged_into_lead_id)
            OR EXISTS (
              SELECT 1 FROM awcms_crm_lead_merges m
              WHERE m.tenant_id = l.tenant_id
                AND m.survivor_lead_id = l.id
                AND m.absorbed_lead_id = k.entity_id
                AND m.reverted_at IS NULL
            )
          )
          AND pr.status IN ('requested', 'applied')
      )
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

CREATE OR REPLACE FUNCTION awcms_crm_lead_erasure_notice_due(
  p_tenant_id uuid,
  p_limit integer,
  p_after_due timestamptz,
  p_after_lead uuid
)
RETURNS TABLE (
  lead_id uuid,
  action text,
  due_at timestamptz,
  contact_point_id uuid,
  value_encrypted text,
  live_phone_count integer
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_context text := nullif(current_setting('app.current_tenant_id', true), '');
  -- UTC wall time: see "Why the time is UTC" above.
  v_ahead constant timestamp := now() AT TIME ZONE INTERVAL '0' + interval '7 days';
  v_unconverted integer;
  v_closed integer;
  v_text integer;
  -- Bounds of a branch's own clock, for the index. They never decide: clock +
  -- period <= x needs clock <= x - period + 3 days (what the end of a month can
  -- take away), and clock + period >= x needs clock >= x - period.
  v_from timestamp;
  v_open_from timestamptz;
  v_open_to timestamptz;
  v_closed_from timestamptz;
  v_closed_to timestamptz;
BEGIN
  -- Only the transaction's own tenant: a wrong argument is an error, not an
  -- empty answer that reads as "nobody has to be told".
  IF v_context IS NULL OR p_tenant_id IS NULL
     OR v_context::uuid IS DISTINCT FROM p_tenant_id THEN
    RAISE EXCEPTION 'lead erasure notices are read only for the transaction tenant'
      USING ERRCODE = '42501';
  END IF;

  -- Half a cursor would silently start again or skip.
  IF (p_after_due IS NULL) <> (p_after_lead IS NULL) THEN
    RAISE EXCEPTION 'the cursor is a due time and a lead id, or neither'
      USING ERRCODE = '22023';
  END IF;

  IF p_limit IS NULL OR p_limit < 1 THEN
    p_limit := 1;
  ELSIF p_limit > 100 THEN
    p_limit := 100;
  END IF;

  -- A legal hold pauses the sweep, so there is nothing to announce.
  IF EXISTS (
    SELECT 1
    FROM awcms_data_lifecycle_legal_holds h
    WHERE h.tenant_id = p_tenant_id
      AND h.status = 'active'
      AND (h.descriptor_key IS NULL OR h.descriptor_key LIKE 'crm\_leads.%')
  ) THEN
    RETURN;
  END IF;

  SELECT s.retention_unconverted_months, s.retention_closed_months,
         s.retention_converted_text_days
    INTO v_unconverted, v_closed, v_text
  FROM awcms_crm_leads_settings s
  WHERE s.tenant_id = p_tenant_id;

  v_unconverted := GREATEST(LEAST(COALESCE(v_unconverted, 12), 12), 1);
  v_closed := GREATEST(LEAST(COALESCE(v_closed, 6), 6), 1);
  v_text := GREATEST(LEAST(COALESCE(v_text, 90), 90), 7);

  v_from := COALESCE(p_after_due AT TIME ZONE INTERVAL '0', '-infinity');
  v_open_from := (v_from - make_interval(months => v_unconverted)) AT TIME ZONE INTERVAL '0';
  v_open_to := (v_ahead - make_interval(months => v_unconverted) + interval '3 days') AT TIME ZONE INTERVAL '0';
  v_closed_from := (v_from - make_interval(months => v_closed)) AT TIME ZONE INTERVAL '0';
  v_closed_to := (v_ahead - make_interval(months => v_closed) + interval '3 days') AT TIME ZONE INTERVAL '0';

  -- With the sweep in UTC, `due_at` is a "not before" time: the sweep takes the
  -- lead at its first pass after it at which its own condition is true. Each WHERE
  -- below is the sweep's own, with every comparison turned round, and the
  -- BETWEEN of the index bounds beside it.
  RETURN QUERY
  WITH due AS (
    SELECT l.id, 'anonymize'::text AS what,
           (l.stage_entered_at AT TIME ZONE INTERVAL '0' + make_interval(months =>
             CASE WHEN l.stage_category IN ('lost', 'disqualified')
                  THEN v_closed ELSE v_unconverted END)) AS at
    FROM awcms_crm_leads l
    WHERE l.tenant_id = p_tenant_id
      AND l.status = 'open'
      AND NOT EXISTS (
        SELECT 1 FROM awcms_profile_entity_links k
        JOIN awcms_processing_restrictions pr
          ON pr.tenant_id = k.tenant_id AND pr.profile_id = k.profile_id
        WHERE k.tenant_id = l.tenant_id
          AND k.module_key = 'crm_leads' AND k.entity_type = 'lead'
          AND (
            k.entity_id IN (l.id, l.merged_into_lead_id)
            OR EXISTS (
              SELECT 1 FROM awcms_crm_lead_merges m
              WHERE m.tenant_id = l.tenant_id
                AND m.survivor_lead_id = l.id
                AND m.absorbed_lead_id = k.entity_id
                AND m.reverted_at IS NULL
            )
          )
          AND pr.status IN ('requested', 'applied')
      )
      AND (
        (
          l.stage_category IN ('new', 'working', 'qualified')
          AND l.stage_entered_at BETWEEN v_open_from AND v_open_to
          AND l.stage_entered_at AT TIME ZONE INTERVAL '0' + make_interval(months => v_unconverted) <= v_ahead
        )
        OR (
          l.stage_category IN ('lost', 'disqualified')
          AND l.stage_entered_at BETWEEN v_closed_from AND v_closed_to
          AND l.stage_entered_at AT TIME ZONE INTERVAL '0' + make_interval(months => v_closed) <= v_ahead
        )
      )
    UNION ALL
    SELECT l.id, 'anonymize_merged'::text,
           GREATEST(
             l.updated_at AT TIME ZONE INTERVAL '0' + interval '30 days',
             l.stage_entered_at AT TIME ZONE INTERVAL '0' + make_interval(months =>
               CASE WHEN l.stage_category IN ('lost', 'disqualified')
                    THEN v_closed ELSE v_unconverted END))
    FROM awcms_crm_leads l
    WHERE l.tenant_id = p_tenant_id
      AND l.status = 'merged'
      AND NOT EXISTS (
        SELECT 1 FROM awcms_profile_entity_links k
        JOIN awcms_processing_restrictions pr
          ON pr.tenant_id = k.tenant_id AND pr.profile_id = k.profile_id
        WHERE k.tenant_id = l.tenant_id
          AND k.module_key = 'crm_leads' AND k.entity_type = 'lead'
          AND (
            k.entity_id IN (l.id, l.merged_into_lead_id)
            OR EXISTS (
              SELECT 1 FROM awcms_crm_lead_merges m
              WHERE m.tenant_id = l.tenant_id
                AND m.survivor_lead_id = l.id
                AND m.absorbed_lead_id = k.entity_id
                AND m.reverted_at IS NULL
            )
          )
          AND pr.status IN ('requested', 'applied')
      )
      AND l.updated_at AT TIME ZONE INTERVAL '0' + interval '30 days' <= v_ahead
      AND (
        (
          l.stage_category IN ('new', 'working', 'qualified')
          AND l.stage_entered_at AT TIME ZONE INTERVAL '0' + make_interval(months => v_unconverted) <= v_ahead
        )
        OR (
          l.stage_category IN ('lost', 'disqualified')
          AND l.stage_entered_at AT TIME ZONE INTERVAL '0' + make_interval(months => v_closed) <= v_ahead
        )
      )
    UNION ALL
    SELECT l.id, 'erase_identity'::text,
           GREATEST(
             l.stage_entered_at AT TIME ZONE INTERVAL '0' + make_interval(days => v_text),
             w.retention_converted_identity_changed_at AT TIME ZONE INTERVAL '0'
               + interval '30 days',
             l.relationship_end_recorded_at AT TIME ZONE INTERVAL '0' + interval '30 days',
             l.relationship_ended_at AT TIME ZONE INTERVAL '0'
               + make_interval(months => w.retention_converted_identity_months))
    FROM awcms_crm_leads l
    JOIN awcms_crm_leads_settings w ON w.tenant_id = l.tenant_id
    WHERE l.tenant_id = p_tenant_id
      AND l.status = 'open'
      AND NOT EXISTS (
        SELECT 1 FROM awcms_profile_entity_links k
        JOIN awcms_processing_restrictions pr
          ON pr.tenant_id = k.tenant_id AND pr.profile_id = k.profile_id
        WHERE k.tenant_id = l.tenant_id
          AND k.module_key = 'crm_leads' AND k.entity_type = 'lead'
          AND (
            k.entity_id IN (l.id, l.merged_into_lead_id)
            OR EXISTS (
              SELECT 1 FROM awcms_crm_lead_merges m
              WHERE m.tenant_id = l.tenant_id
                AND m.survivor_lead_id = l.id
                AND m.absorbed_lead_id = k.entity_id
                AND m.reverted_at IS NULL
            )
          )
          AND pr.status IN ('requested', 'applied')
      )
      AND l.stage_category = 'converted'
      AND l.stage_entered_at AT TIME ZONE INTERVAL '0' + make_interval(days => v_text) <= v_ahead
      AND EXISTS (
        SELECT 1 FROM awcms_crm_leads_settings s
        WHERE s.tenant_id = l.tenant_id
          AND s.retention_converted_identity_months BETWEEN 1 AND 120
          AND s.retention_converted_identity_changed_at AT TIME ZONE INTERVAL '0' + interval '30 days' <= v_ahead
          AND l.relationship_end_recorded_at AT TIME ZONE INTERVAL '0' + interval '30 days' <= v_ahead
          AND l.relationship_ended_at AT TIME ZONE INTERVAL '0' + make_interval(months => s.retention_converted_identity_months) <= v_ahead
      )
      AND l.display_name IS NOT NULL
    UNION ALL
    SELECT l.id, 'erase_identity'::text,
           GREATEST(
             l.stage_entered_at AT TIME ZONE INTERVAL '0' + make_interval(days => v_text),
             w.retention_converted_identity_changed_at AT TIME ZONE INTERVAL '0'
               + interval '30 days',
             l.relationship_end_recorded_at AT TIME ZONE INTERVAL '0' + interval '30 days',
             l.relationship_ended_at AT TIME ZONE INTERVAL '0'
               + make_interval(months => w.retention_converted_identity_months))
    FROM awcms_crm_leads l
    JOIN awcms_crm_leads_settings w ON w.tenant_id = l.tenant_id
    WHERE l.tenant_id = p_tenant_id
      AND l.status = 'open'
      AND NOT EXISTS (
        SELECT 1 FROM awcms_profile_entity_links k
        JOIN awcms_processing_restrictions pr
          ON pr.tenant_id = k.tenant_id AND pr.profile_id = k.profile_id
        WHERE k.tenant_id = l.tenant_id
          AND k.module_key = 'crm_leads' AND k.entity_type = 'lead'
          AND (
            k.entity_id IN (l.id, l.merged_into_lead_id)
            OR EXISTS (
              SELECT 1 FROM awcms_crm_lead_merges m
              WHERE m.tenant_id = l.tenant_id
                AND m.survivor_lead_id = l.id
                AND m.absorbed_lead_id = k.entity_id
                AND m.reverted_at IS NULL
            )
          )
          AND pr.status IN ('requested', 'applied')
      )
      AND l.stage_category = 'converted'
      AND l.stage_entered_at AT TIME ZONE INTERVAL '0' + make_interval(days => v_text) <= v_ahead
      AND EXISTS (
        SELECT 1 FROM awcms_crm_leads_settings s
        WHERE s.tenant_id = l.tenant_id
          AND s.retention_converted_identity_months BETWEEN 1 AND 120
          AND s.retention_converted_identity_changed_at AT TIME ZONE INTERVAL '0' + interval '30 days' <= v_ahead
          AND l.relationship_end_recorded_at AT TIME ZONE INTERVAL '0' + interval '30 days' <= v_ahead
          AND l.relationship_ended_at AT TIME ZONE INTERVAL '0' + make_interval(months => s.retention_converted_identity_months) <= v_ahead
      )
      AND l.display_name IS NULL
      AND EXISTS (
        SELECT 1 FROM awcms_crm_lead_contact_points c
        WHERE c.tenant_id = l.tenant_id AND c.lead_id = l.id
          AND c.erased_at IS NULL
      )
  ), page AS (
    -- A keyset cursor, because an answered lead stays in the window for days and
    -- would otherwise fill every page.
    SELECT d.id, d.what, d.at AT TIME ZONE INTERVAL '0' AS at
    FROM due d
    WHERE p_after_due IS NULL
       OR (d.at AT TIME ZONE INTERVAL '0', d.id) > (p_after_due, p_after_lead)
    ORDER BY d.at, d.id
    LIMIT p_limit
  )
  SELECT p.id, p.what, p.at, phone.id, phone.value, COALESCE(phone.live, 0)
  FROM page p
  LEFT JOIN LATERAL (
    -- The newest live phone. The count is taken before the LIMIT.
    SELECT c.id, c.value_encrypted AS value, (count(*) OVER ())::integer AS live
    FROM awcms_crm_lead_contact_points c
    WHERE c.tenant_id = p_tenant_id AND c.lead_id = p.id
      AND c.kind = 'phone' AND c.revoked_at IS NULL AND c.erased_at IS NULL
    ORDER BY c.created_at DESC, c.id DESC
    LIMIT 1
  ) phone ON true
  ORDER BY p.at, p.id;
END;
$function$;
