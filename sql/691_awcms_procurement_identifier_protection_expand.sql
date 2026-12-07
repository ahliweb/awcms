-- procurement -- release N (EXPAND) of ADR-0182 (Issue #1704): the two columns
-- that will hold a supplier identifier as ciphertext plus a keyed hash.
-- Forward-only; sql/174 is applied and is NOT edited. Companion of sql/690
-- (profile_identity); read that header for the four-release path and why this
-- file does no DML.
--
-- ## Scope: EVERY supplier identifier type
--
-- `tax_id` (NPWP), `business_id`, `payment_ref`, `contact_ref` and `other` are
-- all protected (ADR-0182 section 1, owner decision 1), so the table has ONE
-- storage shape and the audited reveal one read path. Hence, unlike sql/690,
-- there is no "only these types may carry the columns" check.
--
-- ## Reads stay on the old columns
--
-- In release N a new identifier is written to BOTH shapes: `normalized_value`
-- and the unkeyed `value_hash` as before, plus `value_encrypted` and
-- `value_hash_keyed`. The list shows the mask, the reveal still reads
-- `normalized_value`, and nothing is backfilled, scrubbed or dropped. The
-- supplier identifiers stay `exportable: false` (they belong to the supplier
-- organisation, not to a data subject).
--
-- ## The checks and the index
--
-- Same shape and pairing checks as sql/690, including the ERASED sentinel the
-- subject-data executor writes (ADR-0108). The supplier descriptor is
-- `retain_under_obligation` today, so an erasure does not reach this table; the
-- sentinel is admitted anyway so the day that changes the CHECK is not the
-- thing that aborts the request.
--
-- Length: the envelope is `v2:<keyId>:<iv>:<tag>:<ciphertext>` with a key id of
-- at most 8 characters, a 12-byte IV (16 characters), a 16-byte tag (22
-- characters) and the base64url of the UTF-8 value (4/3 of its bytes), so about
-- 52 characters plus 4/3 of the value's bytes. The limit is 4096 (audit MEDIUM-1
-- of PR #1787, from 1024): the writer caps the value at 200 characters
-- (PROCUREMENT_LIMITS.identifierValue), at most 600 UTF-8 bytes, so the largest
-- envelope it can produce stays far below it and a long value is a 400 from
-- validation, never a database error.
--
-- The new unique index carries the predicate of the old unique constraint
-- (`awcms_procurement_supplier_identifiers_dedup_key`, sql/174) on the keyed
-- column, partial on "present". The OLD constraint stays until the contract
-- release. Neither sees the other form, so the writer checks BOTH under a
-- per-tenant advisory lock before it inserts, and its insert runs in a savepoint
-- that swallows a unique violation of EITHER of the two dedup indexes (and of no
-- other constraint: audit LOW-1 of PR #1787, an untargeted `ON CONFLICT DO
-- NOTHING` would have hidden a primary-key collision too) so a race becomes the
-- same uniform acknowledgement instead of an error that tells a caller a value
-- exists.
--
-- ## Declarations that follow a column change
--
--   - the supplier descriptor names both columns as redacted
--     (`procurement/module.ts`);
--   - `security:readiness` classifies both as credential columns.
--
-- No explicit BEGIN/COMMIT: the migration runner wraps each file.

ALTER TABLE awcms_procurement_supplier_identifiers
  ADD COLUMN IF NOT EXISTS value_encrypted text;

ALTER TABLE awcms_procurement_supplier_identifiers
  ADD COLUMN IF NOT EXISTS value_hash_keyed text;

ALTER TABLE awcms_procurement_supplier_identifiers
  DROP CONSTRAINT IF EXISTS awcms_procurement_supplier_identifiers_value_encrypted_check;

ALTER TABLE awcms_procurement_supplier_identifiers
  ADD CONSTRAINT awcms_procurement_supplier_identifiers_value_encrypted_check
  CHECK (
    value_encrypted IS NULL
    OR (
      char_length(value_encrypted) <= 4096
      AND (
        value_encrypted ~ '^v2:[a-z0-9]{1,8}:[A-Za-z0-9_-]+:[A-Za-z0-9_-]+:[A-Za-z0-9_-]+$'
        OR value_encrypted = '[erased]'
      )
    )
  );

ALTER TABLE awcms_procurement_supplier_identifiers
  DROP CONSTRAINT IF EXISTS awcms_procurement_supplier_identifiers_value_hash_keyed_check;

ALTER TABLE awcms_procurement_supplier_identifiers
  ADD CONSTRAINT awcms_procurement_supplier_identifiers_value_hash_keyed_check
  CHECK (
    value_hash_keyed IS NULL
    OR value_hash_keyed ~ '^[a-z0-9]{1,8}:[0-9a-f]{64}$'
    OR value_hash_keyed ~ '^\[erased\]:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  );

ALTER TABLE awcms_procurement_supplier_identifiers
  DROP CONSTRAINT IF EXISTS awcms_procurement_supplier_identifiers_protection_pair_check;

ALTER TABLE awcms_procurement_supplier_identifiers
  ADD CONSTRAINT awcms_procurement_supplier_identifiers_protection_pair_check
  CHECK ((value_encrypted IS NULL) = (value_hash_keyed IS NULL));

CREATE UNIQUE INDEX IF NOT EXISTS awcms_procurement_supplier_identifiers_keyed_dedup_key
  ON awcms_procurement_supplier_identifiers
  (tenant_id, supplier_id, identifier_type, value_hash_keyed)
  WHERE value_hash_keyed IS NOT NULL;

COMMENT ON COLUMN awcms_procurement_supplier_identifiers.value_encrypted IS
  'ADR-0182 (Issue #1704), release N: AES-256-GCM envelope (v2, key id inside) of the normalized identifier value, bound by purpose (dataset and type), tenant and row id. NULL for every row written before release N (backfilled by release N+1). Never returned by a list; the audited reveal reads normalized_value until release N+2 switches it here.';

COMMENT ON COLUMN awcms_procurement_supplier_identifiers.value_hash_keyed IS
  'ADR-0182 (Issue #1704), release N: keyId:HMAC-SHA256 of the normalized identifier value under the procurement hash ring, per tenant and purpose. Equality lookup and uniqueness only. NULL until written or backfilled.';
