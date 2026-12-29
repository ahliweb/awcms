-- data_lifecycle -- the automatic erasure of an account or a profile waits while the
-- processing of that person's data is restricted (Issue #2463 step 1, ADR-0203
-- sections 3 and 7). Forward-only; `sql/1190` to `sql/1193` and `sql/1233` are
-- applied and are NOT edited.
--
-- ## What waits
--
-- A request to restrict that is `requested` or `applied` counts, as for the purge of
-- location verdicts: what is erased in the 72 hours of the decision cannot be brought
-- back. A request that is refused, closed or lifted no longer counts, and the next run
-- takes the person again.
--
--   * accounts: `awcms_retention_anonymization_due`, the one rule behind the notice,
--     the proposal and the re-check at approval; and the guard that completes a
--     proposal, so that an approval of an older release erases nothing either;
--   * profiles without an account: the due list of the sweep and the list of who is
--     told; and two RESTRICTIVE floors on the role that erases.
--
-- An erasure the person asked for (`origin = 'manual'`) is not an erasure by age and
-- is not touched.
--
-- ## Locks
--
-- Recording and applying a restriction take the retention lock of the tenant in its
-- EXCLUSIVE form (`sql/1233`, the service). Every pass that tells, proposes or erases
-- takes the SHARED form before it reads, so a request waits for the pass under way and
-- the next statement sees it.
--
-- ## Fail closed
--
-- The question is part of the statement that lists or writes: when it cannot be
-- answered, the statement fails and the pass of that tenant erases nothing. Every
-- function refuses another tenant than that of the transaction first, so row level
-- security cannot answer "nobody is restricted" by hiding the rows.

-- 1. What the owner roles may read: who is restricted, never the note or a reason.
GRANT SELECT (tenant_id, profile_id, status)
  ON awcms_processing_restrictions
  TO awcms_retention_proposer, awcms_profile_anonymizer, awcms_erasure_notifier;
-- From an account to its profile.
GRANT SELECT (identity_id) ON awcms_tenant_users TO awcms_retention_proposer;
GRANT SELECT (id, tenant_id, profile_id)
  ON awcms_identities TO awcms_retention_proposer;

-- 2. Who is due: the account rule of `sql/1192`.
CREATE OR REPLACE FUNCTION awcms_retention_anonymization_due(
  p_tenant_id uuid,
  p_tenant_user_id uuid,
  p_unhandled_only boolean,
  p_lead_days integer
)
RETURNS TABLE (tenant_user_id uuid, deactivated_at timestamptz)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_context text := nullif(current_setting('app.current_tenant_id', true), '');
BEGIN
  -- Only the transaction's own tenant: a wrong argument is an error, not an empty
  -- answer that reads as "nothing is due".
  IF v_context IS NULL OR v_context::uuid IS DISTINCT FROM p_tenant_id THEN
    RAISE EXCEPTION 'retention candidates are read only for the transaction tenant'
      USING ERRCODE = '42501';
  END IF;

  IF p_lead_days IS NULL OR p_lead_days NOT BETWEEN 0 AND 7 THEN
    RAISE EXCEPTION 'the lead is 0 to 7 days' USING ERRCODE = '22023';
  END IF;

  RETURN QUERY
  WITH grants AS (
    SELECT ap.tenant_user_id AS holder, ap.role_id
    FROM awcms_access_policies ap
    WHERE ap.tenant_id = p_tenant_id
      AND ap.subject_type = 'tenant_user'
      AND ap.status = 'active'
      AND ap.effective_from <= now()
      AND (ap.effective_to IS NULL OR ap.effective_to > now())
    UNION ALL
    SELECT m.tenant_user_id AS holder, ap.role_id
    FROM awcms_access_policies ap
    JOIN awcms_user_groups gr
      ON gr.id = ap.user_group_id AND gr.tenant_id = ap.tenant_id
     AND gr.deleted_at IS NULL
    JOIN awcms_user_group_members m
      ON m.user_group_id = gr.id AND m.tenant_id = gr.tenant_id
    WHERE ap.tenant_id = p_tenant_id
      AND ap.subject_type = 'user_group'
      AND ap.status = 'active'
      AND ap.effective_from <= now()
      AND (ap.effective_to IS NULL OR ap.effective_to > now())
  ),
  administrators AS (
    SELECT DISTINCT g.holder
    FROM grants g
    JOIN awcms_roles r ON r.id = g.role_id AND r.tenant_id = p_tenant_id
    WHERE r.is_system = true AND r.deleted_at IS NULL
  )
  SELECT tu.id, tu.deactivated_at
  FROM awcms_tenant_users tu
  WHERE tu.tenant_id = p_tenant_id
    AND tu.status = 'inactive'
    AND tu.deactivated_at <= now() - make_interval(days => 90 - p_lead_days)
    AND (p_tenant_user_id IS NULL OR tu.id = p_tenant_user_id)
    -- Not the last administrator (setTenantUserStatus applies the same rule).
    AND NOT (
      EXISTS (SELECT 1 FROM administrators a WHERE a.holder = tu.id)
      AND NOT EXISTS (
        SELECT 1
        FROM administrators a
        JOIN awcms_tenant_users other
          ON other.id = a.holder AND other.tenant_id = p_tenant_id
        WHERE a.holder <> tu.id AND other.status = 'active'
      )
    )
    -- No active legal hold that reaches the class (holds are per descriptor, not
    -- per person, so the whole class waits).
    AND NOT EXISTS (
      SELECT 1
      FROM awcms_data_lifecycle_legal_holds h
      WHERE h.tenant_id = p_tenant_id
        AND h.status = 'active'
        AND (
          h.descriptor_key IS NULL
          OR h.descriptor_key LIKE 'identity\_access.%'
          OR h.descriptor_key LIKE 'profile\_identity.%'
        )
    )
    -- Issue #2463: a person whose processing is restricted, or asked to be, is
    -- neither told nor erased until the request has ended.
    AND NOT EXISTS (
      SELECT 1
      FROM awcms_identities i
      JOIN awcms_processing_restrictions pr
        ON pr.tenant_id = i.tenant_id AND pr.profile_id = i.profile_id
      WHERE i.tenant_id = p_tenant_id AND i.id = tu.identity_id
        AND pr.status IN ('requested', 'applied')
    )
    -- A person erased once is not erased again.
    AND NOT EXISTS (
      SELECT 1
      FROM awcms_subject_requests sr
      WHERE sr.tenant_id = p_tenant_id
        AND sr.subject_tenant_user_id = tu.id
        AND sr.request_type = 'erasure'
        AND sr.status = 'completed'
    )
    AND (
      NOT p_unhandled_only
      OR NOT EXISTS (
        SELECT 1
        FROM awcms_subject_requests sr
        WHERE sr.tenant_id = p_tenant_id
          AND sr.subject_tenant_user_id = tu.id
          AND sr.request_type = 'erasure'
          AND (
            sr.status = 'pending_approval'
            OR (sr.origin = 'retention_sweep'
                AND sr.requested_at >= tu.deactivated_at)
          )
      )
    );
END;
$function$;

-- 3. The due list of profiles and identifiers of `sql/1191`.
CREATE OR REPLACE FUNCTION awcms_retained_profile_eligible(
  p_tenant_id uuid,
  p_limit integer
)
RETURNS TABLE (kind text, row_id uuid, due_since timestamptz)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_context text := nullif(current_setting('app.current_tenant_id', true), '');
BEGIN
  -- Only the transaction's own tenant: a wrong argument is an error, not an
  -- empty answer that reads as "nothing is due".
  IF v_context IS NULL OR v_context::uuid IS DISTINCT FROM p_tenant_id THEN
    RAISE EXCEPTION 'retained profiles are read only for the transaction tenant'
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
      AND (
        h.descriptor_key IS NULL
        OR h.descriptor_key LIKE 'profile\_identity.%'
      )
  ) THEN
    RETURN;
  END IF;

  RETURN QUERY
  (
    SELECT 'profile'::text, p.id, p.deleted_at
    FROM awcms_profiles p
    WHERE p.tenant_id = p_tenant_id
      AND p.deleted_at IS NOT NULL
      AND p.deleted_at <= now() - interval '90 days'
      AND NOT EXISTS (
        SELECT 1 FROM awcms_identities ri
        WHERE ri.tenant_id = p_tenant_id AND ri.profile_id = p.id
      )
      AND NOT EXISTS (
        SELECT 1 FROM awcms_procurement_suppliers rs
        WHERE rs.tenant_id = p_tenant_id AND rs.profile_id = p.id
          AND rs.deleted_at IS NULL
      )
      AND NOT EXISTS (
        SELECT 1 FROM awcms_hr_employments re
        WHERE re.tenant_id = p_tenant_id AND re.profile_id = p.id
          AND re.deleted_at IS NULL
      )
      AND NOT EXISTS (
        SELECT 1 FROM awcms_whatsapp_messages rm
        WHERE rm.tenant_id = p_tenant_id AND rm.profile_id = p.id
      )
      AND NOT EXISTS (
        SELECT 1 FROM awcms_profile_entity_links rl
        WHERE rl.tenant_id = p_tenant_id AND rl.profile_id = p.id
      )
      AND (
        p.display_name IS DISTINCT FROM '[erased]'
        OR p.legal_name IS DISTINCT FROM '[erased]'
      )
      -- Issue #2463: a restricted person waits, also before the LIMIT, so that the
      -- others in the batch still go.
      AND NOT EXISTS (
        SELECT 1 FROM awcms_processing_restrictions pr
        WHERE pr.tenant_id = p_tenant_id AND pr.profile_id = p.id
          AND pr.status IN ('requested', 'applied')
      )
      -- Told 72 hours ago or more, or recorded as somebody who cannot be told.
      AND EXISTS (
        SELECT 1 FROM awcms_data_lifecycle_erasure_notices n
        WHERE n.tenant_id = p_tenant_id AND n.profile_id = p.id
          AND n.episode_started_at = p.deleted_at
          AND (n.before_outcome <> 'queued'
               OR n.before_recorded_at <= now() - interval '72 hours')
      )
    ORDER BY p.deleted_at, p.id
    LIMIT p_limit
  )
  UNION ALL
  (
    SELECT 'identifier'::text, d.id, d.due_since
    FROM (
      SELECT i.id,
             -- No join to awcms_profiles: the owner role sees only profiles past
             -- the floor, so a join would drop an identifier deleted on its own
             -- whose profile is live. NULLs are ignored by LEAST.
             LEAST(
               i.deleted_at,
               (SELECT pr.deleted_at FROM awcms_profiles pr
                WHERE pr.id = i.profile_id AND pr.tenant_id = i.tenant_id)
             ) AS due_since
      FROM awcms_profile_identifiers i
      WHERE i.tenant_id = p_tenant_id
        AND (
          (i.deleted_at IS NOT NULL AND i.deleted_at <= now() - interval '90 days')
          OR EXISTS (
            SELECT 1 FROM awcms_profiles pr
            WHERE pr.id = i.profile_id AND pr.tenant_id = i.tenant_id
              AND pr.deleted_at IS NOT NULL
              AND pr.deleted_at <= now() - interval '90 days'
              AND NOT EXISTS (
                SELECT 1 FROM awcms_identities ri
                WHERE ri.tenant_id = p_tenant_id AND ri.profile_id = pr.id
              )
              AND NOT EXISTS (
                SELECT 1 FROM awcms_procurement_suppliers rs
                WHERE rs.tenant_id = p_tenant_id AND rs.profile_id = pr.id
                  AND rs.deleted_at IS NULL
              )
              AND NOT EXISTS (
                SELECT 1 FROM awcms_hr_employments re
                WHERE re.tenant_id = p_tenant_id AND re.profile_id = pr.id
                  AND re.deleted_at IS NULL
              )
              AND NOT EXISTS (
                SELECT 1 FROM awcms_whatsapp_messages rm
                WHERE rm.tenant_id = p_tenant_id AND rm.profile_id = pr.id
              )
              AND NOT EXISTS (
                SELECT 1 FROM awcms_profile_entity_links rl
                WHERE rl.tenant_id = p_tenant_id AND rl.profile_id = pr.id
              )
              -- With its profile, or after it (an erased profile stays erased).
              AND (
                (pr.display_name = '[erased]' AND pr.legal_name = '[erased]')
                OR EXISTS (
                  SELECT 1 FROM awcms_data_lifecycle_erasure_notices n
                  WHERE n.tenant_id = p_tenant_id AND n.profile_id = pr.id
                    AND n.episode_started_at = pr.deleted_at
                    AND (n.before_outcome <> 'queued'
                         OR n.before_recorded_at <= now() - interval '72 hours')
                )
              )
          )
        )
        -- Issue #2463: nor any identifier of a restricted person.
        AND NOT EXISTS (
          SELECT 1 FROM awcms_processing_restrictions pr
          WHERE pr.tenant_id = p_tenant_id AND pr.profile_id = i.profile_id
            AND pr.status IN ('requested', 'applied')
        )
        AND (
          i.normalized_value IS DISTINCT FROM '[erased]'
          OR i.masked_value IS DISTINCT FROM '[erased]'
          OR i.value_encrypted IS DISTINCT FROM '[erased]'
          OR i.value_hash NOT LIKE '[erased]:%'
          OR i.value_hash_keyed IS NULL
          OR i.value_hash_keyed NOT LIKE '[erased]:%'
        )
    ) d
    ORDER BY d.due_since, d.id
    LIMIT p_limit
  );
END;
$function$;

-- 4. Who is told about a profile, of `sql/1190`.
CREATE OR REPLACE FUNCTION awcms_profile_erasure_notice_candidates(
  p_tenant_id uuid,
  p_phase text,
  p_limit integer
)
RETURNS TABLE (profile_id uuid, identifier_id uuid, address text, told boolean,
               person boolean)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_context text := nullif(current_setting('app.current_tenant_id', true), '');
BEGIN
  IF v_context IS NULL OR v_context::uuid IS DISTINCT FROM p_tenant_id THEN
    RAISE EXCEPTION 'erasure notices are read only for the transaction tenant'
      USING ERRCODE = '42501';
  END IF;

  IF p_phase IS NULL OR p_phase NOT IN ('before', 'after') THEN
    RAISE EXCEPTION 'unknown phase' USING ERRCODE = '22023';
  END IF;

  RETURN QUERY
  SELECT p.id, a.id, a.normalized_value, coalesce(n.before_outcome = 'queued', false),
         p.profile_type = 'person'
  FROM awcms_profiles p
  LEFT JOIN awcms_data_lifecycle_erasure_notices n
    ON n.tenant_id = p.tenant_id AND n.profile_id = p.id
   AND n.episode_started_at = p.deleted_at
  LEFT JOIN LATERAL (
    SELECT i.id, i.normalized_value
    FROM awcms_profile_identifiers i
    WHERE i.tenant_id = p.tenant_id AND i.profile_id = p.id
    ORDER BY i.is_primary DESC, (i.verification_status = 'verified') DESC,
             i.created_at DESC, i.id
    LIMIT 1
  ) a ON true
  WHERE p.tenant_id = p_tenant_id
    AND (p.display_name IS DISTINCT FROM '[erased]'
         OR p.legal_name IS DISTINCT FROM '[erased]')
    -- Issue #2463: a restricted person is not told and not erased.
    AND NOT EXISTS (
      SELECT 1 FROM awcms_processing_restrictions pr
      WHERE pr.tenant_id = p_tenant_id AND pr.profile_id = p.id
        AND pr.status IN ('requested', 'applied')
    )
    AND CASE p_phase
      -- Somebody who could not be told is asked again, once per daily run.
      WHEN 'before' THEN
        n.before_outcome IS NULL
        OR (n.before_outcome <> 'queued'
            AND n.before_recorded_at <= now() - interval '12 hours')
      -- Everybody whose 90 days are over, without those still in their 72 hours.
      ELSE
        p.deleted_at <= now() - interval '90 days'
        AND (n.before_outcome IS DISTINCT FROM 'queued'
             OR n.before_recorded_at <= now() - interval '72 hours')
    END
  ORDER BY p.deleted_at, p.id
  LIMIT least(greatest(coalesce(p_limit, 1), 1), 1000);
END;
$function$;

-- 5. The guard that completes a retention proposal, of `sql/1193`.
CREATE OR REPLACE FUNCTION awcms_subject_requests_erasure_notice_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.origin = 'retention_sweep' AND NEW.status <> 'pending_approval' THEN
      RAISE EXCEPTION 'a retention proposal starts pending' USING ERRCODE = '42501';
    END IF;

    RETURN NEW;
  END IF;

  IF OLD.origin <> 'retention_sweep' THEN
    RETURN NEW;
  END IF;

  -- Otherwise a proposal could become a request of a person, or be about somebody else.
  IF NEW.origin IS DISTINCT FROM OLD.origin
     OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.subject_tenant_user_id IS DISTINCT FROM OLD.subject_tenant_user_id THEN
    RAISE EXCEPTION 'the origin and the subject of a retention proposal do not change'
      USING ERRCODE = '42501';
  END IF;

  -- Issue #2463: nothing is erased while the processing of the person is restricted,
  -- or asked to be.
  IF NEW.status = 'completed' AND OLD.status <> 'completed'
     AND EXISTS (
       SELECT 1
       FROM awcms_tenant_users tu
       JOIN awcms_identities i
         ON i.tenant_id = tu.tenant_id AND i.id = tu.identity_id
       JOIN awcms_processing_restrictions pr
         ON pr.tenant_id = i.tenant_id AND pr.profile_id = i.profile_id
       WHERE tu.tenant_id = NEW.tenant_id AND tu.id = NEW.subject_tenant_user_id
         AND pr.status IN ('requested', 'applied')
     ) THEN
    RAISE EXCEPTION 'awcms_data_lifecycle: PROCESSING_RESTRICTED'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.status = 'completed' AND OLD.status <> 'completed'
     AND NOT EXISTS (
       SELECT 1
       FROM awcms_data_lifecycle_erasure_notices n
       JOIN awcms_tenant_users tu
         ON tu.tenant_id = n.tenant_id AND tu.id = n.tenant_user_id
        AND tu.deactivated_at = n.episode_started_at
       WHERE n.tenant_id = NEW.tenant_id
         AND n.tenant_user_id = NEW.subject_tenant_user_id
         AND n.after_recorded_at = now()
         AND CASE WHEN n.before_outcome = 'queued'
                  THEN n.before_recorded_at <= now() - interval '72 hours'
                  ELSE n.after_outcome <> 'queued' END
     ) THEN
    RAISE EXCEPTION 'awcms_data_lifecycle: ERASURE_NOTICE_REQUIRED'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

-- 6. The database floor of the role that erases profiles and identifiers.
DROP POLICY IF EXISTS awcms_profiles_anonymizer_restriction_floor ON awcms_profiles;
CREATE POLICY awcms_profiles_anonymizer_restriction_floor
  ON awcms_profiles AS RESTRICTIVE FOR UPDATE TO awcms_profile_anonymizer
  USING (
    NOT EXISTS (
      SELECT 1 FROM awcms_processing_restrictions pr
      WHERE pr.tenant_id = awcms_profiles.tenant_id
        AND pr.profile_id = awcms_profiles.id
        AND pr.status IN ('requested', 'applied')
    )
  );

DROP POLICY IF EXISTS awcms_profile_identifiers_anonymizer_restriction_floor
  ON awcms_profile_identifiers;
CREATE POLICY awcms_profile_identifiers_anonymizer_restriction_floor
  ON awcms_profile_identifiers AS RESTRICTIVE FOR UPDATE TO awcms_profile_anonymizer
  USING (
    NOT EXISTS (
      SELECT 1 FROM awcms_processing_restrictions pr
      WHERE pr.tenant_id = awcms_profile_identifiers.tenant_id
        AND pr.profile_id = awcms_profile_identifiers.profile_id
        AND pr.status IN ('requested', 'applied')
    )
  );
