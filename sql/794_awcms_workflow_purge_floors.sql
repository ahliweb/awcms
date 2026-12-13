-- Issue #1818 / ADR-0185 slice S2 -- the RESTRICTIVE floors of the purge owner.
-- Forward-only.
--
-- ## Three independent layers, each failing differently (sql/252, sql/550, sql/610)
--
--   1. PRIVILEGE (sql/792): only the purge owner holds DELETE on the tree; the
--      REVOKEs of sql/252 and sql/301 stay for `awcms_app`, and `awcms_worker`
--      never held any.
--   2. TRIGGER (sql/793): any DELETE that is not the purge owner's, on a row of an
--      eligible instance, is refused, and every UPDATE of every role.
--   3. THIS FILE: a RESTRICTIVE per-row DELETE floor per table, TO the purge owner
--      only, ANDed with the tenant-isolation policy, so a later PERMISSIVE policy
--      cannot widen it. A row of an instance that is not eligible is INVISIBLE to
--      the owner's DELETE: the statement affects zero rows, it does not raise.
--
-- Each floor asks `awcms_workflow_instance_purge_eligible` about the INSTANCE the
-- row hangs off (decisions and seats reach it through their task), so the three
-- layers share one definition of "may go" and cannot drift.
--
-- ## The tombstone
--
-- The owner may INSERT a tombstone only for an instance that NO LONGER EXISTS in
-- its tenant: a tombstone for a live instance would claim a destruction that did
-- not happen. (It cannot say anything true about an instance it invents; the
-- definer function writes the real ones, and the digest is the proof.)

DROP POLICY IF EXISTS awcms_workflow_instances_purge_floor
  ON awcms_workflow_instances;
CREATE POLICY awcms_workflow_instances_purge_floor
  ON awcms_workflow_instances AS RESTRICTIVE FOR DELETE
  TO awcms_workflow_purge_owner
  USING (awcms_workflow_instance_purge_eligible(tenant_id, id));

DROP POLICY IF EXISTS awcms_workflow_tasks_purge_floor
  ON awcms_workflow_tasks;
CREATE POLICY awcms_workflow_tasks_purge_floor
  ON awcms_workflow_tasks AS RESTRICTIVE FOR DELETE
  TO awcms_workflow_purge_owner
  USING (awcms_workflow_instance_purge_eligible(tenant_id, workflow_instance_id));

DROP POLICY IF EXISTS awcms_workflow_join_arrivals_purge_floor
  ON awcms_workflow_join_arrivals;
CREATE POLICY awcms_workflow_join_arrivals_purge_floor
  ON awcms_workflow_join_arrivals AS RESTRICTIVE FOR DELETE
  TO awcms_workflow_purge_owner
  USING (awcms_workflow_instance_purge_eligible(tenant_id, workflow_instance_id));

DROP POLICY IF EXISTS awcms_workflow_task_assignments_purge_floor
  ON awcms_workflow_task_assignments;
CREATE POLICY awcms_workflow_task_assignments_purge_floor
  ON awcms_workflow_task_assignments AS RESTRICTIVE FOR DELETE
  TO awcms_workflow_purge_owner
  USING (awcms_workflow_instance_purge_eligible(
    tenant_id,
    (SELECT t.workflow_instance_id FROM awcms_workflow_tasks t
     WHERE t.id = awcms_workflow_task_assignments.workflow_task_id
       AND t.tenant_id = awcms_workflow_task_assignments.tenant_id)));

DROP POLICY IF EXISTS awcms_workflow_decisions_purge_floor
  ON awcms_workflow_decisions;
CREATE POLICY awcms_workflow_decisions_purge_floor
  ON awcms_workflow_decisions AS RESTRICTIVE FOR DELETE
  TO awcms_workflow_purge_owner
  USING (awcms_workflow_instance_purge_eligible(
    tenant_id,
    (SELECT t.workflow_instance_id FROM awcms_workflow_tasks t
     WHERE t.id = awcms_workflow_decisions.workflow_task_id
       AND t.tenant_id = awcms_workflow_decisions.tenant_id)));

DROP POLICY IF EXISTS awcms_workflow_purge_tombstones_owner_floor
  ON awcms_workflow_purge_tombstones;
CREATE POLICY awcms_workflow_purge_tombstones_owner_floor
  ON awcms_workflow_purge_tombstones AS RESTRICTIVE FOR INSERT
  TO awcms_workflow_purge_owner
  WITH CHECK (NOT EXISTS (
    SELECT 1 FROM awcms_workflow_instances i
    WHERE i.tenant_id = awcms_workflow_purge_tombstones.tenant_id
      AND i.id = awcms_workflow_purge_tombstones.instance_id));
