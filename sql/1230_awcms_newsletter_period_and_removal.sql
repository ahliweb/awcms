-- newsletter -- an address that left is kept for one year, and an operator can
-- remove an address (Issue #2449). Forward-only.
--
-- 1. Every `unsubscribed` row has its date, because the year counts from it. A
--    row without one (written by an import) gets the time of its last change.
-- 2. The delete floor of `awcms_worker` (sql/1210) gets a second case: an
--    address that left more than 365 days ago. The owner fixed the period
--    (27 December 2026), so the number stands here and not in a setting.
-- 3. A `suppressed` address that is removed keeps only a keyed hash, the same
--    value as in `awcms_email_suppression_list`. It is what refuses the address
--    when somebody enters it again. The CHECK says what such a row may still
--    hold, so it cannot become a subscriber again.
--
-- Locks: ACCESS EXCLUSIVE on the subscribers until the file commits, with one
-- scan for the two CHECKs. The table holds thousands of rows.
--
-- Rollback: a release from before this file runs on this schema. It does not
-- know the hash, so it would send a confirmation mail to a removed address that
-- somebody enters again. A removed address does not come back.
--
-- No explicit BEGIN/COMMIT: the migration runner wraps each file.

-- 1. The date.
DO $migration$
DECLARE
  v_tenant uuid;
  v_previous text := current_setting('app.current_tenant_id', true);
BEGIN
  FOR v_tenant IN SELECT id FROM awcms_tenants ORDER BY id LOOP
    PERFORM set_config('app.current_tenant_id', v_tenant::text, true);
    UPDATE awcms_newsletter_subscribers
    SET unsubscribed_at = updated_at
    WHERE tenant_id = v_tenant
      AND status = 'unsubscribed'
      AND unsubscribed_at IS NULL;
  END LOOP;

  PERFORM set_config('app.current_tenant_id', COALESCE(v_previous, ''), true);
END
$migration$;

ALTER TABLE awcms_newsletter_subscribers
  ADD CONSTRAINT awcms_newsletter_subscribers_unsubscribed_check
    CHECK (status <> 'unsubscribed' OR unsubscribed_at IS NOT NULL);

-- 2. The period.
GRANT SELECT (unsubscribed_at) ON awcms_newsletter_subscribers TO awcms_worker;

DROP POLICY IF EXISTS awcms_newsletter_subscribers_worker_retention_floor
  ON awcms_newsletter_subscribers;

CREATE POLICY awcms_newsletter_subscribers_worker_retention_floor
  ON awcms_newsletter_subscribers
  AS RESTRICTIVE
  FOR DELETE
  TO awcms_worker
  USING (
    (
      status = 'pending'
      AND COALESCE(confirmation_sent_at, created_at) < now() - interval '7 days'
    )
    OR (
      status = 'unsubscribed'
      AND unsubscribed_at < now() - interval '365 days'
    )
  );

-- 3. The removal.
ALTER TABLE awcms_newsletter_subscribers
  ADD COLUMN IF NOT EXISTS email_hash text,
  ALTER COLUMN email DROP NOT NULL,
  ALTER COLUMN email_normalized DROP NOT NULL;

ALTER TABLE awcms_newsletter_subscribers
  ADD CONSTRAINT awcms_newsletter_subscribers_removed_check
    CHECK (
      (
        email_hash IS NULL
        AND email IS NOT NULL
        AND email_normalized IS NOT NULL
      )
      OR (
        email_hash IS NOT NULL
        AND email_hash ~ '^[a-z0-9]{1,8}:[0-9a-f]{64}$'
        AND status = 'suppressed'
        AND email IS NULL
        AND email_normalized IS NULL
        AND locale IS NULL
        AND confirmation_token_hash IS NULL
        AND consent_ip_hash IS NULL
      )
    );

-- The public form asks for it on every sign-up. Not unique: a second row with the
-- same hash does no harm.
CREATE INDEX IF NOT EXISTS awcms_newsletter_subscribers_email_hash_idx
  ON awcms_newsletter_subscribers (tenant_id, email_hash)
  WHERE email_hash IS NOT NULL;

COMMENT ON COLUMN awcms_newsletter_subscribers.email_hash IS
  'Only on a removed suppressed address: the keyed hash (keyId:hex, HMAC-SHA256 under EMAIL_RECIPIENT_HASH_KEYS, purpose email.recipient, tenant-bound) that keeps the address refused. NULL on every other row.';
