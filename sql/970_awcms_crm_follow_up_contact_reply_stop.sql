-- crm_follow_up -- stop a staff cadence automatically when the lead's linked
-- contact replies (Issue #1485 O2, ADR-0187 slice S1). Forward-only; `sql/369`
-- is applied and is NOT edited.
--
-- ## What this adds
--
--   1. `awcms_crm_follow_up_stop_signals.source_event_sequence`: the
--      `event_sequence` (the monotone INSERTION-order counter of
--      `awcms_domain_events`, sql/009: an identity, assigned when the row is
--      inserted and visible when its transaction COMMITS) of the inbound event
--      that caused the stop. NEVER a clock: `now()` is the instant a
--      transaction STARTED and a provider timestamp is the provider's, and
--      neither orders two events. Insertion order is not commit order: two
--      transactions that overlap can commit in the reverse of their sequence.
--      The window is the duration of the appending transactions (milliseconds
--      for the inbox and lead writers), and it only matters for a reply and a
--      cadence-opening lead event that land inside it; ADR-0077 records the
--      same property for the sync cursor.
--   2. `awcms_crm_follow_up_tasks.source_event_sequence`: the same counter for
--      the lead event that CREATED the task, set once at INSERT. The EARLIEST of
--      a lead's tasks marks the START OF ITS CADENCE.
--   3. A third stop source, `inbound_event`, in the source CHECK. Allowed only
--      for kind `reply_received` (S3 widens it to the consent kinds), with a
--      source event id, a sequence and no staff author. The `lead_event` and
--      `staff` branches now REFUSE a sequence, so the column cannot be used to
--      smuggle an ordering into a stop that never had one.
--   4. The event-keyed unique index gains `lead_id`: one inbound event may name
--      several leads and writes one row per lead (ADR-0187 section 5).
--   5. The task insert guard learns the ordering rule (below).
--   6. Two COLUMN-level SELECT grants for `awcms_worker`, so the consumer's
--      read of "which leads are linked to this contact" (the `CrmLeadPort`
--      adapter, ids only) works under the dispatcher's own role.
--
-- ## The ordering rule (owner decision 8 Dec 2026): permanent from the start
-- ## of the cadence
--
-- The START of a lead's cadence is the smallest `source_event_sequence` among
-- its tasks, including a task about to be inserted. It is derived, not stored:
-- a task's sequence is stamped at INSERT, a trigger refuses any later change,
-- and only the dispatcher role (which also writes the stop) can add a task, so
-- the value is not one a restricted caller can move later; the retention purge
-- removes only CLOSED tasks a full window after they closed, and a stop blocks
-- every later task, so the tasks that remain are never later than the stop.
-- UNKNOWN (no task yet, or any task without a sequence) is treated as "the stop
-- applies": fail closed.
--
-- A stop APPLIES to a lead when ANY of these holds:
--   * the stop has no sequence (a lead-event stop or a staff stop: always);
--   * the cadence start is unknown;
--   * the stop's sequence is GREATER than the cadence start.
-- Once it applies it applies to EVERY task of the lead and to every later
-- trigger event (a stop is permanent, aligned with the staff stop). A reply
-- ordered BEFORE the cadence start (the message that created the lead) never
-- applies, and when the start is already known the application does not write a
-- row or an audit for it at all (`awcms_crm_follow_up_reply_precedes_cadence`).
-- If the reply was processed before the start was known, its row exists and is
-- inert: the predicate ignores it.
--
-- ONE predicate, in the database: `awcms_crm_follow_up_stop_applies` is what the
-- task insert guard calls and what the application calls (the creation check,
-- the dispatch re-check and the simulation), so there are not two copies to
-- drift apart.
--
-- ## Grants
--
-- `awcms_worker` already holds SELECT and INSERT on the stop signals and
-- SELECT, INSERT and UPDATE on the tasks; the new columns ride on those. The
-- two column-level grants below are READ-only and name only the columns the
-- port's lookup needs:
--   * awcms_contact_link_evidence (lead_id, channel_account_id, contact_ref,
--     revoked_at, erased_at) -- never the method, the provenance, the author.
--   * awcms_crm_leads (tenant_id, id, status, deleted_at) -- never a name, a
--     contact point, an owner or a stage.
-- Both tables stay FORCE RLS; the worker reads only the tenant context it was
-- given.
--
-- Applied migrations are immutable; this file is new.

ALTER TABLE awcms_crm_follow_up_stop_signals
  ADD COLUMN IF NOT EXISTS source_event_sequence bigint;

ALTER TABLE awcms_crm_follow_up_tasks
  ADD COLUMN IF NOT EXISTS source_event_sequence bigint;

ALTER TABLE awcms_crm_follow_up_stop_signals
  DROP CONSTRAINT IF EXISTS awcms_crm_follow_up_stop_signals_source_check;

ALTER TABLE awcms_crm_follow_up_stop_signals
  ADD CONSTRAINT awcms_crm_follow_up_stop_signals_source_check
    CHECK (
      (source = 'lead_event' AND source_event_id IS NOT NULL
       AND recorded_by IS NULL AND source_event_sequence IS NULL
       AND kind IN ('converted', 'lost', 'merged'))
      OR (source = 'staff' AND source_event_id IS NULL
          AND recorded_by IS NOT NULL AND source_event_sequence IS NULL)
      OR (source = 'inbound_event' AND source_event_id IS NOT NULL
          AND recorded_by IS NULL
          AND source_event_sequence IS NOT NULL AND source_event_sequence > 0
          AND kind = 'reply_received')
    );

CREATE UNIQUE INDEX IF NOT EXISTS awcms_crm_follow_up_stop_signals_event_lead_key
  ON awcms_crm_follow_up_stop_signals (tenant_id, source_event_id, kind, lead_id)
  WHERE source_event_id IS NOT NULL;

DROP INDEX IF EXISTS awcms_crm_follow_up_stop_signals_event_key;

-- The cadence start of a lead (see the header): the smallest sequence among its
-- tasks and an optional candidate task; NULL when unknown (no task, or one
-- without a sequence).
CREATE OR REPLACE FUNCTION awcms_crm_follow_up_cadence_start(
  p_tenant_id uuid,
  p_lead_id uuid,
  p_has_candidate boolean,
  p_candidate bigint
)
RETURNS bigint
LANGUAGE sql
STABLE
SET search_path = public, pg_temp
AS $function$
  SELECT CASE WHEN count(*) = 0 OR bool_or(x.seq IS NULL) THEN NULL
              ELSE min(x.seq) END
  FROM (
    SELECT t.source_event_sequence AS seq
      FROM awcms_crm_follow_up_tasks t
     WHERE t.tenant_id = p_tenant_id AND t.lead_id = p_lead_id
    UNION ALL
    SELECT p_candidate WHERE p_has_candidate
  ) x
$function$;

-- THE predicate: does some stop of this lead apply (see the header)? With a
-- candidate it answers for a task about to be inserted (its own sequence joins
-- the cadence start); without one, for the tasks that exist.
CREATE OR REPLACE FUNCTION awcms_crm_follow_up_stop_applies(
  p_tenant_id uuid,
  p_lead_id uuid,
  p_has_candidate boolean,
  p_candidate bigint
)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = public, pg_temp
AS $function$
  SELECT EXISTS (
    SELECT 1 FROM awcms_crm_follow_up_stop_signals s
     WHERE s.tenant_id = p_tenant_id AND s.lead_id = p_lead_id
       AND (s.source_event_sequence IS NULL
            OR awcms_crm_follow_up_cadence_start(
                 p_tenant_id, p_lead_id, p_has_candidate, p_candidate) IS NULL
            OR s.source_event_sequence >
               awcms_crm_follow_up_cadence_start(
                 p_tenant_id, p_lead_id, p_has_candidate, p_candidate))
  )
$function$;

-- Is a reply with this sequence ordered BEFORE the lead's cadence began? (False
-- when the start is unknown.) Such a reply is not recorded at all.
CREATE OR REPLACE FUNCTION awcms_crm_follow_up_reply_precedes_cadence(
  p_tenant_id uuid,
  p_lead_id uuid,
  p_sequence bigint
)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = public, pg_temp
AS $function$
  SELECT COALESCE(
    p_sequence < awcms_crm_follow_up_cadence_start(
      p_tenant_id, p_lead_id, false, NULL), false)
$function$;

REVOKE ALL ON FUNCTION awcms_crm_follow_up_cadence_start(uuid, uuid, boolean, bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION awcms_crm_follow_up_stop_applies(uuid, uuid, boolean, bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION awcms_crm_follow_up_reply_precedes_cadence(uuid, uuid, bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION awcms_crm_follow_up_cadence_start(uuid, uuid, boolean, bigint) TO awcms_app, awcms_worker;
GRANT EXECUTE ON FUNCTION awcms_crm_follow_up_stop_applies(uuid, uuid, boolean, bigint) TO awcms_app, awcms_worker;
GRANT EXECUTE ON FUNCTION awcms_crm_follow_up_reply_precedes_cadence(uuid, uuid, bigint) TO awcms_app, awcms_worker;

-- A task is born open, and never for a lead whose stop APPLIES to it (the
-- predicate above, with this task as the candidate): the stop wins unless it is
-- ordered before the start of the cadence.
CREATE OR REPLACE FUNCTION awcms_crm_follow_up_task_insert_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $function$
BEGIN
  IF NEW.status <> 'open' OR NEW.version <> 1 THEN
    RAISE EXCEPTION 'awcms_crm_follow_up: a task is created open at version 1'
      USING ERRCODE = '23514';
  END IF;

  IF awcms_crm_follow_up_stop_applies(
       NEW.tenant_id, NEW.lead_id, true, NEW.source_event_sequence) THEN
    RAISE EXCEPTION 'awcms_crm_follow_up: CRM_FOLLOW_UP_LEAD_STOPPED'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$function$;

-- The sequence is stamped at INSERT and never changes: the ordering rule reads
-- it, and a later rewrite would let a task step out of (or into) a stop.
CREATE OR REPLACE FUNCTION awcms_crm_follow_up_task_sequence_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $function$
BEGIN
  IF NEW.source_event_sequence IS DISTINCT FROM OLD.source_event_sequence THEN
    RAISE EXCEPTION 'awcms_crm_follow_up: a task keeps the event sequence it was created under'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS awcms_crm_follow_up_tasks_sequence_guard
  ON awcms_crm_follow_up_tasks;
CREATE TRIGGER awcms_crm_follow_up_tasks_sequence_guard
  BEFORE UPDATE ON awcms_crm_follow_up_tasks
  FOR EACH ROW EXECUTE FUNCTION awcms_crm_follow_up_task_sequence_guard();

GRANT SELECT (lead_id, channel_account_id, contact_ref, revoked_at, erased_at)
  ON awcms_contact_link_evidence TO awcms_worker;
GRANT SELECT (tenant_id, id, status, deleted_at)
  ON awcms_crm_leads TO awcms_worker;

COMMENT ON COLUMN awcms_crm_follow_up_stop_signals.source_event_sequence IS
  'Issue #1485 / ADR-0187 -- the awcms_domain_events.event_sequence (monotone INSERTION order, never a clock) of the inbound event that caused an `inbound_event` stop; NULL for a lead-event or staff stop, which always apply. A stop applies to a lead when it has no sequence, the lead''s cadence start (the smallest task sequence) is unknown, or its sequence is greater than that start; once it applies it is permanent.';

COMMENT ON COLUMN awcms_crm_follow_up_tasks.source_event_sequence IS
  'Issue #1485 / ADR-0187 -- the awcms_domain_events.event_sequence of the lead event that created the task; set at INSERT, never changed. The smallest one of a lead marks the start of its cadence. NULL = unknown, which every stop treats as "applies".';

COMMENT ON FUNCTION awcms_crm_follow_up_stop_applies(uuid, uuid, boolean, bigint) IS
  'Issue #1485 / ADR-0187 -- the ONE ordering predicate: does a stop of this lead apply? (no stop sequence, unknown cadence start, or a stop sequence greater than the start). Called by the task insert guard and by the application (creation, dispatch re-check, simulation).';
