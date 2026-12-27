-- whatsapp_delivery -- the name a template has at Meta, per WhatsApp Business
-- Account (Issue #2254, ADR-0133 addendum of 27 December 2026). Forward-only.
--
-- ## Why
--
-- A template that a module declares carries one Meta name and language for every
-- tenant. Meta approves a template per WhatsApp Business Account (WABA), and
-- each business chooses its own name. So a tenant whose name differs could not
-- send that template at all. A row here gives the name for one template on one
-- WABA. Without a row the declared name counts, as before.
--
-- A row approves nothing. The name still needs its own APPROVED row in
-- `awcms_whatsapp_meta_templates` for the same WABA, in the category of the
-- message, and that is checked at enqueue and again before the send.
--
-- ## Keyed by the WABA id
--
-- Not by the record id of the account, for the reason given in `sql/365`: the
-- account may be deleted and registered again. So there is no foreign key.
--
-- ## Who may write
--
-- `awcms_app` through the default privileges of `sql/019`. `awcms_worker` reads
-- only: a dispatcher that could write here would choose the text people get.
--
-- ## Rollback
--
-- Delete the rows: every template goes back to its declared name. An older
-- release does not read the table.

CREATE TABLE IF NOT EXISTS awcms_whatsapp_meta_template_identities (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES awcms_tenants (id),
  waba_external_id text NOT NULL,
  template_key text NOT NULL,
  template_name text NOT NULL,
  language text NOT NULL,
  updated_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT awcms_whatsapp_meta_template_identities_key
    UNIQUE (tenant_id, waba_external_id, template_key),
  CONSTRAINT awcms_whatsapp_meta_template_identities_waba_check
    CHECK (
      char_length(waba_external_id) BETWEEN 1 AND 256
      AND waba_external_id = btrim(waba_external_id)
    ),
  CONSTRAINT awcms_whatsapp_meta_template_identities_template_key_check
    CHECK (
      template_key ~ '^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$'
      AND char_length(template_key) <= 200
    ),
  CONSTRAINT awcms_whatsapp_meta_template_identities_name_check
    CHECK (
      template_name ~ '^[a-z0-9_]+$'
      AND char_length(template_name) BETWEEN 1 AND 512
    ),
  CONSTRAINT awcms_whatsapp_meta_template_identities_language_check
    CHECK (language ~ '^[A-Za-z]{2,3}([_-][A-Za-z0-9]{2,8}){0,2}$'),
  CONSTRAINT awcms_whatsapp_meta_template_identities_updated_by_fk
    FOREIGN KEY (tenant_id, updated_by)
    REFERENCES awcms_tenant_users (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS awcms_whatsapp_meta_template_identities_updated_by_idx
  ON awcms_whatsapp_meta_template_identities (tenant_id, updated_by)
  WHERE updated_by IS NOT NULL;

COMMENT ON TABLE awcms_whatsapp_meta_template_identities IS
  'Issue #2254 - the name and language a registered template has at Meta, per WhatsApp Business Account. Absent row = the name the module declares. A row approves nothing: see awcms_whatsapp_meta_templates.';

ALTER TABLE awcms_whatsapp_meta_template_identities ENABLE ROW LEVEL SECURITY;
ALTER TABLE awcms_whatsapp_meta_template_identities FORCE ROW LEVEL SECURITY;

CREATE POLICY awcms_whatsapp_meta_template_identities_tenant_isolation
  ON awcms_whatsapp_meta_template_identities
  USING (tenant_id = current_setting('app.current_tenant_id')::uuid)
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id')::uuid);

GRANT SELECT ON awcms_whatsapp_meta_template_identities TO awcms_worker;
