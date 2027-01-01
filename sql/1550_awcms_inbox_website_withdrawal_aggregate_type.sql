-- omnichannel_inbox -- a website withdrawal closes its conversation. Forward-only;
-- `sql/384` and `sql/1360` are applied and are NOT edited.
--
-- ## The fault
--
-- `website_engagement` records a withdrawal with the aggregate type
-- `website_engagement.submission`. The inbox, including the state provenance
-- trigger of `sql/384` / `sql/1360`, read `website_engagement_submission`. So
-- the trigger found no event for a real withdrawal and refused the change.
--
-- ## 1. The function
--
-- `awcms_inbox_conversations_state_provenance` of `sql/1360`, with the
-- producer's spelling and no other change. The TypeScript side takes the value
-- from `_shared/ports/website-submission-port.ts`, and a test holds this file to
-- that constant.
--
-- ## 2. Conversations that stayed open
--
-- Every website conversation whose withdrawal is stored, but not applied, is
-- settled as the projector settles it (`applyCustomerState`): withdrawn, closed,
-- nothing owed. Only rows not yet withdrawn are read, so a second run changes
-- nothing. The tables are FORCE RLS, so each tenant is taken in turn (the
-- `sql/1181` pattern).
--
--   a. The withdrawal event is still in the log: the conversation takes its
--      sequence, and the trigger above checks it. A submission that is still
--      stored with another status than `withdrawn` is left alone: the stored
--      row is the fact.
--   b. The event is gone (purged after its retention window) but the submission
--      is stored as withdrawn: there is no sequence to name, so the provenance
--      trigger is off for this one statement, inside one block.
--
-- The limit: where the event AND the submission are both purged, nothing in the
-- database says that the submission was withdrawn. Such a conversation stays as
-- it is.
--
-- The table is locked against other writers first, so no conversation changes
-- between 2a and 2b. The settled counts are raised as notices (numbers only;
-- `bun run db:migrate` does not print notices).
--
-- No explicit BEGIN/COMMIT: the runner wraps the file.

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
           AND e.aggregate_type = 'website_engagement.submission'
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

LOCK TABLE awcms_inbox_conversations IN SHARE ROW EXCLUSIVE MODE;

-- 2a. From the stored event.
DO $$
DECLARE
  v_tenant uuid;
  v_previous text := current_setting('app.current_tenant_id', true);
  v_rows integer;
  v_total integer := 0;
BEGIN
  FOR v_tenant IN SELECT id FROM awcms_tenants ORDER BY id LOOP
    PERFORM set_config('app.current_tenant_id', v_tenant::text, true);

    UPDATE awcms_inbox_conversations c
       SET customer_state = 'withdrawn',
           customer_state_sequence = w.event_sequence,
           status = 'closed',
           awaiting_since = NULL,
           response_due_kind = NULL,
           response_due_at = NULL,
           answered_through =
             GREATEST(COALESCE(c.answered_through, c.last_inbound_at),
                      c.last_inbound_at),
           version = c.version + 1,
           updated_at = now()
      FROM (
        SELECT e.aggregate_id, max(e.event_sequence) AS event_sequence
          FROM awcms_domain_events e
         WHERE e.tenant_id = v_tenant
           AND e.event_type = 'awcms.website_engagement.submission.withdrawn'
           AND e.event_version = '1.0'
           AND e.aggregate_type = 'website_engagement.submission'
           AND lower(e.payload->>'submissionId') = e.aggregate_id::text
         GROUP BY e.aggregate_id
      ) w
     WHERE c.tenant_id = v_tenant
       AND c.source_kind = 'website'
       AND c.source_ref = w.aggregate_id
       AND c.customer_state <> 'withdrawn'
       AND NOT EXISTS (
         SELECT 1 FROM awcms_engagement_submissions s
          WHERE s.tenant_id = v_tenant
            AND s.id = w.aggregate_id
            AND s.status <> 'withdrawn'
       );
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    v_total := v_total + v_rows;
  END LOOP;

  RAISE NOTICE 'sql/1550: % conversation(s) settled from the stored event', v_total;

  PERFORM set_config('app.current_tenant_id', COALESCE(v_previous, ''), true);
END
$$;

-- 2b. From the stored submission, when no event is left. The trigger is off and
-- on again inside one block, so it cannot be left off.
DO $$
DECLARE
  v_tenant uuid;
  v_previous text := current_setting('app.current_tenant_id', true);
  v_rows integer;
  v_total integer := 0;
BEGIN
  EXECUTE 'ALTER TABLE awcms_inbox_conversations '
    'DISABLE TRIGGER awcms_inbox_conversations_state_provenance';

  FOR v_tenant IN SELECT id FROM awcms_tenants ORDER BY id LOOP
    PERFORM set_config('app.current_tenant_id', v_tenant::text, true);

    UPDATE awcms_inbox_conversations c
       SET customer_state = 'withdrawn',
           status = 'closed',
           awaiting_since = NULL,
           response_due_kind = NULL,
           response_due_at = NULL,
           answered_through =
             GREATEST(COALESCE(c.answered_through, c.last_inbound_at),
                      c.last_inbound_at),
           version = c.version + 1,
           updated_at = now()
      FROM awcms_engagement_submissions s
     WHERE s.tenant_id = v_tenant
       AND s.status = 'withdrawn'
       AND c.tenant_id = v_tenant
       AND c.source_kind = 'website'
       AND c.source_ref = s.id
       AND c.customer_state <> 'withdrawn';
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    v_total := v_total + v_rows;
  END LOOP;

  EXECUTE 'ALTER TABLE awcms_inbox_conversations '
    'ENABLE TRIGGER awcms_inbox_conversations_state_provenance';
  RAISE NOTICE 'sql/1550: % conversation(s) settled from the stored submission', v_total;

  PERFORM set_config('app.current_tenant_id', COALESCE(v_previous, ''), true);
END
$$;
