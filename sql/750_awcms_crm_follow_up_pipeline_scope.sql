-- crm_follow_up -- a task and a stop signal carry the pipeline of their lead,
-- stamped by the database and set once (Issue #1813, ADR-0183 section 1 and 7).
-- Forward-only: `sql/369`, `sql/466` are applied and are NOT edited.
--
-- ## Why
--
-- ADR-0181 confines every lead to the business scope of its pipeline, but a
-- follow-up task holds only an opaque `lead_id` (no foreign key, on purpose),
-- so a person confined to one brand could still list, open, close and stop the
-- follow-up work of every other brand's leads. A list cannot be filtered by a
-- scope the row does not know, and the module must not read `crm_leads` tables
-- on every request, so the lead's PIPELINE id (an immutable fact: `sql/344`
-- makes a lead's pipeline immutable and `sql/740` makes the pipeline's scope
-- immutable once a lead references it) is copied onto the row. The scope PAIR is
-- never copied; it is resolved from the pipeline catalogue at read time.
--
-- ## Who writes the stamp: the database, not the caller
--
-- The consumer runs as `awcms_worker`, which holds NOTHING on the `crm_leads`
-- tables, and the events `lead.assigned`, `lead.converted`, `lead.lost` and
-- `lead.merged` carry no pipeline id. So the stamp is derived by a BEFORE
-- INSERT trigger from the lead itself, which means that EVERY insert path
-- (today's consumer and staff stop route, and any later writer such as the
-- `inbound_event` stop source of ADR-0187) is stamped without having to
-- remember to do it, and a value a caller supplies that differs from the lead's
-- pipeline is refused (it cannot be forged). A lead that does not exist (it was
-- purged, or never existed in this tenant) leaves the stamp NULL: "pipeline
-- unknown", invisible to every confined caller and visible to tenant-wide ones.
--
-- ## Set once, for EVERY role
--
-- After the insert the stamp can change only `NULL -> the lead's pipeline`. A
-- trigger, unlike a REVOKE, binds the table owner as well. The trigger function
-- is SECURITY DEFINER (the worker may not read leads), owned by the dedicated
-- NOLOGIN role `awcms_crm_follow_up_stamper` (column SELECT of three columns of
-- `awcms_crm_leads`, nothing else), with `search_path` pinned to
-- `public, pg_temp`, takes no argument and reads exactly one column of one
-- row through an explicit `tenant_id` predicate; a trigger function cannot be
-- called as a function, so nothing grants EXECUTE.
--
-- ## Stop signals stay append-only
--
-- `sql/369` made the table append-only with one trigger that refuses every
-- UPDATE and DELETE. The only UPDATE that may now pass is the stamp of a row
-- whose stamp was NULL, and only to the lead's own pipeline (a later re-stamp of
-- a row whose lead became resolvable). `awcms_app` has no UPDATE grant on the
-- table and `awcms_worker` none either; this is the owner-binding backstop.
--
-- ## Backfill
--
-- Existing rows get the stamp from `awcms_crm_leads` by lead id. Rows whose lead
-- is gone stay NULL (confined-invisible, ADR-0183 section 1). It covers every
-- `source` of a stop signal (`staff`, `lead_event` and any other the table
-- allows) and every task, closed or not. It reports the counts and never fails
-- on them. The statements lift FORCE RLS on the tables they touch and the
-- closed-task update guard for ONE statement each and restore both at once, the
-- `sql/466` precedent for a conservative one-off backfill.
--
-- ## A write under another tenant's context, or none
--
-- The stamp is resolved only when the session's `app.current_tenant_id` equals
-- the row's tenant. Otherwise (a superuser fixture, a repair script) the lead is
-- not read and the stamp stays NULL, fail-closed, without catching any error.
--
-- ## Notification suppression reason
--
-- `scope_lost` joins the closed `settle_reason` set (ADR-0183 section 2): a
-- notice to a recipient who no longer covers the task's scope is suppressed,
-- not sent. The dispatcher change that writes it is a later slice; widening a
-- CHECK is forward-only and cheap, and the column stays closed.

-- The owner of the stamp function: a dedicated NOLOGIN, memberless role that
-- holds a column SELECT of exactly the three columns the body reads and nothing
-- else (no payroll or any other relation: `payroll:catalog-boundary:check`
-- refuses a SECURITY DEFINER function owned by a role that can reach one). It is
-- not the table owner, so the tenant-isolation policy of `awcms_crm_leads`
-- applies to it, and the body reads only under a matching tenant context. The
-- `sql/200` pattern.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = 'awcms_crm_follow_up_stamper'
  ) THEN
    CREATE ROLE awcms_crm_follow_up_stamper
      NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
END
$$;

GRANT USAGE ON SCHEMA public TO awcms_crm_follow_up_stamper;
GRANT SELECT (tenant_id, id, pipeline_id)
  ON awcms_crm_leads TO awcms_crm_follow_up_stamper;

ALTER TABLE awcms_crm_follow_up_tasks
  ADD COLUMN IF NOT EXISTS pipeline_id uuid;

ALTER TABLE awcms_crm_follow_up_stop_signals
  ADD COLUMN IF NOT EXISTS pipeline_id uuid;

-- The lead's pipeline: the stamp on INSERT (NULL or equal to the lead's), and a
-- later `NULL -> lead's pipeline` only.
CREATE OR REPLACE FUNCTION awcms_crm_follow_up_pipeline_stamp()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_pipeline uuid;
  v_context text := nullif(current_setting('app.current_tenant_id', true), '');
BEGIN
  -- The lead is resolved ONLY under the writer's own tenant context: the
  -- function owner is subject to FORCE RLS like every role, and a row of one
  -- tenant must never be stamped from a read made under another's (or none).
  -- A write without a matching context (a superuser fixture or repair script)
  -- cannot resolve the lead and leaves the stamp NULL, "pipeline unknown",
  -- fail-closed, WITHOUT issuing the read, so no error has to be swallowed.
  IF v_context IS NOT NULL AND v_context::uuid = NEW.tenant_id THEN
    SELECT l.pipeline_id
      INTO v_pipeline
      FROM awcms_crm_leads l
     WHERE l.tenant_id = NEW.tenant_id
       AND l.id = NEW.lead_id;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.pipeline_id IS NOT NULL
       AND NEW.pipeline_id IS DISTINCT FROM v_pipeline THEN
      RAISE EXCEPTION 'awcms_crm_follow_up: the pipeline of a row is the pipeline of its lead and is not supplied by the writer'
        USING ERRCODE = '23514';
    END IF;

    NEW.pipeline_id := v_pipeline;

    RETURN NEW;
  END IF;

  IF NEW.pipeline_id IS NOT DISTINCT FROM OLD.pipeline_id THEN
    RETURN NEW;
  END IF;

  IF OLD.pipeline_id IS NULL
     AND NEW.pipeline_id IS NOT NULL
     AND NEW.pipeline_id = v_pipeline THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'awcms_crm_follow_up: the pipeline of a row is set once, to the pipeline of its lead'
    USING ERRCODE = '23514';
END;
$function$;

REVOKE ALL ON FUNCTION awcms_crm_follow_up_pipeline_stamp() FROM PUBLIC;

-- Reassign so SECURITY DEFINER really runs as that role (needs SUPERUSER at
-- migration time, an invariant this repository already demands).
ALTER FUNCTION awcms_crm_follow_up_pipeline_stamp()
  OWNER TO awcms_crm_follow_up_stamper;

CREATE TRIGGER awcms_crm_follow_up_tasks_pipeline_stamp
  BEFORE INSERT OR UPDATE OF pipeline_id ON awcms_crm_follow_up_tasks
  FOR EACH ROW EXECUTE FUNCTION awcms_crm_follow_up_pipeline_stamp();

CREATE TRIGGER awcms_crm_follow_up_stop_signals_pipeline_stamp
  BEFORE INSERT OR UPDATE OF pipeline_id ON awcms_crm_follow_up_stop_signals
  FOR EACH ROW EXECUTE FUNCTION awcms_crm_follow_up_pipeline_stamp();

-- Stop signals: append-only EXCEPT the stamp (its own trigger judges the value).
CREATE OR REPLACE FUNCTION awcms_crm_follow_up_stop_signal_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $function$
BEGIN
  IF TG_OP = 'UPDATE'
     AND NEW.id = OLD.id
     AND NEW.tenant_id = OLD.tenant_id
     AND NEW.lead_id = OLD.lead_id
     AND NEW.kind = OLD.kind
     AND NEW.source = OLD.source
     AND NEW.source_event_id IS NOT DISTINCT FROM OLD.source_event_id
     AND NEW.recorded_by IS NOT DISTINCT FROM OLD.recorded_by
     AND NEW.occurred_at = OLD.occurred_at
     AND NEW.recorded_at = OLD.recorded_at THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION '% is append-only: rows are never changed or removed (only the pipeline stamp is set, once)', TG_TABLE_NAME
    USING ERRCODE = '23514';
END;
$function$;

DROP TRIGGER IF EXISTS awcms_crm_follow_up_stop_signals_immutable
  ON awcms_crm_follow_up_stop_signals;

CREATE TRIGGER awcms_crm_follow_up_stop_signals_immutable
  BEFORE UPDATE OR DELETE ON awcms_crm_follow_up_stop_signals
  FOR EACH ROW EXECUTE FUNCTION awcms_crm_follow_up_stop_signal_guard();

-- Backfill ------------------------------------------------------------------
ALTER TABLE awcms_crm_leads NO FORCE ROW LEVEL SECURITY;
ALTER TABLE awcms_crm_follow_up_tasks NO FORCE ROW LEVEL SECURITY;
ALTER TABLE awcms_crm_follow_up_stop_signals NO FORCE ROW LEVEL SECURITY;
ALTER TABLE awcms_crm_follow_up_tasks
  DISABLE TRIGGER awcms_crm_follow_up_tasks_update_guard;
-- The stamp triggers resolve the lead only under a matching tenant context, and
-- a migration has none: the backfill reads the leads itself, from the same
-- column, so the stamp triggers are off for it and back on right after.
ALTER TABLE awcms_crm_follow_up_tasks
  DISABLE TRIGGER awcms_crm_follow_up_tasks_pipeline_stamp;
ALTER TABLE awcms_crm_follow_up_stop_signals
  DISABLE TRIGGER awcms_crm_follow_up_stop_signals_pipeline_stamp;

DO $backfill$
DECLARE
  v_tasks_filled integer;
  v_tasks_null integer;
  v_signals_filled integer;
  v_signals_null integer;
BEGIN
  UPDATE awcms_crm_follow_up_tasks t
     SET pipeline_id = l.pipeline_id
    FROM awcms_crm_leads l
   WHERE l.tenant_id = t.tenant_id
     AND l.id = t.lead_id
     AND t.pipeline_id IS NULL;
  GET DIAGNOSTICS v_tasks_filled = ROW_COUNT;

  UPDATE awcms_crm_follow_up_stop_signals s
     SET pipeline_id = l.pipeline_id
    FROM awcms_crm_leads l
   WHERE l.tenant_id = s.tenant_id
     AND l.id = s.lead_id
     AND s.pipeline_id IS NULL;
  GET DIAGNOSTICS v_signals_filled = ROW_COUNT;

  SELECT count(*) INTO v_tasks_null
    FROM awcms_crm_follow_up_tasks WHERE pipeline_id IS NULL;
  SELECT count(*) INTO v_signals_null
    FROM awcms_crm_follow_up_stop_signals WHERE pipeline_id IS NULL;

  RAISE NOTICE 'sql/750 backfill: tasks stamped %, left NULL (lead gone) %; stop signals stamped %, left NULL (lead gone) %',
    v_tasks_filled, v_tasks_null, v_signals_filled, v_signals_null;
END;
$backfill$;

ALTER TABLE awcms_crm_follow_up_tasks
  ENABLE TRIGGER awcms_crm_follow_up_tasks_update_guard;
ALTER TABLE awcms_crm_follow_up_tasks
  ENABLE TRIGGER awcms_crm_follow_up_tasks_pipeline_stamp;
ALTER TABLE awcms_crm_follow_up_stop_signals
  ENABLE TRIGGER awcms_crm_follow_up_stop_signals_pipeline_stamp;
ALTER TABLE awcms_crm_follow_up_stop_signals FORCE ROW LEVEL SECURITY;
ALTER TABLE awcms_crm_follow_up_tasks FORCE ROW LEVEL SECURITY;
ALTER TABLE awcms_crm_leads FORCE ROW LEVEL SECURITY;

-- The closed set of reasons a notice is cancelled or suppressed, plus `scope_lost`.
ALTER TABLE awcms_crm_follow_up_notifications
  DROP CONSTRAINT IF EXISTS awcms_crm_follow_up_notifications_reason_check;

ALTER TABLE awcms_crm_follow_up_notifications
  ADD CONSTRAINT awcms_crm_follow_up_notifications_reason_check
  CHECK (
    (status IN ('pending', 'enqueued') AND settle_reason IS NULL)
    OR (status IN ('cancelled', 'suppressed')
        AND settle_reason IN ('task_closed', 'lead_stopped',
                              'recipient_inactive', 'recipient_changed',
                              'calendar_unschedulable', 'not_queued',
                              'scope_lost'))
  );

COMMENT ON COLUMN awcms_crm_follow_up_tasks.pipeline_id IS
  'Issue #1813 / ADR-0183 -- the pipeline of the task''s lead, stamped by trigger and set once. NULL = pipeline unknown (the lead is gone): invisible to confined callers. The business scope is resolved from the pipeline catalogue, never copied.';
COMMENT ON COLUMN awcms_crm_follow_up_stop_signals.pipeline_id IS
  'Issue #1813 / ADR-0183 -- the pipeline of the signal''s lead, stamped by trigger and set once. NULL = pipeline unknown (the lead is gone): invisible to confined callers.';
