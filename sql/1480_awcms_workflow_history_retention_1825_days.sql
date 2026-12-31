-- Issue #1397 -- workflow history is kept 1,825 days, not 24 months. Owner
-- decision of 1 January 2027 on Issue #1397 (the period itself was approved on
-- 31 December 2026); it amends ADR-0185. Forward-only; sql/947, sql/956 and
-- sql/957 are applied and are NOT edited.
--
-- ## What changes
--
-- Only the DEFAULT retention period, in the five functions that state it:
--   * `awcms_workflow_instance_purge_eligible`: the clock
--     `COALESCE(completed_at, updated_at)` must be older than 1,825 days AND
--     older than the floor of the `resource_type` (`LEAST` of the two cut-offs,
--     so the longer period wins; the 120-month floors stay, the 24-month floor
--     rows are now inside the default and change nothing);
--   * `awcms_workflow_delegation_purge_eligible`: `COALESCE(revoked_at,
--     effective_to)` older than 1,825 days;
--   * the two candidate scans and the dry-run breakdown, which pre-filter with
--     the same period.
--
-- ## What does not change
--
-- Who may delete and what: no grant, role, policy, trigger, floor row or index
-- is touched. A pending instance is never eligible, a referenced one is held, a
-- legal hold (with its 30-day grace) wins, and the worker DELETE of the purge
-- owner keeps its database age floor, because the RESTRICTIVE policies and the
-- delete triggers ask the two eligibility functions replaced here. Nothing is
-- enabled: the job stays a dry run unless `--commit` and
-- `WORKFLOW_PURGE_ENABLED=true` are both present.
--
-- The `interval '1825 days'` literal is mirrored by
-- `WORKFLOW_PURGE_RETENTION_DAYS`; `security:readiness` pins the bodies exactly
-- and a test compares the constant with this file.
--
-- `CREATE OR REPLACE` keeps the owner and the EXECUTE list of a function. The
-- breakdown is the exception: two of its column names said "24m", and PostgreSQL
-- cannot rename a result column in place, so it is dropped, created again and
-- given the same REVOKE, GRANT and owner as in sql/957.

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
      AND COALESCE(i.completed_at, i.updated_at) < LEAST(
        now() - interval '1825 days',
        now() - make_interval(
          months => COALESCE(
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
  'Issue #1397, ADR-0185 section 4 as amended. True only for a finished (approved, rejected, cancelled) instance whose COALESCE(completed_at, updated_at) is older than 1,825 days and than its resource_type floor (awcms_workflow_resource_retention), that nothing references (awcms_workflow_instance_referenced) and that no legal hold covers (tenant-wide or workflow.*): an active hold in force or lapsed (ends_at) less than 30 days ago, or a hold released less than 30 days ago by the database-stamped released_at; false for an unknown instance or a NULL argument. A hold counts from its starts_at against clock_timestamp() (Issue #2107). SECURITY INVOKER, read-only, STABLE.';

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
      AND COALESCE(d.revoked_at, d.effective_to) < now() - interval '1825 days'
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
  'Issue #1397, ADR-0185 section 8 as amended. True only for a delegation whose COALESCE(revoked_at, effective_to) is older than 1,825 days (an open-ended, never-revoked one is never eligible), that no surviving decision cites (same tenant, delegator as on_behalf_of, delegate as decider, created_at inside the delegation window) and that no legal hold covers (tenant-wide or workflow.workflow_delegations): an active hold in force or lapsed (ends_at) less than 30 days ago, or one released less than 30 days ago by the database-stamped released_at. False for an unknown delegation or a NULL argument. SECURITY INVOKER, read-only, STABLE.';

CREATE OR REPLACE FUNCTION awcms_workflow_purge_candidates(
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
        AND COALESCE(i.completed_at, i.updated_at) < now() - interval '1825 days'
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
        AND COALESCE(i.completed_at, i.updated_at) < now() - interval '1825 days'
        AND awcms_workflow_instance_purge_eligible(i.tenant_id, i.id)
      ORDER BY COALESCE(i.completed_at, i.updated_at), i.id
      LIMIT p_limit;
  END IF;
END;
$function$;

CREATE OR REPLACE FUNCTION awcms_workflow_delegation_purge_candidates(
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
      AND COALESCE(d.revoked_at, d.effective_to) < now() - interval '1825 days'
      AND (p_after_id IS NULL
           OR (COALESCE(d.revoked_at, d.effective_to), d.id)
                > (p_after_ended_at, p_after_id))
      AND awcms_workflow_delegation_purge_eligible(d.tenant_id, d.id)
    ORDER BY COALESCE(d.revoked_at, d.effective_to), d.id
    LIMIT p_limit;
END;
$function$;

DROP FUNCTION awcms_workflow_purge_dry_run_breakdown(uuid, integer);

CREATE FUNCTION awcms_workflow_purge_dry_run_breakdown(
  p_tenant_id uuid,
  p_row_cap integer DEFAULT 1000
)
RETURNS TABLE (
  instances_finished_past_period bigint,
  instances_held_by_floor bigint,
  instances_held_by_referrer bigint,
  instances_held_by_other_referrer bigint,
  referrer_hr_attendance_correction bigint,
  referrer_procurement_document bigint,
  referrer_omes_operation_request bigint,
  referrer_omes_ai_egress_approval bigint,
  instances_held_by_legal_hold bigint,
  instances_not_tombstonable bigint,
  instances_eligible bigint,
  delegations_ended_past_period bigint,
  delegations_cited_by_decision bigint,
  delegations_held_by_legal_hold bigint,
  delegations_eligible bigint,
  scan_capped boolean
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_context text := nullif(current_setting('app.current_tenant_id', true), '');
BEGIN
  IF v_context IS NULL OR v_context::uuid IS DISTINCT FROM p_tenant_id THEN
    RAISE EXCEPTION 'the workflow purge breakdown is read only for the transaction tenant'
      USING ERRCODE = '42501';
  END IF;

  IF p_row_cap IS NULL OR p_row_cap < 1 THEN
    p_row_cap := 1;
  ELSIF p_row_cap > 5000 THEN
    p_row_cap := 5000;
  END IF;

  RETURN QUERY
    WITH base_all AS (
      SELECT i.id,
             COALESCE(i.completed_at, i.updated_at) AS ended_at,
             char_length(i.resource_type) BETWEEN 1 AND 100
               AND char_length(i.resource_id) BETWEEN 1 AND 200 AS tombstonable,
             COALESCE(i.completed_at, i.updated_at) < LEAST(
               now() - interval '1825 days',
               now() - make_interval(
                 months => COALESCE(
                   (SELECT r.min_retention_months
                    FROM awcms_workflow_resource_retention r
                    WHERE r.resource_type = i.resource_type),
                   24
                 )
               )
             ) AS past_floor
      FROM awcms_workflow_instances i
      WHERE i.tenant_id = p_tenant_id
        AND i.status IN ('approved', 'rejected', 'cancelled')
        AND COALESCE(i.completed_at, i.updated_at) < now() - interval '1825 days'
      ORDER BY COALESCE(i.completed_at, i.updated_at), i.id
      LIMIT p_row_cap + 1
    ), base_numbered AS (
      SELECT a.*, row_number() OVER (ORDER BY a.ended_at, a.id) AS rn FROM base_all a
    ), base AS (
      SELECT n.id, n.tombstonable, n.past_floor FROM base_numbered n
      WHERE n.rn <= p_row_cap
    ), flagged AS (
      SELECT b.id, b.tombstonable, b.past_floor,
             b.past_floor AND EXISTS (
               SELECT 1 FROM awcms_hr_attendance_corrections c
               WHERE c.tenant_id = p_tenant_id AND c.workflow_instance_id = b.id
             ) AS by_hr,
             b.past_floor AND EXISTS (
               SELECT 1 FROM awcms_procurement_documents d
               WHERE d.tenant_id = p_tenant_id AND d.approval_instance_id = b.id
             ) AS by_procurement,
             b.past_floor AND EXISTS (
               SELECT 1 FROM awcms_omes_operation_requests o
               WHERE o.tenant_id = p_tenant_id AND o.workflow_instance_id = b.id
             ) AS by_omes_request,
             b.past_floor AND EXISTS (
               SELECT 1 FROM awcms_omes_ai_egress_approvals a
               WHERE a.tenant_id = p_tenant_id AND a.workflow_instance_id = b.id
             ) AS by_omes_egress
      FROM base b
    ), decided AS (
      SELECT f.*,
             f.past_floor
               AND awcms_workflow_instance_referenced(p_tenant_id, f.id)
               AS referenced,
             CASE
               WHEN f.past_floor
                AND NOT awcms_workflow_instance_referenced(p_tenant_id, f.id)
               THEN awcms_workflow_instance_purge_eligible(p_tenant_id, f.id)
             END AS may_go
      FROM flagged f
    ), instance_counts AS (
      SELECT count(*) AS finished,
             count(*) FILTER (WHERE NOT d.past_floor) AS by_floor,
             count(*) FILTER (WHERE d.referenced) AS by_referrer,
             count(*) FILTER (
               WHERE d.referenced
                 AND NOT (d.by_hr OR d.by_procurement
                          OR d.by_omes_request OR d.by_omes_egress)
             ) AS by_other,
             count(*) FILTER (WHERE d.by_hr) AS r_hr,
             count(*) FILTER (WHERE d.by_procurement) AS r_procurement,
             count(*) FILTER (WHERE d.by_omes_request) AS r_omes_request,
             count(*) FILTER (WHERE d.by_omes_egress) AS r_omes_egress,
             count(*) FILTER (WHERE d.may_go IS NOT NULL AND NOT d.may_go)
               AS by_hold,
             count(*) FILTER (WHERE d.may_go AND NOT d.tombstonable) AS untomb,
             count(*) FILTER (WHERE d.may_go AND d.tombstonable) AS eligible
      FROM decided d
    ), delegation_flags AS (
      SELECT d.id,
             EXISTS (
               SELECT 1 FROM awcms_workflow_decisions x
               WHERE x.tenant_id = d.tenant_id
                 AND x.on_behalf_of_tenant_user_id = d.delegator_tenant_user_id
                 AND x.decided_by_tenant_user_id = d.delegate_tenant_user_id
                 AND x.created_at >= d.effective_from
                 AND x.created_at <= COALESCE(d.revoked_at, d.effective_to)
             ) AS cited
      FROM awcms_workflow_delegations d
      WHERE d.tenant_id = p_tenant_id
        AND COALESCE(d.revoked_at, d.effective_to) < now() - interval '1825 days'
      ORDER BY COALESCE(d.revoked_at, d.effective_to), d.id
      LIMIT p_row_cap
    ), delegation_over AS (
      SELECT count(*) > p_row_cap AS over
      FROM (
        SELECT 1 FROM awcms_workflow_delegations d
        WHERE d.tenant_id = p_tenant_id
          AND COALESCE(d.revoked_at, d.effective_to) < now() - interval '1825 days'
        LIMIT p_row_cap + 1
      ) q
    ), delegation_decided AS (
      SELECT f.cited,
             CASE
               WHEN f.cited THEN NULL
               ELSE awcms_workflow_delegation_purge_eligible(p_tenant_id, f.id)
             END AS may_go
      FROM delegation_flags f
    ), delegation_counts AS (
      SELECT count(*) AS ended,
             count(*) FILTER (WHERE x.cited) AS cited,
             count(*) FILTER (WHERE x.may_go IS NOT NULL AND NOT x.may_go) AS by_hold,
             count(*) FILTER (WHERE x.may_go) AS eligible
      FROM delegation_decided x
    )
    SELECT ic.finished, ic.by_floor, ic.by_referrer, ic.by_other,
           ic.r_hr, ic.r_procurement, ic.r_omes_request, ic.r_omes_egress,
           ic.by_hold, ic.untomb, ic.eligible,
           dc.ended, dc.cited, dc.by_hold, dc.eligible,
           (SELECT count(*) > p_row_cap FROM base_all) OR (SELECT over FROM delegation_over)
    FROM instance_counts ic CROSS JOIN delegation_counts dc;
END;
$function$;

COMMENT ON FUNCTION awcms_workflow_purge_dry_run_breakdown(uuid, integer) IS
  'Issue #1397, ADR-0185 section 10 as amended. One row of COUNTS for the transaction tenant: finished instances older than 1,825 days split into held by the resource_type floor, held by a referrer (awcms_workflow_instance_referenced, with the non-exclusive count per known referrer kind and the count none of them explains), held by a legal hold (the 30-day grace included), not tombstonable and eligible; delegations ended more than 1,825 days ago split into cited by a surviving decision, held by a legal hold and eligible. No id, name or any other content. Read only; refuses any tenant but the transaction tenant. SECURITY DEFINER owned by awcms_workflow_purge_owner; EXECUTE for awcms_workflow_purge only. Looks at the oldest p_row_cap (default 1000, clamped 1..5000) finished instances and ended delegations; scan_capped says more existed and every count is then a lower bound.';

REVOKE ALL ON FUNCTION awcms_workflow_purge_dry_run_breakdown(uuid, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION awcms_workflow_purge_dry_run_breakdown(uuid, integer)
  TO awcms_workflow_purge;
ALTER FUNCTION awcms_workflow_purge_dry_run_breakdown(uuid, integer)
  OWNER TO awcms_workflow_purge_owner;
