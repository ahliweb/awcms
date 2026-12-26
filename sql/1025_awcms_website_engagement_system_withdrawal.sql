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
-- Before: `received`. After: `withdrawn`, now, for a system reason. With the
-- shape CHECK of `sql/325` and the evidence guard of `sql/327`, neither of which
-- changes, the new right can erase one live submission and do nothing else. The
-- worker already holds DELETE on this table (the retention purge), so its power
-- to destroy does not grow. The policy does not know about legal holds: the port
-- asks for them.
--
-- ## Rollback
--
-- A later migration revokes the UPDATE grant. The widened CHECK stays, because
-- rows may carry the new reasons.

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
  );

COMMENT ON TABLE awcms_engagement_submissions IS
  'Issue #1153 / ADR-0155 -- what a visitor submitted through a website form, with authenticated provenance and explicit consent provenance. Direct identifiers are one encrypted blob plus keyed hashes and masked projections; no IP, fingerprint, cookie or user agent is stored. Erased by a withdrawal, of a person or (Issue #2340) of the system with a reason of its own; the row is removed only by the data_lifecycle retention purge.';
