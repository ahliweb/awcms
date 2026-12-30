-- omnichannel_inbox -- projection of the conversation sources other modules own
-- (Issue #2322, ADR-0206, slice 2). Forward-only; `sql/382`, `sql/384` and
-- `sql/1232` are applied and are NOT edited.
--
-- ## What changes
--
--   1. `reply_event_sequence`: the `event_sequence` of the reply event that last
--      moved a response stamp (0 = none, or a response recorded by staff
--      before any reply event).
--   2. `awcms_worker`, which runs the projector, gets `contact_ref` and the
--      response stamps. `sql/382` kept the stamps from it so that a compromised
--      dispatcher cannot fake a response. The guard below is narrower than
--      that: the worker may move them only to what a STORED reply event of
--      that conversation says. It does not prove who stored the event. The
--      worker may INSERT into `awcms_domain_events` (`sql/022`), so a holder
--      of that credential can, for a neutral source, record a reply event and
--      move the stamps to match. This residual risk is accepted here and
--      recorded in the inbox README; the built-in channels are refused.
--   3. The state provenance of `sql/384` learns the consent and erasure events
--      of a neutral source. The built-in channels keep their rule.
--
-- No new table, no policy change: RLS stays ENABLE + FORCE as in `sql/382`.

ALTER TABLE awcms_inbox_conversations
  ADD COLUMN IF NOT EXISTS reply_event_sequence bigint NOT NULL DEFAULT 0;

COMMENT ON COLUMN awcms_inbox_conversations.reply_event_sequence IS
  'Issue #2322 / ADR-0206 -- event_sequence of the reply event of a neutral source that last moved a response stamp; 0 when none did.';

GRANT SELECT (contact_ref, last_responded_at, reply_event_sequence)
  ON awcms_inbox_conversations TO awcms_worker;
GRANT INSERT (contact_ref)
  ON awcms_inbox_conversations TO awcms_worker;
GRANT UPDATE (first_responded_at, last_responded_at, reply_event_sequence)
  ON awcms_inbox_conversations TO awcms_worker;

CREATE OR REPLACE FUNCTION awcms_inbox_conversations_state_provenance()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $function$
DECLARE
  expected text;
BEGIN
  IF awcms_inbox_is_superuser() THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.customer_state <> 'active' OR NEW.customer_state_sequence <> 0 THEN
      RAISE EXCEPTION 'an inbox conversation starts active at sequence 0'
        USING ERRCODE = '23514';
    END IF;

    RETURN NEW;
  END IF;

  IF NEW.customer_state_sequence = OLD.customer_state_sequence THEN
    IF NEW.customer_state IS DISTINCT FROM OLD.customer_state THEN
      RAISE EXCEPTION 'an inbox customer state changes only with its event'
        USING ERRCODE = '23514';
    END IF;

    RETURN NEW;
  END IF;

  IF NEW.source_kind IN ('telegram', 'website') THEN
    SELECT CASE
             WHEN e.event_type = 'awcms.website_engagement.submission.withdrawn'
               THEN 'withdrawn'
             WHEN e.payload->>'action' = 'opt_out' THEN 'opted_out'
             ELSE 'active'
           END
      INTO expected
      FROM awcms_domain_events e
     WHERE e.event_sequence = NEW.customer_state_sequence
       AND e.tenant_id = NEW.tenant_id
       AND e.aggregate_id = NEW.source_ref
       AND (
         (
           NEW.source_kind = 'telegram'
           AND e.event_type = 'awcms.telegram_engagement.consent.changed'
           AND e.aggregate_type = 'telegram_engagement_contact'
           AND e.payload->>'purpose' = 'support'
           AND e.payload->>'action' IN ('opt_in', 'opt_out')
           AND lower(e.payload->>'contactRef') = e.aggregate_id::text
         )
         OR (
           NEW.source_kind = 'website'
           AND e.event_type = 'awcms.website_engagement.submission.withdrawn'
           AND e.aggregate_type = 'website_engagement_submission'
           AND lower(e.payload->>'submissionId') = e.aggregate_id::text
         )
       );
  ELSE
    -- A neutral source: the event names the CONTACT of this conversation.
    SELECT CASE
             WHEN e.event_type = 'awcms.inbox_source.contact.erased'
               THEN 'withdrawn'
             WHEN e.payload->>'action' = 'opt_out' THEN 'opted_out'
             ELSE 'active'
           END
      INTO expected
      FROM awcms_domain_events e
     WHERE e.event_sequence = NEW.customer_state_sequence
       AND e.tenant_id = NEW.tenant_id
       AND e.aggregate_id = NEW.contact_ref
       AND e.aggregate_type = 'inbox_source.contact'
       AND e.payload->>'sourceKey' = NEW.source_kind
       AND (
         e.event_type = 'awcms.inbox_source.contact.erased'
         OR (
           e.event_type = 'awcms.inbox_source.consent.changed'
           AND e.payload->>'action' IN ('opt_in', 'opt_out')
         )
       );
  END IF;

  IF expected IS NULL OR expected <> NEW.customer_state THEN
    RAISE EXCEPTION 'an inbox customer state must name the event that set it'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$function$;

-- The guard of `sql/384`, with one more thing the projector may do: apply a
-- reply event of a neutral source. Everything else is unchanged.
CREATE OR REPLACE FUNCTION awcms_inbox_conversations_worker_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $function$
DECLARE
  account_scope_type text;
  account_scope_id uuid;
  replied_at timestamptz;
  stamps_moved boolean;
BEGIN
  IF NOT awcms_inbox_is_worker() THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT'
     OR NEW.business_scope_type IS DISTINCT FROM OLD.business_scope_type
     OR NEW.business_scope_id IS DISTINCT FROM OLD.business_scope_id THEN
    IF NEW.channel_account_id IS NOT NULL THEN
      SELECT a.business_scope_type, a.business_scope_id
        INTO account_scope_type, account_scope_id
        FROM awcms_channel_accounts a
       WHERE a.tenant_id = NEW.tenant_id AND a.id = NEW.channel_account_id;
    END IF;

    IF NEW.business_scope_type IS DISTINCT FROM account_scope_type
       OR NEW.business_scope_id IS DISTINCT FROM account_scope_id THEN
      RAISE EXCEPTION 'awcms_inbox: WORKER_SCOPE_IS_THE_ACCOUNT_SCOPE'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  IF TG_OP = 'INSERT' THEN
    RETURN NEW;
  END IF;

  stamps_moved :=
    NEW.first_responded_at IS DISTINCT FROM OLD.first_responded_at
    OR NEW.last_responded_at IS DISTINCT FROM OLD.last_responded_at
    OR NEW.reply_event_sequence IS DISTINCT FROM OLD.reply_event_sequence;

  -- The instant of the reply event this row names, if it is a real one of this
  -- conversation and not dated past its own recording.
  IF stamps_moved THEN
    SELECT date_trunc('milliseconds', (e.payload->>'repliedAt')::timestamptz)
      INTO replied_at
      FROM awcms_domain_events e
     WHERE e.event_sequence = NEW.reply_event_sequence
       AND e.tenant_id = NEW.tenant_id
       AND e.aggregate_id = NEW.source_ref
       AND e.aggregate_type = 'inbox_source.conversation'
       AND e.event_type = 'awcms.inbox_source.reply.recorded'
       AND e.payload->>'sourceKey' = NEW.source_kind
       AND (e.payload->>'repliedAt')::timestamptz
             <= e.recorded_at + interval '5 minutes';

    IF replied_at IS NULL
       OR NEW.source_kind IN ('telegram', 'website')
       OR NEW.first_responded_at
            IS DISTINCT FROM LEAST(OLD.first_responded_at, replied_at)
       OR NEW.last_responded_at
            IS DISTINCT FROM GREATEST(OLD.last_responded_at, replied_at) THEN
      RAISE EXCEPTION 'awcms_inbox: WORKER_RESPONSE_ONLY_FROM_A_REPLY'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  IF NEW.status IS DISTINCT FROM OLD.status
     AND NOT (
       (NEW.status = 'open' AND OLD.status IN ('resolved', 'closed')
        AND NEW.customer_state = 'active')
       OR (NEW.status = 'closed' AND NEW.customer_state = 'withdrawn')
     ) THEN
    RAISE EXCEPTION 'awcms_inbox: WORKER_STATUS_ONLY_REOPEN_OR_WITHDRAW'
      USING ERRCODE = '42501';
  END IF;

  IF NEW.answered_through IS DISTINCT FROM OLD.answered_through
     AND NOT (NEW.customer_state = 'withdrawn'
              AND OLD.customer_state <> 'withdrawn')
     AND NOT (replied_at IS NOT NULL
              AND NEW.answered_through
                    IS NOT DISTINCT FROM GREATEST(OLD.answered_through, replied_at)) THEN
    RAISE EXCEPTION 'awcms_inbox: WORKER_ANSWERED_ONLY_ON_WITHDRAWAL'
      USING ERRCODE = '42501';
  END IF;

  IF OLD.awaiting_since IS NOT NULL AND NEW.awaiting_since IS NULL
     AND NEW.customer_state = 'active'
     AND NOT (replied_at IS NOT NULL AND OLD.awaiting_since <= replied_at) THEN
    RAISE EXCEPTION 'awcms_inbox: WORKER_WAIT_CLEARED_ONLY_WHEN_NOTHING_OWED'
      USING ERRCODE = '42501';
  END IF;

  IF NEW.sla_breached_at IS DISTINCT FROM OLD.sla_breached_at
     AND NEW.sla_breached_at IS NOT NULL THEN
    RAISE EXCEPTION 'awcms_inbox: WORKER_CANNOT_STAMP_A_BREACH'
      USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$function$;
