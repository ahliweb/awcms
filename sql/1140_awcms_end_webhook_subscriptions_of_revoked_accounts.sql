-- Issue #2395: end the webhook subscriptions of accounts whose connection was
-- revoked before Issue #2332, and delete their signing secrets.
--
-- Since #2332 every path that ends an account also ends its subscriptions
-- (`webhook-subscription-end.ts`). Revoking a connection did not before, so a
-- subscription and its secret could stay behind. This applies the same end
-- state: status `revoked`, no secret reference, secret row deleted (the rule of
-- `sql/318`: a revoked credential is not kept recoverable).
--
-- A subscription is selected only when the account it was created for is
-- revoked AND it lists no covered account, so an app-level subscription that
-- still serves another account is left alone. A second run selects nothing.
--
-- The tables are FORCE RLS and this runs without a tenant context, so FORCE is
-- lifted for the statement and restored in the same transaction (the pattern of
-- `sql/112`). The notice reports counts only.
ALTER TABLE awcms_channel_accounts NO FORCE ROW LEVEL SECURITY;
ALTER TABLE awcms_channel_secrets NO FORCE ROW LEVEL SECURITY;
ALTER TABLE awcms_channel_webhook_subscriptions NO FORCE ROW LEVEL SECURITY;
ALTER TABLE awcms_channel_webhook_subscription_accounts NO FORCE ROW LEVEL SECURITY;

DO $end_subscriptions$
DECLARE
  v_ids uuid[];
  v_secret_ids uuid[];
  v_secrets integer := 0;
BEGIN
  SELECT coalesce(array_agg(s.id), '{}'),
         coalesce(array_agg(s.signing_secret_id)
                    FILTER (WHERE s.signing_secret_id IS NOT NULL), '{}')
    INTO v_ids, v_secret_ids
    FROM awcms_channel_webhook_subscriptions s
    JOIN awcms_channel_accounts a
      ON a.tenant_id = s.tenant_id AND a.id = s.account_id
   WHERE a.status = 'revoked'
     AND (s.status <> 'revoked' OR s.signing_secret_id IS NOT NULL)
     AND NOT EXISTS (
       SELECT 1 FROM awcms_channel_webhook_subscription_accounts c
        WHERE c.tenant_id = s.tenant_id AND c.subscription_id = s.id
     );

  UPDATE awcms_channel_webhook_subscriptions
     SET status = 'revoked', signing_secret_id = NULL,
         updated_at = CASE WHEN status = 'revoked' THEN updated_at ELSE now() END
   WHERE id = ANY (v_ids);

  DELETE FROM awcms_channel_secrets
   WHERE id = ANY (v_secret_ids) AND purpose = 'webhook_signing_secret';
  GET DIAGNOSTICS v_secrets = ROW_COUNT;

  RAISE NOTICE 'sql/1140: webhook subscriptions ended %, signing secrets deleted %',
    cardinality(v_ids), v_secrets;
END;
$end_subscriptions$;

ALTER TABLE awcms_channel_accounts FORCE ROW LEVEL SECURITY;
ALTER TABLE awcms_channel_secrets FORCE ROW LEVEL SECURITY;
ALTER TABLE awcms_channel_webhook_subscriptions FORCE ROW LEVEL SECURITY;
ALTER TABLE awcms_channel_webhook_subscription_accounts FORCE ROW LEVEL SECURITY;
