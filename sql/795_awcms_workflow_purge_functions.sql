-- Issue #1818 / ADR-0185 slice S2 -- the two definer functions of the workflow
-- purge. Forward-only. No job calls them yet (S3); `awcms_workflow_purge` holds
-- EXECUTE on exactly these two and no table privilege.
--
-- ## awcms_workflow_purge_candidates(tenant, limit)
--
-- Ids and the clock they were ordered by (an instant, no person, no text), so
-- the login role never needs SELECT on a workflow table. Filters IN
-- SQL only instances that CAN be purged (`awcms_workflow_instance_purge_eligible`,
-- the one definition), so a held instance (referenced, under a floor, under a
-- legal hold) does not occupy the batch, and orders by the completion instant
-- ascending, then id, so the oldest is always reached first and a batch limit can
-- never starve a row. A candidate id is a HINT: the purge function never trusts it.
-- An instance whose resource binding is too long for its tombstone (the columns
-- of sql/757 are bounded, the instance's are not) is never proposed: purging it
-- raises, and a batch that kept proposing it would be starved by it.
--
-- ## awcms_workflow_purge_instance(tenant, instance)
--
-- ONE terminal instance and everything that hangs off it, in one transaction, in
-- dependency order: decisions, seats, join arrivals, tasks, then the instance, and
-- the tombstone. It
--   * fails closed (42501) unless the tenant argument is the transaction tenant;
--   * re-evaluates eligibility on the database clock INSIDE the call; an instance
--     that is pending, too young, held, referenced, of another tenant or unknown
--     answers the SAME way: `purged = false` and four zeros, never an error that
--     tells the caller which of those it was;
--   * serialises concurrent purges of one instance with an advisory lock (a row
--     lock `FOR UPDATE` needs an UPDATE privilege, which the role must not hold);
--   * looks at the referencers once more right before the instance delete. That
--     narrows the window; it does NOT close it, and it is not what closes it. A
--     referencing row committed by ANOTHER session after the look is caught by
--     (1) the BEFORE DELETE guard of the instance (sql/793), which fires after
--     the delete has waited for the row lock the referencing INSERT took and
--     re-evaluates eligibility on a fresh snapshot, and (2) since sql/796 the OMES
--     keys are NO ACTION like HR's, so the foreign key refuses the delete (23503)
--     instead of nulling the column. Both abort the whole purge;
--   * writes the tombstone with a SHA-256 digest over the canonical text of the
--     decision rows it deleted (decision, deciding user id, on-behalf-of id,
--     instant, in id order), taken from the DELETE's own RETURNING so it is the
--     rows that went, nothing else;
--   * raises, rolling back the whole tree, if any step does not delete exactly
--     what it expected (a floor that hid a row, a foreign key that refused).
-- It emits no domain event and no audit row: the per-instance record is the
-- tombstone (ADR-0185 section 10).
--
-- Both are SECURITY DEFINER owned by `awcms_workflow_purge_owner`, pinned search
-- path, `REVOKE ALL ... FROM PUBLIC`. Their bodies are pinned EXACTLY by
-- `security:readiness`.

CREATE OR REPLACE FUNCTION awcms_workflow_purge_candidates(
  p_tenant_id uuid,
  p_limit integer
)
RETURNS TABLE (instance_id uuid, completed_at timestamptz)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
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

  IF p_limit IS NULL OR p_limit < 1 THEN
    p_limit := 1;
  ELSIF p_limit > 1000 THEN
    p_limit := 1000;
  END IF;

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
END;
$function$;

COMMENT ON FUNCTION awcms_workflow_purge_candidates(uuid, integer) IS
  'Issue #1818, ADR-0185 section 2. Ids (and the completion instant they are ordered by) of the finished instances of the transaction tenant that awcms_workflow_instance_purge_eligible says may go, oldest completion first, at most p_limit (clamped to 1..1000). Read only; refuses any tenant but the transaction tenant. SECURITY DEFINER owned by awcms_workflow_purge_owner; EXECUTE for awcms_workflow_purge. A candidate is a hint: awcms_workflow_purge_instance re-evaluates.';

CREATE OR REPLACE FUNCTION awcms_workflow_purge_instance(
  p_tenant_id uuid,
  p_instance_id uuid
)
RETURNS TABLE (
  purged boolean,
  decisions_deleted integer,
  assignments_deleted integer,
  join_arrivals_deleted integer,
  tasks_deleted integer
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $function$
DECLARE
  v_context text := nullif(current_setting('app.current_tenant_id', true), '');
  v_resource_type text;
  v_resource_id text;
  v_status text;
  v_completed_at timestamptz;
  v_legacy boolean;
  v_decisions integer;
  v_digest text;
  v_assignments integer;
  v_joins integer;
  v_tasks integer;
  v_instances integer;
BEGIN
  -- Only the transaction's own tenant, checked HERE and not left to the row
  -- policies (they would answer "not found", which is a different thing to a
  -- caller than "you named the wrong tenant").
  IF v_context IS NULL OR v_context::uuid IS DISTINCT FROM p_tenant_id THEN
    RAISE EXCEPTION 'a workflow instance is purged only for the transaction tenant'
      USING ERRCODE = '42501';
  END IF;

  IF p_instance_id IS NULL THEN
    RETURN QUERY SELECT false, 0, 0, 0, 0;
    RETURN;
  END IF;

  PERFORM pg_advisory_xact_lock(
    hashtextextended('awcms_workflow_purge_instance:' || p_instance_id::text, 0)
  );

  SELECT i.resource_type, i.resource_id, i.status,
         COALESCE(i.completed_at, i.updated_at), i.completed_at IS NULL
    INTO v_resource_type, v_resource_id, v_status, v_completed_at, v_legacy
    FROM awcms_workflow_instances i
    WHERE i.tenant_id = p_tenant_id AND i.id = p_instance_id;

  -- Unknown, another tenant's, pending, too young, held, referenced: one answer.
  IF NOT FOUND
     OR NOT awcms_workflow_instance_purge_eligible(p_tenant_id, p_instance_id) THEN
    RETURN QUERY SELECT false, 0, 0, 0, 0;
    RETURN;
  END IF;

  WITH gone AS (
    DELETE FROM awcms_workflow_decisions d
    WHERE d.tenant_id = p_tenant_id
      AND d.workflow_task_id IN (
        SELECT t.id FROM awcms_workflow_tasks t
        WHERE t.tenant_id = p_tenant_id AND t.workflow_instance_id = p_instance_id)
    RETURNING d.id, d.decision, d.decided_by_tenant_user_id,
              d.on_behalf_of_tenant_user_id, d.created_at
  )
  SELECT count(*)::integer,
         encode(sha256(convert_to(COALESCE(string_agg(
           g.decision || '|' || g.decided_by_tenant_user_id::text || '|'
             || COALESCE(g.on_behalf_of_tenant_user_id::text, '') || '|'
             || to_char(g.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
           chr(10) ORDER BY g.id), ''), 'UTF8')), 'hex')
    INTO v_decisions, v_digest
    FROM gone g;

  WITH gone AS (
    DELETE FROM awcms_workflow_task_assignments a
    WHERE a.tenant_id = p_tenant_id
      AND a.workflow_task_id IN (
        SELECT t.id FROM awcms_workflow_tasks t
        WHERE t.tenant_id = p_tenant_id AND t.workflow_instance_id = p_instance_id)
    RETURNING 1
  )
  SELECT count(*)::integer INTO v_assignments FROM gone;

  WITH gone AS (
    DELETE FROM awcms_workflow_join_arrivals j
    WHERE j.tenant_id = p_tenant_id AND j.workflow_instance_id = p_instance_id
    RETURNING 1
  )
  SELECT count(*)::integer INTO v_joins FROM gone;

  WITH gone AS (
    DELETE FROM awcms_workflow_tasks t
    WHERE t.tenant_id = p_tenant_id AND t.workflow_instance_id = p_instance_id
    RETURNING 1
  )
  SELECT count(*)::integer INTO v_tasks FROM gone;

  -- A last look before the instance goes: something that began to point at it
  -- since the eligibility test above ends the purge with a clean error here
  -- rather than later. A row committed by another session AFTER this look is
  -- handled by the instance guard (sql/793) and the foreign keys (sql/796).
  IF awcms_workflow_instance_referenced(p_tenant_id, p_instance_id) THEN
    RAISE EXCEPTION 'a workflow instance began to be referenced while it was being purged'
      USING ERRCODE = '40001';
  END IF;

  WITH gone AS (
    DELETE FROM awcms_workflow_instances i
    WHERE i.tenant_id = p_tenant_id AND i.id = p_instance_id
    RETURNING 1
  )
  SELECT count(*)::integer INTO v_instances FROM gone;

  IF v_instances <> 1 THEN
    RAISE EXCEPTION 'the workflow instance was not deleted; the purge is rolled back'
      USING ERRCODE = '40001';
  END IF;

  INSERT INTO awcms_workflow_purge_tombstones
    (tenant_id, instance_id, resource_type, resource_id, final_status,
     completed_at, completed_at_legacy, decisions_count, assignments_count,
     join_arrivals_count, tasks_count, decisions_digest)
  VALUES
    (p_tenant_id, p_instance_id, v_resource_type, v_resource_id, v_status,
     v_completed_at, v_legacy, v_decisions, v_assignments, v_joins, v_tasks,
     v_digest);

  RETURN QUERY SELECT true, v_decisions, v_assignments, v_joins, v_tasks;
END;
$function$;

COMMENT ON FUNCTION awcms_workflow_purge_instance(uuid, uuid) IS
  'Issue #1818, ADR-0185 section 2. Deletes ONE finished workflow instance and its whole tree (decisions, seats, join arrivals, tasks, then the instance) in the transaction tenant, only when awcms_workflow_instance_purge_eligible says so on the database clock inside the call, writes the tombstone with a SHA-256 digest of the decision rows it deleted, and returns purged plus the four counts; any other instance answers purged = false and four zeros, the same way. Takes a tenant id and an instance id and nothing else. SECURITY DEFINER owned by awcms_workflow_purge_owner; EXECUTE for awcms_workflow_purge.';

REVOKE ALL ON FUNCTION awcms_workflow_purge_candidates(uuid, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION awcms_workflow_purge_instance(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION awcms_workflow_purge_candidates(uuid, integer)
  TO awcms_workflow_purge;
GRANT EXECUTE ON FUNCTION awcms_workflow_purge_instance(uuid, uuid)
  TO awcms_workflow_purge;

-- Reassign so SECURITY DEFINER really runs as the owner role (a superuser at
-- migration time, an invariant this repo already demands).
ALTER FUNCTION awcms_workflow_purge_candidates(uuid, integer)
  OWNER TO awcms_workflow_purge_owner;
ALTER FUNCTION awcms_workflow_purge_instance(uuid, uuid)
  OWNER TO awcms_workflow_purge_owner;

-- The eligibility functions of sql/759 are called by the delete triggers, the
-- floors and the two functions above, all as the purge owner; nobody else.
GRANT EXECUTE ON FUNCTION awcms_workflow_instance_referenced(uuid, uuid)
  TO awcms_workflow_purge_owner;
GRANT EXECUTE ON FUNCTION awcms_workflow_instance_purge_eligible(uuid, uuid)
  TO awcms_workflow_purge_owner;
