-- Issue #1818 / ADR-0185 slice S2 -- the delete exemptions. Forward-only;
-- `sql/252` and `sql/301` are applied and are NOT edited: the functions are
-- replaced with `CREATE OR REPLACE`, every other rule of theirs kept to the
-- letter, and the update path of #999 is NOT loosened at all (no role, the purge
-- owner included, may UPDATE a decision or a terminal instance).
--
-- ## The loosening is one branch, per function, and nothing else
--
--   * the decisions trigger refused UPDATE and DELETE unconditionally. It now
--     refuses UPDATE for everyone and DELETE for everyone EXCEPT
--     `current_user = 'awcms_workflow_purge_owner'` AND
--     `awcms_workflow_instance_purge_eligible(<tenant>, <instance of the row>)`;
--   * the instances guard: the same, for DELETE only;
--   * the shared delete guard of tasks, seats and join arrivals keeps its
--     exemption of the table owner and superusers and gains the same branch.
--
-- The exemption is a ROLE NAME plus a database predicate evaluated on the row at
-- the moment of the delete (the database clock, the floors, the referencers, the
-- holds), never a flag. The role test is a NESTED `IF`, so a role that is not the
-- purge owner never evaluates the predicate. Messages of the refusals are
-- unchanged: `tests/integration/workflow-approval-immutability.integration.test.ts`
-- and the engine-binding suite still read them.
--
-- TRUNCATE is covered by the privilege only (the sql/252 convention); the purge
-- owner holds none.

CREATE OR REPLACE FUNCTION awcms_workflow_decisions_reject_mutation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF current_user = 'awcms_workflow_purge_owner' THEN
      IF public.awcms_workflow_instance_purge_eligible(
           OLD.tenant_id,
           (SELECT t.workflow_instance_id
            FROM public.awcms_workflow_tasks t
            WHERE t.id = OLD.workflow_task_id AND t.tenant_id = OLD.tenant_id)
         ) THEN
        RETURN OLD;
      END IF;
    END IF;
  END IF;

  RAISE EXCEPTION
    'awcms_workflow: awcms_workflow_decisions is append-only; % is not allowed',
    TG_OP
    USING ERRCODE = '55000';
END;
$$;

CREATE OR REPLACE FUNCTION awcms_workflow_instances_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'pending'
       OR NEW.cancelled_at IS NOT NULL
       OR NEW.cancelled_by_tenant_user_id IS NOT NULL
       OR NEW.cancel_reason IS NOT NULL THEN
      RAISE EXCEPTION
        'awcms_workflow: WORKFLOW_INSTANCE_INSERT_STATUS: an instance is created pending and finishes only through the engine'
        USING ERRCODE = '55000';
    END IF;

    -- The engine starts an instance on the ACTIVE version of a live
    -- definition and pins that version. (Later retiring the definition does
    -- not touch instances already started: this runs on INSERT only.)
    IF NOT awcms_workflow_role_is_exempt(TG_RELID) AND NOT EXISTS (
         SELECT 1 FROM public.awcms_workflow_definitions d
         WHERE d.id = NEW.workflow_definition_id
           AND d.tenant_id = NEW.tenant_id
           AND d.lifecycle_status = 'active'
           AND d.deleted_at IS NULL
           AND d.version = NEW.workflow_definition_version) THEN
      RAISE EXCEPTION
        'awcms_workflow: WORKFLOW_INSTANCE_DEFINITION: an instance starts only on the active version of a live definition, pinning that version'
        USING ERRCODE = '55000';
    END IF;

    RETURN NEW;
  END IF;

  IF TG_OP = 'DELETE' THEN
    -- Issue #1818, ADR-0185: the ONE delete path. The purge owner, and only for
    -- an instance the eligibility function says may go.
    IF current_user = 'awcms_workflow_purge_owner' THEN
      IF public.awcms_workflow_instance_purge_eligible(OLD.tenant_id, OLD.id) THEN
        RETURN OLD;
      END IF;
    END IF;

    RAISE EXCEPTION
      'awcms_workflow: awcms_workflow_instances rows are never deleted (cancel instead)'
      USING ERRCODE = '55000';
  END IF;

  IF OLD.status IN ('approved', 'rejected', 'cancelled') THEN
    RAISE EXCEPTION
      'awcms_workflow: WORKFLOW_INSTANCE_TERMINAL: a % instance is final and cannot be updated',
      OLD.status
      USING ERRCODE = '55000';
  END IF;

  IF (NEW.id, NEW.tenant_id, NEW.workflow_definition_id,
      NEW.workflow_definition_version, NEW.resource_type, NEW.resource_id,
      NEW.requested_by_tenant_user_id, NEW.facts, NEW.created_at)
     IS DISTINCT FROM
     (OLD.id, OLD.tenant_id, OLD.workflow_definition_id,
      OLD.workflow_definition_version, OLD.resource_type, OLD.resource_id,
      OLD.requested_by_tenant_user_id, OLD.facts, OLD.created_at) THEN
    RAISE EXCEPTION
      'awcms_workflow: a workflow instance''s identity, requester, resource and facts are immutable'
      USING ERRCODE = '55000';
  END IF;

  IF NEW.status IS DISTINCT FROM 'cancelled'
     AND (NEW.cancelled_at IS NOT NULL
          OR NEW.cancelled_by_tenant_user_id IS NOT NULL
          OR NEW.cancel_reason IS NOT NULL) THEN
    RAISE EXCEPTION
      'awcms_workflow: cancel stamps may only be set together with status cancelled'
      USING ERRCODE = '55000';
  END IF;

  IF NEW.status IN ('approved', 'rejected')
     AND NOT awcms_workflow_instance_verdict_justified(OLD.id, NEW.status) THEN
    RAISE EXCEPTION
      'awcms_workflow: WORKFLOW_INSTANCE_VERDICT_UNJUSTIFIED: an instance reaches % only through the decisions of its completed tasks',
      NEW.status
      USING ERRCODE = '55000';
  END IF;

  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION awcms_workflow_reject_delete()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_instance uuid;
BEGIN
  IF awcms_workflow_role_is_exempt(TG_RELID) THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;

    RETURN NULL;
  END IF;

  -- Issue #1818, ADR-0185: the purge owner deletes the children of an instance
  -- it is purging, and only those.
  IF TG_OP = 'DELETE' THEN
    IF current_user = 'awcms_workflow_purge_owner' THEN
      IF TG_TABLE_NAME = 'awcms_workflow_task_assignments' THEN
        SELECT t.workflow_instance_id INTO v_instance
        FROM public.awcms_workflow_tasks t
        WHERE t.id = OLD.workflow_task_id AND t.tenant_id = OLD.tenant_id;
      ELSIF TG_TABLE_NAME IN ('awcms_workflow_tasks', 'awcms_workflow_join_arrivals') THEN
        v_instance := OLD.workflow_instance_id;
      END IF;

      IF v_instance IS NOT NULL
         AND public.awcms_workflow_instance_purge_eligible(OLD.tenant_id, v_instance) THEN
        RETURN OLD;
      END IF;
    END IF;
  END IF;

  RAISE EXCEPTION
    'awcms_workflow: % is never deleted or truncated by the runtime (retire by status)', TG_TABLE_NAME
    USING ERRCODE = '55000';
END;
$$;
