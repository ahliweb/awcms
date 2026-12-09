-- crm_follow_up -- an ACTIVE opt-out holds a cadence (Issue #1485 O2, ADR-0187
-- slice S3, owner decision of 9 December 2026). Forward-only; `sql/970` and
-- `sql/971` are applied and are NOT edited.
--
-- ## The rule
--
-- The CURRENT consent state of the lead's linked contact decides:
--
--   * when a cadence would START (a lead event that would create a task), a
--     contact that has an opt-out in force, for ANY purpose, holds it: no task
--     is created and the hold is audited;
--   * a consent stop recorded while a cadence is running (`consent_withdrawn` /
--     `sender_blocked`, source `inbound_event`) applies only while that opt-out
--     is still in force: a later opt-in that leaves no purpose opted out lifts
--     it, so the NEXT cadence can start. Tasks that were cancelled stay
--     cancelled; lead-event stops, staff stops and reply stops keep their
--     permanence (a reply is not a state).
--
-- "In force" is read from the consent envelope in the event log, the one
-- `awcms.telegram_engagement.consent.changed` that `telegram_engagement`
-- produces: for each purpose the event with the greatest `event_sequence` for
-- this contact on this channel account decides, and the contact is opted out if
-- ANY purpose's latest action is `opt_out`. A purpose that never had an event
-- is not opted out. The contact is reached only through ACTIVE link evidence
-- (not revoked, not erased): a revoked link (the wrong person) holds nothing.
--
-- ## ONE function states it
--
-- `awcms_crm_follow_up_contact_opted_out(tenant, lead)`: the task creation guard
-- of the application, and the stop predicate below, both call it, so the rule is
-- written once. SECURITY INVOKER: it reads with the caller's own privileges (the
-- worker's column grants of `sql/970` on link evidence, and the event table
-- both roles already read), adds none, and writes nothing.
--
-- ## What changes in the predicate
--
-- `awcms_crm_follow_up_stop_applies` gains one clause per stop row: a consent
-- stop from an inbound event (kind `consent_withdrawn` or `sender_blocked`,
-- source `inbound_event`) counts only while the contact is opted out. Every other
-- stop is exactly as before.

CREATE OR REPLACE FUNCTION awcms_crm_follow_up_contact_opted_out(
  p_tenant_id uuid,
  p_lead_id uuid
)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = public, pg_temp
AS $function$
  SELECT EXISTS (
    SELECT 1
      FROM awcms_contact_link_evidence ev
     WHERE ev.tenant_id = p_tenant_id
       AND ev.lead_id = p_lead_id
       AND ev.revoked_at IS NULL
       AND ev.erased_at IS NULL
       AND ev.contact_ref IS NOT NULL
       AND ev.contact_ref ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       AND EXISTS (
         SELECT 1
           FROM (
             SELECT DISTINCT ON (e.payload->>'purpose')
                    e.payload->>'action' AS action
               FROM awcms_domain_events e
              WHERE e.tenant_id = p_tenant_id
                AND e.aggregate_type = 'telegram_engagement_contact'
                AND e.aggregate_id = CASE
                      WHEN ev.contact_ref ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                      THEN ev.contact_ref::uuid END
                AND e.event_type = 'awcms.telegram_engagement.consent.changed'
                AND e.event_version = '1.0'
                AND e.producer_module = 'telegram_engagement'
                AND lower(e.payload->>'contactRef') = lower(ev.contact_ref)
                AND lower(e.payload->>'channelAccountId') = ev.channel_account_id::text
                AND e.payload->>'action' IN ('opt_in', 'opt_out')
              ORDER BY e.payload->>'purpose', e.event_sequence DESC
           ) latest
          WHERE latest.action = 'opt_out'
       )
  )
$function$;

REVOKE ALL ON FUNCTION awcms_crm_follow_up_contact_opted_out(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION awcms_crm_follow_up_contact_opted_out(uuid, uuid)
  TO awcms_app, awcms_worker;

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
       AND (s.source <> 'inbound_event'
            OR s.kind NOT IN ('consent_withdrawn', 'sender_blocked')
            OR awcms_crm_follow_up_contact_opted_out(p_tenant_id, p_lead_id))
  )
$function$;

COMMENT ON FUNCTION awcms_crm_follow_up_contact_opted_out(uuid, uuid) IS
  'Issue #1485 / ADR-0187 slice S3 -- does the lead''s ACTIVELY linked contact have an opt-out in force for ANY purpose (the latest consent event of each purpose, per channel account and contact, is an opt_out)? Called by the task creation guard (an active opt-out holds a cadence) and by awcms_crm_follow_up_stop_applies (a consent stop applies only while it is in force).';
