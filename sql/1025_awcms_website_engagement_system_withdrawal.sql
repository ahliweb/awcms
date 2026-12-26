-- website_engagement -- withdraw one submission without a person (Issue #2340,
-- ADR-0155 addendum of 26 December 2026). Forward-only.
--
-- ## Why
--
-- A controller that must erase sooner than the 30-day retention minimum (a
-- child's data whose guardian does not confirm within a week) needed a person to
-- press a button on every one of those days. A module may now ask for the
-- withdrawal of ONE submission, by id, through the port `website_submission`.
--
-- ## 1. Two reasons of the system
--
-- Added to the closed list. A row that carries one of them names no person: the
-- second CHECK. The reverse, "no person means a system reason", is held by the
-- port for every caller and by the policy below for a job. It is not a CHECK,
-- because rows written before this migration may break it.
--
-- ## 2. What a job may do (owner decision, 26 December 2026: column grants)
--
-- UPDATE on the five columns that are emptied and on `status`, `withdrawn_at`
-- and `withdrawal_reason`. NOT `withdrawn_by`: a job can never name a person.
--
-- SELECT on `status`, `source_id` and `privacy_class` of a submission, and on
-- `id`, `tenant_id` and `code` of a source: the withdrawal needs the state, and
-- its event carries the other three. Still no SELECT on a contact, a hash or a
-- masked value, so a job can neither read who the person is nor search for one.
--
-- ## 3. What the row must be before and after (RESTRICTIVE policy)
--
-- Before: `received`. After: `withdrawn`, now, for a system reason, with the five
-- contact columns NULL. So the new right can erase one live submission and do
-- nothing else. The worker already holds DELETE on this table (the retention
-- purge), so its power to destroy does not grow. The policy does not know about
-- legal holds: the port asks for them.
--
-- ## 4. No answer to a guess (the evidence guard of `sql/327`, re-created)
--
-- A trigger runs before the policy's WITH CHECK. The guard compared the contact
-- columns with OLD, so a job that wrote a guess got one error when it was wrong
-- and another when it was right. The guard now refuses a job first, on NEW alone,
-- with one message. For every other role it is the function of `sql/327`,
-- unchanged. "A job" is `awcms_worker` and its members, as in the policy; a
-- superuser is a member of every role and is left out.
--
-- What a job can still find out is whether a contact column is EMPTY: a
-- withdrawal that leaves one out succeeds only when it already was.
--
-- ## Rollback
--
-- A later migration revokes the UPDATE grant. The widened CHECK stays, because
-- rows may carry the new reasons. The guard may stay too: without the grant its
-- first branch is never reached.

ALTER TABLE awcms_engagement_submissions
  DROP CONSTRAINT IF EXISTS awcms_engagement_submissions_withdrawal_reason_check;

ALTER TABLE awcms_engagement_submissions
  ADD CONSTRAINT awcms_engagement_submissions_withdrawal_reason_check
    CHECK (withdrawal_reason IS NULL OR withdrawal_reason IN (
      'data_subject_request', 'consent_withdrawn', 'controller_decision',
      'consent_not_confirmed', 'erasure_request_executed'
    ));

ALTER TABLE awcms_engagement_submissions
  ADD CONSTRAINT awcms_engagement_submissions_system_reason_check
    CHECK (
      withdrawn_by IS NULL
      OR withdrawal_reason NOT IN ('consent_not_confirmed', 'erasure_request_executed')
    );

GRANT SELECT (status, source_id, privacy_class)
  ON awcms_engagement_submissions TO awcms_worker;

GRANT UPDATE (
  contact_encrypted, email_hash, phone_hash, email_masked, phone_masked,
  status, withdrawn_at, withdrawal_reason
) ON awcms_engagement_submissions TO awcms_worker;

GRANT SELECT (id, tenant_id, code) ON awcms_engagement_sources TO awcms_worker;

CREATE POLICY awcms_engagement_submissions_worker_withdrawal
  ON awcms_engagement_submissions
  AS RESTRICTIVE
  FOR UPDATE
  TO awcms_worker
  USING (status = 'received')
  WITH CHECK (
    status = 'withdrawn'
    AND withdrawn_at = now()
    AND withdrawal_reason IN ('consent_not_confirmed', 'erasure_request_executed')
    AND contact_encrypted IS NULL
    AND email_hash IS NULL
    AND phone_hash IS NULL
    AND email_masked IS NULL
    AND phone_masked IS NULL
  );

CREATE OR REPLACE FUNCTION awcms_engagement_submissions_evidence_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $function$
BEGIN
  IF pg_has_role(current_user, 'awcms_worker', 'USAGE')
     AND NOT EXISTS (
       SELECT 1 FROM pg_roles r WHERE r.rolname = current_user AND r.rolsuper
     )
     AND (NEW.status IS DISTINCT FROM 'withdrawn'
          OR NEW.contact_encrypted IS NOT NULL
          OR NEW.email_hash IS NOT NULL
          OR NEW.phone_hash IS NOT NULL
          OR NEW.email_masked IS NOT NULL
          OR NEW.phone_masked IS NOT NULL) THEN
    RAISE EXCEPTION 'a job may only withdraw a website submission and empty its contact'
      USING ERRCODE = '42501';
  END IF;

  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.source_id IS DISTINCT FROM OLD.source_id
     OR NEW.event_id IS DISTINCT FROM OLD.event_id
     OR NEW.kind IS DISTINCT FROM OLD.kind
     OR NEW.interaction_type IS DISTINCT FROM OLD.interaction_type
     OR NEW.topic IS DISTINCT FROM OLD.topic
     OR NEW.locale IS DISTINCT FROM OLD.locale
     OR NEW.privacy_class IS DISTINCT FROM OLD.privacy_class
     OR NEW.occurred_at IS DISTINCT FROM OLD.occurred_at
     OR NEW.received_at IS DISTINCT FROM OLD.received_at
     OR NEW.consent_purposes IS DISTINCT FROM OLD.consent_purposes
     OR NEW.consent_copy_version IS DISTINCT FROM OLD.consent_copy_version
     OR NEW.consent_page_path IS DISTINCT FROM OLD.consent_page_path
     OR NEW.consent_at IS DISTINCT FROM OLD.consent_at
     OR NEW.landing_path IS DISTINCT FROM OLD.landing_path
     OR NEW.referrer_host IS DISTINCT FROM OLD.referrer_host
     OR NEW.utm_source IS DISTINCT FROM OLD.utm_source
     OR NEW.utm_medium IS DISTINCT FROM OLD.utm_medium
     OR NEW.utm_campaign IS DISTINCT FROM OLD.utm_campaign
     OR NEW.utm_term IS DISTINCT FROM OLD.utm_term
     OR NEW.utm_content IS DISTINCT FROM OLD.utm_content
     OR NEW.origin_host IS DISTINCT FROM OLD.origin_host
     OR NEW.origin_via IS DISTINCT FROM OLD.origin_via
     OR NEW.challenge_outcome IS DISTINCT FROM OLD.challenge_outcome
     OR NEW.contract_version IS DISTINCT FROM OLD.contract_version THEN
    RAISE EXCEPTION 'a website submission is evidence; only its withdrawal may change'
      USING ERRCODE = '23514';
  END IF;

  -- The identifiers (blob, hashes, masked values) change only BY a withdrawal,
  -- which erases them; until then, and after it, they are immutable. The shape
  -- CHECK additionally forces them to NULL on a withdrawn row.
  IF (NEW.contact_encrypted IS DISTINCT FROM OLD.contact_encrypted
      OR NEW.email_hash IS DISTINCT FROM OLD.email_hash
      OR NEW.phone_hash IS DISTINCT FROM OLD.phone_hash
      OR NEW.email_masked IS DISTINCT FROM OLD.email_masked
      OR NEW.phone_masked IS DISTINCT FROM OLD.phone_masked)
     AND NOT (OLD.status = 'received' AND NEW.status = 'withdrawn') THEN
    RAISE EXCEPTION 'a website submission is evidence; only its withdrawal may change'
      USING ERRCODE = '23514';
  END IF;

  IF OLD.status = 'withdrawn'
     AND (NEW.status IS DISTINCT FROM OLD.status
          OR NEW.withdrawn_at IS DISTINCT FROM OLD.withdrawn_at
          OR NEW.withdrawal_reason IS DISTINCT FROM OLD.withdrawal_reason
          OR NEW.withdrawn_by IS DISTINCT FROM OLD.withdrawn_by) THEN
    RAISE EXCEPTION 'a withdrawal is one-way'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$function$;

COMMENT ON TABLE awcms_engagement_submissions IS
  'Issue #1153 / ADR-0155 -- what a visitor submitted through a website form, with authenticated provenance and explicit consent provenance. Direct identifiers are one encrypted blob plus keyed hashes and masked projections; no IP, fingerprint, cookie or user agent is stored. Erased by a withdrawal, of a person or (Issue #2340) of the system with a reason of its own; the row is removed only by the data_lifecycle retention purge.';
