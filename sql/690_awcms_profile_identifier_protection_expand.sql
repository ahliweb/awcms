-- profile_identity -- release N (EXPAND) of ADR-0182 (Issue #1704): the two
-- columns that will hold a national or tax identifier as ciphertext plus a keyed
-- hash. Forward-only; sql/003 and sql/017 are applied and are NOT edited.
--
-- ## What this migration is, and is not
--
-- Release N of four (expand -> backfill -> switch reads -> contract). It ADDS
-- nullable columns, their shape checks and one partial unique index. It does NOT
-- touch a single existing row: no DML, no backfill, no scrub, no drop. A row
-- written before this release keeps its plaintext `normalized_value` and its
-- unkeyed `value_hash` exactly as they are; the backfill (release N+1) is a job
-- under a dedicated role, not a statement here, because a migration that does
-- DML meets FORCE row-level security and can pass in an empty CI database and
-- fail on real data (ADR-0182, rejected option H).
--
-- Reads stay on the old columns in this release. New protected rows are written
-- to BOTH shapes (dual-write): plaintext and legacy hash as before, plus
-- `value_encrypted` and `value_hash_keyed`.
--
-- ## The columns
--
--   value_encrypted   `encryptField` envelope (AES-256-GCM,
--                     `v2:<keyId>:<iv>:<tag>:<ciphertext>`, key id inside the
--                     value) of the normalized value exactly as stored today.
--                     Its authenticated data is {purpose, tenant, row id}, so a
--                     ciphertext copied to another row, tenant or type fails.
--   value_hash_keyed  `keyId:HMAC-SHA256(key, purpose, tenant, value)`, the
--                     equality-lookup and uniqueness key. Same shape check as
--                     `awcms_crm_lead_contact_points.value_hash` (sql/342).
--
-- ## The checks
--
-- Shape: each column is NULL or its exact format. Both formats also admit the
-- ERASED sentinel the subject-data executor writes (`[erased]`, and
-- `[erased]:<uuid>` for a column under a unique index, ADR-0108): an erasure
-- must be able to overwrite these columns, and a CHECK that refused its own
-- sentinel would abort the erasure after the request was claimed.
--
-- Pairing: the two columns are both set or both NULL. A row with a ciphertext
-- and no lookup key (or the reverse) is half-protected and could be neither
-- found nor trusted.
--
-- Type: only `national_id` and `tax_id` may carry them. `email`, `phone` and
-- `whatsapp` stay as they are (ADR-0179; WhatsApp enqueue reads the phone in
-- clear) and `external_code`/`other` stay plaintext, a residual risk the ADR
-- names. The contract release (N+3) tightens this into "protected type =>
-- plaintext columns NULL"; it cannot be written here because the plaintext
-- columns are still NOT NULL.
--
-- The type check ALSO admits the erasure sentinel pair on ANY type (audit HIGH-1
-- of PR #1787): the subject-data descriptor names both columns as anonymized
-- for the whole table, so an erasure writes `[erased]` / `[erased]:<uuid>` to
-- every identifier row of the subject, including the email, phone and WhatsApp
-- rows that carry no protected value. Without that branch the erasure aborted
-- 23514 for any profile holding one of those types, after the request had been
-- claimed. The branch is exactly the sentinel and nothing else, and it requires
-- BOTH columns to be the sentinel, so a real envelope or a real keyed hash on an
-- unprotected type is still refused.
--
-- Length: the envelope is `v2:<keyId>:<iv>:<tag>:<ciphertext>` with a key id of
-- at most 8 characters, a 12-byte IV (16 characters), a 16-byte tag (22
-- characters) and the base64url of the UTF-8 value (4/3 of its bytes), so about
-- 52 characters plus 4/3 of the value's bytes. The limit is 4096 (audit MEDIUM-1
-- of PR #1787, from 1024): the writer caps the value at 512 UTF-8 bytes
-- (identifier-validation.ts), so the largest envelope it can produce stays far
-- below it and a long value is a 400 from validation, never a database error.
--
-- ## Uniqueness moves, it is not lost
--
-- The new partial unique index carries the predicate of
-- `awcms_profile_identifiers_dedup_key` (sql/003) on the keyed column. The OLD
-- index stays until the contract release. Neither index sees the other form: a
-- legacy duplicate and a keyed duplicate of one value collide on nothing, so the
-- writer checks BOTH forms under a per-tenant advisory lock before it inserts
-- (`identifier-directory.ts`), and has a test that fails if it checks one.
--
-- ## Declarations that follow a column change (same change, not later)
--
--   - the subject-data descriptor names both columns as redacted and anonymized
--     (`profile-identity/module.ts`), so an export never carries them and an
--     erasure overwrites them;
--   - `security:readiness` classifies both as credential columns
--     (`CREDENTIAL_COLUMNS`), so a worker role may never read them.
--
-- No explicit BEGIN/COMMIT: the migration runner wraps each file.

ALTER TABLE awcms_profile_identifiers
  ADD COLUMN IF NOT EXISTS value_encrypted text;

ALTER TABLE awcms_profile_identifiers
  ADD COLUMN IF NOT EXISTS value_hash_keyed text;

ALTER TABLE awcms_profile_identifiers
  DROP CONSTRAINT IF EXISTS awcms_profile_identifiers_value_encrypted_check;

ALTER TABLE awcms_profile_identifiers
  ADD CONSTRAINT awcms_profile_identifiers_value_encrypted_check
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

ALTER TABLE awcms_profile_identifiers
  DROP CONSTRAINT IF EXISTS awcms_profile_identifiers_value_hash_keyed_check;

ALTER TABLE awcms_profile_identifiers
  ADD CONSTRAINT awcms_profile_identifiers_value_hash_keyed_check
  CHECK (
    value_hash_keyed IS NULL
    OR value_hash_keyed ~ '^[a-z0-9]{1,8}:[0-9a-f]{64}$'
    OR value_hash_keyed ~ '^\[erased\]:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  );

ALTER TABLE awcms_profile_identifiers
  DROP CONSTRAINT IF EXISTS awcms_profile_identifiers_protection_pair_check;

ALTER TABLE awcms_profile_identifiers
  ADD CONSTRAINT awcms_profile_identifiers_protection_pair_check
  CHECK ((value_encrypted IS NULL) = (value_hash_keyed IS NULL));

ALTER TABLE awcms_profile_identifiers
  DROP CONSTRAINT IF EXISTS awcms_profile_identifiers_protection_type_check;

ALTER TABLE awcms_profile_identifiers
  ADD CONSTRAINT awcms_profile_identifiers_protection_type_check
  CHECK (
    value_encrypted IS NULL
    OR identifier_type IN ('national_id', 'tax_id')
    OR (
      value_encrypted = '[erased]'
      AND value_hash_keyed ~ '^\[erased\]:'
    )
  );

CREATE UNIQUE INDEX IF NOT EXISTS awcms_profile_identifiers_keyed_dedup_key
  ON awcms_profile_identifiers (tenant_id, identifier_type, value_hash_keyed)
  WHERE deleted_at IS NULL AND value_hash_keyed IS NOT NULL;

COMMENT ON COLUMN awcms_profile_identifiers.value_encrypted IS
  'ADR-0182 (Issue #1704), release N: AES-256-GCM envelope (v2, key id inside) of the normalized national_id/tax_id value, bound by purpose, tenant and row id. NULL for every other type and for every row written before release N (backfilled by release N+1). Never returned by any read, list or export of this table.';

COMMENT ON COLUMN awcms_profile_identifiers.value_hash_keyed IS
  'ADR-0182 (Issue #1704), release N: keyId:HMAC-SHA256 of the normalized national_id/tax_id value under the profile_identity hash ring, per tenant and purpose. Equality lookup and uniqueness only. NULL until written or backfilled. Unlike value_hash it is keyed, so it is not an offline guessing oracle.';
