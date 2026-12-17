-- Issue #1818 / ADR-0185 slice S4 (delegations) and the grace period of S5's
-- eligibility predicate (owner decision of 17 December 2026). Forward-only;
-- sql/759, sql/792, sql/793, sql/794, sql/795 and sql/947 are applied and are NOT
-- edited. Nothing here turns the job on: the crontab line stays commented out,
-- the job role stays NOLOGIN, and `workflow:purge` deletes nothing unless
-- `--commit` and `WORKFLOW_PURGE_ENABLED=true` are both present (S5 is the owner's
-- action per environment, after reading a dry-run report).
--
-- ## 1. A released legal hold keeps holding for 30 days
--
-- The audit of PR #1920 (Issue #1918): a compromised `awcms_app` can still
-- perform a release that is correct in form (the database stamps `released_at`
-- since sql/710, so it cannot be back-dated), after which the purge would find
-- the data eligible at once and destroy it before anyone reads the trace of the
-- release. The owner decided on 17 December 2026 that a hold released LESS than
-- 30 days ago still holds. The 30 days is the `interval '30 days'` literal in the
-- two eligibility functions below (mirrored by
-- `WORKFLOW_PURGE_LEGAL_HOLD_RELEASE_GRACE_DAYS`, which the readiness pin and the
-- tests compare with the body); it is measured against `clock_timestamp()` so the
-- bias is the safe one (a later clock keeps the hold in force LONGER, never
-- shorter), against the database-stamped `released_at`.
--
-- ## 2. Delegations (ADR-0185 section 8)
--
-- `awcms_workflow_delegations` has no instance, so it has a clock of its own:
-- eligible when COALESCE(revoked_at, effective_to) is older than 24 months. An
-- open-ended, never-revoked delegation (both NULL) is never eligible. It is held
-- while ANY surviving decision row matches it (same tenant, the delegator as
-- `on_behalf_of`, the delegate as the decider, `created_at` inside the delegation's
-- window): the delegation is the authority behind that `on_behalf_of` and goes only
-- after the decision does. A legal hold covers it when it is tenant-wide or names
-- `workflow.workflow_delegations` (the descriptor key), with the grace of section 1.
--
-- The delete path is a second pair of definer functions with the SAME owner role,
-- in the three independent layers of ADR-0185 section 2:
--   1. PRIVILEGE: DELETE on the table is taken from `awcms_app` (nothing in the
--      code deletes a delegation; revoke is a status change) and given to the purge
--      owner only, with the column reads the predicate needs.
--   2. TRIGGER: every DELETE is refused, except the purge owner's on a row that
--      `awcms_workflow_delegation_purge_eligible` says may go (and the table
--      owner's or a superuser's, the convention of sql/301: migrations, tenant
--      purge and fixtures).
--   3. A RESTRICTIVE per-row DELETE floor TO the purge owner, ANDed with the tenant
--      isolation, asking the same eligibility function.
-- No tombstone: a delegation carries no evidence of its own beyond the decisions
-- that cite it (which already left their digest in the instance's tombstone); the
-- per-run audit row records the counts.
--
-- ## 3. A clock no writer can set (the #1918 LOW-1 lesson, applied to delegations)
--
-- The delegation clock is `COALESCE(revoked_at, effective_to)` and the on-behalf
-- match reads `effective_from` and the end; `awcms_app` holds UPDATE on the table
-- (sql/019), so without a guard a compromised application login could age a fresh
-- delegation past 24 months and shrink the window until no decision matched it,
-- and the job would then delete it. `awcms_workflow_delegations_guard` (BEFORE
-- INSERT OR UPDATE, the pattern of sql/710 and sql/755) closes that: an INSERT is
-- `active` with no revocation, `created_at` is stamped by the database clock and an
-- `effective_to` already in the past is refused; the ONLY update is the revocation
-- (`active` to `revoked`), which stamps `revoked_at := clock_timestamp()` (the
-- value the writer sent is ignored), while every other column, `effective_from`,
-- `effective_to`, the tenant, the two users and `created_at` included, stays
-- byte-identical. The table owner and superusers keep the convention of sql/301.
--
-- ## 4. The job's second audit row
--
-- The RESTRICTIVE audit policy of sql/947 bound the job role to ONE row shape. The
-- delegation phase writes its own (action `purge_delegations`, three counters), so
-- the policy becomes the disjunction of the two exact shapes.

-- 1. The instance eligibility predicate, with the grace. ------------------------

CREATE OR REPLACE FUNCTION awcms_workflow_instance_purge_eligible(
  p_tenant_id uuid,
  p_instance_id uuid
)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public, pg_temp
AS $function$
  SELECT COALESCE((
    SELECT i.status IN ('approved', 'rejected', 'cancelled')
      AND COALESCE(i.completed_at, i.updated_at) < now() - make_interval(
        months => GREATEST(
          24,
          COALESCE(
            (SELECT r.min_retention_months
             FROM public.awcms_workflow_resource_retention r
             WHERE r.resource_type = i.resource_type),
            24
          )
        )
      )
      AND NOT public.awcms_workflow_instance_referenced(i.tenant_id, i.id)
      AND NOT EXISTS (
        SELECT 1 FROM public.awcms_data_lifecycle_legal_holds h
        WHERE h.tenant_id = i.tenant_id
          AND h.starts_at <= clock_timestamp()
          AND (
            (h.status = 'active'
                AND (h.ends_at IS NULL
                     OR h.ends_at > clock_timestamp() - interval '30 days'))
            OR (h.status = 'released'
                AND h.released_at > clock_timestamp() - interval '30 days')
          )
          AND (h.descriptor_key IS NULL OR h.descriptor_key LIKE 'workflow.%')
      )
    FROM public.awcms_workflow_instances i
    WHERE i.tenant_id = p_tenant_id AND i.id = p_instance_id
  ), false)
$function$;

COMMENT ON FUNCTION awcms_workflow_instance_purge_eligible(uuid, uuid) IS
  'Issue #1818, ADR-0185 section 4. True only for a finished (approved, rejected, cancelled) instance whose COALESCE(completed_at, updated_at) is older than 24 months and than its resource_type floor (awcms_workflow_resource_retention), that nothing references (awcms_workflow_instance_referenced) and that no legal hold covers (tenant-wide or workflow.*): an active hold in force or lapsed (ends_at) less than 30 days ago, or a hold released less than 30 days ago by the database-stamped released_at (owner decision of 17 December 2026); false for an unknown instance or a NULL argument. A hold counts from its starts_at against clock_timestamp(), not the transaction start (Issue #2107). SECURITY INVOKER, read-only, STABLE.';

-- 2. What the purge owner reads and deletes for delegations. --------------------

-- released_at: the grace period reads it.
GRANT SELECT (released_at)
  ON awcms_data_lifecycle_legal_holds TO awcms_workflow_purge_owner;

GRANT SELECT (id, tenant_id, delegator_tenant_user_id, delegate_tenant_user_id,
              effective_from, effective_to, revoked_at)
  ON awcms_workflow_delegations TO awcms_workflow_purge_owner;
GRANT DELETE ON awcms_workflow_delegations TO awcms_workflow_purge_owner;

-- Privilege layer: the application role no longer deletes a delegation.
REVOKE DELETE ON awcms_workflow_delegations FROM awcms_app;

-- 3. The delegation eligibility predicate. -------------------------------------

CREATE OR REPLACE FUNCTION awcms_workflow_delegation_purge_eligible(
  p_tenant_id uuid,
  p_delegation_id uuid
)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public, pg_temp
AS $function$
  SELECT COALESCE((
    SELECT COALESCE(d.revoked_at, d.effective_to) IS NOT NULL
      AND COALESCE(d.revoked_at, d.effective_to) < now() - interval '24 months'
      AND NOT EXISTS (
        SELECT 1 FROM public.awcms_workflow_decisions x
        WHERE x.tenant_id = d.tenant_id
          AND x.on_behalf_of_tenant_user_id = d.delegator_tenant_user_id
          AND x.decided_by_tenant_user_id = d.delegate_tenant_user_id
          AND x.created_at >= d.effective_from
          AND x.created_at <= COALESCE(d.revoked_at, d.effective_to)
      )
      AND NOT EXISTS (
        SELECT 1 FROM public.awcms_data_lifecycle_legal_holds h
        WHERE h.tenant_id = d.tenant_id
          AND h.starts_at <= clock_timestamp()
          AND (
            (h.status = 'active'
                AND (h.ends_at IS NULL
                     OR h.ends_at > clock_timestamp() - interval '30 days'))
            OR (h.status = 'released'
                AND h.released_at > clock_timestamp() - interval '30 days')
          )
          AND (h.descriptor_key IS NULL
               OR h.descriptor_key = 'workflow.workflow_delegations')
      )
    FROM public.awcms_workflow_delegations d
    WHERE d.tenant_id = p_tenant_id AND d.id = p_delegation_id
  ), false)
$function$;

COMMENT ON FUNCTION awcms_workflow_delegation_purge_eligible(uuid, uuid) IS
  'Issue #1818, ADR-0185 section 8. True only for a delegation whose COALESCE(revoked_at, effective_to) is older than 24 months (an open-ended, never-revoked one is never eligible), that no surviving decision cites (same tenant, delegator as on_behalf_of, delegate as decider, created_at inside the delegation window) and that no legal hold covers (tenant-wide or workflow.workflow_delegations): an active hold in force or lapsed (ends_at) less than 30 days ago, or one released less than 30 days ago by the database-stamped released_at. False for an unknown delegation or a NULL argument. SECURITY INVOKER, read-only, STABLE.';

REVOKE ALL ON FUNCTION awcms_workflow_delegation_purge_eligible(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION awcms_workflow_delegation_purge_eligible(uuid, uuid)
  TO awcms_workflow_purge_owner;

-- 4. Trigger layer and RESTRICTIVE floor. --------------------------------------

CREATE OR REPLACE FUNCTION awcms_workflow_delegations_reject_delete()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF awcms_workflow_role_is_exempt(TG_RELID) THEN
    RETURN OLD;
  END IF;

  -- Nested on purpose: PostgreSQL does not promise left-to-right evaluation of
  -- AND, and any other role lacks EXECUTE on the predicate, so it must never be
  -- called for a role that is not the purge owner (it gets the refusal below).
  IF current_user = 'awcms_workflow_purge_owner' THEN
    IF public.awcms_workflow_delegation_purge_eligible(OLD.tenant_id, OLD.id) THEN
      RETURN OLD;
    END IF;
  END IF;

  RAISE EXCEPTION
    'awcms_workflow: awcms_workflow_delegations is deleted only by the retention purge (revoke by status)'
    USING ERRCODE = '55000';
END;
$$;

DROP TRIGGER IF EXISTS awcms_workflow_delegations_no_delete
  ON awcms_workflow_delegations;
CREATE TRIGGER awcms_workflow_delegations_no_delete
  BEFORE DELETE ON awcms_workflow_delegations
  FOR EACH ROW EXECUTE FUNCTION awcms_workflow_delegations_reject_delete();

DROP POLICY IF EXISTS awcms_workflow_delegations_purge_floor
  ON awcms_workflow_delegations;
CREATE POLICY awcms_workflow_delegations_purge_floor
  ON awcms_workflow_delegations AS RESTRICTIVE FOR DELETE
  TO awcms_workflow_purge_owner
  USING (awcms_workflow_delegation_purge_eligible(tenant_id, id));

-- 4b. The guard: a clock no writer can set. -----------------------------------

CREATE OR REPLACE FUNCTION awcms_workflow_delegations_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF awcms_workflow_role_is_exempt(TG_RELID) THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'active'
       OR NEW.revoked_at IS NOT NULL
       OR NEW.revoked_by_tenant_user_id IS NOT NULL
       OR NEW.revoke_reason IS NOT NULL THEN
      RAISE EXCEPTION
        'awcms_workflow: WORKFLOW_DELEGATION_CLOCK: a delegation starts active and unrevoked'
        USING ERRCODE = '55000';
    END IF;

    IF NEW.effective_to IS NOT NULL AND NEW.effective_to <= clock_timestamp() THEN
      RAISE EXCEPTION
        'awcms_workflow: WORKFLOW_DELEGATION_CLOCK: a delegation cannot start already ended'
        USING ERRCODE = '55000';
    END IF;

    NEW.created_at := clock_timestamp();

    RETURN NEW;
  END IF;

  -- UPDATE: the revocation, and nothing else.
  IF OLD.status = 'active' AND NEW.status = 'revoked'
     AND (to_jsonb(NEW) - ARRAY['status', 'revoked_at', 'revoked_by_tenant_user_id', 'revoke_reason'])
         IS NOT DISTINCT FROM
         (to_jsonb(OLD) - ARRAY['status', 'revoked_at', 'revoked_by_tenant_user_id', 'revoke_reason'])
     AND OLD.revoked_at IS NULL THEN
    NEW.revoked_at := clock_timestamp();

    RETURN NEW;
  END IF;

  RAISE EXCEPTION
    'awcms_workflow: WORKFLOW_DELEGATION_CLOCK: a delegation changes only by being revoked once; its window and parties are fixed'
    USING ERRCODE = '55000';
END;
$$;

DROP TRIGGER IF EXISTS awcms_workflow_delegations_guard
  ON awcms_workflow_delegations;
CREATE TRIGGER awcms_workflow_delegations_guard
  BEFORE INSERT OR UPDATE ON awcms_workflow_delegations
  FOR EACH ROW EXECUTE FUNCTION awcms_workflow_delegations_guard();

-- 5. The two definer functions of the delegation purge. ------------------------

CREATE FUNCTION awcms_workflow_delegation_purge_candidates(
  p_tenant_id uuid,
  p_limit integer,
  p_after_ended_at timestamptz DEFAULT NULL,
  p_after_id uuid DEFAULT NULL
)
RETURNS TABLE (delegation_id uuid, ended_at timestamptz)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_context text := nullif(current_setting('app.current_tenant_id', true), '');
BEGIN
  IF v_context IS NULL OR v_context::uuid IS DISTINCT FROM p_tenant_id THEN
    RAISE EXCEPTION 'workflow delegation purge candidates are read only for the transaction tenant'
      USING ERRCODE = '42501';
  END IF;

  IF (p_after_ended_at IS NULL) <> (p_after_id IS NULL) THEN
    RAISE EXCEPTION 'a workflow purge cursor is an instant and an id together'
      USING ERRCODE = '22023';
  END IF;

  IF p_limit IS NULL OR p_limit < 1 THEN
    p_limit := 1;
  ELSIF p_limit > 1000 THEN
    p_limit := 1000;
  END IF;

  RETURN QUERY
    SELECT d.id, COALESCE(d.revoked_at, d.effective_to)
    FROM awcms_workflow_delegations d
    WHERE d.tenant_id = p_tenant_id
      AND COALESCE(d.revoked_at, d.effective_to) < now() - interval '24 months'
      AND (p_after_id IS NULL
           OR (COALESCE(d.revoked_at, d.effective_to), d.id)
                > (p_after_ended_at, p_after_id))
      AND awcms_workflow_delegation_purge_eligible(d.tenant_id, d.id)
    ORDER BY COALESCE(d.revoked_at, d.effective_to), d.id
    LIMIT p_limit;
END;
$function$;

COMMENT ON FUNCTION awcms_workflow_delegation_purge_candidates(uuid, integer, timestamptz, uuid) IS
  'Issue #1818, ADR-0185 section 8. Ids (and the end instant they are ordered by) of the delegations of the transaction tenant that awcms_workflow_delegation_purge_eligible says may go, oldest end first, at most p_limit (clamped to 1..1000), strictly after the keyset cursor (both halves or neither). Read only; refuses any tenant but the transaction tenant. SECURITY DEFINER owned by awcms_workflow_purge_owner; EXECUTE for awcms_workflow_purge. A candidate is a hint: awcms_workflow_purge_delegation re-evaluates.';

CREATE FUNCTION awcms_workflow_purge_delegation(
  p_tenant_id uuid,
  p_delegation_id uuid
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_context text := nullif(current_setting('app.current_tenant_id', true), '');
  v_deleted integer;
BEGIN
  IF v_context IS NULL OR v_context::uuid IS DISTINCT FROM p_tenant_id THEN
    RAISE EXCEPTION 'a workflow delegation is purged only for the transaction tenant'
      USING ERRCODE = '42501';
  END IF;

  IF p_delegation_id IS NULL THEN
    RETURN false;
  END IF;

  PERFORM pg_advisory_xact_lock(
    hashtextextended('awcms_workflow_purge_delegation:' || p_delegation_id::text, 0)
  );

  -- Unknown, another tenant's, too young, still cited, held, open-ended: one answer.
  IF NOT awcms_workflow_delegation_purge_eligible(p_tenant_id, p_delegation_id) THEN
    RETURN false;
  END IF;

  WITH gone AS (
    DELETE FROM awcms_workflow_delegations d
    WHERE d.tenant_id = p_tenant_id AND d.id = p_delegation_id
    RETURNING 1
  )
  SELECT count(*)::integer INTO v_deleted FROM gone;

  IF v_deleted <> 1 THEN
    RAISE EXCEPTION 'the workflow delegation was not deleted; the purge is rolled back'
      USING ERRCODE = '40001';
  END IF;

  RETURN true;
END;
$function$;

COMMENT ON FUNCTION awcms_workflow_purge_delegation(uuid, uuid) IS
  'Issue #1818, ADR-0185 section 8. Deletes ONE delegation of the transaction tenant, only when awcms_workflow_delegation_purge_eligible says so on the database clock inside the call, and returns whether it did; any other delegation answers false, the same way. Takes a tenant id and a delegation id and nothing else. SECURITY DEFINER owned by awcms_workflow_purge_owner; EXECUTE for awcms_workflow_purge.';

REVOKE ALL ON FUNCTION awcms_workflow_delegation_purge_candidates(uuid, integer, timestamptz, uuid)
  FROM PUBLIC;
REVOKE ALL ON FUNCTION awcms_workflow_purge_delegation(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION awcms_workflow_delegation_purge_candidates(uuid, integer, timestamptz, uuid)
  TO awcms_workflow_purge;
GRANT EXECUTE ON FUNCTION awcms_workflow_purge_delegation(uuid, uuid)
  TO awcms_workflow_purge;
ALTER FUNCTION awcms_workflow_delegation_purge_candidates(uuid, integer, timestamptz, uuid)
  OWNER TO awcms_workflow_purge_owner;
ALTER FUNCTION awcms_workflow_purge_delegation(uuid, uuid)
  OWNER TO awcms_workflow_purge_owner;

-- 6. The job role's audit insert: the two exact row shapes. ---------------------

DROP POLICY IF EXISTS awcms_audit_events_workflow_purge_insert
  ON awcms_audit_events;

CREATE POLICY awcms_audit_events_workflow_purge_insert
  ON awcms_audit_events
  AS RESTRICTIVE
  FOR INSERT
  TO awcms_workflow_purge
  WITH CHECK (
    module_key = 'workflow'
    AND resource_id IS NULL
    AND severity = 'info'
    AND actor_tenant_user_id IS NULL
    AND actor_tenant_id IS NULL
    AND delegated_grant_id IS NULL
    AND (correlation_id IS NULL
         OR correlation_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
    AND jsonb_typeof(attributes) = 'object'
    AND (
      (
        action = 'purge'
        AND resource_type = 'workflow_purge'
        AND message = 'Workflow retention purge of a tenant batch.'
        AND (attributes - ARRAY[
          'instancesPurged', 'decisionsDeleted', 'assignmentsDeleted',
          'joinArrivalsDeleted', 'tasksDeleted', 'instancesSkipped', 'passes'
        ]) = '{}'::jsonb
        AND attributes ?& ARRAY[
          'instancesPurged', 'decisionsDeleted', 'assignmentsDeleted',
          'joinArrivalsDeleted', 'tasksDeleted', 'instancesSkipped', 'passes'
        ]
        AND jsonb_typeof(attributes -> 'instancesPurged') = 'number'
        AND jsonb_typeof(attributes -> 'decisionsDeleted') = 'number'
        AND jsonb_typeof(attributes -> 'assignmentsDeleted') = 'number'
        AND jsonb_typeof(attributes -> 'joinArrivalsDeleted') = 'number'
        AND jsonb_typeof(attributes -> 'tasksDeleted') = 'number'
        AND jsonb_typeof(attributes -> 'instancesSkipped') = 'number'
        AND jsonb_typeof(attributes -> 'passes') = 'number'
        AND (attributes ->> 'instancesPurged') ~ '^(0|[1-9][0-9]{0,8})$'
        AND (attributes ->> 'decisionsDeleted') ~ '^(0|[1-9][0-9]{0,8})$'
        AND (attributes ->> 'assignmentsDeleted') ~ '^(0|[1-9][0-9]{0,8})$'
        AND (attributes ->> 'joinArrivalsDeleted') ~ '^(0|[1-9][0-9]{0,8})$'
        AND (attributes ->> 'tasksDeleted') ~ '^(0|[1-9][0-9]{0,8})$'
        AND (attributes ->> 'instancesSkipped') ~ '^(0|[1-9][0-9]{0,8})$'
        AND (attributes ->> 'passes') ~ '^[1-9][0-9]{0,2}$'
      )
      OR (
        action = 'purge_delegations'
        AND resource_type = 'workflow_delegation_purge'
        AND message = 'Workflow retention purge of delegations of a tenant batch.'
        AND (attributes - ARRAY['delegationsPurged', 'delegationsSkipped', 'passes'])
              = '{}'::jsonb
        AND attributes ?& ARRAY['delegationsPurged', 'delegationsSkipped', 'passes']
        AND jsonb_typeof(attributes -> 'delegationsPurged') = 'number'
        AND jsonb_typeof(attributes -> 'delegationsSkipped') = 'number'
        AND jsonb_typeof(attributes -> 'passes') = 'number'
        AND (attributes ->> 'delegationsPurged') ~ '^(0|[1-9][0-9]{0,8})$'
        AND (attributes ->> 'delegationsSkipped') ~ '^(0|[1-9][0-9]{0,8})$'
        AND (attributes ->> 'passes') ~ '^[1-9][0-9]{0,2}$'
      )
    )
  );

-- 7. Interval arithmetic in UTC. -----------------------------------------------
--
-- The eligibility functions add `interval '24 months'` and `interval '30 days'`
-- to timestamptz values, which PostgreSQL does in the SESSION time zone: across a
-- daylight-saving change a "30 days" can be 29 days 23 hours or 30 days 1 hour. The
-- job's session is pinned to UTC at login (like the session bounds of sql/947),
-- and `security:readiness` pins the setting, so the arithmetic has no DST step.
-- (A function-level SET would add a second `proconfig` entry to functions whose
-- single `search_path` entry the readiness pin checks exactly.)

ALTER ROLE awcms_workflow_purge SET timezone = 'UTC';
