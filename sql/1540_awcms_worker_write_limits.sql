-- Restrict what the worker role can write (follow-up of Issue #2561).
-- Forward-only; `sql/022`, `sql/382`, `sql/993` and `sql/1520` are applied and
-- are NOT edited.
--
-- ## 1. Event types the worker role may append
--
-- The conversation projection takes customer state and response facts from
-- stored events, so the guard of `sql/1520` now covers all of them:
--
--   * `awcms.telegram_engagement.consent.changed` -- refused. It is written on
--     the request path and by the customer dispatcher's own role; no worker job
--     writes it.
--   * `awcms.website_engagement.submission.withdrawn` -- only for a submission
--     of the same tenant that is stored as withdrawn. The system withdrawal of
--     `sql/1025` changes the row first, in the same transaction.
--   * the neutral reply, consent and erasure events -- only for a (source key,
--     producer module, event type) row of `awcms_inbox_worker_reply_sources`.
--     A row of `sql/1520` keeps meaning the reply event.
--
-- The guard also returns early for a member of the role that owns the event
-- table: that role can disable the trigger anyway, and a deployment that runs
-- everything on the owner login has no separate worker to restrict.
--
-- ## 2. Columns of a new event
--
-- The table-wide INSERT becomes a column grant. `event_sequence` and
-- `recorded_at` (and `id`) keep their defaults: the order of the log and the
-- clock of the retention floor of `sql/993` are the database's.
--
-- ## 3. Deleting a conversation
--
-- The one worker job that deletes conversations is the generic data lifecycle
-- purge, on `last_inbound_at`. The floor is the shortest retention the
-- descriptor allows (30 days), as in `sql/1210`, and the worker may not move
-- that column backwards. A legal hold is still the job's to honor.
--
-- `security:readiness` pins the guards, the floor and both grants. No explicit
-- BEGIN/COMMIT: the runner wraps the file.

-- 1a. A registration names the event type.
ALTER TABLE awcms_inbox_worker_reply_sources
  ADD COLUMN IF NOT EXISTS event_type text NOT NULL
    DEFAULT 'awcms.inbox_source.reply.recorded';

ALTER TABLE awcms_inbox_worker_reply_sources
  DROP CONSTRAINT IF EXISTS awcms_inbox_worker_reply_sources_event_type_check;
ALTER TABLE awcms_inbox_worker_reply_sources
  ADD CONSTRAINT awcms_inbox_worker_reply_sources_event_type_check
    CHECK (event_type IN (
      'awcms.inbox_source.reply.recorded',
      'awcms.inbox_source.consent.changed',
      'awcms.inbox_source.contact.erased'
    ));

ALTER TABLE awcms_inbox_worker_reply_sources
  DROP CONSTRAINT IF EXISTS awcms_inbox_worker_reply_sources_pkey;
ALTER TABLE awcms_inbox_worker_reply_sources
  ADD CONSTRAINT awcms_inbox_worker_reply_sources_pkey
    PRIMARY KEY (source_key, event_type);

COMMENT ON TABLE awcms_inbox_worker_reply_sources IS
  'Issue #2561 -- inbox sources (with their declaring module and event type) for which awcms_worker may append a reply, consent or erasure event. Written only by migrations; empty in the base.';

-- 1b. The guard. No WHEN clause on the trigger (`security:readiness` refuses
-- one), so the event type is tested in the function.
CREATE OR REPLACE FUNCTION awcms_inbox_guard_worker_reply_event()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $function$
BEGIN
  IF NEW.event_type NOT IN (
       'awcms.inbox_source.reply.recorded',
       'awcms.inbox_source.consent.changed',
       'awcms.inbox_source.contact.erased',
       'awcms.telegram_engagement.consent.changed',
       'awcms.website_engagement.submission.withdrawn'
     )
     OR NOT awcms_inbox_is_worker()
     OR pg_has_role(
          current_user,
          (SELECT c.relowner FROM pg_class c WHERE c.oid = TG_RELID),
          'USAGE'
        ) THEN
    RETURN NEW;
  END IF;

  IF NEW.event_type = 'awcms.telegram_engagement.consent.changed' THEN
    RAISE EXCEPTION 'awcms_inbox: WORKER_EVENT_TYPE_REFUSED'
      USING ERRCODE = '42501';
  END IF;

  IF NEW.event_type = 'awcms.website_engagement.submission.withdrawn' THEN
    IF NEW.producer_module <> 'website_engagement'
       OR NEW.aggregate_type <> 'website_engagement_submission'
       OR lower(NEW.payload->>'submissionId')
            IS DISTINCT FROM NEW.aggregate_id::text
       OR NOT EXISTS (
         SELECT 1 FROM public.awcms_engagement_submissions w
          WHERE w.tenant_id = NEW.tenant_id
            AND w.id = NEW.aggregate_id
            AND w.status = 'withdrawn'
       ) THEN
      RAISE EXCEPTION 'awcms_inbox: WORKER_WITHDRAWAL_NOT_STORED'
        USING ERRCODE = '42501';
    END IF;

    RETURN NEW;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.awcms_inbox_worker_reply_sources s
     WHERE s.source_key = NEW.payload->>'sourceKey'
       AND s.module_key = NEW.producer_module
       AND s.event_type = NEW.event_type
  ) THEN
    RAISE EXCEPTION 'awcms_inbox: WORKER_SOURCE_EVENT_NOT_REGISTERED'
      USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$function$;

-- 2. The columns the worker may write.
REVOKE INSERT ON awcms_domain_events FROM awcms_worker;
GRANT INSERT (
  tenant_id, event_type, event_version, aggregate_type, aggregate_id,
  aggregate_version, order_key, correlation_id, causation_id, producer_module,
  schema_ref, actor_tenant_user_id, actor_profile_id, payload, occurred_at
) ON awcms_domain_events TO awcms_worker;

-- 3. The conversation floor.
DROP POLICY IF EXISTS awcms_inbox_conversations_worker_retention_floor
  ON awcms_inbox_conversations;

CREATE POLICY awcms_inbox_conversations_worker_retention_floor
  ON awcms_inbox_conversations
  AS RESTRICTIVE
  FOR DELETE
  TO awcms_worker
  USING (last_inbound_at < now() - interval '30 days');

CREATE OR REPLACE FUNCTION awcms_inbox_conversations_worker_inbound_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $function$
BEGIN
  IF NEW.last_inbound_at < OLD.last_inbound_at AND awcms_inbox_is_worker() THEN
    RAISE EXCEPTION 'awcms_inbox: WORKER_INBOUND_TIME_ONLY_MOVES_FORWARD'
      USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS awcms_inbox_conversations_worker_inbound_guard
  ON awcms_inbox_conversations;
CREATE TRIGGER awcms_inbox_conversations_worker_inbound_guard
  BEFORE UPDATE ON awcms_inbox_conversations
  FOR EACH ROW
  EXECUTE FUNCTION awcms_inbox_conversations_worker_inbound_guard();
