-- `channel_accounts` - the accounts one app-level webhook subscription covers
-- (Issue #2332, ADR-0148 I9, ADR-0150 N2).
--
-- Meta (Facebook Page, Instagram) and TikTok sign a webhook with the secret of
-- the provider APP, not of one account, and Meta delivers every account of an
-- app and object to ONE callback URL. So a tenant with two Pages on one app has
-- one subscription that covers both.
--
-- ## Why a list, and not "every account of the tenant"
--
-- Whoever creates a subscription also chooses the secret it is checked with. If
-- it covered every account of the tenant, the owner of account A could sign
-- events for account B. The list names exactly the accounts whose owner agreed.
--
-- ## Rules the database holds
--
--   * one account is covered by at most one subscription (primary key);
--   * the subscription is signed, not revoked, and of the same provider as the
--     account, whose kind is one that has an app-level webhook (trigger);
--   * a row is never changed, only added or removed: `awcms_app` has no UPDATE;
--   * `awcms_worker` has no right here.
--
-- `awcms_channel_webhook_subscriptions.account_id` stays: for an app-level
-- subscription it is the first account named, and says nothing about coverage.
CREATE TABLE IF NOT EXISTS awcms_channel_webhook_subscription_accounts (
  tenant_id uuid NOT NULL REFERENCES awcms_tenants (id),
  account_id uuid NOT NULL,
  subscription_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, account_id),
  CONSTRAINT awcms_channel_webhook_subscription_accounts_account_fk
    FOREIGN KEY (tenant_id, account_id)
    REFERENCES awcms_channel_accounts (tenant_id, id),
  CONSTRAINT awcms_channel_webhook_subscription_accounts_subscription_fk
    FOREIGN KEY (tenant_id, subscription_id)
    REFERENCES awcms_channel_webhook_subscriptions (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS awcms_channel_webhook_subscription_accounts_sub_idx
  ON awcms_channel_webhook_subscription_accounts (tenant_id, subscription_id);

COMMENT ON TABLE awcms_channel_webhook_subscription_accounts IS
  'Issue #2332 / ADR-0148 I9 - the accounts one app-level webhook subscription (Facebook Page, Instagram, TikTok) covers. An account in a webhook that is not listed here is dropped. A row goes when its account or its subscription ends.';

ALTER TABLE awcms_channel_webhook_subscription_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE awcms_channel_webhook_subscription_accounts FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS awcms_channel_webhook_subscription_accounts_tenant_isolation
  ON awcms_channel_webhook_subscription_accounts;

CREATE POLICY awcms_channel_webhook_subscription_accounts_tenant_isolation
  ON awcms_channel_webhook_subscription_accounts
  USING (tenant_id = current_setting('app.current_tenant_id')::uuid)
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id')::uuid);

-- The default privileges of `sql/019` gave the application role all four verbs.
REVOKE UPDATE ON awcms_channel_webhook_subscription_accounts FROM awcms_app;

CREATE OR REPLACE FUNCTION awcms_channel_webhook_subscription_accounts_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $function$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM awcms_channel_webhook_subscriptions s
    JOIN awcms_channel_accounts a
      ON a.tenant_id = s.tenant_id
     AND a.provider = s.provider
    WHERE s.tenant_id = NEW.tenant_id
      AND s.id = NEW.subscription_id
      AND s.status <> 'revoked'
      AND s.verification_mode = 'hmac_signature'
      AND a.id = NEW.account_id
      AND a.deleted_at IS NULL
      AND a.status NOT IN ('revoked', 'disabled')
      AND (a.provider, a.account_kind) IN (
        ('facebook', 'page'),
        ('instagram', 'professional_account'),
        ('tiktok', 'business_account')
      )
  ) THEN
    RAISE EXCEPTION 'an app-level webhook covers only live accounts of its own provider'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS awcms_channel_webhook_subscription_accounts_guard
  ON awcms_channel_webhook_subscription_accounts;

CREATE TRIGGER awcms_channel_webhook_subscription_accounts_guard
  BEFORE INSERT OR UPDATE ON awcms_channel_webhook_subscription_accounts
  FOR EACH ROW
  EXECUTE FUNCTION awcms_channel_webhook_subscription_accounts_guard();
