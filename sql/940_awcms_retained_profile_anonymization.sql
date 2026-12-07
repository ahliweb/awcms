-- profile_identity / data_lifecycle -- autonomous 90-day anonymisation of a
-- profile or an identifier that no account owns (Issue #1843, sub-issue of epic
-- #1397; owner decision of 7 December 2026, option "Sub-isu: anonimisasi
-- otonom"). Forward-only; `sql/003`, `sql/690` and `sql/881` are applied and are
-- NOT edited.
--
-- ## The decision this migration encodes
--
-- ADR-0184 left profiles and identifiers WITHOUT an account to a separate
-- sub-issue because the ADR-0094 request ledger is keyed on a tenant user and
-- has no request for a party. The owner then decided how that sub-issue is
-- built: the soft delete is the human act (permissioned, audited); 90 days later
-- the anonymisation runs AUTONOMOUSLY, with no checker, through one narrow
-- SECURITY DEFINER function. This is deliberately different from the account
-- class of ADR-0184 (where a human checker decides), and it is bounded so that
-- the difference cannot widen: the function can only overwrite the names of a
-- profile and the five value columns of an identifier, with one fixed sentinel,
-- on rows soft-deleted for at least 90 days, and never touches a profile an
-- account refers to.
--
-- ## "Due", defined once (`awcms_retained_profile_eligible`)
--
--   profile     soft-deleted (`deleted_at`) at least 90 days ago on the
--               DATABASE clock; no `awcms_identities` row refers to it (an
--               account's profile is anonymised through the account's approved
--               erasure, ADR-0184); not already erased; and
--   identifier  soft-deleted ITSELF at least 90 days ago, or belonging to a
--               profile that is due by the rule above (`softDeleteParty` does
--               not cascade, so a deleted party's identifiers stay live and
--               must follow it); not already erased in all five value columns.
--
-- Both: NO active legal hold that reaches the class (a tenant-wide hold, or one
-- on a `profile_identity.*` descriptor; holds are per descriptor, so the class
-- waits as a whole). Rows are matched ONLY through the subject columns
-- (`awcms_profiles.id`, `awcms_profile_identifiers.id`), never through an actor
-- stamp (`created_by`, `updated_by`, `deleted_by`, `restored_by`): erasing the
-- member of staff who deleted a supplier must not touch the supplier (audit
-- HIGH-1 of #1842).
--
-- ## Privilege: the floor is in the database, not in the function
--
-- The functions are owned by the NOLOGIN, memberless role
-- `awcms_profile_anonymizer`. Its UPDATE grant is column-scoped to the columns
-- it overwrites and does NOT include `deleted_at` (the clock the floor rests on),
-- and RESTRICTIVE row policies bound it twice, so a function body that is ever
-- edited to reach further still cannot:
--   * SELECT/UPDATE USING: only rows soft-deleted for 90 days or more (an
--     identifier also through its profile);
--   * UPDATE WITH CHECK: the VALUES it may write are exactly the sentinel the
--     ADR-0094 executor writes (`[erased]`, and `[erased]:<uuid>` for a column
--     under a unique index) and `updated_at = now()`. A grant says which columns,
--     not which values; this says which values.
-- `awcms_worker` gets EXECUTE on the two functions and NO new table privilege.
-- Every value written is a literal of this file: no caller-supplied text.

-- 1. The owner role. NOLOGIN, no members, no bypass.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = 'awcms_profile_anonymizer'
  ) THEN
    CREATE ROLE awcms_profile_anonymizer
      NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
END
$$;

GRANT USAGE ON SCHEMA public TO awcms_profile_anonymizer;

-- READ: the columns the due-predicate and the policies look at.
GRANT SELECT (id, tenant_id, deleted_at, display_name, legal_name, updated_at)
  ON awcms_profiles TO awcms_profile_anonymizer;
GRANT SELECT (id, tenant_id, profile_id, deleted_at, normalized_value,
              value_hash, masked_value, value_encrypted, value_hash_keyed,
              updated_at)
  ON awcms_profile_identifiers TO awcms_profile_anonymizer;
GRANT SELECT (tenant_id, profile_id)
  ON awcms_identities TO awcms_profile_anonymizer;
-- The tables whose live rows keep a profile (the ADR-0188 referrer registry,
-- `src/modules/data-lifecycle/domain/retained-profile-referrers.ts`): only the
-- columns the "is it still referenced" predicate reads.
GRANT SELECT (tenant_id, profile_id, deleted_at)
  ON awcms_procurement_suppliers TO awcms_profile_anonymizer;
GRANT SELECT (tenant_id, profile_id, deleted_at)
  ON awcms_hr_employments TO awcms_profile_anonymizer;
GRANT SELECT (tenant_id, profile_id)
  ON awcms_whatsapp_messages TO awcms_profile_anonymizer;
GRANT SELECT (tenant_id, profile_id)
  ON awcms_profile_entity_links TO awcms_profile_anonymizer;
GRANT SELECT (tenant_id, descriptor_key, status)
  ON awcms_data_lifecycle_legal_holds TO awcms_profile_anonymizer;

-- WRITE: exactly the columns an erasure overwrites (module.ts
-- `anonymizedColumns`) plus the row's update stamp. NOT deleted_at.
GRANT UPDATE (display_name, legal_name, updated_at)
  ON awcms_profiles TO awcms_profile_anonymizer;
GRANT UPDATE (normalized_value, value_hash, masked_value, value_encrypted,
              value_hash_keyed, updated_at)
  ON awcms_profile_identifiers TO awcms_profile_anonymizer;

-- The identifier sweep filters by tenant and deleted_at (oldest first); the
-- profile table already has (tenant_id, deleted_at) from sql/003.
CREATE INDEX IF NOT EXISTS awcms_profile_identifiers_tenant_deleted_idx
  ON awcms_profile_identifiers (tenant_id, deleted_at)
  WHERE deleted_at IS NOT NULL;

-- 2. The floors. RESTRICTIVE: they only ever narrow what the tenant-isolation
-- policy already allows.
DROP POLICY IF EXISTS awcms_profiles_anonymizer_floor_select ON awcms_profiles;
CREATE POLICY awcms_profiles_anonymizer_floor_select
  ON awcms_profiles AS RESTRICTIVE FOR SELECT TO awcms_profile_anonymizer
  USING (deleted_at IS NOT NULL AND deleted_at <= now() - interval '90 days');

DROP POLICY IF EXISTS awcms_profiles_anonymizer_floor_update ON awcms_profiles;
CREATE POLICY awcms_profiles_anonymizer_floor_update
  ON awcms_profiles AS RESTRICTIVE FOR UPDATE TO awcms_profile_anonymizer
  USING (
    deleted_at IS NOT NULL AND deleted_at <= now() - interval '90 days'
    AND NOT EXISTS (
      SELECT 1 FROM awcms_identities ri
      WHERE ri.tenant_id = awcms_profiles.tenant_id AND ri.profile_id = awcms_profiles.id
    )
    AND NOT EXISTS (
      SELECT 1 FROM awcms_procurement_suppliers rs
      WHERE rs.tenant_id = awcms_profiles.tenant_id AND rs.profile_id = awcms_profiles.id
        AND rs.deleted_at IS NULL
    )
    AND NOT EXISTS (
      SELECT 1 FROM awcms_hr_employments re
      WHERE re.tenant_id = awcms_profiles.tenant_id AND re.profile_id = awcms_profiles.id
        AND re.deleted_at IS NULL
    )
    AND NOT EXISTS (
      SELECT 1 FROM awcms_whatsapp_messages rm
      WHERE rm.tenant_id = awcms_profiles.tenant_id AND rm.profile_id = awcms_profiles.id
    )
    AND NOT EXISTS (
      SELECT 1 FROM awcms_profile_entity_links rl
      WHERE rl.tenant_id = awcms_profiles.tenant_id AND rl.profile_id = awcms_profiles.id
    )
    AND NOT EXISTS (
      SELECT 1 FROM awcms_data_lifecycle_legal_holds h
      WHERE h.tenant_id = awcms_profiles.tenant_id AND h.status = 'active'
        AND (h.descriptor_key IS NULL OR h.descriptor_key LIKE 'profile\_identity.%')
    )
  )
  WITH CHECK (
    deleted_at IS NOT NULL
    AND deleted_at <= now() - interval '90 days'
    AND display_name = '[erased]'
    AND legal_name = '[erased]'
    AND updated_at = now()
  );

DROP POLICY IF EXISTS awcms_profile_identifiers_anonymizer_floor_select
  ON awcms_profile_identifiers;
CREATE POLICY awcms_profile_identifiers_anonymizer_floor_select
  ON awcms_profile_identifiers AS RESTRICTIVE FOR SELECT TO awcms_profile_anonymizer
  USING (
    (deleted_at IS NOT NULL AND deleted_at <= now() - interval '90 days')
    OR EXISTS (
      SELECT 1 FROM awcms_profiles p
      WHERE p.id = awcms_profile_identifiers.profile_id
        AND p.tenant_id = awcms_profile_identifiers.tenant_id
        AND p.deleted_at IS NOT NULL
        AND p.deleted_at <= now() - interval '90 days'
    )
  );

DROP POLICY IF EXISTS awcms_profile_identifiers_anonymizer_floor_update
  ON awcms_profile_identifiers;
CREATE POLICY awcms_profile_identifiers_anonymizer_floor_update
  ON awcms_profile_identifiers AS RESTRICTIVE FOR UPDATE TO awcms_profile_anonymizer
  USING (
    (
      (deleted_at IS NOT NULL AND deleted_at <= now() - interval '90 days')
      OR EXISTS (
        SELECT 1 FROM awcms_profiles p
        WHERE p.id = awcms_profile_identifiers.profile_id
          AND p.tenant_id = awcms_profile_identifiers.tenant_id
          AND p.deleted_at IS NOT NULL
          AND p.deleted_at <= now() - interval '90 days'
          AND NOT EXISTS (
            SELECT 1 FROM awcms_identities ri
            WHERE ri.tenant_id = p.tenant_id AND ri.profile_id = p.id
          )
          AND NOT EXISTS (
            SELECT 1 FROM awcms_procurement_suppliers rs
            WHERE rs.tenant_id = p.tenant_id AND rs.profile_id = p.id
              AND rs.deleted_at IS NULL
          )
          AND NOT EXISTS (
            SELECT 1 FROM awcms_hr_employments re
            WHERE re.tenant_id = p.tenant_id AND re.profile_id = p.id
              AND re.deleted_at IS NULL
          )
          AND NOT EXISTS (
            SELECT 1 FROM awcms_whatsapp_messages rm
            WHERE rm.tenant_id = p.tenant_id AND rm.profile_id = p.id
          )
          AND NOT EXISTS (
            SELECT 1 FROM awcms_profile_entity_links rl
            WHERE rl.tenant_id = p.tenant_id AND rl.profile_id = p.id
          )
      )
    )
    AND NOT EXISTS (
      SELECT 1 FROM awcms_data_lifecycle_legal_holds h
      WHERE h.tenant_id = awcms_profile_identifiers.tenant_id AND h.status = 'active'
        AND (h.descriptor_key IS NULL OR h.descriptor_key LIKE 'profile\_identity.%')
    )
  )
  WITH CHECK (
    (
      (deleted_at IS NOT NULL AND deleted_at <= now() - interval '90 days')
      OR EXISTS (
        SELECT 1 FROM awcms_profiles p
        WHERE p.id = awcms_profile_identifiers.profile_id
          AND p.tenant_id = awcms_profile_identifiers.tenant_id
          AND p.deleted_at IS NOT NULL
          AND p.deleted_at <= now() - interval '90 days'
      )
    )
    AND normalized_value = '[erased]'
    AND value_hash ~ '^\[erased\]:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    AND masked_value = '[erased]'
    AND value_encrypted = '[erased]'
    AND value_hash_keyed ~ '^\[erased\]:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    AND updated_at = now()
  );

-- 3. "Due", defined once. READ ONLY.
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
          )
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

COMMENT ON FUNCTION awcms_retained_profile_eligible(uuid, integer) IS
  'Issue #1843. The one definition of "this profile or identifier is due for the autonomous 90-day anonymisation": soft-deleted for at least 90 days on the database clock, a profile no account refers to (an identifier also through its own soft delete or its profile), not already erased, no legal hold reaching the profile_identity class. READ ONLY, refuses any tenant but the transaction tenant, oldest first, bounded per kind (clamped to 1000). SECURITY DEFINER owned by awcms_profile_anonymizer; EXECUTE for awcms_worker.';

-- 4. The anonymiser. Overwrites exactly what the ADR-0094 executor overwrites,
-- on exactly the rows the function above names, matched by the row's own id.
CREATE OR REPLACE FUNCTION awcms_anonymize_retained_profiles(
  p_tenant_id uuid,
  p_limit integer
)
RETURNS TABLE (profiles_anonymized integer, identifiers_anonymized integer)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_profiles integer;
  v_identifiers integer;
  v_profile_ids uuid[];
  v_identifier_ids uuid[];
  v_context text := nullif(current_setting('app.current_tenant_id', true), '');
BEGIN
  -- Only the transaction's own tenant, checked HERE and not left to the eligible
  -- function: when the target scan is empty (RLS hides the other tenant's rows)
  -- the planner never evaluates that function, and a wrong tenant id would read
  -- as a silent "nothing to do" instead of an error.
  IF v_context IS NULL OR v_context::uuid IS DISTINCT FROM p_tenant_id THEN
    RAISE EXCEPTION 'retained profiles are anonymised only for the transaction tenant'
      USING ERRCODE = '42501';
  END IF;

  -- ONE call of the due list per pass (it is the expensive part), split by kind.
  SELECT coalesce(array_agg(e.row_id) FILTER (WHERE e.kind = 'profile'), '{}'),
         coalesce(array_agg(e.row_id) FILTER (WHERE e.kind = 'identifier'), '{}')
    INTO v_profile_ids, v_identifier_ids
  FROM awcms_retained_profile_eligible(p_tenant_id, p_limit) e;

  WITH done AS (
    UPDATE awcms_profiles p
    SET display_name = '[erased]',
        legal_name = '[erased]',
        updated_at = now()
    WHERE p.id = ANY(v_profile_ids) AND p.tenant_id = p_tenant_id
    RETURNING 1
  )
  SELECT count(*)::integer INTO v_profiles FROM done;

  WITH done AS (
    UPDATE awcms_profile_identifiers i
    SET normalized_value = '[erased]',
        value_hash = '[erased]:' || gen_random_uuid()::text,
        masked_value = '[erased]',
        value_encrypted = '[erased]',
        value_hash_keyed = '[erased]:' || gen_random_uuid()::text,
        updated_at = now()
    WHERE i.id = ANY(v_identifier_ids) AND i.tenant_id = p_tenant_id
    RETURNING 1
  )
  SELECT count(*)::integer INTO v_identifiers FROM done;

  RETURN QUERY SELECT v_profiles, v_identifiers;
END;
$function$;

COMMENT ON FUNCTION awcms_anonymize_retained_profiles(uuid, integer) IS
  'Issue #1843. Overwrites display_name/legal_name of each due profile and the five value columns of each due identifier (awcms_retained_profile_eligible) with the ADR-0094 erasure sentinel, at most p_limit of each kind, oldest first, and returns the two counts. Takes a tenant id and a batch size and nothing else, so no caller-supplied value is ever written. Idempotent: an erased row is no longer due. The database floors (RESTRICTIVE policies of awcms_profile_anonymizer) bound it even if this body is edited. EXECUTE restricted to awcms_worker.';

REVOKE ALL ON FUNCTION awcms_retained_profile_eligible(uuid, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION awcms_anonymize_retained_profiles(uuid, integer) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION awcms_retained_profile_eligible(uuid, integer)
  TO awcms_worker, awcms_profile_anonymizer;
GRANT EXECUTE ON FUNCTION awcms_anonymize_retained_profiles(uuid, integer)
  TO awcms_worker;

-- Reassign so SECURITY DEFINER really runs as that role (a superuser at
-- migration time, an invariant this repo already demands).
ALTER FUNCTION awcms_retained_profile_eligible(uuid, integer)
  OWNER TO awcms_profile_anonymizer;
ALTER FUNCTION awcms_anonymize_retained_profiles(uuid, integer)
  OWNER TO awcms_profile_anonymizer;
