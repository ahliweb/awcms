-- Issue #1818 / ADR-0185 slice S5 (the part that is not the owner's decision):
-- the dry-run breakdown that section 10 asks for and the S3 job could not give.
-- Forward-only; sql/947 and sql/956 are applied and are NOT edited.
--
-- The job role holds no table privilege, so the only way it can say WHY a finished
-- instance is still there is a third reviewed definer function, owned by the same
-- NOLOGIN role as the two purge functions, read only, EXECUTE for the job role
-- alone. It answers with COUNTS and nothing else: no id, no resource type or id,
-- no user, no hold descriptor. It refuses any tenant but the transaction tenant
-- (the pattern of the candidate functions), so a compromised job cannot read
-- another tenant's shape by naming it.
--
-- ## What the buckets mean
--
-- Instances: every finished instance (approved, rejected, cancelled) completed
-- more than 24 months ago falls in EXACTLY ONE of
--   * held by its resource_type floor (older than 24 months, younger than its floor),
--   * held by a referrer (past the floor, some referencing row still exists),
--   * held by a legal hold (past the floor, unreferenced, and the eligibility
--     function still says no: the only condition left is a hold, which includes
--     the 30-day grace after a release or an `ends_at` lapse),
--   * not tombstonable (eligible, but the poison-pill bounds of the candidate scan
--     exclude it, so a real run never proposes it),
--   * eligible (exactly what the candidate scan would propose).
-- Beside the exclusive buckets, four NON-exclusive counts say which referrer
-- holds how many of the referenced instances (one instance can be pointed at by
-- two kinds). The legal hold bucket is derived by asking
-- awcms_workflow_instance_purge_eligible, not by repeating the hold predicate, so
-- the report cannot drift from the rule the purge applies.
--
-- Delegations (section 8): every delegation that ended (revoked or reached its end)
-- more than 24 months ago falls in exactly one of cited by a surviving decision,
-- held by a legal hold, eligible. An open-ended, never-revoked delegation has no
-- end and is in none of them.

CREATE FUNCTION awcms_workflow_purge_dry_run_breakdown(p_tenant_id uuid)
RETURNS TABLE (
  instances_finished_past_24m bigint,
  instances_held_by_floor bigint,
  instances_held_by_referrer bigint,
  referrer_hr_attendance_correction bigint,
  referrer_procurement_document bigint,
  referrer_omes_operation_request bigint,
  referrer_omes_ai_egress_approval bigint,
  instances_held_by_legal_hold bigint,
  instances_not_tombstonable bigint,
  instances_eligible bigint,
  delegations_ended_past_24m bigint,
  delegations_cited_by_decision bigint,
  delegations_held_by_legal_hold bigint,
  delegations_eligible bigint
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

  RETURN QUERY
    WITH base AS (
      SELECT i.id,
             char_length(i.resource_type) BETWEEN 1 AND 100
               AND char_length(i.resource_id) BETWEEN 1 AND 200 AS tombstonable,
             COALESCE(i.completed_at, i.updated_at) < now() - make_interval(
               months => GREATEST(
                 24,
                 COALESCE(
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
        AND COALESCE(i.completed_at, i.updated_at) < now() - interval '24 months'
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
             (f.by_hr OR f.by_procurement OR f.by_omes_request OR f.by_omes_egress)
               AS referenced,
             CASE
               WHEN f.past_floor
                AND NOT (f.by_hr OR f.by_procurement
                         OR f.by_omes_request OR f.by_omes_egress)
               THEN awcms_workflow_instance_purge_eligible(p_tenant_id, f.id)
             END AS may_go
      FROM flagged f
    ), instance_counts AS (
      SELECT count(*) AS finished,
             count(*) FILTER (WHERE NOT d.past_floor) AS by_floor,
             count(*) FILTER (WHERE d.referenced) AS by_referrer,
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
        AND COALESCE(d.revoked_at, d.effective_to) < now() - interval '24 months'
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
    SELECT ic.finished, ic.by_floor, ic.by_referrer,
           ic.r_hr, ic.r_procurement, ic.r_omes_request, ic.r_omes_egress,
           ic.by_hold, ic.untomb, ic.eligible,
           dc.ended, dc.cited, dc.by_hold, dc.eligible
    FROM instance_counts ic CROSS JOIN delegation_counts dc;
END;
$function$;

COMMENT ON FUNCTION awcms_workflow_purge_dry_run_breakdown(uuid) IS
  'Issue #1818, ADR-0185 section 10. One row of COUNTS for the transaction tenant: finished instances older than 24 months split into held by the resource_type floor, held by a referrer (with the non-exclusive count per referrer kind), held by a legal hold (the 30-day grace included), not tombstonable and eligible; delegations ended more than 24 months ago split into cited by a surviving decision, held by a legal hold and eligible. No id, name or any other content. Read only; refuses any tenant but the transaction tenant. SECURITY DEFINER owned by awcms_workflow_purge_owner; EXECUTE for awcms_workflow_purge only. The legal hold bucket is derived through the eligibility functions, so it cannot drift from the rule the purge applies.';

REVOKE ALL ON FUNCTION awcms_workflow_purge_dry_run_breakdown(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION awcms_workflow_purge_dry_run_breakdown(uuid)
  TO awcms_workflow_purge;
ALTER FUNCTION awcms_workflow_purge_dry_run_breakdown(uuid)
  OWNER TO awcms_workflow_purge_owner;
