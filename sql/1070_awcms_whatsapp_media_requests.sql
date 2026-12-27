-- `whatsapp_delivery` - a module of the app asks for a file somebody sent over
-- WhatsApp (Issue #2359, ADR-0133 and ADR-0150 addenda of 27 December 2026).
-- Forward-only and additive. The migration runner wraps the file in a
-- transaction.
--
-- ## What is stored
--
-- One row per file a module ASKED for. Not the file, and no address, file name,
-- caption, declared type, number or user id: Meta's id of the file, the hash the
-- webhook announced, whose module wants it, and a keyed hash of the sender, so
-- that an erasure finds it.
--
-- ## What stays after the end
--
-- The guard empties the file's id and hash in every end status, for EVERY role,
-- and an ended request stays ended. It also stamps `created_at` with the clock
-- of the database: the worker's right to delete rests on that column.
--
-- ## Who may do what
--
-- `awcms_app` asks and erases; it may not delete. `awcms_worker` asks too (a job
-- of the consuming module), moves a request on, and deletes only what is older
-- than eight days: Meta's seven days and one more.
--
-- ## Rollback
--
-- Drop the table. No other table refers to it.

CREATE TABLE IF NOT EXISTS awcms_whatsapp_media_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES awcms_tenants (id),
  receiver_key text NOT NULL,
  reference text NOT NULL,
  account_id uuid NOT NULL,
  media_id text,
  expected_sha256 text,
  max_bytes integer NOT NULL,
  sender_hash text NOT NULL,
  status text NOT NULL DEFAULT 'waiting',
  reason text,
  attempts smallint NOT NULL DEFAULT 0,
  next_attempt_at timestamptz DEFAULT now(),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT awcms_whatsapp_media_requests_key
    UNIQUE (tenant_id, receiver_key, reference),
  CONSTRAINT awcms_whatsapp_media_requests_account_fk
    FOREIGN KEY (tenant_id, account_id)
    REFERENCES awcms_channel_accounts (tenant_id, id),
  CONSTRAINT awcms_whatsapp_media_requests_form_check CHECK (
    receiver_key ~ '^[a-z][a-z0-9_]{0,99}\.[a-z][a-z0-9_]{0,99}$'
    AND reference ~ '^[A-Za-z0-9._:-]{1,200}$'
    AND (media_id IS NULL OR media_id ~ '^[0-9]{1,40}$')
    AND (expected_sha256 IS NULL OR expected_sha256 ~ '^[0-9a-f]{64}$')
    AND char_length(sender_hash) BETWEEN 1 AND 200
    AND max_bytes BETWEEN 1 AND 16777216
    AND attempts >= 0
  ),
  CONSTRAINT awcms_whatsapp_media_requests_status_check CHECK (
    CASE status
      WHEN 'waiting' THEN reason IS NULL
      WHEN 'fetching' THEN reason IS NULL
      WHEN 'delivered' THEN reason IS NULL
      WHEN 'failed' THEN reason IS NOT NULL AND reason IN (
        'expired', 'too_large', 'account_unavailable', 'type_not_supported',
        'hash_mismatch', 'refused', 'not_fetched')
      WHEN 'cancelled' THEN reason IS NOT NULL AND reason IN (
        'receiver_unavailable', 'sender_erased')
      ELSE false
    END
  ),
  CONSTRAINT awcms_whatsapp_media_requests_open_check CHECK (
    CASE WHEN status IN ('waiting', 'fetching') THEN
      num_nulls(media_id, expected_sha256, next_attempt_at) = 0
    ELSE
      num_nonnulls(media_id, expected_sha256, next_attempt_at) = 0
    END
  )
);

CREATE INDEX IF NOT EXISTS awcms_whatsapp_media_requests_due_idx
  ON awcms_whatsapp_media_requests (tenant_id, next_attempt_at)
  WHERE status IN ('waiting', 'fetching');
CREATE INDEX IF NOT EXISTS awcms_whatsapp_media_requests_created_idx
  ON awcms_whatsapp_media_requests (tenant_id, created_at);
CREATE INDEX IF NOT EXISTS awcms_whatsapp_media_requests_sender_idx
  ON awcms_whatsapp_media_requests (tenant_id, sender_hash);
CREATE INDEX IF NOT EXISTS awcms_whatsapp_media_requests_account_idx
  ON awcms_whatsapp_media_requests (tenant_id, account_id);

CREATE OR REPLACE FUNCTION awcms_whatsapp_media_requests_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $function$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.created_at := now();
  ELSIF OLD.status IN ('delivered', 'failed', 'cancelled')
        AND NEW.status <> OLD.status THEN
    RAISE EXCEPTION 'an ended WhatsApp media request stays ended'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.status IN ('delivered', 'failed', 'cancelled') THEN
    NEW.media_id := NULL;
    NEW.expected_sha256 := NULL;
    NEW.next_attempt_at := NULL;
  END IF;

  RETURN NEW;
END;
$function$;

CREATE TRIGGER awcms_whatsapp_media_requests_guard
  BEFORE INSERT OR UPDATE ON awcms_whatsapp_media_requests
  FOR EACH ROW
  EXECUTE FUNCTION awcms_whatsapp_media_requests_guard();

COMMENT ON TABLE awcms_whatsapp_media_requests IS
  'Issue #2359 - files people sent over WhatsApp that a module of the app asked for. Never the file, its address, its name or who sent it in readable form. Deleted after eight days.';
COMMENT ON COLUMN awcms_whatsapp_media_requests.reference IS
  'Issue #2359 - the asking module''s own id of the file, opaque here. One request per receiver and reference.';
COMMENT ON COLUMN awcms_whatsapp_media_requests.sender_hash IS
  'Issue #2359 - keyed hash of the number or the user id of the sender, for erasure only.';
COMMENT ON FUNCTION awcms_whatsapp_media_requests_guard() IS
  'Issue #2359 - an ended request stays ended and keeps neither the id nor the hash of the file; its age is the clock of the database. For every role.';

ALTER TABLE awcms_whatsapp_media_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE awcms_whatsapp_media_requests FORCE ROW LEVEL SECURITY;

CREATE POLICY awcms_whatsapp_media_requests_tenant_isolation
  ON awcms_whatsapp_media_requests
  USING (tenant_id = current_setting('app.current_tenant_id')::uuid)
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id')::uuid);

REVOKE DELETE ON awcms_whatsapp_media_requests FROM awcms_app;

GRANT SELECT, INSERT, DELETE ON awcms_whatsapp_media_requests TO awcms_worker;
GRANT UPDATE (status, reason, attempts, next_attempt_at, updated_at)
  ON awcms_whatsapp_media_requests TO awcms_worker;

-- As in sql/365: the worker's DELETE is for the purge only. `security:readiness`
-- pins the expression.
CREATE POLICY awcms_whatsapp_media_requests_worker_purge_only
  ON awcms_whatsapp_media_requests
  AS RESTRICTIVE
  FOR DELETE
  TO awcms_worker
  USING (created_at < now() - interval '8 days');
