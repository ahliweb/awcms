-- "Send a test email" from /admin/email-senders (Issue #1521, follow-up of
-- #1162, ADR-0151 sections 2, 4 and 6).
--
-- Two additions, both consumed by the route added in the same change
-- (`POST /api/v1/email/senders/{accountId}/test-send`): the permission that
-- gates it, and the per-tenant allowlist of addresses a test may be sent to.
--
-- ## The permission
--
--   senders.test   Send ONE fixed test message through a ready tenant-owned
--                  Mailketing sender identity, to the caller's own login
--                  address or to an address on the tenant's test-recipient
--                  allowlist. HIGH-RISK (`test`): it makes the provider send
--                  real mail as the tenant's brand and spends its credit, so it
--                  needs an `Idempotency-Key`, an explicit confirmation, is
--                  rate-limited, and is audited at `warning`. It is NOT
--                  `senders.use`: a role allowed to choose the sender of an
--                  announcement is not thereby allowed to fire probe mail.
--
-- Same limitation as every prior permission-seed migration: this extends the
-- GLOBAL catalog only; a tenant created earlier needs
-- `bun run identity-access:permissions:backfill` before its roles hold it.
--
-- ## The allowlist
--
-- `awcms_email_test_recipients` holds the addresses (other than the caller's
-- own) a test message may go to. It stores a HASH of the normalised address and
-- the masked display form, never the address itself: a lookup needs only the
-- hash, and the queue row of an actual test message carries the address like
-- any other message does (and is erased with it by the queue's retention).
--
-- It is read by the request role and written by nothing at runtime yet: this
-- change ships no management endpoint (the issue's scope is the one route and
-- its control), so `awcms_app` holds SELECT only and an operator adds a row
-- with a reviewed statement. Granting the request role a write it never makes
-- would be a privilege with no caller; the change that adds the management
-- route adds the grant with it. FORCE row level security: the request role
-- sees only its own tenant's rows, and a missing GUC matches nothing.
INSERT INTO awcms_permissions (module_key, activity_code, action, description)
VALUES
  ('email', 'senders', 'test',
   'Send one fixed test email through a ready tenant-owned Mailketing sender identity to the caller''s own login address or an allow-listed test recipient (high-risk, confirmed, rate-limited, audited at warning)')
ON CONFLICT (module_key, activity_code, action) DO NOTHING;

CREATE TABLE IF NOT EXISTS awcms_email_test_recipients (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES awcms_tenants (id),
  -- sha256 hex of the normalised (trimmed, lower-case) address: the lookup key.
  recipient_hash text NOT NULL,
  -- Display projection only (`b***@example.com`); never the address.
  recipient_masked text NOT NULL,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT awcms_email_test_recipients_tenant_id_key
    UNIQUE (tenant_id, id),
  CONSTRAINT awcms_email_test_recipients_hash_key
    UNIQUE (tenant_id, recipient_hash),
  -- Length only, not hex: an erasure overwrites an anonymised row with a
  -- per-row sentinel (`[erased]:<uuid>`) so the unique key still holds.
  CONSTRAINT awcms_email_test_recipients_hash_check
    CHECK (char_length(recipient_hash) BETWEEN 1 AND 128),
  CONSTRAINT awcms_email_test_recipients_masked_check
    CHECK (char_length(recipient_masked) BETWEEN 1 AND 320),
  CONSTRAINT awcms_email_test_recipients_created_by_fk
    FOREIGN KEY (tenant_id, created_by)
    REFERENCES awcms_tenant_users (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS awcms_email_test_recipients_created_by_idx
  ON awcms_email_test_recipients (tenant_id, created_by)
  WHERE created_by IS NOT NULL;

COMMENT ON TABLE awcms_email_test_recipients IS
  'Issue #1521 - the addresses (besides the caller''s own login address) a test email may be sent to, per tenant. Holds a hash and a masked form, never the address. Read-only for the request role until a management route exists.';

ALTER TABLE awcms_email_test_recipients ENABLE ROW LEVEL SECURITY;
ALTER TABLE awcms_email_test_recipients FORCE ROW LEVEL SECURITY;

CREATE POLICY awcms_email_test_recipients_tenant_isolation
  ON awcms_email_test_recipients
  USING (tenant_id = current_setting('app.current_tenant_id')::uuid)
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id')::uuid);

-- The default privileges of sql/019 grant `awcms_app` every verb on a new
-- table, which is right for tables the request path writes and wrong here.
REVOKE ALL ON awcms_email_test_recipients FROM awcms_app;
GRANT SELECT ON awcms_email_test_recipients TO awcms_app;
