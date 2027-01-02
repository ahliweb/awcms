-- ADR-0200 slice 3 (Issue #2568): keys can be issued.
--
--   1. `awcms_sync_nodes.registration` says how a node came to exist. A node
--      registered from now on by a request (`self`, the default, so that an
--      insert that forgets the column fails closed) is activated only once it
--      has its own key (ADR-0200 section 1). A node an administrator creates
--      (`admin`) starts on `node-v2` and never uses the shared secret. Every node
--      that exists today is `legacy` and is not affected.
--   2. `awcms_app` may INSERT a key, on the columns a new key needs and no other
--      (sql/1560 gave no INSERT because nothing issued a key). It still reads no
--      ciphertext from the table and has no DELETE.
--
-- Rollback: a previous release ignores the column.

ALTER TABLE awcms_sync_nodes
  ADD COLUMN IF NOT EXISTS registration text NOT NULL DEFAULT 'legacy'
    CONSTRAINT awcms_sync_nodes_registration_check
    CHECK (registration IN ('legacy', 'self', 'admin'));

ALTER TABLE awcms_sync_nodes ALTER COLUMN registration SET DEFAULT 'self';

-- A created node never uses the shared secret (ADR-0200 section 5).
ALTER TABLE awcms_sync_nodes
  DROP CONSTRAINT IF EXISTS awcms_sync_nodes_admin_scheme_check;
ALTER TABLE awcms_sync_nodes
  ADD CONSTRAINT awcms_sync_nodes_admin_scheme_check
    CHECK (registration <> 'admin' OR auth_scheme <> 'shared');

GRANT INSERT (
  id, tenant_id, node_id, slot, ciphertext, ring_key_id, overlap_days,
  created_by
) ON awcms_sync_node_keys TO awcms_app;

COMMENT ON TABLE awcms_sync_node_keys IS
  'ADR-0200 (sql/1560, sql/1910). One signing key of a sync node, encrypted. awcms_app cannot SELECT ciphertext, INSERTs only the columns of a new key and has no DELETE; awcms_worker has nothing.';
