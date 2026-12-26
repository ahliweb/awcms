-- crm_follow_up -- a task that a member of staff makes (Issue #2337, ADR-0159
-- addendum of 26 December 2026). Forward-only; `sql/369`, `sql/970` and
-- `sql/972` are applied and are NOT edited.
--
-- ## What was missing
--
-- Every task came from a rule and a lead event. When a lead replies, the stop
-- cancels the running tasks and no lead event creates a task again, which is
-- right for the automation. But "call back on Tuesday", agreed in that same
-- conversation, had no place either.
--
-- ## Two sources, one table
--
-- `source` is `rule` (every existing row, and the default, so a process that
-- does not know the column keeps writing rule tasks) or `staff`. A staff task has
-- no rule, no revision, no trigger, no source event and no escalation. It has a
-- person who made it and a person it is for. One CHECK holds both shapes.
--
-- ## Which stop reaches which source
--
-- `awcms_crm_follow_up_stop_covers(kind, source)` is the only place that says so.
-- It answers `false` for exactly one pair: `reply_received` and `staff`. The stop
-- predicate and the cancellation both ask it, so a reply can neither refuse nor
-- cancel a staff task while every other stop does both.
--
-- `awcms_crm_follow_up_stop_applies` takes the source as a fifth argument. For a
-- rule task nothing changes: the four-argument version stays and asks for `rule`,
-- so a process of the previous release gets the answers it always got. For a
-- staff task the order rule of `sql/970` is not asked. That rule compares a stop
-- with the start of the automatic cadence, and a task a person makes now has no
-- place in that order.
--
-- `awcms_crm_follow_up_cadence_start` counts rule tasks only. A staff task has no
-- event sequence, and one task without a sequence makes the start unknown, which
-- makes EVERY stop apply. Without this filter one staff task would change which
-- replies stop the rules of the lead.
--
-- An opt-out in force refuses both sources (`CRM_FOLLOW_UP_CONSENT_HOLD`), as
-- before. One that came before the start of the automatic cadence is never recorded
-- as a stop (#1904). It cancels the reminder of a staff task when that is due, and
-- the task stays open until a person or another stop closes it.
--
-- ## The title of a staff task is about a person
--
-- A rule's title is the tenant's configuration. A staff title is free text and
-- will name the prospect sooner or later. It ends with the task: a trigger
-- empties it in the same statement that completes or cancels the task, whoever
-- writes that statement, and stamps `title_erased_at` from the database clock.
--
-- A legal hold wins (owner decision, 26 December 2026). While one covers the
-- follow-up records, the trigger leaves the title where it is. It takes the
-- tenant's shared retention lock before it reads the holds, as every sweep does
-- (Issue #1938), so a hold and a closing never cross. No reader shows the title of
-- a closed staff task, kept or not.
--
-- The daily `crm-follow-up:retention:purge` empties what is left once no hold
-- covers it: the title of a closed task, and of a live task whose lead has been
-- anonymized or is gone. Nothing else may change a title.
--
-- ## Who may make one
--
-- `awcms_app` only, and there the route decides. `awcms_worker` gets a
-- RESTRICTIVE policy that refuses `source = 'staff'`: a staff task survives a
-- reply, so no unattended job may make one.

-- One statement per column: `subject-data:registry:check` reads that form.
ALTER TABLE awcms_crm_follow_up_tasks
  ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'rule';
ALTER TABLE awcms_crm_follow_up_tasks
  ADD COLUMN IF NOT EXISTS created_by uuid;
ALTER TABLE awcms_crm_follow_up_tasks
  ADD COLUMN IF NOT EXISTS title_erased_at timestamptz;

ALTER TABLE awcms_crm_follow_up_tasks
  ALTER COLUMN rule_id DROP NOT NULL,
  ALTER COLUMN rule_revision_id DROP NOT NULL,
  ALTER COLUMN source_event_id DROP NOT NULL,
  ALTER COLUMN trigger_kind DROP NOT NULL,
  ALTER COLUMN title DROP NOT NULL;

ALTER TABLE awcms_crm_follow_up_tasks
  ADD CONSTRAINT awcms_crm_follow_up_tasks_created_by_fk
    FOREIGN KEY (tenant_id, created_by)
    REFERENCES awcms_tenant_users (tenant_id, id),
  ADD CONSTRAINT awcms_crm_follow_up_tasks_source_check
    CHECK (source IN ('rule', 'staff')),
  ADD CONSTRAINT awcms_crm_follow_up_tasks_shape_check
    CHECK (
      (source = 'rule'
       AND rule_id IS NOT NULL
       AND rule_revision_id IS NOT NULL
       AND source_event_id IS NOT NULL
       AND trigger_kind IS NOT NULL
       AND title IS NOT NULL
       AND created_by IS NULL
       AND title_erased_at IS NULL)
      OR (source = 'staff'
          AND rule_id IS NULL
          AND rule_revision_id IS NULL
          AND source_event_id IS NULL
          AND source_event_sequence IS NULL
          AND trigger_kind IS NULL
          AND escalate_at IS NULL
          AND created_by IS NOT NULL
          AND assignee_mode = 'fixed_user'
          AND assignee_tenant_user_id IS NOT NULL
          AND (title IS NULL) = (title_erased_at IS NOT NULL))
    );

-- "What did this person create" (the foreign key and an anonymized account).
CREATE INDEX IF NOT EXISTS awcms_crm_follow_up_tasks_created_by_idx
  ON awcms_crm_follow_up_tasks (tenant_id, created_by)
  WHERE created_by IS NOT NULL;

-- The daily step walks the staff tasks that still have a title.
CREATE INDEX IF NOT EXISTS awcms_crm_follow_up_tasks_staff_title_idx
  ON awcms_crm_follow_up_tasks (tenant_id, id)
  WHERE source = 'staff' AND title IS NOT NULL;

ALTER TABLE awcms_crm_follow_up_task_actions
  DROP CONSTRAINT awcms_crm_follow_up_task_actions_reason_check;
ALTER TABLE awcms_crm_follow_up_task_actions
  ADD CONSTRAINT awcms_crm_follow_up_task_actions_reason_check
    CHECK (
      reason IS NULL
      OR reason IN ('rule_trigger', 'staff_created', 'lead_owner_changed',
                    'assignee_inactive', 'overdue', 'reached', 'no_answer',
                    'rescheduled', 'not_interested', 'other', 'manual_cancel',
                    'stop_converted', 'stop_lost', 'stop_merged',
                    'stop_reply_received', 'stop_consent_withdrawn',
                    'stop_sender_blocked', 'stop_manual')
    );

CREATE POLICY awcms_crm_follow_up_tasks_worker_rule_source
  ON awcms_crm_follow_up_tasks
  AS RESTRICTIVE
  FOR INSERT TO awcms_worker
  WITH CHECK (source = 'rule');

-- The one matrix of stop kind by task source. An unknown kind or source is
-- covered: the strict reading.
CREATE OR REPLACE FUNCTION awcms_crm_follow_up_stop_covers(
  p_kind text,
  p_task_source text
)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = public, pg_temp
AS $function$
  SELECT p_kind IS DISTINCT FROM 'reply_received'
      OR p_task_source IS DISTINCT FROM 'staff'
$function$;

-- The start of the lead's AUTOMATIC cadence: rule tasks only.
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
       AND t.source = 'rule'
    UNION ALL
    SELECT p_candidate WHERE p_has_candidate
  ) x
$function$;

-- THE predicate: does some stop of this lead apply to a task of this source?
CREATE OR REPLACE FUNCTION awcms_crm_follow_up_stop_applies(
  p_tenant_id uuid,
  p_lead_id uuid,
  p_has_candidate boolean,
  p_candidate bigint,
  p_task_source text
)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = public, pg_temp
AS $function$
  SELECT EXISTS (
    SELECT 1 FROM awcms_crm_follow_up_stop_signals s
     WHERE s.tenant_id = p_tenant_id AND s.lead_id = p_lead_id
       AND awcms_crm_follow_up_stop_covers(s.kind, p_task_source)
       AND (p_task_source IS NOT DISTINCT FROM 'staff'
            OR s.source_event_sequence IS NULL
            OR awcms_crm_follow_up_cadence_start(
                 p_tenant_id, p_lead_id, p_has_candidate, p_candidate) IS NULL
            OR s.source_event_sequence >
               awcms_crm_follow_up_cadence_start(
                 p_tenant_id, p_lead_id, p_has_candidate, p_candidate))
       AND (s.source <> 'inbound_event'
            OR s.kind NOT IN ('consent_withdrawn', 'sender_blocked')
            OR awcms_crm_follow_up_contact_opted_out(p_tenant_id, p_lead_id))
  )
$function$;

-- The version every process of the previous release calls: a rule task.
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
  SELECT awcms_crm_follow_up_stop_applies(
    p_tenant_id, p_lead_id, p_has_candidate, p_candidate, 'rule')
$function$;

REVOKE ALL ON FUNCTION awcms_crm_follow_up_stop_covers(text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION awcms_crm_follow_up_stop_applies(uuid, uuid, boolean, bigint, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION awcms_crm_follow_up_stop_covers(text, text)
  TO awcms_app, awcms_worker;
GRANT EXECUTE ON FUNCTION awcms_crm_follow_up_stop_applies(uuid, uuid, boolean, bigint, text)
  TO awcms_app, awcms_worker;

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
       NEW.tenant_id, NEW.lead_id, true, NEW.source_event_sequence,
       NEW.source) THEN
    RAISE EXCEPTION 'awcms_crm_follow_up: CRM_FOLLOW_UP_LEAD_STOPPED'
      USING ERRCODE = '23514';
  END IF;

  -- An opt-out in force holds a cadence that would start, and a staff task too:
  -- fail-closed here, whatever path inserts the task.
  IF awcms_crm_follow_up_contact_opted_out(NEW.tenant_id, NEW.lead_id) THEN
    RAISE EXCEPTION 'awcms_crm_follow_up: CRM_FOLLOW_UP_CONSENT_HOLD'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$function$;

-- Whether a legal hold covers the follow-up records of a tenant: one on every
-- table, or on any of the three descriptors that make up the record of a task (the
-- keys the retention purge asks about). VOLATILE, so the read takes its snapshot
-- after the lock was granted. The lock is `lockTenantRetentionShared`.
CREATE OR REPLACE FUNCTION awcms_crm_follow_up_record_held(p_tenant_id uuid)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SET search_path = public, pg_temp
AS $function$
BEGIN
  PERFORM pg_advisory_xact_lock_shared(890417234, hashtext(p_tenant_id::text));

  RETURN EXISTS (
    SELECT 1 FROM awcms_data_lifecycle_legal_holds h
     WHERE h.tenant_id = p_tenant_id AND h.status = 'active'
       AND (h.descriptor_key IS NULL
            OR h.descriptor_key IN ('crm_follow_up.tasks',
                                    'crm_follow_up.task_actions',
                                    'crm_follow_up.notifications'))
  );
END;
$function$;

REVOKE ALL ON FUNCTION awcms_crm_follow_up_record_held(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION awcms_crm_follow_up_record_held(uuid)
  TO awcms_app, awcms_worker;

-- A staff title ends with its task, unless a legal hold covers it. The stamp is
-- the database's: a value a writer supplies is replaced. BEFORE triggers fire by
-- name, so this one runs before `..._update_guard`, which then judges the row that
-- is really written.
CREATE OR REPLACE FUNCTION awcms_crm_follow_up_task_title_erasure()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $function$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.title_erased_at := NULL;
    RETURN NEW;
  END IF;

  IF OLD.source = 'staff' AND NEW.title IS NOT NULL
     AND OLD.status NOT IN ('completed', 'cancelled')
     AND NEW.status IN ('completed', 'cancelled')
     AND NOT awcms_crm_follow_up_record_held(NEW.tenant_id) THEN
    NEW.title := NULL;
  END IF;

  NEW.title_erased_at := CASE
    WHEN OLD.title IS NOT NULL AND NEW.title IS NULL THEN now()
    ELSE OLD.title_erased_at
  END;

  RETURN NEW;
END;
$function$;

CREATE TRIGGER awcms_crm_follow_up_tasks_title_erasure
  BEFORE INSERT OR UPDATE ON awcms_crm_follow_up_tasks
  FOR EACH ROW EXECUTE FUNCTION awcms_crm_follow_up_task_title_erasure();

-- `sql/369`'s guard, plus: the source and the maker of a task never change, and
-- the only title change is a staff title that is emptied. A closed task stays
-- frozen except for that one change, which keeps its version and `updated_at`:
-- a later version would tell a reader that a legal hold had kept the title.
CREATE OR REPLACE FUNCTION awcms_crm_follow_up_task_update_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $function$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.lead_id IS DISTINCT FROM OLD.lead_id
     OR NEW.source IS DISTINCT FROM OLD.source
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.rule_id IS DISTINCT FROM OLD.rule_id
     OR NEW.rule_revision_id IS DISTINCT FROM OLD.rule_revision_id
     OR NEW.source_event_id IS DISTINCT FROM OLD.source_event_id
     OR NEW.trigger_kind IS DISTINCT FROM OLD.trigger_kind
     OR (NEW.title IS DISTINCT FROM OLD.title
         AND NOT (OLD.source = 'staff' AND NEW.title IS NULL))
     OR NEW.assignee_mode IS DISTINCT FROM OLD.assignee_mode
     OR NEW.due_at IS DISTINCT FROM OLD.due_at
     OR NEW.escalate_at IS DISTINCT FROM OLD.escalate_at
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'awcms_crm_follow_up: the identity of a task is immutable (%)', OLD.id
      USING ERRCODE = '23514';
  END IF;

  IF OLD.status IN ('completed', 'cancelled') THEN
    IF NOT (OLD.title IS NOT NULL AND NEW.title IS NULL
            AND to_jsonb(NEW) - ARRAY['title', 'title_erased_at']
              = to_jsonb(OLD) - ARRAY['title', 'title_erased_at']) THEN
      RAISE EXCEPTION 'awcms_crm_follow_up: a closed task is frozen (%)', OLD.id
        USING ERRCODE = '23514';
    END IF;

    RETURN NEW;
  END IF;

  IF NEW.status IS DISTINCT FROM OLD.status
     AND NOT (
       (OLD.status = 'open'
        AND NEW.status IN ('escalated', 'completed', 'cancelled'))
       OR (OLD.status = 'escalated'
           AND NEW.status IN ('completed', 'cancelled'))
     ) THEN
    RAISE EXCEPTION 'awcms_crm_follow_up: transition % -> % is not allowed',
      OLD.status, NEW.status
      USING ERRCODE = '23514';
  END IF;

  IF NEW.version <> OLD.version + 1 THEN
    RAISE EXCEPTION 'awcms_crm_follow_up: a task change must bump its version by one'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$function$;

COMMENT ON TABLE awcms_crm_follow_up_tasks IS
  'Issue #1165 / ADR-0159, #2337 -- a follow-up task for a member of staff, created by a rule revision when a crm_leads event matched it (unique per rule and source event) or by a member of staff. Carries the opaque lead id, never a lead copy; the title of a staff task is free text and ends with the task, unless a legal hold keeps it.';
COMMENT ON COLUMN awcms_crm_follow_up_tasks.source IS
  'Issue #2337 -- rule: created by a rule revision from a lead event. staff: made by a person, not stopped by a reply.';
COMMENT ON COLUMN awcms_crm_follow_up_tasks.title IS
  'A rule task: the tenant-authored label of its revision. A staff task: free text about one prospect, personal data, NULL once the task is closed or its lead is anonymized or gone; a legal hold on the follow-up records delays both.';
COMMENT ON FUNCTION awcms_crm_follow_up_stop_covers(text, text) IS
  'Issue #2337 -- does a stop of this kind reach a task of this source? False only for a reply and a staff task. Asked by the stop predicate and by the cancellation.';
COMMENT ON FUNCTION awcms_crm_follow_up_stop_applies(uuid, uuid, boolean, bigint, text) IS
  'Issue #2337 -- THE stop predicate, for a task of the given source. The four-argument version asks for a rule task.';
