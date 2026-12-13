-- Issue #1818 / ADR-0185 slice S1 (expand) -- the tombstone a purged workflow
-- instance leaves behind. Forward-only. Nothing in this slice deletes anything,
-- and nothing writes this table yet: the one writer is the S2 definer function.
--
-- ## What it proves
--
-- "A record with this digest existed, was this resource's approval, finished on
-- this date, and was destroyed by policy on that date." It is the one provable
-- statement left for a dispute that arrives after the retention window.
--
-- It holds NO free text, no `facts`, no reason and no person: the resource
-- binding (a business id), the final status, the clock, the number of rows that
-- went with the instance, and a SHA-256 digest over the canonical text of the
-- decision rows (decision, deciding user id, on-behalf-of id, instant, in id
-- order). The digest is of identifiers, not of anything a person typed.
--
-- ## Append-only, two layers, and sealed against the runtime
--
--   * PRIVILEGE: `awcms_app` keeps SELECT (an administrator may read the
--     tenant's own tombstones, FORCE RLS isolates them) and loses INSERT,
--     UPDATE, DELETE and TRUNCATE; `awcms_worker` holds nothing;
--   * TRIGGER: UPDATE and DELETE are refused for every role, the table owner
--     included (TRUNCATE is covered by the privilege only, the sql/169
--     convention). A tenant purge by an operator runs as a superuser with
--     `SET LOCAL session_replication_role = replica`, as everywhere in this repo.
--
-- It is kept without a purge of its own. The one writer will be granted INSERT
-- by the slice that creates it (S2), column by column.

CREATE TABLE IF NOT EXISTS awcms_workflow_purge_tombstones (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES awcms_tenants (id),
  instance_id uuid NOT NULL,
  resource_type text NOT NULL,
  resource_id text NOT NULL,
  final_status text NOT NULL,
  completed_at timestamptz NOT NULL,
  -- True when `completed_at` is the legacy `updated_at` of an instance that
  -- finished before sql/755: application-supplied and unverifiable (ADR-0185 s3).
  completed_at_legacy boolean NOT NULL,
  decisions_count integer NOT NULL,
  assignments_count integer NOT NULL,
  join_arrivals_count integer NOT NULL,
  tasks_count integer NOT NULL,
  decisions_digest text NOT NULL,
  purged_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT awcms_workflow_purge_tombstones_instance_key
    UNIQUE (tenant_id, instance_id),
  CONSTRAINT awcms_workflow_purge_tombstones_status_check
    CHECK (final_status IN ('approved', 'rejected', 'cancelled')),
  CONSTRAINT awcms_workflow_purge_tombstones_counts_check
    CHECK (decisions_count >= 0 AND assignments_count >= 0
           AND join_arrivals_count >= 0 AND tasks_count >= 0),
  CONSTRAINT awcms_workflow_purge_tombstones_digest_check
    CHECK (decisions_digest ~ '^[0-9a-f]{64}$'),
  CONSTRAINT awcms_workflow_purge_tombstones_resource_check
    CHECK (char_length(resource_type) BETWEEN 1 AND 100
           AND char_length(resource_id) BETWEEN 1 AND 200)
);

COMMENT ON TABLE awcms_workflow_purge_tombstones IS
  'Issue #1818, ADR-0185 section 7. One row per purged workflow instance: resource binding, final status, completion clock, child row counts and a SHA-256 digest of the decision rows. No free text, no person. Append-only (privilege + trigger), kept without a purge; written only by the S2 definer function.';

CREATE INDEX IF NOT EXISTS awcms_workflow_purge_tombstones_age_idx
  ON awcms_workflow_purge_tombstones (tenant_id, purged_at, id);

ALTER TABLE awcms_workflow_purge_tombstones ENABLE ROW LEVEL SECURITY;
ALTER TABLE awcms_workflow_purge_tombstones FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS awcms_workflow_purge_tombstones_tenant_isolation
  ON awcms_workflow_purge_tombstones;
CREATE POLICY awcms_workflow_purge_tombstones_tenant_isolation
  ON awcms_workflow_purge_tombstones
  USING (tenant_id = current_setting('app.current_tenant_id')::uuid);

CREATE OR REPLACE FUNCTION awcms_workflow_purge_tombstones_reject_change()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION
    'awcms_workflow: awcms_workflow_purge_tombstones is append-only; % is not allowed',
    TG_OP
    USING ERRCODE = '55000';
END;
$$;

DROP TRIGGER IF EXISTS awcms_workflow_purge_tombstones_no_update
  ON awcms_workflow_purge_tombstones;
CREATE TRIGGER awcms_workflow_purge_tombstones_no_update
  BEFORE UPDATE ON awcms_workflow_purge_tombstones
  FOR EACH ROW EXECUTE FUNCTION awcms_workflow_purge_tombstones_reject_change();

DROP TRIGGER IF EXISTS awcms_workflow_purge_tombstones_no_delete
  ON awcms_workflow_purge_tombstones;
CREATE TRIGGER awcms_workflow_purge_tombstones_no_delete
  BEFORE DELETE ON awcms_workflow_purge_tombstones
  FOR EACH ROW EXECUTE FUNCTION awcms_workflow_purge_tombstones_reject_change();

-- sql/019 default privileges gave awcms_app full DML on this new table.
REVOKE ALL ON awcms_workflow_purge_tombstones FROM PUBLIC;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER
  ON awcms_workflow_purge_tombstones FROM awcms_app;
REVOKE ALL ON awcms_workflow_purge_tombstones FROM awcms_worker;
