-- website_engagement -- validate the three CHECKs that `sql/1050` added NOT VALID
-- (Issue #2379). Forward-only.
--
-- A separate file on purpose: the runner holds the locks of a file to its end.
-- VALIDATE takes only SHARE UPDATE EXCLUSIVE, so the scan of the table does not
-- stop reads or writes, as it would inside `sql/1050`.
--
-- No existing row can fail. Every row was written under the old CHECK, and the
-- new ones ask the same of a row whose `consent_mode` is NULL. If one does fail,
-- the statement names the constraint; the CHECK stays in force for new rows.

ALTER TABLE awcms_engagement_submissions
  VALIDATE CONSTRAINT awcms_engagement_submissions_consent_mode_check;

ALTER TABLE awcms_engagement_submissions
  VALIDATE CONSTRAINT awcms_engagement_submissions_notice_basis_check;

ALTER TABLE awcms_engagement_submissions
  VALIDATE CONSTRAINT awcms_engagement_submissions_shape_check;
