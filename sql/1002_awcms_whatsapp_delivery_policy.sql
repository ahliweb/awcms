-- `whatsapp_delivery` - a message that may already have reached the provider is
-- not sent twice when its template says so (Issue #2324, ADR-0133 sections 5.4
-- and 5.5, addendum of 2026-12-26). Forward-only: `sql/178`, `sql/392` and
-- `sql/394` are applied and are NOT edited.
--
-- ## The gap
--
-- The dispatcher repeats a send after a time-out, after an HTTP 5xx, and after
-- it died while a row was `sending`. In all three cases the provider may already
-- have the message, so a person can receive one reply several times.
--
-- ## Two columns
--
--   delivery_policy   copied from the template at enqueue, like `purpose`.
--                     `at_least_once` is what every row did until now, so it is
--                     the default and existing rows keep their behavior.
--   send_started_at   written by the dispatcher in its own short transaction
--                     just before it calls the provider, for `at_most_once`
--                     rows only. A re-claimed `sending` row that carries it may
--                     have been sent; one without it was not. The claim of a
--                     waiting row clears it, because the attempt it belonged to
--                     is known to have failed.
--
-- ## Who may write them
--
-- `delivery_policy` is not granted to `awcms_worker` (column grants, sql/392).
-- `send_started_at` is, and the guard below allows exactly two changes: set it
-- while the row is `sending`, clear it with the claim of a waiting row. Within
-- one claim the mark therefore cannot be removed.
--
-- Accepted limits: the guards bind `awcms_worker`, not `awcms_app` (which only
-- writes these columns through the enqueue and the Meta webhook), and a worker
-- can still move a marked row to `retry_wait` - it must, after a refusal that
-- proves nothing was sent. That step is the dispatcher's code, not a guard's.
--
-- No rows are written. The migration runner wraps the file in a transaction.

ALTER TABLE awcms_whatsapp_messages
  ADD COLUMN delivery_policy text NOT NULL DEFAULT 'at_least_once',
  ADD COLUMN send_started_at timestamptz,
  ADD CONSTRAINT awcms_whatsapp_messages_delivery_policy_check
    CHECK (delivery_policy IN ('at_most_once', 'at_least_once'));

COMMENT ON COLUMN awcms_whatsapp_messages.delivery_policy IS
  'Issue #2324 - what a send with an unknown outcome does: at_least_once repeats it, at_most_once ends failed/outcome_unknown. Copied from the template at enqueue.';
COMMENT ON COLUMN awcms_whatsapp_messages.send_started_at IS
  'Issue #2324 - when the current claim began to call the provider (at_most_once rows only). Set means the provider may have the message.';

GRANT UPDATE (send_started_at) ON awcms_whatsapp_messages TO awcms_worker;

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
     AND NOT (NEW.body = '' AND OLD.contains_secret) THEN
    RAISE EXCEPTION 'the WhatsApp dispatcher may only clear the body of a secret message'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.variables IS DISTINCT FROM OLD.variables
     AND NOT (NEW.variables = '{}'::jsonb AND OLD.contains_secret) THEN
    RAISE EXCEPTION 'the WhatsApp dispatcher may only clear the variables of a secret message'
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

CREATE OR REPLACE FUNCTION awcms_whatsapp_messages_worker_insert_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $function$
BEGIN
  IF current_user <> 'awcms_worker' THEN
    RETURN NEW;
  END IF;

  IF NEW.status <> 'queued'
     OR NEW.provider_name IS NOT NULL
     OR NEW.provider_message_id IS NOT NULL
     OR NEW.sent_at IS NOT NULL
     OR NEW.provider_status IS NOT NULL
     OR NEW.provider_status_rank <> 0
     OR NEW.failure_code IS NOT NULL
     OR NEW.last_error IS NOT NULL
     OR NEW.send_started_at IS NOT NULL
     OR NEW.retry_count <> 0 THEN
    RAISE EXCEPTION 'the WhatsApp dispatcher role may only enqueue a fresh queued message'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$function$;

COMMENT ON FUNCTION awcms_whatsapp_messages_worker_guard() IS
  'Issue #1298 L3, #2324 - bounds the values awcms_worker may write to a queued message, including when the start of a send may be marked and cleared.';
