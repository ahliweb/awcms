-- `email` — the recipient hash of a quarantined provider event may be KEYED
-- (Issue #1663, ADR-0179 slice 2b).
--
-- `sql/379` pinned `awcms_email_provider_events.recipient_hash` to the shape of
-- the unkeyed value, `^[0-9a-f]{64}$`, with a CHECK. From this slice the
-- application writes the KEYED form (`keyId:hex`, HMAC-SHA256 under the
-- `EMAIL_RECIPIENT_HASH_KEYS` ring, key id inside the value so rotation needs no
-- schema change), so the constraint is replaced by one that admits BOTH shapes:
--
--   * `keyId:hex`  a keyed value; the key id is 1-8 of `[a-z0-9]` (the ring's own
--                  key-id pattern, `src/lib/security/field-encryption.ts`),
--   * `hex`        the pre-#1663 unkeyed value, so a row written before this
--                  slice stays valid and is still matched on read (dual-read,
--                  ADR-0179 section 4.1).
--
-- Nothing else is admitted: a free-form value would turn the column back into
-- somewhere a raw address or an erasure sentinel could land unnoticed.
--
-- ## What this migration does NOT do
--
-- It writes no data. There is no backfill: the legacy value is a one-way hash of
-- an address that is not stored, so there is nothing to re-hash from (ADR-0179
-- section 4.2). A legacy row stays as it is until it ages out under this module's
-- retention (provider events are transient: 90 days, a pending one 365). The
-- suppression list and the queue need no migration: their columns are `text`
-- with no shape constraint, and `sql/014` already indexes both by
-- `(tenant_id, hash)`.
--
-- ## Locking
--
-- The table is retention-bound and small, and that is what keeps this safe, not
-- the statement order. DROP and ADD CONSTRAINT each take an ACCESS EXCLUSIVE
-- lock, and the runner wraps the whole file in ONE transaction, so that lock is
-- held until the file commits, validation scan included: reads and writes of the
-- table wait for it. `NOT VALID` then `VALIDATE` is still the right shape (the
-- ADD itself scans nothing, and VALIDATE's own lock level is the weaker
-- SHARE UPDATE EXCLUSIVE), but it only shortens the exclusive window on a large
-- table when the validation runs in a LATER transaction; here it does not, and
-- a table large enough for that to matter would need the two steps split into
-- two migrations. Validation cannot fail on existing rows: every one of them
-- satisfies the old, narrower constraint, which is a subset of the new.
--
-- No explicit BEGIN/COMMIT: the migration runner wraps each file.

ALTER TABLE awcms_email_provider_events
  DROP CONSTRAINT IF EXISTS awcms_email_provider_events_recipient_hash_check;

ALTER TABLE awcms_email_provider_events
  ADD CONSTRAINT awcms_email_provider_events_recipient_hash_check
    CHECK (recipient_hash ~ '^([a-z0-9]{1,8}:)?[0-9a-f]{64}$') NOT VALID;

ALTER TABLE awcms_email_provider_events
  VALIDATE CONSTRAINT awcms_email_provider_events_recipient_hash_check;

COMMENT ON COLUMN awcms_email_provider_events.recipient_hash IS
  'Keyed hash (keyId:hex, HMAC-SHA256 under EMAIL_RECIPIENT_HASH_KEYS, purpose email.recipient, tenant-bound) of the reported recipient; a row from before ADR-0179 slice 2b holds the unkeyed 64-hex SHA-256 until it ages out. Immutable (sql/379 trigger).';
