-- data_lifecycle -- the three append-only histories are archived and then
-- deleted (Issue #1397, owner decision of 2 January 2027; it replaces the
-- decision of 1 January 2027 to keep them forever, sql/1450). Forward-only; no
-- applied migration is edited and no row is changed here.
--
--   * awcms_business_scope_assignment_events: 730 days from occurred_at;
--   * awcms_tenant_status_transitions:        730 days from created_at;
--   * awcms_domain_event_replays:             180 days from created_at.
--
-- `bun run data-lifecycle:archive-purge` (role `awcms_worker`) writes the rows
-- to the archive, reads the artifact back, marks the rows (`archived_at`) and
-- deletes marked rows only, as sql/1320 does for subject requests. Current
-- state is never read from these tables: assignments live in
-- awcms_business_scope_assignments and the tenant status in awcms_tenants.
--
-- The application role keeps SELECT and INSERT. It already lost UPDATE and
-- DELETE on the assignment events in sql/409; the two others still held them
-- from sql/019 and lose them here, with no code that used them.
--
-- A replay row pins its two deliveries against
-- `domain-events:deliveries:purge`. Once the replay is archived and deleted, a
-- settled replay delivery can be purged. The dead-lettered original never is.
--
-- No explicit BEGIN/COMMIT: the migration runner wraps each file.

-- 1. The mark.
ALTER TABLE awcms_business_scope_assignment_events
  ADD COLUMN IF NOT EXISTS archived_at timestamptz;
ALTER TABLE awcms_tenant_status_transitions
  ADD COLUMN IF NOT EXISTS archived_at timestamptz;
ALTER TABLE awcms_domain_event_replays
  ADD COLUMN IF NOT EXISTS archived_at timestamptz;

COMMENT ON COLUMN awcms_business_scope_assignment_events.archived_at IS
  'When data-lifecycle:archive-purge wrote the row to the archive (Issue #1397). Only a marked row is purged.';
COMMENT ON COLUMN awcms_tenant_status_transitions.archived_at IS
  'When data-lifecycle:archive-purge wrote the row to the archive (Issue #1397). Only a marked row is purged.';
COMMENT ON COLUMN awcms_domain_event_replays.archived_at IS
  'When data-lifecycle:archive-purge wrote the row to the archive (Issue #1397). Only a marked row is purged.';

-- 2. The purge filters by tenant and orders by the cursor column. The two other
-- tables have such an index already (sql/092, sql/1450).
CREATE INDEX IF NOT EXISTS
  awcms_business_scope_assignment_events_tenant_occurred_idx
  ON awcms_business_scope_assignment_events (tenant_id, occurred_at);

-- 3. The grants. The archive copies whole rows, so the column-level SELECT of
-- sql/1450 gives way to a table SELECT. The worker may set the mark and nothing
-- else.
REVOKE SELECT (id, tenant_id, occurred_at)
  ON awcms_business_scope_assignment_events FROM awcms_worker;
REVOKE SELECT (id, tenant_id, created_at)
  ON awcms_tenant_status_transitions FROM awcms_worker;

GRANT SELECT, DELETE ON awcms_business_scope_assignment_events TO awcms_worker;
GRANT SELECT, DELETE ON awcms_tenant_status_transitions TO awcms_worker;
GRANT SELECT, DELETE ON awcms_domain_event_replays TO awcms_worker;

GRANT UPDATE (archived_at)
  ON awcms_business_scope_assignment_events TO awcms_worker;
GRANT UPDATE (archived_at) ON awcms_tenant_status_transitions TO awcms_worker;
GRANT UPDATE (archived_at) ON awcms_domain_event_replays TO awcms_worker;

REVOKE UPDATE, DELETE, TRUNCATE ON awcms_tenant_status_transitions FROM awcms_app;
REVOKE UPDATE, DELETE, TRUNCATE ON awcms_domain_event_replays FROM awcms_app;

-- 4. The application inserts history, so it must not insert a row that looks
-- archived: such a row would be deleted without a copy.
CREATE OR REPLACE FUNCTION awcms_history_archive_mark_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $function$
BEGIN
  IF current_user = 'awcms_app' AND NEW.archived_at IS NOT NULL THEN
    RAISE EXCEPTION 'only the archive job marks a history row as archived'
      USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS awcms_business_scope_assignment_events_archive_mark_guard
  ON awcms_business_scope_assignment_events;
CREATE TRIGGER awcms_business_scope_assignment_events_archive_mark_guard
  BEFORE INSERT OR UPDATE OF archived_at
  ON awcms_business_scope_assignment_events
  FOR EACH ROW EXECUTE FUNCTION awcms_history_archive_mark_guard();

DROP TRIGGER IF EXISTS awcms_tenant_status_transitions_archive_mark_guard
  ON awcms_tenant_status_transitions;
CREATE TRIGGER awcms_tenant_status_transitions_archive_mark_guard
  BEFORE INSERT OR UPDATE OF archived_at
  ON awcms_tenant_status_transitions
  FOR EACH ROW EXECUTE FUNCTION awcms_history_archive_mark_guard();

DROP TRIGGER IF EXISTS awcms_domain_event_replays_archive_mark_guard
  ON awcms_domain_event_replays;
CREATE TRIGGER awcms_domain_event_replays_archive_mark_guard
  BEFORE INSERT OR UPDATE OF archived_at
  ON awcms_domain_event_replays
  FOR EACH ROW EXECUTE FUNCTION awcms_history_archive_mark_guard();

-- 5. The floors: the worker never deletes a row that was not archived, or one
-- younger than its period. ANDed with tenant isolation.
DROP POLICY IF EXISTS
  awcms_business_scope_assignment_events_worker_retention_floor
  ON awcms_business_scope_assignment_events;
CREATE POLICY awcms_business_scope_assignment_events_worker_retention_floor
  ON awcms_business_scope_assignment_events AS RESTRICTIVE
  FOR DELETE TO awcms_worker
  USING (
    archived_at IS NOT NULL
    AND occurred_at < now() - interval '730 days'
  );

DROP POLICY IF EXISTS awcms_tenant_status_transitions_worker_retention_floor
  ON awcms_tenant_status_transitions;
CREATE POLICY awcms_tenant_status_transitions_worker_retention_floor
  ON awcms_tenant_status_transitions AS RESTRICTIVE
  FOR DELETE TO awcms_worker
  USING (
    archived_at IS NOT NULL
    AND created_at < now() - interval '730 days'
  );

DROP POLICY IF EXISTS awcms_domain_event_replays_worker_retention_floor
  ON awcms_domain_event_replays;
CREATE POLICY awcms_domain_event_replays_worker_retention_floor
  ON awcms_domain_event_replays AS RESTRICTIVE
  FOR DELETE TO awcms_worker
  USING (
    archived_at IS NOT NULL
    AND created_at < now() - interval '180 days'
  );
