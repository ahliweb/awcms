-- identity_access -- the deactivation CLOCK of a tenant account (Issue #1834,
-- sub-issue of epic #1397; owner decision of 6 December 2026, class
-- "Identitas & akun": keep while the account is active, anonymise 90 days after
-- it is deactivated). Forward-only; `sql/004` and `sql/117` are applied and are
-- NOT edited.
--
-- ## Why a column at all
--
-- `awcms_tenant_users` has no `deleted_at`: a deactivation is `status =
-- 'inactive'` and a reactivation is `status = 'active'` (user-admin.ts), so
-- nothing on the row says WHEN the account stopped being active. `updated_at`
-- is not that: three other writers move it (the byline editor, the delegated
-- expiry sweep, any future status-neutral edit), so a clock read from it would
-- be silently reset by an unrelated edit, and a sweep that trusts it could be
-- made to run early or late by whoever last touched the row.
--
-- ## Who writes the clock: the DATABASE, from the status, and nobody else
--
-- `deactivated_at` is stamped by a BEFORE trigger that fires on EVERY insert and
-- update of the row (not only `UPDATE OF status`), and the trigger DERIVES the
-- value from `status` instead of trusting the statement:
--
--   * a row that becomes `inactive` is stamped with the transaction clock;
--   * a row that is `inactive` before and after keeps its previous stamp,
--     whatever value the statement tried to write (so the clock cannot be
--     back-dated to make an account eligible early, nor pushed forward);
--   * a row that is `active` has no stamp (a reactivation clears it, so a
--     person who is reactivated and later deactivated again starts a NEW
--     90 days, never inherits the old ones).
--
-- Deriving it in the database is what makes it hold for EVERY writer: the three
-- today (`setTenantUserStatus`, `deactivateDelegatedMembership`, and
-- `awcms_expire_delegated_access_grants` of sql/142, a SECURITY DEFINER
-- function the application cannot edit), and any writer a later change adds.
-- A clock maintained by each caller remembering to set it is exactly the shape
-- this repo keeps finding broken ("the writer moved, the reader did not").
--
-- A CHECK says the same thing a second way, so a trigger that is ever disabled
-- (`ALTER TABLE ... DISABLE TRIGGER`) does not silently leave an inactive row
-- without a clock: the next write that needs the trigger is refused instead.
-- `security:readiness` pins the trigger (exact body, enabled) and probes it.
--
-- ## Rows that are ALREADY inactive when this lands
--
-- No earlier migration recorded when they were deactivated, so the true age is
-- unknown. They are stamped with the MIGRATION time, not with `updated_at` and
-- not with a guess that makes them eligible at once. This is the fail-safe
-- direction: nobody becomes eligible for anonymisation earlier than 90 days
-- after this release, whatever the account's real history. The cost is that an
-- account deactivated years ago is anonymised up to 90 days later than the
-- policy would have it; the alternative (using `updated_at`, which can only be
-- LATER than the real deactivation but is not trustworthy as a clock) was
-- rejected because an irreversible step must not rest on a value another writer
-- can move.
--
-- ## What this migration does NOT do
--
-- It anonymises nothing and grants nothing. The proposer that reads the clock is
-- `sql/881`, and the anonymisation itself stays the ADR-0094 erasure behind its
-- maker/checker approval.

ALTER TABLE awcms_tenant_users
  ADD COLUMN IF NOT EXISTS deactivated_at timestamptz;

-- Rows deactivated before the clock existed start counting NOW (see header).
--
-- ## DML on a FORCE RLS table
--
-- `awcms_tenant_users` is `FORCE ROW LEVEL SECURITY` (sql/018 explains the
-- failure), so the owner is subject to the tenant policy too, and this backfill
-- is deliberately tenant-wide: there is no single `app.current_tenant_id` to SET,
-- and leaving it unset aborts with `unrecognized configuration parameter`. That
-- failure appears only where rows exist, so it would pass on an empty CI
-- database and break on a populated one, for any migration role that is not a
-- superuser (a superuser bypasses RLS and would never have noticed). Dropping
-- FORCE for the one statement is the honest way to say "this is deliberately
-- tenant-wide" (the pattern of sql/018, sql/103 and sql/112-114); the runner
-- wraps each migration in ONE transaction and ALTER TABLE takes ACCESS
-- EXCLUSIVE, so no concurrent session can observe the table while FORCE is off.
-- The trigger below does not exist yet, so the UPDATE does not fire it.
ALTER TABLE awcms_tenant_users NO FORCE ROW LEVEL SECURITY;

UPDATE awcms_tenant_users
SET deactivated_at = now()
WHERE status = 'inactive' AND deactivated_at IS NULL;

ALTER TABLE awcms_tenant_users FORCE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION awcms_tenant_users_deactivation_clock()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $function$
BEGIN
  IF NEW.status = 'inactive' THEN
    IF TG_OP = 'UPDATE' AND OLD.status = 'inactive' THEN
      NEW.deactivated_at := OLD.deactivated_at;
    ELSE
      NEW.deactivated_at := now();
    END IF;
  ELSE
    NEW.deactivated_at := NULL;
  END IF;

  RETURN NEW;
END;
$function$;

COMMENT ON FUNCTION awcms_tenant_users_deactivation_clock() IS
  'Issue #1834. Derives awcms_tenant_users.deactivated_at from status on every insert and update: stamped with the transaction clock when a row becomes inactive, kept while it stays inactive (a statement cannot back-date or reset it), cleared on reactivation. The clock of the 90-day anonymisation sweep (sql/881).';

DROP TRIGGER IF EXISTS awcms_tenant_users_deactivation_clock
  ON awcms_tenant_users;
CREATE TRIGGER awcms_tenant_users_deactivation_clock
  BEFORE INSERT OR UPDATE ON awcms_tenant_users
  FOR EACH ROW
  EXECUTE FUNCTION awcms_tenant_users_deactivation_clock();

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'awcms_tenant_users'::regclass
      AND conname = 'awcms_tenant_users_deactivation_clock_check'
  ) THEN
    ALTER TABLE awcms_tenant_users
      ADD CONSTRAINT awcms_tenant_users_deactivation_clock_check
      CHECK ((status = 'inactive') = (deactivated_at IS NOT NULL));
  END IF;
END
$$;

-- The sweep's own path: "inactive accounts of THIS tenant, oldest first". Partial,
-- so it holds only the accounts that can ever be candidates and costs nothing for
-- the active majority.
CREATE INDEX IF NOT EXISTS awcms_tenant_users_tenant_deactivated_idx
  ON awcms_tenant_users (tenant_id, deactivated_at, id)
  WHERE status = 'inactive';

COMMENT ON COLUMN awcms_tenant_users.deactivated_at IS
  'When the account became inactive, on the database clock; NULL while active. Written ONLY by the awcms_tenant_users_deactivation_clock trigger (sql/880), which derives it from status, so no statement can back-date or reset it. Rows inactive before sql/880 carry the migration time. Starts the 90-day anonymisation clock of epic #1397.';
