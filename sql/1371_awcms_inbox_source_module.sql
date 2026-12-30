-- omnichannel_inbox -- which module a neutral conversation came from (Issue #2322,
-- ADR-0206). The projector writes it when it creates the row, after it checked the
-- event against the source declaration. The SLA job, which must not read the module
-- registry, then applies a consent change or an erasure only from that module. It
-- used to look for an interaction of that module in the event log, which event
-- retention can remove before the conversation.
--
-- NULL for the built-in channels, and for a neutral row created before this file.
-- The SLA job applies nothing to such a row; the event consumer still does. No
-- module of this repository declares a source, so there is nothing to backfill.
--
-- `awcms_worker` may set it on INSERT. The guard lets nobody change a value, and
-- lets every other role fill a missing one once, so that an app which already uses
-- a source can complete its own rows.
--
-- The guard also gets one exception. A withdrawal is final, so it is accepted when
-- its event is older than the state already applied: an erasure whose delivery
-- failed, followed by a consent change that was delivered. `sql/1360` still
-- requires the event itself to be in the log.

ALTER TABLE awcms_inbox_conversations
  ADD COLUMN IF NOT EXISTS source_module text;

COMMENT ON COLUMN awcms_inbox_conversations.source_module IS
  'Issue #2322 / ADR-0206 -- key of the module whose declared source this conversation came from; NULL for the built-in channels.';

GRANT INSERT (source_module) ON awcms_inbox_conversations TO awcms_worker;

-- The guard of sql/1232 with those two changes.
CREATE OR REPLACE FUNCTION awcms_inbox_conversations_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $function$
BEGIN
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.source_kind IS DISTINCT FROM OLD.source_kind
     OR NEW.source_ref IS DISTINCT FROM OLD.source_ref
     OR NEW.contact_ref IS DISTINCT FROM OLD.contact_ref
     OR (NEW.source_module IS DISTINCT FROM OLD.source_module
         AND (OLD.source_module IS NOT NULL OR awcms_inbox_is_worker()))
     OR NEW.channel_account_id IS DISTINCT FROM OLD.channel_account_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'an inbox conversation identity is immutable'
      USING ERRCODE = '23514';
  END IF;

  IF OLD.customer_state = 'withdrawn'
     AND NEW.customer_state IS DISTINCT FROM 'withdrawn' THEN
    RAISE EXCEPTION 'a withdrawn inbox conversation is terminal'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.customer_state_sequence < OLD.customer_state_sequence
     AND NOT (NEW.customer_state = 'withdrawn'
              AND OLD.customer_state <> 'withdrawn') THEN
    RAISE EXCEPTION 'an inbox customer state cannot move back in event order'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$function$;
