-- `whatsapp_delivery` - a reply can carry one file (Issue #2342, ADR-0133
-- addendum of 2026-12-26). Forward-only and additive. No rows are written. The
-- migration runner wraps the file in a transaction.
--
-- ## What is stored
--
-- Not the file: where the owning module keeps it (`attachment_source`, an
-- opaque `attachment_reference`), what it must be (type, size, SHA-256) and the
-- name the person sees. Written once at enqueue, copied from the caller.
--
-- ## What stays after the end
--
-- A reference, a hash and a file name say something about a person ("Quotation
-- for ...") and have no use once the message ended. The trigger empties them for
-- EVERY role and every way a message can end (sent, failed, cancelled, expired,
-- erased), so no code path can forget it. Source, type and size stay: they count.
--
-- `awcms_worker` gets no new grant: UPDATE is by column (sql/392) and none of
-- these columns is on its list. A BEFORE trigger needs no column privilege.

-- One statement per column: `subject-data:registry:check` reads only the first
-- ADD COLUMN of a statement.
ALTER TABLE awcms_whatsapp_messages ADD COLUMN attachment_source text;
ALTER TABLE awcms_whatsapp_messages ADD COLUMN attachment_reference text;
ALTER TABLE awcms_whatsapp_messages ADD COLUMN attachment_mime_type text;
ALTER TABLE awcms_whatsapp_messages ADD COLUMN attachment_size_bytes integer;
ALTER TABLE awcms_whatsapp_messages ADD COLUMN attachment_sha256 text;
ALTER TABLE awcms_whatsapp_messages ADD COLUMN attachment_name text;

CREATE OR REPLACE FUNCTION awcms_whatsapp_messages_attachment_clear()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $function$
BEGIN
  IF NEW.status IN ('sent', 'failed', 'cancelled', 'expired') THEN
    NEW.attachment_reference := NULL;
    NEW.attachment_sha256 := NULL;
    NEW.attachment_name := NULL;
  END IF;

  RETURN NEW;
END;
$function$;

CREATE TRIGGER awcms_whatsapp_messages_attachment_clear
  BEFORE INSERT OR UPDATE ON awcms_whatsapp_messages
  FOR EACH ROW
  EXECUTE FUNCTION awcms_whatsapp_messages_attachment_clear();

ALTER TABLE awcms_whatsapp_messages
  ADD CONSTRAINT awcms_whatsapp_messages_attachment_whole_check CHECK (
    CASE WHEN attachment_source IS NULL THEN
      num_nonnulls(attachment_reference, attachment_mime_type,
                   attachment_size_bytes, attachment_sha256,
                   attachment_name) = 0
    ELSE
      num_nulls(attachment_mime_type, attachment_size_bytes) = 0
      AND (status IN ('sent', 'failed', 'cancelled', 'expired')
           OR num_nulls(attachment_reference, attachment_sha256,
                        attachment_name) = 0)
    END
  ),
  -- One file from the tenant's own number, and never sent twice (#2324).
  ADD CONSTRAINT awcms_whatsapp_messages_attachment_send_check CHECK (
    attachment_source IS NULL
    OR (delivery_policy = 'at_most_once' AND purpose = 'transactional'
        AND sender_account_id IS NOT NULL)
  ),
  ADD CONSTRAINT awcms_whatsapp_messages_attachment_form_check CHECK (
    (attachment_source IS NULL
      OR attachment_source ~ '^[a-z][a-z0-9_]{0,99}\.[a-z][a-z0-9_]{0,99}$')
    AND (attachment_reference IS NULL
      OR attachment_reference ~ '^[A-Za-z0-9._:-]{1,200}$')
    AND (attachment_sha256 IS NULL OR attachment_sha256 ~ '^[0-9a-f]{64}$')
    AND (attachment_name IS NULL
      OR char_length(attachment_name) BETWEEN 1 AND 200)
  ),
  ADD CONSTRAINT awcms_whatsapp_messages_attachment_size_check CHECK (
    attachment_source IS NULL
    OR (attachment_mime_type = 'application/pdf'
        AND attachment_size_bytes BETWEEN 1 AND 16777216)
    OR (attachment_mime_type IN ('image/jpeg', 'image/png')
        AND attachment_size_bytes BETWEEN 1 AND 5242880)
  );

COMMENT ON COLUMN awcms_whatsapp_messages.attachment_source IS
  'Issue #2342 - the declared source (<module>.<name>) that hands over the file. NULL: a message without a file.';
COMMENT ON COLUMN awcms_whatsapp_messages.attachment_reference IS
  'Issue #2342 - opaque id of the file in its source, never a URL or a path. Emptied when the message ends.';
COMMENT ON COLUMN awcms_whatsapp_messages.attachment_sha256 IS
  'Issue #2342 - what the file must hash to before it is uploaded. Emptied when the message ends.';
COMMENT ON COLUMN awcms_whatsapp_messages.attachment_name IS
  'Issue #2342 - the file name the person sees. Personal data. Emptied when the message ends.';
COMMENT ON FUNCTION awcms_whatsapp_messages_attachment_clear() IS
  'Issue #2342 - empties the reference, hash and name of the file in every terminal status, for every role.';
