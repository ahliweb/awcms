-- Management of the test-send recipient allowlist (Issue #1627, follow-up of
-- #1521 / `sql/468`, ADR-0151 sections 2 and 6).
--
-- `sql/468` shipped `awcms_email_test_recipients` read-only for the request
-- role: operators added a row with a reviewed statement because there was no
-- caller that needed a write. This change adds the caller -- the routes
-- `GET|POST /api/v1/email/test-recipients` and
-- `DELETE /api/v1/email/test-recipients/{id}` -- and with it exactly the two
-- verbs those routes use.
--
-- ## The permission
--
--   test_recipients.manage   Read, add to and remove from this tenant's list of
--                            addresses a test email may be sent to (besides a
--                            person's own login address). HIGH-RISK (`manage`):
--                            an address on the list is one a held-out
--                            `senders.test` can make the tenant's brand mail, so
--                            it needs an `Idempotency-Key`, is audited at
--                            `warning` with the MASKED address only, and is not
--                            reachable by a machine credential. It is NOT
--                            `senders.test`: whoever may fire a probe is not
--                            thereby allowed to decide who may receive one.
--
-- `manage` is an existing member of the `AccessAction` union. Same limitation as
-- every prior permission-seed migration: this extends the GLOBAL catalog, so a
-- tenant created from now on receives it on its `owner` role through
-- `createTenantWithOwner`, and a tenant created earlier needs
-- `bun run identity-access:permissions:backfill` before its roles hold it.
--
-- ## The grant, and what it does not widen
--
-- `awcms_app` gains INSERT and DELETE and nothing else:
--
--   * no UPDATE. A row is never edited (a different address is a different
--     hash, so it is a remove and an add), and a verb the routes never use is a
--     verb a compromised request path could use to repoint an allowed hash.
--   * no TRUNCATE / REFERENCES / TRIGGER (the `sql/019` default grants every
--     verb on a new table; `sql/468` already revoked it, and this keeps it so).
--   * FORCE row level security is untouched. The existing
--     `awcms_email_test_recipients_tenant_isolation` policy is `FOR ALL` with a
--     USING and a WITH CHECK on the transaction tenant, so INSERT of another
--     tenant's `tenant_id` and DELETE of another tenant's row are refused or
--     match nothing, and a missing tenant GUC fails closed.
--
-- A removal is a hard DELETE: the row is a hash and a masked form of an address,
-- not a record anyone must keep, and the audit row written by the route carries
-- the id and the masked address, which is what an investigation needs.
INSERT INTO awcms_permissions (module_key, activity_code, action, description)
VALUES
  ('email', 'test_recipients', 'manage',
   'Read, add to and remove from this tenant''s list of addresses a test email may be sent to (high-risk, audited at warning with the masked address only)')
ON CONFLICT (module_key, activity_code, action) DO NOTHING;

GRANT INSERT, DELETE ON awcms_email_test_recipients TO awcms_app;

COMMENT ON TABLE awcms_email_test_recipients IS
  'Issues #1521 and #1627 - the addresses (besides the caller''s own login address) a test email may be sent to, per tenant. Holds a hash and a masked form, never the address. The request role holds SELECT, INSERT and DELETE (no UPDATE) for the management routes; FORCE row level security keeps it to the transaction tenant.';
