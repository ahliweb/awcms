-- website_engagement -- a form source may show a notice instead of asking for
-- consent (Issue #2379, ADR-0155 addendum of 27 December 2026). Forward-only.
--
-- ## Why
--
-- A stored contact or lead had to carry the purpose `respond_to_inquiry`, which
-- means a box the visitor ticked. A website that only answers a question, and
-- shows a notice without a box, had to send it too. Its record then said that a
-- consent was given which nobody asked for.
--
-- ## 1. The setting of a source
--
-- `consent` (the default, and every source that exists) keeps today's rule.
-- `notice` says that the website shows a notice.
--
-- A `notice` source states its lawful basis: `pre_contract_request`,
-- `legitimate_interest` with a short reference to the controller's analysis, or
-- `public_task`. There is no default, and the CHECK refuses a notice without one.
-- A source that asks for consent has neither column. The reference is one line of
-- at most 200 characters. The pattern is a plain string: the regular expression
-- reads `\n` and `\u2028`, not the string.
--
-- ## 2. What a submission keeps
--
-- `consent_mode` and the two basis columns are copies of the source's setting when
-- the submission came in, so a later change of the setting does not change what an
-- older row means. They are NULL for an interaction (it has no consent at all) and
-- for a row written before this migration, which the rule of that time makes a
-- `consent` row.
--
-- ## 3. The shape of a row
--
-- A `notice` row can never hold `respond_to_inquiry`, so no reader can take it for
-- that consent. It keeps the version of the notice. `marketing_follow_up` stays a
-- separate box in both modes, and `consent_at` is set only when a box was ticked.
-- The comparison uses IS [NOT] DISTINCT FROM because a CHECK that answers NULL
-- lets the row through.
--
-- ## 4. The evidence guard of `sql/1025`, re-created
--
-- The same function with three more columns that never change.
--
-- ## 5. Locks
--
-- The three CHECKs on the submissions are added NOT VALID, so this file does not
-- scan the table under its ACCESS EXCLUSIVE lock. They check every new and changed
-- row at once. `sql/1052` validates the rows that exist, under a lock that lets
-- reads and writes go on.
--
-- ## Rollback
--
-- Set every source back to `consent`, each with a new copy version, which the
-- website must show too: a page that was open before still sends the old version
-- and is refused. A later migration may then restore the old CHECK once no
-- `notice` row is left.

ALTER TABLE awcms_engagement_sources
  ADD COLUMN IF NOT EXISTS consent_mode text NOT NULL DEFAULT 'consent';

ALTER TABLE awcms_engagement_sources
  ADD CONSTRAINT awcms_engagement_sources_consent_mode_check
    CHECK (consent_mode IN ('consent', 'notice'));

ALTER TABLE awcms_engagement_sources
  ADD COLUMN IF NOT EXISTS notice_lawful_basis text,
  ADD COLUMN IF NOT EXISTS notice_lawful_basis_reference text;

ALTER TABLE awcms_engagement_sources
  ADD CONSTRAINT awcms_engagement_sources_notice_basis_check
    CHECK (
      (consent_mode = 'notice') = (notice_lawful_basis IS NOT NULL)
      AND (notice_lawful_basis IS NULL
           OR notice_lawful_basis IN ('pre_contract_request', 'legitimate_interest', 'public_task'))
      AND (notice_lawful_basis IS NOT DISTINCT FROM 'legitimate_interest')
          = (notice_lawful_basis_reference IS NOT NULL)
      AND (notice_lawful_basis_reference IS NULL
           OR (char_length(notice_lawful_basis_reference) BETWEEN 1 AND 200
               AND notice_lawful_basis_reference = btrim(notice_lawful_basis_reference)
               AND notice_lawful_basis_reference !~ '[\n\r\u2028\u2029]'))
    );

ALTER TABLE awcms_engagement_submissions
  ADD COLUMN IF NOT EXISTS consent_mode text;

ALTER TABLE awcms_engagement_submissions
  ADD CONSTRAINT awcms_engagement_submissions_consent_mode_check
    CHECK (consent_mode IS NULL OR consent_mode IN ('consent', 'notice'))
    NOT VALID;

ALTER TABLE awcms_engagement_submissions
  ADD COLUMN IF NOT EXISTS notice_lawful_basis text,
  ADD COLUMN IF NOT EXISTS notice_lawful_basis_reference text;

ALTER TABLE awcms_engagement_submissions
  ADD CONSTRAINT awcms_engagement_submissions_notice_basis_check
    CHECK (
      (consent_mode IS NOT DISTINCT FROM 'notice') = (notice_lawful_basis IS NOT NULL)
      AND (notice_lawful_basis IS NULL
           OR notice_lawful_basis IN ('pre_contract_request', 'legitimate_interest', 'public_task'))
      AND (notice_lawful_basis IS NOT DISTINCT FROM 'legitimate_interest')
          = (notice_lawful_basis_reference IS NOT NULL)
      AND (notice_lawful_basis_reference IS NULL
           OR (char_length(notice_lawful_basis_reference) BETWEEN 1 AND 200
               AND notice_lawful_basis_reference = btrim(notice_lawful_basis_reference)
               AND notice_lawful_basis_reference !~ '[\n\r\u2028\u2029]'))
    )
    NOT VALID;

ALTER TABLE awcms_engagement_submissions
  DROP CONSTRAINT IF EXISTS awcms_engagement_submissions_shape_check;

ALTER TABLE awcms_engagement_submissions
  ADD CONSTRAINT awcms_engagement_submissions_shape_check
    CHECK (
      (kind = 'interaction'
        AND interaction_type IS NOT NULL
        AND privacy_class = 'anonymous'
        AND contact_encrypted IS NULL
        AND email_hash IS NULL AND phone_hash IS NULL
        AND email_masked IS NULL AND phone_masked IS NULL
        AND cardinality(consent_purposes) = 0
        AND consent_mode IS NULL
        AND consent_copy_version IS NULL
        AND consent_at IS NULL)
      OR
      (kind IN ('contact', 'lead')
        AND interaction_type IS NULL
        AND privacy_class = 'personal'
        AND consent_copy_version IS NOT NULL
        AND (
          (consent_mode IS DISTINCT FROM 'notice'
            AND consent_purposes @> ARRAY['respond_to_inquiry']::text[]
            AND consent_at IS NOT NULL)
          OR
          (consent_mode IS NOT DISTINCT FROM 'notice'
            AND NOT (consent_purposes @> ARRAY['respond_to_inquiry']::text[])
            AND (consent_at IS NOT NULL) = (cardinality(consent_purposes) > 0)))
        AND (
          (status = 'received'
            AND contact_encrypted IS NOT NULL
            AND (email_hash IS NOT NULL OR phone_hash IS NOT NULL))
          OR
          (status = 'withdrawn'
            AND contact_encrypted IS NULL
            AND email_hash IS NULL AND phone_hash IS NULL
            AND email_masked IS NULL AND phone_masked IS NULL)))
    ) NOT VALID;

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
     OR NEW.consent_mode IS DISTINCT FROM OLD.consent_mode
     OR NEW.notice_lawful_basis IS DISTINCT FROM OLD.notice_lawful_basis
     OR NEW.notice_lawful_basis_reference IS DISTINCT FROM OLD.notice_lawful_basis_reference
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

COMMENT ON COLUMN awcms_engagement_sources.consent_mode IS
  'Issue #2379 / ADR-0155 -- `consent`: the website asks for a tick before it sends the form (respond_to_inquiry is required). `notice`: the website only shows a notice, and a submission carries no consent to be answered.';

COMMENT ON COLUMN awcms_engagement_sources.notice_lawful_basis IS
  'Issue #2379 / ADR-0155 -- the lawful basis that the controller states for a `notice` source. NULL for a source that asks for consent.';

COMMENT ON COLUMN awcms_engagement_sources.notice_lawful_basis_reference IS
  'Issue #2379 / ADR-0155 -- a short reference to the controller''s own analysis of a legitimate interest. NULL for every other basis. No personal data.';

COMMENT ON COLUMN awcms_engagement_submissions.consent_mode IS
  'Issue #2379 / ADR-0155 -- the consent_mode of the source when the submission came in. NULL for an interaction, and for a contact or lead written before sql/1050, which was always a consent.';

COMMENT ON COLUMN awcms_engagement_submissions.notice_lawful_basis IS
  'Issue #2379 / ADR-0155 -- the lawful basis that the source stated when the submission came in. NULL without a notice.';

COMMENT ON COLUMN awcms_engagement_submissions.notice_lawful_basis_reference IS
  'Issue #2379 / ADR-0155 -- the reference that the source had when the submission came in.';

COMMENT ON COLUMN awcms_engagement_submissions.consent_purposes IS
  'ADR-0155 section 5 / ADR-0148 I8 -- the purposes the visitor explicitly ticked. respond_to_inquiry and marketing_follow_up are separate; the second is never implied by the first. A contact/lead without the first is refused by the shape CHECK, except in the mode `notice` (Issue #2379), where the first can never be stored.';

COMMENT ON COLUMN awcms_engagement_submissions.consent_copy_version IS
  'ADR-0155 section 5 -- the version of the consent text, or in the mode `notice` of the notice, that the website showed.';
