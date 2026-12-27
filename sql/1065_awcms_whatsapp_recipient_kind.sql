-- `whatsapp_delivery` - a message can go to somebody Meta names only by a
-- business-scoped user id (Issue #2347, ADR-0133 addendum of 2026-12-27).
-- Forward-only and additive. No rows are written: every message so far went to
-- a number. The migration runner wraps the file in a transaction.
--
-- The id goes into `recipient`, the column that erasure, purge, export
-- redaction and the masked form already cover. `recipient_kind` says which of
-- the two it is, because the hash, the request and the status depend on it.
--
-- `awcms_worker` gets no new grant: UPDATE is by column (sql/392) and this
-- column is not on its list, so the dispatcher cannot turn one into the other.

ALTER TABLE awcms_whatsapp_messages
  ADD COLUMN recipient_kind text NOT NULL DEFAULT 'phone';

ALTER TABLE awcms_whatsapp_messages
  ADD CONSTRAINT awcms_whatsapp_messages_recipient_kind_check
    CHECK (recipient_kind IN ('phone', 'user_id')),
  -- Only a tenant-owned Meta number knows such an id, and Meta sends no
  -- one-time code to it.
  ADD CONSTRAINT awcms_whatsapp_messages_recipient_user_id_check CHECK (
    recipient_kind <> 'user_id'
    OR (sender_account_id IS NOT NULL
        AND purpose <> 'security'
        AND (recipient = '[erased]'
             OR recipient ~ '^[A-Z]{2}\.[A-Za-z0-9]{1,128}$'))
  );

COMMENT ON COLUMN awcms_whatsapp_messages.recipient_kind IS
  'Issue #2347 - what `recipient` holds: `phone` (E.164) or `user_id` (Meta''s business-scoped user id). Decides the hash, the request field and how a status is matched.';
