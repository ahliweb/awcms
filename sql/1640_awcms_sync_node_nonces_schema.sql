-- 1640: the replay store of sync signature version 3 (ADR-0200 section 6,
-- slice 2, Issue #2568). Only adds.
--
--   * `awcms_sync_node_nonces`: one row per accepted version 3 request, unique
--     per tenant, node and nonce, written in the transaction of the work, so a
--     rolled back request leaves no nonce behind. A row expires after 30
--     minutes, more than twice the largest time window.
--   * `awcms_app` may SELECT and INSERT: it cannot remove or change a nonce, so
--     it cannot re-open a replay.
--   * `awcms_worker` may SELECT and DELETE, for the generic purge, as for the
--     OMES worker nonces (sql/159).
--
-- `security:readiness` pins both grant sets and the tenant policy.

CREATE TABLE IF NOT EXISTS awcms_sync_node_nonces (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES awcms_tenants (id),
  node_id uuid NOT NULL,
  nonce text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  CONSTRAINT awcms_sync_node_nonces_node_fk
    FOREIGN KEY (tenant_id, node_id)
    REFERENCES awcms_sync_nodes (tenant_id, id),
  CONSTRAINT awcms_sync_node_nonces_nonce_check
    CHECK (nonce ~ '^[A-Za-z0-9_.:-]{16,128}$')
);

-- The unique index a replay runs into. It also covers the node foreign key.
CREATE UNIQUE INDEX IF NOT EXISTS awcms_sync_node_nonces_replay_key
  ON awcms_sync_node_nonces (tenant_id, node_id, nonce);

CREATE INDEX IF NOT EXISTS awcms_sync_node_nonces_expiry_idx
  ON awcms_sync_node_nonces (tenant_id, expires_at);

ALTER TABLE awcms_sync_node_nonces ENABLE ROW LEVEL SECURITY;
ALTER TABLE awcms_sync_node_nonces FORCE ROW LEVEL SECURITY;

CREATE POLICY awcms_sync_node_nonces_tenant_isolation
  ON awcms_sync_node_nonces
  USING (tenant_id = (SELECT current_setting('app.current_tenant_id')::uuid));

-- sql/019 granted all four verbs by default, so the narrow right needs the
-- REVOKE.
REVOKE ALL ON awcms_sync_node_nonces FROM awcms_app;
GRANT SELECT, INSERT ON awcms_sync_node_nonces TO awcms_app;
GRANT SELECT, DELETE ON awcms_sync_node_nonces TO awcms_worker;

COMMENT ON TABLE awcms_sync_node_nonces IS
  'ADR-0200 (sql/1640). Nonces of accepted version 3 sync requests, unique per node, to refuse a replay. awcms_app: SELECT and INSERT; awcms_worker: SELECT and DELETE (purge).';
