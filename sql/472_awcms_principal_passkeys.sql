-- Issue #1405, ADR-0168 slice S2b — the passkey credential and challenge
-- tables, and the end of `..._passkey_step_up_unavailable`.
--
-- Slice S2 (`sql/442`, `sql/443`) changed what passkeys will stand on without
-- creating anything passkey-shaped: recovery codes moved to the principal, and
-- sessions learned to record HOW they were stepped up. It left one promise in
-- `sql/443`: "the slice that creates the credential table drops that constraint
-- in the same migration that adds the FK". This is that slice. Nothing here
-- produces a passkey: no endpoint, no flag, no caller (S3 and later). The
-- tables exist so that S3 has a schema whose invariants are already enforced
-- by the database, not promised by the code that will be written against it.
--
-- ## `awcms_principal_passkeys` — GLOBAL, no RLS (ADR-0168 §6, ADR-0087)
--
-- A credential belongs to the human, like the TOTP factor of `sql/114`: one
-- passkey authenticates every tenant the person belongs to. It stands on the
-- same four substitute controls as the other principal tables (ADR-0085):
--
--   1. narrowed privileges, below — and narrower than `sql/114`'s: the runtime
--      holds INSERT and UPDATE on NAMED COLUMNS only, never table-wide, and no
--      DELETE at all;
--   2. the call-site read-shape gate `identity:principal-access:check`, which
--      guards this table with an EMPTY allow-list today: no file may name it
--      until S3 adds its store module and argues the entry;
--   3. a projection invariant: `public_key` never leaves that store module;
--   4. holding a credential authorizes nothing.
--
-- The public key is not a secret and there is no private key anywhere in the
-- system, so "no secret stored" holds structurally.
--
-- ### Column grants say WHICH columns; the trigger says WHICH VALUES
--
-- What the runtime may never change after registration is simply not in its
-- UPDATE grant: the owner, the credential id, the key, its algorithm, the
-- backup-eligible flag (A6.5: "BE never changes from registration"), the RP id,
-- the AAGUID and the creation stamp. What it may change only in one direction
-- is the trigger's job, because a column grant cannot say "only upward":
--
--   * `sign_count` never goes down. A7's compare-and-set
--     (`UPDATE ... WHERE id = $id AND (sign_count < $n OR (sign_count = 0 AND
--     $n = 0)) RETURNING`, README M2) is the atomic part; this is the floor
--     under it, so a buggy or hostile UPDATE cannot rewind a counter and
--     re-open a cloned authenticator's window.
--   * `gate_eligible_at` (A2, the recovery cool-down) is only ever EXTENDED
--     (Q6: tenants may extend, never shorten). At INSERT it is raised to at
--     least the database clock, so a cool-down cannot be back-dated by an
--     application clock either.
--   * `clone_suspected_at` is never cleared (A7: "no admin clear").
--   * a revoked credential is frozen: revocation is permanent, the row stays
--     so its `credential_id` can never be attached again (§7), and nothing on
--     it changes afterwards.
--   * the four stamps (`created_at`, `updated_at`, `revoked_at`,
--     `clone_suspected_at`) are written by the DATABASE clock, never the
--     application's (the app-versus-DB clock rule).
--
-- ### `disabled_by_tenant_id` (A3)
--
-- Present, with `sql/114`'s meaning and no FK for `sql/114`'s reason: the
-- tenant that ORDERED an administrative reset, and nothing else. The CHECK
-- admits it only on a row revoked by `admin_reset`. A3's sentence "a
-- tenant-scoped reset only disables the credential for the acting tenant" asks
-- for a per-tenant disablement that one column cannot represent; deciding that
-- model is S5's (recorded as an open decision in the module README). Until
-- then the fail-closed reading holds: a reset revokes the credential for
-- everyone, and this column records who ordered it.
--
-- ## `awcms_passkey_challenges` — tenant-scoped, FORCE RLS
--
-- A challenge is one attempt at one tenant and must not be exchangeable for a
-- session in another, the argument ADR-0087 made for `awcms_mfa_challenges`.
--
-- ### `identity_id`, not `principal_id`
--
-- ADR-0168 §6 sketched `principal_id`. A tenant-scoped table may not name the
-- global principal: `subject-data:registry:check` refuses `principal` on any
-- descriptor with a tenant column (ADR-0094 Decision 1), because a per-tenant
-- plan has no principal id to bind and reaching for one is the cross-tenant
-- read FORCE RLS refuses. The challenge therefore names the tenant identity,
-- exactly as `awcms_mfa_challenges` does; the principal is one hop away.
--
-- ### No usernameless ceremony is representable (Q3)
--
-- `identity_id` is NOT NULL and every purpose names what it is bound to:
--
--   * `register`     — the identity, plus EITHER a stepped-up session OR the
--                      MFA enrolment grant (A8: the grant allows a first
--                      factor to be a passkey), never both;
--   * `authenticate` — the identity and the password verification it
--                      completes (`mfa_challenge_id`, A9), no session;
--   * `step_up`      — the identity and the session being raised.
--
-- A discoverable, passwordless login would need a challenge bound to nothing;
-- Q3 keeps it out of the first release, and the schema says so. The ADR that
-- admits it relaxes these CHECKs.
--
-- ### Single use, enforced by the database (A9, §5.1)
--
-- The consume is S3's atomic `UPDATE ... WHERE consumed_at IS NULL AND
-- expires_at > now() AND <digest, purpose, tenant, identity, session> RETURNING`
-- (A6.2). Under it the trigger makes a challenge immutable except for that one
-- transition: a consumed challenge cannot be un-consumed, an expired one cannot
-- be consumed, and its binding (digest, purpose, identity, session, grant,
-- expiry) cannot be rewritten after it was issued. `created_at` and
-- `consumed_at` are the database clock. The TTL ceiling (15 minutes) is
-- enforced at INSERT against that clock, so a challenge cannot be minted with a
-- year of validity; A9's 300 s default is S3's configuration, inside it.
--
-- ### Retention outlives validity
--
-- The data-lifecycle purge runs on `expires_at` with a floor of one day, far
-- above the 15-minute TTL ceiling. A digest therefore outlives the window in
-- which it could be presented, which is what keeps A9's "insert-on-consume"
-- variant (a unique digest written at consumption) replay-safe if S3 picks it.
-- The floor rests on `expires_at`, which no role can change after INSERT (the
-- trigger), and the worker that purges holds no write but DELETE.
--
-- ### Bindings are coherent, and a credential needs a ceremony (audit of PR #1592)
--
-- The table is global, so nothing in RLS stops a runtime in tenant A from
-- writing a credential for a principal it has never seen. The guard therefore
-- admits a credential only with `registration_challenge_id` naming a
-- `register` challenge of the CURRENT tenant context, consumed within the last
-- fifteen minutes, whose identity belongs to the same principal (M1). The
-- id is unique: one ceremony, one credential. `gate_eligible_at` may not be
-- omitted, because `GREATEST(NULL, now())` is `now()` (M5).
--
-- A challenge's soft references are checked at INSERT, under RLS and with
-- explicit tenant predicates (M2): the identity is of the challenge's tenant;
-- a session is live, of that tenant and of that identity; an MFA challenge is
-- live, of that tenant and identity, and of the matching kind (`register` takes
-- only an `enrollment` grant, `authenticate` only a `login` challenge). A
-- `register` through a session needs an `aal2` session once the principal
-- already holds any factor: ADR-0168 §5.5 requires a stepped-up session to add
-- a credential, and A8 lets only the FIRST factor be added after
-- `reauthenticateForEnrollment` instead — an application-layer proof (#1004)
-- the database cannot see, so for a first factor `aal1` is admitted and the
-- re-authentication stays S3's obligation.
--
-- ## Sessions: the FK arrives, `..._passkey_step_up_unavailable` leaves
--
-- `sql/443` refused every passkey step-up because nothing could vouch for the
-- id. The FK now proves the credential EXISTS. Existence is not ownership, so a
-- guard trigger adds the second half: a session (or a handoff code) can only
-- name a passkey of its own principal. It fires on INSERT and when the passkey
-- or the identity changes, never on an unrelated UPDATE, so revoking a passkey
-- never makes a session it stepped up un-revocable (§7: revoking a credential
-- never silently signs anyone out; a gate reads `revoked_at` itself).
--
-- No DML: the new tables are empty, and the constraints added to the two
-- session tables hold vacuously on every existing row (`sql/443` made
-- `stepped_up_method = 'passkey'` impossible, so `stepped_up_passkey_id` is
-- NULL everywhere). The two FKs are therefore added `NOT VALID`: validating
-- one READS the FORCE-RLS session table as the owner, which a NOBYPASSRLS owner
-- without a tenant context cannot do (found by replaying this file as that
-- owner, `passkey-s2-schema` test), and there is nothing to validate.

BEGIN;

-- 1. The credential.
CREATE TABLE IF NOT EXISTS awcms_principal_passkeys (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  principal_id uuid NOT NULL REFERENCES awcms_principals (id),
  credential_id bytea NOT NULL,
  -- The COSE_Key exactly as registered (A6.7). Not a secret, never logged,
  -- never returned by any API (ADR-0168 §6).
  public_key bytea NOT NULL,
  cose_alg integer NOT NULL,
  sign_count bigint NOT NULL DEFAULT 0,
  transports text[] NOT NULL DEFAULT '{}',
  -- Telemetry only: attestation is never verified, so the AAGUID proves
  -- nothing and is never an input to policy (README L1).
  aaguid uuid,
  backup_eligible boolean NOT NULL,
  backup_state boolean NOT NULL,
  -- The RP id the credential was created for (Q2: the exact `APP_URL` host),
  -- stored per credential so `rpIdHash` is checked against what the
  -- authenticator actually scoped it to (A6.4).
  rp_id text NOT NULL,
  label text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  -- A2 / §8: the instant from which this credential may satisfy a
  -- passkey-required gate. Evaluated at the gate, not at enrolment.
  gate_eligible_at timestamptz NOT NULL,
  revoked_at timestamptz,
  revoked_reason text,
  clone_suspected_at timestamptz,
  disabled_by_tenant_id uuid,
  -- The `register` ceremony this credential came from (security audit M1 of
  -- PR #1592). No FK: challenges are purged a day after they expire, and the
  -- id must outlive them. Unique, so one ceremony yields one credential.
  registration_challenge_id uuid NOT NULL,
  -- A6.4 / A6.6: WebAuthn caps a credential id at 1023 bytes.
  CONSTRAINT awcms_principal_passkeys_credential_id_length_check
    CHECK (octet_length(credential_id) BETWEEN 1 AND 1023),
  -- An RSA-4096 COSE key is about 550 bytes; the CBOR decoder refuses anything
  -- above 16 KiB anyway. The bound keeps a stored row from being a sink.
  CONSTRAINT awcms_principal_passkeys_public_key_length_check
    CHECK (octet_length(public_key) BETWEEN 1 AND 2048),
  -- A6.7: exactly the three algorithms the verifier implements.
  CONSTRAINT awcms_principal_passkeys_cose_alg_check
    CHECK (cose_alg IN (-7, -8, -257)),
  -- The authenticator's counter is an unsigned 32-bit integer.
  CONSTRAINT awcms_principal_passkeys_sign_count_check
    CHECK (sign_count BETWEEN 0 AND 4294967295),
  CONSTRAINT awcms_principal_passkeys_transports_check
    CHECK (
      transports <@ ARRAY['ble', 'hybrid', 'internal', 'nfc', 'smart-card', 'usb']::text[]
      AND cardinality(transports) <= 6
    ),
  -- A6.5: BE = 0 implies BS = 0.
  CONSTRAINT awcms_principal_passkeys_backup_state_check
    CHECK (backup_eligible OR NOT backup_state),
  -- A lower-case DNS name with at least two labels, never an IP literal: the
  -- K16 Low item makes LAN IP profiles and `localhost` unable to use passkeys.
  CONSTRAINT awcms_principal_passkeys_rp_id_check
    CHECK (
      char_length(rp_id) <= 253
      AND rp_id ~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$'
      AND rp_id !~ '^[0-9.]+$'
    ),
  CONSTRAINT awcms_principal_passkeys_label_check
    CHECK (label IS NULL OR char_length(label) BETWEEN 1 AND 64),
  CONSTRAINT awcms_principal_passkeys_gate_eligible_check
    CHECK (gate_eligible_at >= created_at),
  CONSTRAINT awcms_principal_passkeys_revoked_check
    CHECK ((revoked_at IS NULL) = (revoked_reason IS NULL)),
  CONSTRAINT awcms_principal_passkeys_revoked_reason_check
    CHECK (revoked_reason IN ('self_service', 'admin_reset', 'clone_suspected', 'not_me')),
  -- A7: quarantine applies only to a device-bound credential. A synced one
  -- (BE = 1) with a non-advancing counter is rejected and audited instead.
  CONSTRAINT awcms_principal_passkeys_clone_suspected_check
    CHECK (clone_suspected_at IS NULL OR NOT backup_eligible),
  -- A3, read as `sql/114` reads it: the tenant that ordered a reset, present
  -- only on a row that reset revoked.
  CONSTRAINT awcms_principal_passkeys_disabled_by_tenant_check
    CHECK (
      disabled_by_tenant_id IS NULL
      OR revoked_reason IS NOT DISTINCT FROM 'admin_reset'
    )
);

-- §5.5: global uniqueness, revoked rows included, so one authenticator can
-- never be attached to two principals and a revoked id never comes back.
CREATE UNIQUE INDEX IF NOT EXISTS awcms_principal_passkeys_credential_id_key
  ON awcms_principal_passkeys (credential_id);

CREATE UNIQUE INDEX IF NOT EXISTS awcms_principal_passkeys_registration_challenge_key
  ON awcms_principal_passkeys (registration_challenge_id);

CREATE INDEX IF NOT EXISTS awcms_principal_passkeys_principal_idx
  ON awcms_principal_passkeys (principal_id);

CREATE OR REPLACE FUNCTION awcms_principal_passkeys_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.gate_eligible_at IS NULL THEN
      RAISE EXCEPTION 'a passkey is registered with an explicit cool-down instant' USING ERRCODE = '23502';
    END IF;
    IF NOT EXISTS (
      SELECT 1
      FROM awcms_passkey_challenges c
      JOIN awcms_identities i ON i.id = c.identity_id AND i.tenant_id = c.tenant_id
      WHERE c.id = NEW.registration_challenge_id
        AND c.tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid
        AND c.purpose = 'register'
        AND c.consumed_at IS NOT NULL
        AND c.consumed_at >= now() - interval '15 minutes'
        AND i.principal_id = NEW.principal_id
    ) THEN
      RAISE EXCEPTION 'a passkey is registered only for the principal whose register ceremony this tenant just completed' USING ERRCODE = '23514';
    END IF;
    NEW.created_at := now();
    NEW.updated_at := now();
    NEW.gate_eligible_at := GREATEST(NEW.gate_eligible_at, now());
    IF NEW.revoked_at IS NOT NULL THEN
      NEW.revoked_at := now();
    END IF;
    IF NEW.clone_suspected_at IS NOT NULL THEN
      NEW.clone_suspected_at := now();
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.revoked_at IS NOT NULL THEN
    RAISE EXCEPTION 'a revoked passkey is frozen' USING ERRCODE = '23514';
  END IF;
  IF NEW.sign_count < OLD.sign_count THEN
    RAISE EXCEPTION 'a passkey sign counter never goes down' USING ERRCODE = '23514';
  END IF;
  IF NEW.gate_eligible_at < OLD.gate_eligible_at THEN
    RAISE EXCEPTION 'a passkey cool-down is only ever extended' USING ERRCODE = '23514';
  END IF;
  IF OLD.clone_suspected_at IS NOT NULL
     AND NEW.clone_suspected_at IS DISTINCT FROM OLD.clone_suspected_at THEN
    RAISE EXCEPTION 'a suspected clone is never cleared; revoke it and register again' USING ERRCODE = '23514';
  END IF;
  IF NEW.revoked_at IS NOT NULL THEN
    NEW.revoked_at := now();
  END IF;
  IF OLD.clone_suspected_at IS NULL AND NEW.clone_suspected_at IS NOT NULL THEN
    NEW.clone_suspected_at := now();
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS awcms_principal_passkeys_guard ON awcms_principal_passkeys;
CREATE TRIGGER awcms_principal_passkeys_guard
  BEFORE INSERT OR UPDATE ON awcms_principal_passkeys
  FOR EACH ROW EXECUTE FUNCTION awcms_principal_passkeys_guard();

-- `sql/019`'s default privileges gave the runtime every verb on this new table;
-- take them back and grant by column.
REVOKE ALL ON awcms_principal_passkeys FROM PUBLIC;
REVOKE ALL ON awcms_principal_passkeys FROM awcms_app;
REVOKE ALL ON awcms_principal_passkeys FROM awcms_worker;
GRANT SELECT ON awcms_principal_passkeys TO awcms_app;
GRANT INSERT (principal_id, credential_id, public_key, cose_alg, sign_count,
              transports, aaguid, backup_eligible, backup_state, rp_id, label,
              gate_eligible_at, registration_challenge_id)
  ON awcms_principal_passkeys TO awcms_app;
GRANT UPDATE (sign_count, backup_state, label, last_used_at, gate_eligible_at,
              revoked_at, revoked_reason, clone_suspected_at,
              disabled_by_tenant_id, updated_at)
  ON awcms_principal_passkeys TO awcms_app;

-- 2. The challenge.
CREATE TABLE IF NOT EXISTS awcms_passkey_challenges (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES awcms_tenants (id),
  identity_id uuid NOT NULL REFERENCES awcms_identities (id),
  -- Soft references, checked by the guard at INSERT (audit M2/L1 of PR
  -- #1592). An FK would either cascade (deleting a parent session or MFA
  -- challenge would delete CONSUMED challenges, the replay record) or block
  -- the subject-erasure `hard_delete` of `awcms_mfa_challenges`; and a plain
  -- FK does not go through RLS, so it would accept another tenant's row.
  session_id uuid,
  mfa_challenge_id uuid,
  purpose text NOT NULL,
  -- SHA-256 of the 32 random challenge bytes; the raw challenge is never
  -- stored (§5.1).
  challenge_hash bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  CONSTRAINT awcms_passkey_challenges_purpose_check
    CHECK (purpose IN ('register', 'authenticate', 'step_up')),
  CONSTRAINT awcms_passkey_challenges_hash_length_check
    CHECK (octet_length(challenge_hash) = 32),
  CONSTRAINT awcms_passkey_challenges_binding_check
    CHECK (
      (purpose = 'register'
        AND num_nonnulls(session_id, mfa_challenge_id) = 1)
      OR (purpose = 'authenticate'
        AND mfa_challenge_id IS NOT NULL AND session_id IS NULL)
      OR (purpose = 'step_up'
        AND session_id IS NOT NULL AND mfa_challenge_id IS NULL)
    ),
  CONSTRAINT awcms_passkey_challenges_ttl_check
    CHECK (
      expires_at > created_at
      AND expires_at <= created_at + interval '15 minutes'
    ),
  CONSTRAINT awcms_passkey_challenges_consumed_check
    CHECK (consumed_at IS NULL OR consumed_at >= created_at)
);

CREATE UNIQUE INDEX IF NOT EXISTS awcms_passkey_challenges_hash_key
  ON awcms_passkey_challenges (challenge_hash);

-- The data-lifecycle cursor (WHERE tenant_id = ? AND expires_at < ?), A9.
CREATE INDEX IF NOT EXISTS awcms_passkey_challenges_tenant_expires_idx
  ON awcms_passkey_challenges (tenant_id, expires_at);

CREATE INDEX IF NOT EXISTS awcms_passkey_challenges_identity_idx
  ON awcms_passkey_challenges (identity_id);

ALTER TABLE awcms_passkey_challenges ENABLE ROW LEVEL SECURITY;
ALTER TABLE awcms_passkey_challenges FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS awcms_passkey_challenges_tenant_isolation
  ON awcms_passkey_challenges;
CREATE POLICY awcms_passkey_challenges_tenant_isolation
  ON awcms_passkey_challenges
  USING (tenant_id = current_setting('app.current_tenant_id')::uuid)
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id')::uuid);

CREATE OR REPLACE FUNCTION awcms_passkey_challenges_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_principal uuid;
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.created_at := now();
    IF NEW.consumed_at IS NOT NULL THEN
      NEW.consumed_at := now();
    END IF;
    IF NEW.expires_at <= now() OR NEW.expires_at > now() + interval '15 minutes' THEN
      RAISE EXCEPTION 'a passkey challenge lives between now and fifteen minutes from now' USING ERRCODE = '23514';
    END IF;
    SELECT i.principal_id INTO v_principal
    FROM awcms_identities i
    WHERE i.id = NEW.identity_id AND i.tenant_id = NEW.tenant_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'a passkey challenge names an identity of its own tenant' USING ERRCODE = '23514';
    END IF;
    IF NEW.session_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM awcms_sessions s
      WHERE s.id = NEW.session_id
        AND s.tenant_id = NEW.tenant_id
        AND s.identity_id = NEW.identity_id
        AND s.revoked_at IS NULL
        AND s.expires_at > now()
    ) THEN
      RAISE EXCEPTION 'a passkey challenge is bound to a live session of the same identity' USING ERRCODE = '23514';
    END IF;
    IF NEW.purpose = 'register' AND NEW.session_id IS NOT NULL
       AND NOT EXISTS (
         SELECT 1 FROM awcms_sessions s
         WHERE s.id = NEW.session_id AND s.assurance_level = 'aal2'
       )
       AND (
         EXISTS (
           SELECT 1 FROM awcms_principal_mfa_factors f
           WHERE f.principal_id = v_principal AND f.status = 'active'
         )
         OR EXISTS (
           SELECT 1 FROM awcms_principal_passkeys p
           WHERE p.principal_id = v_principal AND p.revoked_at IS NULL
         )
       ) THEN
      RAISE EXCEPTION 'adding a further factor needs a stepped-up session' USING ERRCODE = '23514';
    END IF;
    -- A `step_up` naming an MFA challenge is left to the binding CHECK, which
    -- names the fault exactly.
    IF NEW.mfa_challenge_id IS NOT NULL
       AND NEW.purpose IN ('register', 'authenticate')
       AND NOT EXISTS (
      SELECT 1 FROM awcms_mfa_challenges m
      WHERE m.id = NEW.mfa_challenge_id
        AND m.tenant_id = NEW.tenant_id
        AND m.identity_id = NEW.identity_id
        AND m.consumed_at IS NULL
        AND m.expires_at > now()
        AND m.purpose = CASE NEW.purpose
                          WHEN 'register' THEN 'enrollment'
                          WHEN 'authenticate' THEN 'login'
                        END
    ) THEN
      RAISE EXCEPTION 'a passkey challenge is bound to a live MFA challenge of the same identity and matching purpose' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF (NEW.id, NEW.tenant_id, NEW.identity_id, NEW.session_id, NEW.mfa_challenge_id,
      NEW.purpose, NEW.challenge_hash, NEW.created_at, NEW.expires_at)
     IS DISTINCT FROM
     (OLD.id, OLD.tenant_id, OLD.identity_id, OLD.session_id, OLD.mfa_challenge_id,
      OLD.purpose, OLD.challenge_hash, OLD.created_at, OLD.expires_at) THEN
    RAISE EXCEPTION 'a passkey challenge is immutable except for its single consumption' USING ERRCODE = '23514';
  END IF;
  IF OLD.consumed_at IS NOT NULL THEN
    RAISE EXCEPTION 'a passkey challenge is consumed once' USING ERRCODE = '23514';
  END IF;
  IF NEW.consumed_at IS NULL THEN
    RAISE EXCEPTION 'the only change to a passkey challenge is its consumption' USING ERRCODE = '23514';
  END IF;
  IF OLD.expires_at <= clock_timestamp() THEN
    RAISE EXCEPTION 'an expired passkey challenge cannot be consumed' USING ERRCODE = '23514';
  END IF;
  NEW.consumed_at := now();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS awcms_passkey_challenges_guard ON awcms_passkey_challenges;
CREATE TRIGGER awcms_passkey_challenges_guard
  BEFORE INSERT OR UPDATE ON awcms_passkey_challenges
  FOR EACH ROW EXECUTE FUNCTION awcms_passkey_challenges_guard();

-- The runtime issues and consumes challenges; it never deletes one (retention
-- does). The worker gets exactly what the generic purge needs: the key, the
-- tenant and the cursor — never the digest — and DELETE.
REVOKE ALL ON awcms_passkey_challenges FROM PUBLIC;
REVOKE DELETE, TRUNCATE, REFERENCES, TRIGGER ON awcms_passkey_challenges FROM awcms_app;
REVOKE ALL ON awcms_passkey_challenges FROM awcms_worker;
GRANT SELECT, INSERT, UPDATE ON awcms_passkey_challenges TO awcms_app;
GRANT SELECT (id, tenant_id, expires_at) ON awcms_passkey_challenges TO awcms_worker;
GRANT DELETE ON awcms_passkey_challenges TO awcms_worker;

-- 3. Sessions and handoff codes: the FK replaces the refusal, in one step.
ALTER TABLE awcms_sessions
  DROP CONSTRAINT IF EXISTS awcms_sessions_passkey_step_up_unavailable;

-- `NOT VALID` (audit L8 of PR #1592): validating would scan every existing
-- session under a lock, and the scan reads the FORCE-RLS table as the owner (a
-- NOBYPASSRLS owner without a tenant context errors on the tenant policy).
-- There is nothing to validate: `sql/443` made `stepped_up_passkey_id` NULL on
-- every row. Every row written from now on IS checked.
ALTER TABLE awcms_sessions
  ADD CONSTRAINT awcms_sessions_stepped_up_passkey_fk
    FOREIGN KEY (stepped_up_passkey_id) REFERENCES awcms_principal_passkeys (id)
    NOT VALID;

CREATE INDEX IF NOT EXISTS awcms_sessions_stepped_up_passkey_idx
  ON awcms_sessions (stepped_up_passkey_id)
  WHERE stepped_up_passkey_id IS NOT NULL;

ALTER TABLE awcms_session_handoff_codes
  DROP CONSTRAINT IF EXISTS awcms_session_handoff_codes_passkey_step_up_unavailable;

ALTER TABLE awcms_session_handoff_codes
  ADD CONSTRAINT awcms_session_handoff_codes_stepped_up_passkey_fk
    FOREIGN KEY (stepped_up_passkey_id) REFERENCES awcms_principal_passkeys (id)
    NOT VALID;

CREATE INDEX IF NOT EXISTS awcms_session_handoff_codes_stepped_up_passkey_idx
  ON awcms_session_handoff_codes (stepped_up_passkey_id)
  WHERE stepped_up_passkey_id IS NOT NULL;

-- Existence is the FK's; ownership is this guard's. It fires only for a row
-- that claims a passkey step-up with an id, so every malformed combination is
-- still answered by the `sql/443` CHECK that names it. Invoker rights: it reads
-- the identity under the caller's tenant context, which is the session's own
-- tenant (the row's RLS WITH CHECK already demanded that).
CREATE OR REPLACE FUNCTION awcms_session_passkey_owner_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM awcms_principal_passkeys p
    JOIN awcms_identities i ON i.principal_id = p.principal_id
    WHERE p.id = NEW.stepped_up_passkey_id
      AND i.id = NEW.identity_id
  ) THEN
    RAISE EXCEPTION 'a session can only be stepped up by a passkey of its own principal' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS awcms_sessions_passkey_owner_insert ON awcms_sessions;
CREATE TRIGGER awcms_sessions_passkey_owner_insert
  BEFORE INSERT ON awcms_sessions
  FOR EACH ROW
  WHEN (NEW.stepped_up_method = 'passkey' AND NEW.stepped_up_passkey_id IS NOT NULL)
  EXECUTE FUNCTION awcms_session_passkey_owner_guard();

DROP TRIGGER IF EXISTS awcms_sessions_passkey_owner_update ON awcms_sessions;
CREATE TRIGGER awcms_sessions_passkey_owner_update
  BEFORE UPDATE ON awcms_sessions
  FOR EACH ROW
  WHEN (NEW.stepped_up_method = 'passkey' AND NEW.stepped_up_passkey_id IS NOT NULL
        AND (NEW.stepped_up_passkey_id IS DISTINCT FROM OLD.stepped_up_passkey_id
             OR NEW.identity_id IS DISTINCT FROM OLD.identity_id))
  EXECUTE FUNCTION awcms_session_passkey_owner_guard();

DROP TRIGGER IF EXISTS awcms_session_handoff_codes_passkey_owner_insert ON awcms_session_handoff_codes;
CREATE TRIGGER awcms_session_handoff_codes_passkey_owner_insert
  BEFORE INSERT ON awcms_session_handoff_codes
  FOR EACH ROW
  WHEN (NEW.stepped_up_method = 'passkey' AND NEW.stepped_up_passkey_id IS NOT NULL)
  EXECUTE FUNCTION awcms_session_passkey_owner_guard();

DROP TRIGGER IF EXISTS awcms_session_handoff_codes_passkey_owner_update ON awcms_session_handoff_codes;
CREATE TRIGGER awcms_session_handoff_codes_passkey_owner_update
  BEFORE UPDATE ON awcms_session_handoff_codes
  FOR EACH ROW
  WHEN (NEW.stepped_up_method = 'passkey' AND NEW.stepped_up_passkey_id IS NOT NULL
        AND (NEW.stepped_up_passkey_id IS DISTINCT FROM OLD.stepped_up_passkey_id
             OR NEW.identity_id IS DISTINCT FROM OLD.identity_id))
  EXECUTE FUNCTION awcms_session_passkey_owner_guard();

REVOKE ALL ON FUNCTION awcms_principal_passkeys_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION awcms_passkey_challenges_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION awcms_session_passkey_owner_guard() FROM PUBLIC;

COMMENT ON TABLE awcms_principal_passkeys IS
  'ADR-0168 S2b (sql/472). A passkey (WebAuthn credential) belongs to the HUMAN, like the TOTP factor of ADR-0087: GLOBAL and RLS-free, standing on ADR-0085''s four controls. awcms_app holds SELECT and column-level INSERT/UPDATE only, never DELETE; the guard trigger keeps sign_count and gate_eligible_at monotonic, never clears a clone suspicion, freezes a revoked row, and writes every stamp from the database clock.';

COMMENT ON COLUMN awcms_principal_passkeys.gate_eligible_at IS
  'ADR-0168 A2 / section 8. The instant from which this credential may satisfy a passkey-required gate (the recovery cool-down), evaluated at the gate. Raised to at least now() at INSERT and only ever extended afterwards (Q6).';

COMMENT ON COLUMN awcms_principal_passkeys.disabled_by_tenant_id IS
  'ADR-0168 A3, read as sql/114 reads awcms_principal_mfa_factors.disabled_by_tenant_id: the tenant that ORDERED an administrative reset, present only when revoked_reason = admin_reset. No FK, for sql/114''s reason. Per-tenant disablement (A3 second sentence) is an open decision for S5.';

COMMENT ON TABLE awcms_passkey_challenges IS
  'ADR-0168 S2b (sql/472). One passkey ceremony attempt at one tenant: FORCE RLS, single use, immutable except for its one consumption, created_at/consumed_at from the database clock, TTL capped at 15 minutes at INSERT. Bound to an identity and to a session (step_up), the password verification it completes (authenticate), or either of those (register); no usernameless challenge is representable (Q3).';

COMMENT ON COLUMN awcms_sessions.stepped_up_passkey_id IS
  'ADR-0168 A2 (sql/443, FK since sql/472). The passkey credential that stepped this session up; NOT NULL exactly when stepped_up_method = passkey. The FK proves the credential exists; awcms_session_passkey_owner_guard proves it belongs to this session''s principal.';

COMMENT ON COLUMN awcms_session_handoff_codes.stepped_up_passkey_id IS
  'ADR-0168 A2 (sql/443, FK since sql/472). Snapshot of the issuing session''s stepped_up_passkey_id; same FK and ownership guard as on awcms_sessions.';

COMMIT;
