-- omnichannel_inbox -- which sources the worker role may record a reply event
-- for (Issue #2561, follow-up of ADR-0206 / #2322). Forward-only; `sql/022`,
-- `sql/1360` and `sql/1371` are applied and are NOT edited.
--
-- ## What changes
--
-- `sql/1360` lets `awcms_worker` move a conversation's response stamps only to
-- what a stored `awcms.inbox_source.reply.recorded` event says, while the same
-- role may INSERT into `awcms_domain_events` (`sql/022`). From this file on,
-- that role may append such an event only when the pair (source key, producer
-- module) is a row of `awcms_inbox_worker_reply_sources`.
--
-- The table is EMPTY: no module declares an inbox source, so the worker can
-- record no neutral reply at all. A source that records replies from a worker
-- job registers itself with a row in a migration of its own. A source that
-- records them on the request path (`awcms_app`) needs no row. A row allows any
-- holder of the worker credential to record replies for that source, so add
-- one only for a job that really needs it.
--
-- Global, without RLS and without a tenant column: a registration is a fact of
-- the build, like the source declaration itself. It is written only by
-- migrations. Tenant isolation of the event row stays with the RLS policy of
-- `awcms_domain_events`.
--
-- The other three neutral events are not restricted here.

CREATE TABLE IF NOT EXISTS awcms_inbox_worker_reply_sources (
  source_key text PRIMARY KEY
    CHECK (source_key ~ '^[a-z][a-z0-9_]{2,39}$'
           AND source_key NOT IN ('telegram', 'website')),
  module_key text NOT NULL CHECK (module_key <> '')
);

COMMENT ON TABLE awcms_inbox_worker_reply_sources IS
  'Issue #2561 -- inbox sources (with their declaring module) for which awcms_worker may append a reply event. Written only by migrations; empty in the base.';

REVOKE ALL ON awcms_inbox_worker_reply_sources
  FROM PUBLIC, awcms_app, awcms_worker, awcms_setup;
GRANT SELECT ON awcms_inbox_worker_reply_sources TO awcms_worker;

-- No WHEN clause on the trigger: `security:readiness` pins guard triggers and
-- refuses one, so the event type is tested in the function. A missing
-- `sourceKey` matches no row, so it is refused too.
CREATE OR REPLACE FUNCTION awcms_inbox_guard_worker_reply_event()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $function$
BEGIN
  IF NEW.event_type <> 'awcms.inbox_source.reply.recorded'
     OR NOT awcms_inbox_is_worker() THEN
    RETURN NEW;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.awcms_inbox_worker_reply_sources s
     WHERE s.source_key = NEW.payload->>'sourceKey'
       AND s.module_key = NEW.producer_module
  ) THEN
    RAISE EXCEPTION 'awcms_inbox: WORKER_REPLY_SOURCE_NOT_REGISTERED'
      USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS awcms_domain_events_inbox_worker_reply
  ON awcms_domain_events;
CREATE TRIGGER awcms_domain_events_inbox_worker_reply
  BEFORE INSERT ON awcms_domain_events
  FOR EACH ROW
  EXECUTE FUNCTION awcms_inbox_guard_worker_reply_event();
