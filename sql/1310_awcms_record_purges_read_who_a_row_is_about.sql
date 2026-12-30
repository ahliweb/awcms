-- Issue #2463 (ADR-0203 section 7): two more jobs of the role awcms_worker ask
-- whether the person a row is about has a processing restriction.
--
-- * `data-lifecycle:archive-purge` matches an old newsletter subscriber by its
--   address, as sql/1300 does for invitations.
-- * `crm-follow-up:retention:purge` reaches the person of a task through the
--   link from the lead to a profile (ADR-0188), and which lead was merged into
--   which. No name and no evidence.
--
-- Additive: column grants only. The restrictions (sql/1233), the login
-- identifiers (sql/304) and the email identifiers (sql/1280) are already
-- readable.

GRANT SELECT (email_normalized) ON awcms_newsletter_subscribers TO awcms_worker;

GRANT SELECT (tenant_id, module_key, entity_type, entity_id, profile_id)
  ON awcms_profile_entity_links TO awcms_worker;

GRANT SELECT (merged_into_lead_id) ON awcms_crm_leads TO awcms_worker;
