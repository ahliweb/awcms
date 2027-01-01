-- 1560: storage for a signing key per sync node (ADR-0200 sections 1, 2 and 5,
-- slice 1, Issue #2569). Only adds. No route reads or writes any of it yet.
--
--   * `awcms_sync_node_keys`: one row per key, the key text encrypted by the
--     application (`AWCMS_SYNC_NODE_ENCRYPTION_KEYS`, outside the database).
--     At most two keys of a node are not revoked (`slot` 1 and 2). A revoked
--     key has no ciphertext; its row stays as the record of who had which key.
--   * `awcms_app` cannot SELECT `ciphertext`. It reads the live keys of one node
--     of the transaction tenant through
--     `awcms_sync_node_keys_live`, owned by a NOLOGIN role that may read only
--     what the function needs. It may UPDATE only the columns that record use
--     and end. It has no DELETE. It has no INSERT yet: nothing issues a key, so
--     the migration of the slice that does grants it. `awcms_worker` gets
--     nothing.
--   * A trigger keeps a key from moving, coming back or lasting longer (a
--     revoked row is final, the first use is written once), and lets
--     `awcms_app` change the ciphertext only to NULL.
--   * `awcms_sync_nodes` gets the scheme of the node and the two report columns.
--
-- `id` has no default on purpose: the ciphertext is bound to the key id, so the
-- application chooses it before it encrypts.
--
-- `security:readiness` pins the rights, the function, the trigger and the role.

ALTER TABLE awcms_sync_nodes
  ADD COLUMN IF NOT EXISTS auth_scheme text NOT NULL DEFAULT 'shared'
    CONSTRAINT awcms_sync_nodes_auth_scheme_check
    CHECK (auth_scheme IN ('shared', 'node-v2', 'node-v3')),
  ADD COLUMN IF NOT EXISTS last_contact_at timestamptz,
  ADD COLUMN IF NOT EXISTS old_scheme_refused_at timestamptz;

CREATE TABLE IF NOT EXISTS awcms_sync_node_keys (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES awcms_tenants (id),
  node_id uuid NOT NULL,
  slot smallint NOT NULL,
  ciphertext text,
  ring_key_id text,
  overlap_days smallint NOT NULL DEFAULT 7,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid NOT NULL,
  first_used_at timestamptz,
  last_used_at timestamptz,
  retire_at timestamptz,
  revoked_at timestamptz,
  revoked_by uuid,
  revoke_reason text,
  CONSTRAINT awcms_sync_node_keys_node_fk
    FOREIGN KEY (tenant_id, node_id)
    REFERENCES awcms_sync_nodes (tenant_id, id),
  CONSTRAINT awcms_sync_node_keys_slot_check CHECK (slot IN (1, 2)),
  CONSTRAINT awcms_sync_node_keys_overlap_check
    CHECK (overlap_days BETWEEN 0 AND 30),
  CONSTRAINT awcms_sync_node_keys_ciphertext_check CHECK (
    CASE
      WHEN revoked_at IS NULL THEN
        ciphertext IS NOT NULL
        AND ring_key_id IS NOT NULL
        AND ring_key_id = split_part(ciphertext, ':', 2)
        -- The envelope form of field-encryption.ts, so that a key that was
        -- never encrypted cannot be stored.
        AND ciphertext ~ '^v2:[a-z0-9]{1,8}:[A-Za-z0-9_-]+:[A-Za-z0-9_-]+:[A-Za-z0-9_-]+$'
        AND char_length(ciphertext) <= 1024
      ELSE ciphertext IS NULL AND ring_key_id IS NULL
    END
  ),
  CONSTRAINT awcms_sync_node_keys_revocation_check CHECK (
    (revoked_at IS NULL AND revoked_by IS NULL AND revoke_reason IS NULL)
    OR (revoked_at IS NOT NULL AND revoke_reason IS NOT NULL)
  ),
  CONSTRAINT awcms_sync_node_keys_created_by_fk
    FOREIGN KEY (tenant_id, created_by)
    REFERENCES awcms_tenant_users (tenant_id, id),
  CONSTRAINT awcms_sync_node_keys_revoked_by_fk
    FOREIGN KEY (tenant_id, revoked_by)
    REFERENCES awcms_tenant_users (tenant_id, id),
  CONSTRAINT awcms_sync_node_keys_reason_check
    CHECK (char_length(revoke_reason) BETWEEN 1 AND 500)
);

CREATE UNIQUE INDEX IF NOT EXISTS awcms_sync_node_keys_slot_key
  ON awcms_sync_node_keys (tenant_id, node_id, slot)
  WHERE revoked_at IS NULL;

CREATE INDEX IF NOT EXISTS awcms_sync_node_keys_node_idx
  ON awcms_sync_node_keys (tenant_id, node_id);

CREATE INDEX IF NOT EXISTS awcms_sync_node_keys_created_by_idx
  ON awcms_sync_node_keys (tenant_id, created_by);

CREATE INDEX IF NOT EXISTS awcms_sync_node_keys_revoked_by_idx
  ON awcms_sync_node_keys (tenant_id, revoked_by)
  WHERE revoked_by IS NOT NULL;

ALTER TABLE awcms_sync_node_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE awcms_sync_node_keys FORCE ROW LEVEL SECURITY;

CREATE POLICY awcms_sync_node_keys_tenant_isolation
  ON awcms_sync_node_keys
  USING (tenant_id = (SELECT current_setting('app.current_tenant_id')::uuid));

-- sql/019 granted all four verbs by default, so the narrow right needs the
-- REVOKE. No INSERT until there is a writer (ADR-0200 slice 3).
REVOKE ALL ON awcms_sync_node_keys FROM awcms_app;

GRANT SELECT (
  id, tenant_id, node_id, slot, ring_key_id, overlap_days, created_at,
  created_by, first_used_at, last_used_at, retire_at, revoked_at, revoked_by,
  revoke_reason
) ON awcms_sync_node_keys TO awcms_app;

GRANT UPDATE (
  ciphertext, ring_key_id, first_used_at, last_used_at, retire_at, revoked_at,
  revoked_by, revoke_reason
) ON awcms_sync_node_keys TO awcms_app;

CREATE OR REPLACE FUNCTION awcms_sync_node_keys_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $function$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.node_id IS DISTINCT FROM OLD.node_id
     OR NEW.slot IS DISTINCT FROM OLD.slot
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.overlap_days IS DISTINCT FROM OLD.overlap_days THEN
    RAISE EXCEPTION 'a sync node key does not change its identity or creation'
      USING ERRCODE = '23514';
  END IF;

  IF OLD.revoked_at IS NOT NULL AND NEW IS DISTINCT FROM OLD THEN
    RAISE EXCEPTION 'a revoked sync node key is final'
      USING ERRCODE = '23514';
  END IF;

  IF OLD.first_used_at IS NOT NULL
     AND NEW.first_used_at IS DISTINCT FROM OLD.first_used_at THEN
    RAISE EXCEPTION 'the first use of a sync node key is written once'
      USING ERRCODE = '23514';
  END IF;

  IF OLD.retire_at IS NOT NULL
     AND (NEW.retire_at IS NULL OR NEW.retire_at > OLD.retire_at) THEN
    RAISE EXCEPTION 'the end of a sync node key does not move later'
      USING ERRCODE = '23514';
  END IF;

  -- The re-encryption job (a later migration) logs in as its own role; the web
  -- role may only erase.
  IF ((NEW.ciphertext IS DISTINCT FROM OLD.ciphertext AND NEW.ciphertext IS NOT NULL)
      OR (NEW.ring_key_id IS DISTINCT FROM OLD.ring_key_id AND NEW.ring_key_id IS NOT NULL))
     AND pg_has_role(current_user, 'awcms_app', 'USAGE')
     AND NOT EXISTS (
       SELECT 1 FROM pg_roles r WHERE r.rolname = current_user AND r.rolsuper
     ) THEN
    RAISE EXCEPTION 'the web role only erases a sync node key ciphertext'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS awcms_sync_node_keys_guard ON awcms_sync_node_keys;

CREATE TRIGGER awcms_sync_node_keys_guard
  BEFORE UPDATE ON awcms_sync_node_keys
  FOR EACH ROW EXECUTE FUNCTION awcms_sync_node_keys_guard();

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = 'awcms_sync_node_key_reader'
  ) THEN
    CREATE ROLE awcms_sync_node_key_reader
      NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
END
$$;

-- Holds on a cluster where the role already exists.
ALTER ROLE awcms_sync_node_key_reader
  NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;

GRANT USAGE ON SCHEMA public TO awcms_sync_node_key_reader;

GRANT SELECT (
  id, tenant_id, node_id, slot, ciphertext, overlap_days, first_used_at,
  retire_at, revoked_at
) ON awcms_sync_node_keys TO awcms_sync_node_key_reader;

GRANT SELECT (id, tenant_id, node_code)
  ON awcms_sync_nodes TO awcms_sync_node_key_reader;

CREATE OR REPLACE FUNCTION awcms_sync_node_keys_live(
  p_tenant_id uuid,
  p_node_code text
)
RETURNS TABLE (
  key_id uuid,
  node_id uuid,
  ciphertext text,
  overlap_days smallint,
  first_used_at timestamptz,
  retire_at timestamptz
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
BEGIN
  IF p_tenant_id IS NULL
     OR p_tenant_id IS DISTINCT FROM
        NULLIF(current_setting('app.current_tenant_id', true), '')::uuid THEN
    RAISE EXCEPTION 'awcms_sync_node_keys_live: the tenant is not the transaction tenant'
      USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
    SELECT k.id, k.node_id, k.ciphertext, k.overlap_days, k.first_used_at,
           k.retire_at
    FROM awcms_sync_node_keys AS k
    JOIN awcms_sync_nodes AS n
      ON n.tenant_id = k.tenant_id AND n.id = k.node_id
    WHERE k.tenant_id = p_tenant_id
      AND n.tenant_id = p_tenant_id
      AND n.node_code = p_node_code
      AND k.revoked_at IS NULL
      AND (k.retire_at IS NULL OR k.retire_at > now())
    ORDER BY k.slot;
END;
$function$;

REVOKE ALL ON FUNCTION awcms_sync_node_keys_live(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION awcms_sync_node_keys_live(uuid, text) TO awcms_app;
ALTER FUNCTION awcms_sync_node_keys_live(uuid, text)
  OWNER TO awcms_sync_node_key_reader;

COMMENT ON TABLE awcms_sync_node_keys IS
  'ADR-0200 (sql/1560). One signing key of a sync node, encrypted. awcms_app cannot SELECT ciphertext and has no INSERT (until keys are issued) or DELETE; awcms_worker has nothing.';

COMMENT ON FUNCTION awcms_sync_node_keys_live(uuid, text) IS
  'ADR-0200 (sql/1560). The live keys (not revoked, not past retire_at) of one node of the transaction tenant, with ciphertext, for the signature check. No row for an unknown node; 42501 when the tenant argument is not app.current_tenant_id. Owner awcms_sync_node_key_reader; EXECUTE for awcms_app only.';

COMMENT ON ROLE awcms_sync_node_key_reader IS
  'ADR-0200 (sql/1560). Owner of awcms_sync_node_keys_live and nothing else: column SELECT on awcms_sync_node_keys and on the three columns of awcms_sync_nodes that name a node. NOLOGIN, no member.';
