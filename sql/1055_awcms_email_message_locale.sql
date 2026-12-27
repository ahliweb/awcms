-- Issue #2315: the language a queued mail is written in.
--
-- The subject is rendered when a mail is queued and the body when it is sent.
-- The dispatcher rendered every body in the tenant's default language, so a
-- mail that was asked for in another language had its title in one language and
-- its body in the other. The queue row now says which language it is.
--
-- NULL means the tenant's default language at the time of sending. That is what
-- every row already in the queue gets, and what a worker leaves behind:
-- `awcms_worker` may INSERT ten named columns (sql/302) and this is not one of
-- them, on purpose. Its UPDATE columns (sql/415) do not change either.
--
-- Rollback: roll the code back first. A release from before this file ignores the
-- column; the release that came with it reads and writes it, so the column may be
-- dropped only after no such process runs.

ALTER TABLE awcms_email_messages
  ADD COLUMN locale text
    CONSTRAINT awcms_email_messages_locale_check
    CHECK (locale IS NULL OR locale ~ '^[a-z]{2}$');

COMMENT ON COLUMN awcms_email_messages.locale IS
  'Language of the title and the body (Issue #2315), a two-letter code. NULL: the default language of the tenant when the mail is sent.';
