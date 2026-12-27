-- `whatsapp_delivery` - a template can choose that the content of its messages
-- is emptied as soon as they end (Issue #2341, ADR-0133 addendum of
-- 2026-12-26). Forward-only: `sql/178`, `sql/392` and `sql/1002` are applied and
-- are NOT edited.
--
-- ## The gap
--
-- Only a message that carries a secret loses its body and variables when it is
-- sent, failed, cancelled or expired. Every other text stays until the queue
-- purge, seven days at the earliest.
--
-- ## The column
--
--   clear_content_at_end   copied from the template at enqueue, like `purpose`.
--                          False is what every row did until now.
--
-- It is not granted to `awcms_worker` for UPDATE (column grants, sql/392): the
-- dispatcher obeys the choice and cannot make it. The guard below only widens
-- "may empty the content of a secret message" to such a message.
--
-- The rest of the function is `sql/1002` unchanged. No rows are written. The
-- migration runner wraps the file in a transaction.

ALTER TABLE awcms_whatsapp_messages
  ADD COLUMN clear_content_at_end boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN awcms_whatsapp_messages.clear_content_at_end IS
  'Issue #2341 - body and variables are emptied when the message ends, as for a secret. Copied from the template at enqueue.';

CREATE OR REPLACE FUNCTION awcms_whatsapp_messages_worker_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $function$
BEGIN
  IF current_user <> 'awcms_worker' THEN
    RETURN NEW;
  END IF;

  IF OLD.status IN ('sent', 'failed', 'expired', 'cancelled') THEN
    RAISE EXCEPTION 'the WhatsApp dispatcher does not change a terminal message'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.status IS DISTINCT FROM OLD.status AND NOT (
    (NEW.status = 'sending' AND OLD.status IN ('queued', 'retry_wait'))
    OR (NEW.status IN ('retry_wait', 'sent', 'failed')
        AND OLD.status = 'sending')
    OR (NEW.status = 'cancelled'
        AND OLD.status IN ('queued', 'retry_wait', 'sending'))
    OR (NEW.status = 'expired'
        AND OLD.status IN ('queued', 'retry_wait', 'sending'))
  ) THEN
    RAISE EXCEPTION 'the WhatsApp dispatcher made a status change the queue does not allow'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.body IS DISTINCT FROM OLD.body
     AND NOT (NEW.body = ''
              AND (OLD.contains_secret OR OLD.clear_content_at_end)) THEN
    RAISE EXCEPTION 'the WhatsApp dispatcher may only clear the body of a message that asks for it'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.variables IS DISTINCT FROM OLD.variables
     AND NOT (NEW.variables = '{}'::jsonb
              AND (OLD.contains_secret OR OLD.clear_content_at_end)) THEN
    RAISE EXCEPTION 'the WhatsApp dispatcher may only clear the variables of a message that asks for it'
      USING ERRCODE = '23514';
  END IF;

  IF (NEW.provider_name IS DISTINCT FROM OLD.provider_name
      OR NEW.provider_message_id IS DISTINCT FROM OLD.provider_message_id
      OR NEW.sent_at IS DISTINCT FROM OLD.sent_at)
     AND NOT (NEW.status = 'sent' AND OLD.status = 'sending') THEN
    RAISE EXCEPTION 'the WhatsApp dispatcher records a provider acceptance only when it marks a message sent'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.send_started_at IS DISTINCT FROM OLD.send_started_at AND NOT (
    (OLD.send_started_at IS NULL
      AND OLD.status = 'sending' AND NEW.status = 'sending')
    OR (NEW.send_started_at IS NULL
      AND OLD.status IN ('queued', 'retry_wait') AND NEW.status = 'sending')
  ) THEN
    RAISE EXCEPTION 'the start of a WhatsApp send is marked once per claim and never removed while it is being sent'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.retry_count < OLD.retry_count THEN
    RAISE EXCEPTION 'the WhatsApp retry count never goes down'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$function$;

COMMENT ON FUNCTION awcms_whatsapp_messages_worker_guard() IS
  'Issue #1298 L3, #2324, #2341 - bounds the values awcms_worker may write to a queued message, including when the start of a send may be marked and cleared and whose content may be emptied.';
