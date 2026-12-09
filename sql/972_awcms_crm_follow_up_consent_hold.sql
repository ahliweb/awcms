-- crm_follow_up -- an ACTIVE opt-out holds a cadence (Issue #1485 O2, ADR-0187
-- slice S3, owner decision of 9 December 2026). Forward-only; `sql/970` and
-- `sql/971` are applied and are NOT edited. This file has not been applied
-- anywhere past its own branch, so the audit round of #1904 edits it in place.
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
-- ## "In force" is read from the LEDGER, through a port of `telegram_engagement`
--
-- The consent state is `telegram_engagement`'s own, authoritative fact: the
-- append-only ledger `awcms_telegram_engagement_consents` (its opt-in policy
-- belongs to the webhook path, and the dispatcher role cannot write an opt-in
-- there, `sql/353`). It is NOT read from the event log: the dispatcher role may
-- append a `consent.changed` event of any payload (its INSERT policy bounds the
-- type and the producer, not the payload), so an event is evidence of what was
-- announced, not of what the ledger holds, and a forged `opt_in` event would have
-- lifted a hold (audit of #1904, MEDIUM-A).
--
-- The port is `awcms_telegram_engagement_contact_opted_out(tenant, account,
-- contact)`: for each purpose the ledger row with the greatest `evidence_seq`
-- for this contact decides (the evidence order of `sql/350`, drawn under the
-- contact row lock, i.e. commit order for one contact), and the contact is opted
-- out if ANY purpose's latest action is `opt_out`; a purpose with no row is not
-- opted out; a contact of another account, another tenant or an unknown
-- reference is not opted out. It is a SECURITY DEFINER function owned by a
-- dedicated NOLOGIN, memberless role (`awcms_telegram_consent_state_reader`)
-- that holds a column SELECT of exactly the five consent columns and three
-- contact columns the body reads and nothing else (the `sql/285` pattern, so
-- `payroll:catalog-boundary:check` passes and FORCE RLS applies to the owner),
-- adds no policy, reads nothing under a session tenant that differs from its
-- argument (it answers `false` there: a repair script or fixture without a
-- tenant context holds nothing, while every application path runs under one),
-- writes nothing, and is executable by `awcms_app` and `awcms_worker` only. The
-- capability is `consent_state` 1.0.0 (`_shared/ports/consent-state-port.ts`).
--
-- ## ONE function in crm_follow_up states the hold
--
-- `awcms_crm_follow_up_contact_opted_out(tenant, lead)`: is ANY actively linked
-- contact of the lead (link evidence neither revoked nor erased) opted out
-- according to the port? The task creation guard of the application, the
-- dispatch re-check, the stop predicate below and the task insert guard all call
-- it, so the rule is written once. SECURITY INVOKER: it reads link evidence with
-- the caller's own privileges (the worker's column grants of `sql/970`).
--
-- ## What changes in the predicate and the insert guard
--
-- `awcms_crm_follow_up_stop_applies` gains one clause per stop row: a consent
-- stop from an inbound event (kind `consent_withdrawn` or `sender_blocked`,
-- source `inbound_event`) counts only while the contact is opted out. Every other
-- stop is exactly as before. The task insert guard also refuses a task for a
-- lead whose contact is opted out (`CRM_FOLLOW_UP_CONSENT_HOLD`), fail-closed in
-- the database, so a path that forgets the application's own check cannot start
-- a held cadence.

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = 'awcms_telegram_consent_state_reader'
  ) THEN
    CREATE ROLE awcms_telegram_consent_state_reader
      NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
END
$$;

GRANT USAGE ON SCHEMA public TO awcms_telegram_consent_state_reader;
GRANT SELECT (tenant_id, contact_id, purpose, action, evidence_seq)
  ON awcms_telegram_engagement_consents TO awcms_telegram_consent_state_reader;
GRANT SELECT (tenant_id, id, account_id)
  ON awcms_telegram_engagement_contacts TO awcms_telegram_consent_state_reader;

CREATE OR REPLACE FUNCTION awcms_telegram_engagement_contact_opted_out(
  p_tenant_id uuid,
  p_account_id uuid,
  p_contact_ref text
)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_context text := nullif(current_setting('app.current_tenant_id', true), '');
  v_opted_out boolean;
BEGIN
  IF p_tenant_id IS NULL
     OR p_account_id IS NULL
     OR p_contact_ref IS NULL
     OR v_context IS NULL
     OR p_tenant_id IS DISTINCT FROM v_context::uuid
     OR p_contact_ref !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    RETURN false;
  END IF;

  SELECT COALESCE(bool_or(latest.action = 'opt_out'), false)
    INTO v_opted_out
    FROM (
      SELECT DISTINCT ON (c.purpose) c.action
        FROM awcms_telegram_engagement_consents c
        JOIN awcms_telegram_engagement_contacts k
          ON k.tenant_id = c.tenant_id AND k.id = c.contact_id
       WHERE c.tenant_id = p_tenant_id
         AND c.contact_id = p_contact_ref::uuid
         AND k.account_id = p_account_id
       ORDER BY c.purpose, c.evidence_seq DESC
    ) latest;

  RETURN v_opted_out;
END;
$function$;

REVOKE ALL ON FUNCTION awcms_telegram_engagement_contact_opted_out(uuid, uuid, text)
  FROM PUBLIC;
ALTER FUNCTION awcms_telegram_engagement_contact_opted_out(uuid, uuid, text)
  OWNER TO awcms_telegram_consent_state_reader;
GRANT EXECUTE ON FUNCTION awcms_telegram_engagement_contact_opted_out(uuid, uuid, text)
  TO awcms_app, awcms_worker;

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
       AND awcms_telegram_engagement_contact_opted_out(
             p_tenant_id, ev.channel_account_id, ev.contact_ref)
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

  -- An opt-out in force holds a cadence that would start (owner decision of
  -- 9 December 2026): fail-closed here, whatever path inserts the task.
  IF awcms_crm_follow_up_contact_opted_out(NEW.tenant_id, NEW.lead_id) THEN
    RAISE EXCEPTION 'awcms_crm_follow_up: CRM_FOLLOW_UP_CONSENT_HOLD'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$function$;

COMMENT ON FUNCTION awcms_telegram_engagement_contact_opted_out(uuid, uuid, text) IS
  'Issue #1485 / ADR-0187 slice S3, capability consent_state 1.0.0 -- does the contact have an opt-out in force for ANY purpose, read from the AUTHORITATIVE consent ledger (the latest row of each purpose by evidence_seq)? Never from the event log. Narrow SECURITY DEFINER, owner awcms_telegram_consent_state_reader; answers false under a mismatching tenant context; EXECUTE for awcms_app and awcms_worker only.';

COMMENT ON FUNCTION awcms_crm_follow_up_contact_opted_out(uuid, uuid) IS
  'Issue #1485 / ADR-0187 slice S3 -- does ANY actively linked contact of the lead have an opt-out in force (the consent_state port)? Called by the creation guard, the dispatch re-check, the stop predicate and the task insert guard.';
