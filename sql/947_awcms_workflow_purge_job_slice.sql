-- Issue #1818 / ADR-0185 slice S3 -- what the scheduled purge job `workflow:purge`
-- needs from the database. Forward-only; sql/759, sql/792 and sql/795 are applied
-- and are NOT edited: the functions are replaced here. Nothing in this file turns
-- the job on: the crontab line ships commented out and the job deletes nothing
-- unless `--commit` and `WORKFLOW_PURGE_ENABLED=true` are both present (S5 is the
-- owner's decision, after reading a dry-run report per environment).
--
-- ## 1. The legal hold clock (Issue #2107, workflow part)
--
-- `awcms_workflow_instance_purge_eligible` (sql/759) compared a hold's
-- `starts_at` with `now()`, the START of the calling transaction. A sweep
-- transaction that began before a hold was created, and only then took the shared
-- tenant retention lock (it waits behind the hold's creator, which holds the
-- exclusive form), saw `starts_at > now()` and treated the hold as not yet in
-- force: the instance was purged although the hold had COMMITTED before the
-- delete. The comparison now reads `clock_timestamp()`.
--
-- Why that closes it: the caller takes the tenant's shared retention lock first
-- (`src/lib/database/tenant-retention-lock.ts`), as its own statement. A hold
-- creator takes the exclusive form before its INSERT and holds it until COMMIT, and
-- `starts_at` defaults to the creator's own transaction start, which is earlier
-- than its COMMIT. Whoever gets the lock after the creator committed therefore
-- evaluates `clock_timestamp()` later than `starts_at`: the hold is in force. The
-- bias of the OTHER clock reads stays safe and unchanged: `now() - 24 months` can
-- only be earlier than the true instant (an instance becomes eligible marginally
-- later, never sooner), and `ends_at > now()` can only keep a hold in force a
-- little longer.
--
-- The function stays STABLE: nothing in it needs a per-row clock, and its caller
-- has already serialised against hold creation, so the one `clock_timestamp()`
-- read per call is what matters. The body is otherwise byte for byte sql/759's.
--
-- ## 2. A keyset cursor on the candidate scan
--
-- ADR-0185 section 10 asks for "a bounded batch per tenant ... ordered by
-- completion instant ascending so the oldest is always reached first and a batch
-- limit cannot starve a row". Without a cursor, every candidate call re-evaluates
-- the eligibility of the instances ahead of the first purgeable one, and a batch
-- that fails deterministically at its head would be proposed again and again. The
-- function gains `(p_after_completed_at, p_after_id)`: the strict keyset position
-- after the last candidate the caller saw. Both default to NULL (the first page), so
-- a two-argument call still means what it meant. A new signature is a new
-- function, so the two-argument one is dropped first (the readiness pin follows).
-- The scan reads the partial index of sql/755 (`tenant_id, COALESCE(completed_at,
-- updated_at), id`) as a row comparison.
--
-- ## 3. What the job role may do besides call the two functions
--
-- sql/792 gave `awcms_workflow_purge` EXECUTE on two functions and nothing else.
-- The job must still (a) list the tenants it walks (every tenant, whatever its
-- status, the retention rule of Issue #1939) and (b) write one audit row per tenant
-- batch (ADR-0185 section 10). Both are the established shape of every
-- dedicated-role job in this repo: `SELECT (id)` of `awcms_tenants`, and an
-- INSERT of the audit columns bounded by a RESTRICTIVE policy that fixes the
-- module, the action, the resource type, a constant message, no actor, no
-- resource id, a correlation id that is NULL or a UUID, and an attribute object
-- holding exactly the seven counters named below, each a non-negative integer
-- number of at most nine digits (`passes` 1 to 999). The policy bounds the SHAPE
-- and the size of a row, not who may write it for which tenant: the role sets the
-- tenant context itself, so a compromised job could still write a well-formed
-- purge audit row for a tenant it can name. It can already purge that tenant's
-- eligible instances by design; what it cannot do is write forged content,
-- bulky text or another module's vocabulary. It gains NO privilege on
-- any workflow table, on the legal holds, or on the tombstones: the purge still
-- runs only through the two reviewed definer functions. `security:readiness`
-- pins the exact privilege list and the policy.
--
-- ## 4. Session bounds
--
-- The dedicated-role convention (sql/428): a session that LOGS IN as the role
-- carries `idle_in_transaction_session_timeout` and `transaction_timeout`, so a
-- compromised job cannot park an open transaction on the retention lock and block
-- every hold creator of the tenant.

-- 1. The eligibility function, with the one changed comparison. -----------------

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
          AND h.status = 'active'
          AND h.starts_at <= clock_timestamp()
          AND (h.ends_at IS NULL OR h.ends_at > now())
          AND (h.descriptor_key IS NULL OR h.descriptor_key LIKE 'workflow.%')
      )
    FROM public.awcms_workflow_instances i
    WHERE i.tenant_id = p_tenant_id AND i.id = p_instance_id
  ), false)
$function$;

COMMENT ON FUNCTION awcms_workflow_instance_purge_eligible(uuid, uuid) IS
  'Issue #1818, ADR-0185 section 4. True only for a finished (approved, rejected, cancelled) instance whose COALESCE(completed_at, updated_at) is older than 24 months and than its resource_type floor (awcms_workflow_resource_retention), that nothing references (awcms_workflow_instance_referenced) and that no active legal hold (tenant-wide or workflow.*) covers; false for an unknown instance or a NULL argument. A hold counts from its starts_at against clock_timestamp(), not the transaction start (Issue #2107): the caller takes the shared tenant retention lock first, so a hold that committed before the lock was granted is always in force. SECURITY INVOKER, read-only, STABLE.';

-- 2. The candidate scan with a keyset cursor. -----------------------------------

DROP FUNCTION IF EXISTS awcms_workflow_purge_candidates(uuid, integer);

CREATE FUNCTION awcms_workflow_purge_candidates(
  p_tenant_id uuid,
  p_limit integer,
  p_after_completed_at timestamptz DEFAULT NULL,
  p_after_id uuid DEFAULT NULL
)
RETURNS TABLE (instance_id uuid, completed_at timestamptz)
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
    RAISE EXCEPTION 'workflow purge candidates are read only for the transaction tenant'
      USING ERRCODE = '42501';
  END IF;

  -- A cursor is both halves or neither: half of one would restart the scan
  -- silently from the wrong place.
  IF (p_after_completed_at IS NULL) <> (p_after_id IS NULL) THEN
    RAISE EXCEPTION 'a workflow purge cursor is a completion instant and an id together'
      USING ERRCODE = '22023';
  END IF;

  IF p_limit IS NULL OR p_limit < 1 THEN
    p_limit := 1;
  ELSIF p_limit > 1000 THEN
    p_limit := 1000;
  END IF;

  IF p_after_completed_at IS NULL THEN
    RETURN QUERY
      SELECT i.id, COALESCE(i.completed_at, i.updated_at)
      FROM awcms_workflow_instances i
      WHERE i.tenant_id = p_tenant_id
        AND i.status IN ('approved', 'rejected', 'cancelled')
        AND char_length(i.resource_type) BETWEEN 1 AND 100
        AND char_length(i.resource_id) BETWEEN 1 AND 200
        AND COALESCE(i.completed_at, i.updated_at) < now() - interval '24 months'
        AND awcms_workflow_instance_purge_eligible(i.tenant_id, i.id)
      ORDER BY COALESCE(i.completed_at, i.updated_at), i.id
      LIMIT p_limit;
  ELSE
    RETURN QUERY
      SELECT i.id, COALESCE(i.completed_at, i.updated_at)
      FROM awcms_workflow_instances i
      WHERE i.tenant_id = p_tenant_id
        AND i.status IN ('approved', 'rejected', 'cancelled')
        AND (COALESCE(i.completed_at, i.updated_at), i.id)
              > (p_after_completed_at, p_after_id)
        AND char_length(i.resource_type) BETWEEN 1 AND 100
        AND char_length(i.resource_id) BETWEEN 1 AND 200
        AND COALESCE(i.completed_at, i.updated_at) < now() - interval '24 months'
        AND awcms_workflow_instance_purge_eligible(i.tenant_id, i.id)
      ORDER BY COALESCE(i.completed_at, i.updated_at), i.id
      LIMIT p_limit;
  END IF;
END;
$function$;

COMMENT ON FUNCTION awcms_workflow_purge_candidates(uuid, integer, timestamptz, uuid) IS
  'Issue #1818, ADR-0185 sections 2 and 10. Ids (and the completion instant they are ordered by) of the finished instances of the transaction tenant that awcms_workflow_instance_purge_eligible says may go, oldest completion first, at most p_limit (clamped to 1..1000), strictly after the keyset cursor (p_after_completed_at, p_after_id) when one is given (both or neither). Read only; refuses any tenant but the transaction tenant. SECURITY DEFINER owned by awcms_workflow_purge_owner; EXECUTE for awcms_workflow_purge. A candidate is a hint: awcms_workflow_purge_instance re-evaluates.';

REVOKE ALL ON FUNCTION awcms_workflow_purge_candidates(uuid, integer, timestamptz, uuid)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION awcms_workflow_purge_candidates(uuid, integer, timestamptz, uuid)
  TO awcms_workflow_purge;
ALTER FUNCTION awcms_workflow_purge_candidates(uuid, integer, timestamptz, uuid)
  OWNER TO awcms_workflow_purge_owner;

-- 3. The two things the job role needs besides the two functions. ---------------

GRANT SELECT (id) ON awcms_tenants TO awcms_workflow_purge;

GRANT INSERT (
  tenant_id, actor_tenant_user_id, actor_tenant_id, delegated_grant_id,
  module_key, action, resource_type, resource_id, severity, message,
  attributes, correlation_id
) ON awcms_audit_events TO awcms_workflow_purge;

DROP POLICY IF EXISTS awcms_audit_events_workflow_purge_insert
  ON awcms_audit_events;

CREATE POLICY awcms_audit_events_workflow_purge_insert
  ON awcms_audit_events
  AS RESTRICTIVE
  FOR INSERT
  TO awcms_workflow_purge
  WITH CHECK (
    module_key = 'workflow'
    AND action = 'purge'
    AND resource_type = 'workflow_purge'
    AND resource_id IS NULL
    AND severity = 'info'
    AND message = 'Workflow retention purge of a tenant batch.'
    AND actor_tenant_user_id IS NULL
    AND actor_tenant_id IS NULL
    AND delegated_grant_id IS NULL
    AND (correlation_id IS NULL
         OR correlation_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
    AND jsonb_typeof(attributes) = 'object'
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
  );

-- 4. Session bounds of the dedicated role (sql/428 convention). -----------------

ALTER ROLE awcms_workflow_purge SET idle_in_transaction_session_timeout = '15s';
ALTER ROLE awcms_workflow_purge SET transaction_timeout = '30s';
