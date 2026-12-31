-- `hr_payroll`: the bank or wallet account an employee is paid to (Issue #959,
-- ADR-0137; `docs/awcms/hr-payroll.md` section 7.1, findings PS-11, PS-12, PS-13).
-- No payment, no run and no payslip reads this table yet.
--
-- ## What the table holds
--
-- No column holds the account number. There is its AES-256-GCM ciphertext, a keyed
-- hash of it for "is this the same account?", and a mask with at most its last
-- four characters. The keys are not in the database. The CHECKs below accept only
-- those three shapes, so a statement that sent the number itself into one of these
-- columns is refused. `holder_name` and `bank_code` are readable on purpose
-- (ADR-0137 section 1). Their CHECKs refuse a name with a digit, and a bank code with
-- more than four digits unless it has the form of a BIC (at most five). That stops
-- most account numbers typed into the wrong field, not one with so few digits.
--
-- ## What the database enforces, so a bug or a maintenance session cannot
--
--   * WHO ACTED IS THE DATABASE'S (PS-05). As in sql/1151: every actor stamp comes
--     from the transaction-local setting `awcms.hr_payroll.actor_user_id`.
--   * TWO PEOPLE (PS-12). An account is added as a proposal and put in force by
--     somebody other than the person who added it. The person who is paid by the
--     employment does neither, and does not retire it. Nor is an account approved
--     whose proposer turned out to be that person, because the employment was linked
--     later. The tenant's segregation mode does not relax this. "The same person" is
--     what sql/1151 finds: the same login, profile or principal, over ONE step, and
--     for the person who is paid also the ONE login that was linked last before.
--     Two logins that share none of these are two people here.
--   * THE FACTS NEVER CHANGE. A new account is a new row. Removal is the stamp
--     `retired_at`; nothing is deleted or truncated.
--   * ONE ACCOUNT IN FORCE and one open proposal per employment, and the same
--     account not twice among them.
--   * A KEY ROTATION is the one rewrite: ciphertext and hash may be replaced in a
--     row that keeps every other value, and each only under another key id.
--
-- ## Limits
--
-- SQL that already runs as `awcms_app` chooses the actor setting itself, so these
-- rules stop a handler mistake, not a compromised application role. Such a session
-- can add an account as one person and approve it as another. Without the keys it
-- cannot make a ciphertext that decrypts, and a reveal of what it wrote fails. It can
-- overwrite a good ciphertext or hash as if it were a key rotation: the number is then
-- lost here and comes back only from a backup or by entering it again. The
-- database cannot see whether a re-encrypted value is the same account: it has no
-- key. The application decrypts, compares with the stored hash, and only then
-- writes (`hr-payroll-payout-rekey.ts`).
--
-- The hash finds the same account in this tenant only: the tenant is part of what
-- is hashed. After the hash key changed, two rows of one account can carry hashes
-- of different keys until the rotation reached both, and the unique index does not
-- match those. The application compares with a hash of every key it holds, so this
-- needs a hash key that left the ring too early. The rotation then leaves one of the
-- two rows as it is until the other is retired.
--
-- A key id names one key for good. The rotation finds old rows by their key id, so
-- after an id was used for another key it takes them for current, and no reveal opens
-- them.
--
-- ## Retention
--
-- NOT DECIDED for the time after `retired_at` (ADR-0201 section 3). Nothing
-- deletes a row.
--
-- ## Classification
--
-- SENSITIVE: who is paid, by whom and where. `awcms_worker` gets nothing. The table
-- carries the `payroll-boundary` marker.

CREATE TABLE IF NOT EXISTS awcms_hr_payout_accounts (
  -- No default: the id is part of what the ciphertext is bound to, so the
  -- application has to know it before it encrypts.
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES awcms_tenants (id),
  employment_id uuid NOT NULL,
  payout_scheme text NOT NULL,
  -- The code of the bank, or of the wallet when the scheme is `wallet`.
  bank_code text NOT NULL,
  holder_name text NOT NULL,
  -- `v2:<key id>:<iv>:<tag>:<ciphertext>`, base64url (field-encryption.ts).
  account_ciphertext text NOT NULL,
  -- `<key id>:<HMAC-SHA256 in hex>`.
  account_hash text NOT NULL,
  hash_key_id text NOT NULL,
  account_mask text NOT NULL,
  status text NOT NULL DEFAULT 'proposed',
  proposed_at timestamptz NOT NULL DEFAULT now(),
  proposed_by uuid NOT NULL,
  approved_at timestamptz,
  approved_by uuid,
  retired_at timestamptz,
  retired_by uuid,
  -- Why it was retired. A code, never free text.
  retired_reason_code text,
  CONSTRAINT awcms_hr_payout_accounts_tenant_id_key UNIQUE (tenant_id, id),
  CONSTRAINT awcms_hr_payout_accounts_scheme_check
    CHECK (payout_scheme IN ('bank', 'wallet')),
  CONSTRAINT awcms_hr_payout_accounts_bank_code_check
    CHECK (bank_code ~ '^([0-9]{3,4}|[A-Z][A-Z0-9]{1,14})$'
           AND (bank_code !~ '([0-9][A-Z]*){5}'
                OR bank_code ~ '^[A-Z]{6}[A-Z0-9]{2}([A-Z0-9]{3})?$')),
  CONSTRAINT awcms_hr_payout_accounts_holder_name_check
    CHECK (char_length(holder_name) BETWEEN 1 AND 120
           AND holder_name !~ '[0-9]' AND holder_name !~ '[[:cntrl:]]'),
  CONSTRAINT awcms_hr_payout_accounts_ciphertext_check
    CHECK (account_ciphertext ~
      '^v2:[a-z0-9]{1,8}:[A-Za-z0-9_-]{16}:[A-Za-z0-9_-]{22}:[A-Za-z0-9_-]{7,46}$'),
  CONSTRAINT awcms_hr_payout_accounts_hash_check
    CHECK (account_hash ~ '^[a-z0-9]{1,8}:[0-9a-f]{64}$'
           AND hash_key_id = split_part(account_hash, ':', 1)),
  CONSTRAINT awcms_hr_payout_accounts_mask_check
    CHECK (account_mask ~ '^[*]{4}([0-9A-Z]{4})?$'),
  CONSTRAINT awcms_hr_payout_accounts_reason_check
    CHECK (retired_reason_code IS NULL
           OR retired_reason_code ~ '^[a-z][a-z0-9_.-]{0,39}$'),
  CONSTRAINT awcms_hr_payout_accounts_maker_checker_check
    CHECK (approved_by IS NULL OR approved_by <> proposed_by),
  -- A retired row may have been in force (both approval stamps) or not (none).
  CONSTRAINT awcms_hr_payout_accounts_lifecycle_check
    CHECK (
      status IN ('proposed', 'approved', 'retired')
      AND num_nonnulls(approved_at, approved_by) IN (0, 2)
      AND (status <> 'proposed' OR approved_at IS NULL)
      AND (status <> 'approved' OR approved_at IS NOT NULL)
      AND num_nonnulls(retired_at, retired_by, retired_reason_code)
        = CASE WHEN status = 'retired' THEN 3 ELSE 0 END
    ),
  CONSTRAINT awcms_hr_payout_accounts_employment_fkey
    FOREIGN KEY (tenant_id, employment_id)
    REFERENCES awcms_hr_employments (tenant_id, id),
  CONSTRAINT awcms_hr_payout_accounts_proposed_by_fkey
    FOREIGN KEY (tenant_id, proposed_by)
    REFERENCES awcms_tenant_users (tenant_id, id),
  CONSTRAINT awcms_hr_payout_accounts_approved_by_fkey
    FOREIGN KEY (tenant_id, approved_by)
    REFERENCES awcms_tenant_users (tenant_id, id),
  CONSTRAINT awcms_hr_payout_accounts_retired_by_fkey
    FOREIGN KEY (tenant_id, retired_by)
    REFERENCES awcms_tenant_users (tenant_id, id)
);

-- One account in force and one open proposal per employment.
CREATE UNIQUE INDEX IF NOT EXISTS awcms_hr_payout_accounts_state_key
  ON awcms_hr_payout_accounts (tenant_id, employment_id, status)
  WHERE status <> 'retired';
-- The same account not twice for one employment. A retired account can come back.
CREATE UNIQUE INDEX IF NOT EXISTS awcms_hr_payout_accounts_account_key
  ON awcms_hr_payout_accounts (tenant_id, employment_id, account_hash)
  WHERE status <> 'retired';
-- "Is this account used by another employment?"
CREATE INDEX IF NOT EXISTS awcms_hr_payout_accounts_hash_idx
  ON awcms_hr_payout_accounts (tenant_id, account_hash)
  WHERE status <> 'retired';
-- Newest first, the listing.
CREATE INDEX IF NOT EXISTS awcms_hr_payout_accounts_list_idx
  ON awcms_hr_payout_accounts (tenant_id, proposed_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS awcms_hr_payout_accounts_employment_idx
  ON awcms_hr_payout_accounts (tenant_id, employment_id, proposed_at DESC);
CREATE INDEX IF NOT EXISTS awcms_hr_payout_accounts_proposed_by_idx
  ON awcms_hr_payout_accounts (tenant_id, proposed_by);
CREATE INDEX IF NOT EXISTS awcms_hr_payout_accounts_approved_by_idx
  ON awcms_hr_payout_accounts (tenant_id, approved_by)
  WHERE approved_by IS NOT NULL;
CREATE INDEX IF NOT EXISTS awcms_hr_payout_accounts_retired_by_idx
  ON awcms_hr_payout_accounts (tenant_id, retired_by)
  WHERE retired_by IS NOT NULL;

-- Isolation and privileges -----------------------------------------------------
ALTER TABLE awcms_hr_payout_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE awcms_hr_payout_accounts FORCE ROW LEVEL SECURITY;
CREATE POLICY awcms_hr_payout_accounts_tenant_isolation
  ON awcms_hr_payout_accounts
  USING (tenant_id = current_setting('app.current_tenant_id')::uuid)
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id')::uuid);

REVOKE DELETE, TRUNCATE ON awcms_hr_payout_accounts FROM awcms_app;
REVOKE ALL ON awcms_hr_payout_accounts FROM awcms_worker;

-- Guard ------------------------------------------------------------------------
-- BEGIN/END are PL/pgSQL block delimiters, not transaction control. Runs as the
-- invoker, so RLS binds what it reads.
CREATE OR REPLACE FUNCTION awcms_hr_payout_accounts_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $awcms_hr_payroll$
DECLARE
  v_actor uuid;
  v_deleted timestamptz;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION
      'awcms_hr_payout_accounts: payroll records are never deleted (Issue #959)'
      USING ERRCODE = '55000';
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'proposed' THEN
      RAISE EXCEPTION
        'awcms_hr_payout_accounts: an account is born proposed (Issue #959)'
        USING ERRCODE = '55000';
    END IF;

    IF NEW.proposed_by IS NOT NULL OR NEW.approved_by IS NOT NULL
       OR NEW.approved_at IS NOT NULL OR NEW.retired_by IS NOT NULL
       OR NEW.retired_at IS NOT NULL THEN
      RAISE EXCEPTION
        'awcms_hr_payout_accounts: a stamp is written by the database only (Issue #959)'
        USING ERRCODE = '55000';
    END IF;
  ELSIF NEW.status = OLD.status THEN
    -- A key rotation. It changes how the account is stored, not which account it
    -- is, so it is allowed in every state and for every row.
    IF (to_jsonb(NEW) - ARRAY['account_ciphertext', 'account_hash', 'hash_key_id'])
       IS DISTINCT FROM
       (to_jsonb(OLD) - ARRAY['account_ciphertext', 'account_hash', 'hash_key_id']) THEN
      RAISE EXCEPTION
        'awcms_hr_payout_accounts row %: the facts of an account are immutable (Issue #959)', OLD.id
        USING ERRCODE = '55000';
    END IF;

    IF (NEW.account_ciphertext = OLD.account_ciphertext
        AND NEW.account_hash = OLD.account_hash)
       OR (NEW.account_ciphertext <> OLD.account_ciphertext
           AND split_part(NEW.account_ciphertext, ':', 2)
             = split_part(OLD.account_ciphertext, ':', 2))
       OR (NEW.account_hash <> OLD.account_hash
           AND split_part(NEW.account_hash, ':', 1)
             = split_part(OLD.account_hash, ':', 1)) THEN
      RAISE EXCEPTION
        'awcms_hr_payout_accounts row %: a stored account is replaced only under another key (Issue #959)', OLD.id
        USING ERRCODE = '55000';
    END IF;

    PERFORM awcms_hr_payroll_actor(NEW.tenant_id);

    RETURN NEW;
  ELSE
    IF (to_jsonb(NEW) - ARRAY['status', 'approved_at', 'approved_by', 'retired_at',
                              'retired_by', 'retired_reason_code'])
       IS DISTINCT FROM
       (to_jsonb(OLD) - ARRAY['status', 'approved_at', 'approved_by', 'retired_at',
                              'retired_by', 'retired_reason_code']) THEN
      RAISE EXCEPTION
        'awcms_hr_payout_accounts row %: the facts of an account are immutable (Issue #959)', OLD.id
        USING ERRCODE = '55000';
    END IF;

    IF NOT ((OLD.status = 'proposed' AND NEW.status IN ('approved', 'retired'))
            OR (OLD.status = 'approved' AND NEW.status = 'retired')) THEN
      RAISE EXCEPTION
        'awcms_hr_payout_accounts row %: % -> % is not a permitted transition (Issue #959)',
        OLD.id, OLD.status, NEW.status
        USING ERRCODE = '55000';
    END IF;

    IF NEW.approved_by IS DISTINCT FROM OLD.approved_by
       OR NEW.approved_at IS DISTINCT FROM OLD.approved_at
       OR NEW.retired_by IS NOT NULL OR NEW.retired_at IS NOT NULL THEN
      RAISE EXCEPTION
        'awcms_hr_payout_accounts: a stamp is written by the database only (Issue #959)'
        USING ERRCODE = '55000';
    END IF;
  END IF;

  v_actor := awcms_hr_payroll_actor(NEW.tenant_id);

  -- FOR NO KEY UPDATE: a concurrent deletion or re-link of the employment queues
  -- behind this transaction, and so does a second writer of its accounts.
  SELECT deleted_at INTO v_deleted
    FROM awcms_hr_employments
   WHERE tenant_id = NEW.tenant_id AND id = NEW.employment_id
   FOR NO KEY UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'awcms_hr_payout_accounts: the employment was not found (Issue #959)'
      USING ERRCODE = '23503';
  END IF;

  IF awcms_hr_payroll_is_payee(NEW.tenant_id, v_actor, NEW.employment_id) THEN
    RAISE EXCEPTION
      'awcms_hr_payout_accounts: nobody adds, approves or retires their own account (Issue #959)'
      USING ERRCODE = '55000';
  END IF;

  -- Retiring sends no money anywhere, so it stays possible for a deleted employment.
  IF NEW.status = 'retired' THEN
    NEW.retired_by := v_actor;
    NEW.retired_at := clock_timestamp();
    RETURN NEW;
  END IF;

  -- An ended employment still gets its last pay, so only a deleted one is refused.
  IF v_deleted IS NOT NULL THEN
    RAISE EXCEPTION
      'awcms_hr_payout_accounts: the employment is deleted (Issue #959)'
      USING ERRCODE = '23514';
  END IF;

  IF TG_OP = 'INSERT' THEN
    NEW.proposed_by := v_actor;
    NEW.proposed_at := clock_timestamp();
    RETURN NEW;
  END IF;

  IF awcms_hr_payroll_same_person(NEW.tenant_id, v_actor, OLD.proposed_by) THEN
    RAISE EXCEPTION
      'awcms_hr_payout_accounts row %: the person who added it cannot approve it (Issue #959)', OLD.id
      USING ERRCODE = '55000';
  END IF;

  -- The insert checked this, but the employment may have been linked since.
  IF awcms_hr_payroll_is_payee(NEW.tenant_id, OLD.proposed_by, NEW.employment_id) THEN
    RAISE EXCEPTION
      'awcms_hr_payout_accounts row %: the person who added it is paid by it (Issue #959)', OLD.id
      USING ERRCODE = '55000';
  END IF;

  NEW.approved_by := v_actor;
  NEW.approved_at := clock_timestamp();

  RETURN NEW;
END;
$awcms_hr_payroll$;

CREATE TRIGGER awcms_hr_payout_accounts_guard
  BEFORE INSERT OR UPDATE OR DELETE ON awcms_hr_payout_accounts
  FOR EACH ROW EXECUTE FUNCTION awcms_hr_payout_accounts_guard();
CREATE TRIGGER awcms_hr_payout_accounts_no_truncate
  BEFORE TRUNCATE ON awcms_hr_payout_accounts
  FOR EACH STATEMENT EXECUTE FUNCTION awcms_hr_payroll_no_truncate_guard();

COMMENT ON TABLE awcms_hr_payout_accounts IS
  'payroll-boundary: Issue #959 / ADR-0137 — SENSITIVE (where a person is paid). The account number is stored as ciphertext, keyed hash and mask only; the keys are not in the database. Added by one person and approved by another, never by the person who is paid; facts immutable by trigger; removal is retired_at, never a deletion. How long a retired row is kept is not decided (ADR-0201 section 3).';
