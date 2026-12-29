-- Issue #2463 (ADR-0203): the purge of the email queue keeps the mail of a
-- person whose processing is restricted, or asked to be. An email row names an
-- address and no person, so `email:queue:purge` (role awcms_worker) matches the
-- address against the login identifiers and the email identifiers of restricted
-- profiles (owner decision of 30 December 2026).
--
-- The worker already reads the login identifier (sql/304) and, of a
-- restriction, the tenant, profile and status (sql/1233). It held nothing on
-- awcms_profile_identifiers. It gets the four columns the match needs, and a
-- RESTRICTIVE policy that shows it email rows only: `normalized_value` also
-- holds phone numbers and, for rows written so, national and tax numbers.

GRANT SELECT (tenant_id, profile_id, identifier_type, normalized_value)
  ON awcms_profile_identifiers TO awcms_worker;

DROP POLICY IF EXISTS awcms_profile_identifiers_worker_email_only
  ON awcms_profile_identifiers;

CREATE POLICY awcms_profile_identifiers_worker_email_only
  ON awcms_profile_identifiers
  AS RESTRICTIVE
  FOR SELECT
  TO awcms_worker
  USING (identifier_type = 'email');
