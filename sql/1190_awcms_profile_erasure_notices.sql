-- data_lifecycle / email -- a notice before and after the automatic erasure of a
-- profile that no account owns (Issue #2405, ADR-0188). Forward-only; `sql/940`
-- and `sql/410` are applied and are NOT edited.
--
-- ## What this adds
--
--   * `awcms_data_lifecycle_erasure_notices`: per profile and per deletion, how the
--     notice before and the notice after ended, and when. No name and no address.
--   * `awcms_profile_erasure_notice_candidates`: who has to be told, with the
--     address the caller must hash (the key ring is not in the database).
--   * `awcms_record_profile_erasure_notice`: writes the state and puts the mail in
--     the queue, in one call. The caller says who and how it ended; the text values,
--     the dates and the address come from the tables.
--   * `awcms_clear_erasure_notice_mail`: cancels a mail to somebody who is erased that
--     still waits, and removes the address and the variables from the two mails. The keyed
--     hash and the notice stay as proof.
--
-- `sql/1191` then lets the erasure run only for a person who was told, or who could
-- not be told.
--
-- ## What the database knows, and what it takes from the job
--
-- The database sees itself: that a mail was queued and when, that there is no address,
-- that the organization is not active, that the profile is an organization. From the
-- moment a mail is queued, it holds the 72 hours. `suppressed` and `email_off` are the
-- word of the job: a job that says so falsely erases somebody who was not told, and the
-- database does not notice. Queued is not delivered either.
--
-- ## Privilege
--
-- The functions belong to the NOLOGIN, memberless role `awcms_erasure_notifier`.
-- Its floors show it only profiles that are due within 7 days, with every condition
-- of the erasure itself (`sql/940`): no live referrer, no legal hold. Besides those, it
-- sees profiles that are erased already. It can queue mail of the two notice categories
-- only, and of such mail to an erased person it can cancel what still waits and overwrite
-- the rest with '[erased]'. Nobody else can queue or rewrite mail of those categories. `awcms_worker` gets EXECUTE, and on the new table
-- SELECT and DELETE for the retention purge. No runtime role can write a notice by
-- hand, so none can shorten the wait.

-- 1. The state.
CREATE TABLE IF NOT EXISTS awcms_data_lifecycle_erasure_notices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES awcms_tenants (id),
  -- No foreign key: the row outlives nothing, but it must not keep a profile either
  -- (`retained-profile-referrers.ts`).
  profile_id uuid NOT NULL,
  -- `deleted_at` of the profile. Restored and deleted again is a new episode.
  episode_started_at timestamptz NOT NULL,
  before_outcome text NOT NULL,
  before_recorded_at timestamptz NOT NULL,
  before_message_id uuid,
  after_outcome text,
  after_recorded_at timestamptz,
  after_message_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT awcms_data_lifecycle_erasure_notices_before_check CHECK (
    before_outcome IN ('queued', 'no_address', 'suppressed', 'email_off',
                       'tenant_inactive', 'not_a_person')
    AND (before_outcome = 'queued') = (before_message_id IS NOT NULL)
  ),
  CONSTRAINT awcms_data_lifecycle_erasure_notices_after_check CHECK (
    (after_outcome IS NULL) = (after_recorded_at IS NULL)
    AND (
      after_outcome IS NULL
      OR after_outcome IN ('queued', 'no_address', 'suppressed', 'email_off',
                           'tenant_inactive', 'not_a_person')
    )
    AND coalesce(after_outcome = 'queued', false) = (after_message_id IS NOT NULL)
  ),
  CONSTRAINT awcms_data_lifecycle_erasure_notices_episode_key
    UNIQUE (tenant_id, profile_id, episode_started_at)
);

COMMENT ON TABLE awcms_data_lifecycle_erasure_notices IS
  'Issue #2405. How the notice before and the notice after an automatic erasure ended, per profile and deletion. Counts and times only: no name, no address. Written by awcms_record_profile_erasure_notice alone.';

CREATE INDEX IF NOT EXISTS awcms_data_lifecycle_erasure_notices_created_idx
  ON awcms_data_lifecycle_erasure_notices (tenant_id, created_at);
-- From a mail to its notice, for the floors on `awcms_email_messages` below.
CREATE INDEX IF NOT EXISTS awcms_data_lifecycle_erasure_notices_before_message_idx
  ON awcms_data_lifecycle_erasure_notices (before_message_id)
  WHERE before_message_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS awcms_data_lifecycle_erasure_notices_after_message_idx
  ON awcms_data_lifecycle_erasure_notices (after_message_id)
  WHERE after_message_id IS NOT NULL;

ALTER TABLE awcms_data_lifecycle_erasure_notices ENABLE ROW LEVEL SECURITY;
ALTER TABLE awcms_data_lifecycle_erasure_notices FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS awcms_data_lifecycle_erasure_notices_tenant_isolation
  ON awcms_data_lifecycle_erasure_notices;
CREATE POLICY awcms_data_lifecycle_erasure_notices_tenant_isolation
  ON awcms_data_lifecycle_erasure_notices
  USING (tenant_id = current_setting('app.current_tenant_id')::uuid)
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id')::uuid);

-- `sql/019` gives `awcms_app` every verb on a new table.
REVOKE ALL ON awcms_data_lifecycle_erasure_notices FROM awcms_app, awcms_worker;
GRANT SELECT ON awcms_data_lifecycle_erasure_notices TO awcms_app;
GRANT SELECT, DELETE ON awcms_data_lifecycle_erasure_notices TO awcms_worker;

-- A notice that was deleted would let the worker record "cannot be told" in its place
-- and skip the 72 hours. The shortest retention its descriptor allows, counted from the
-- last time the person was told.
DROP POLICY IF EXISTS awcms_data_lifecycle_erasure_notices_worker_retention_floor
  ON awcms_data_lifecycle_erasure_notices;
CREATE POLICY awcms_data_lifecycle_erasure_notices_worker_retention_floor
  ON awcms_data_lifecycle_erasure_notices AS RESTRICTIVE FOR DELETE TO awcms_worker
  USING (greatest(created_at, before_recorded_at) < now() - interval '730 days');

-- 2. The owner role and its columns.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = 'awcms_erasure_notifier'
  ) THEN
    CREATE ROLE awcms_erasure_notifier
      NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
END
$$;

GRANT USAGE ON SCHEMA public TO awcms_erasure_notifier;

GRANT SELECT (id, tenant_id, profile_type, deleted_at, display_name, legal_name)
  ON awcms_profiles TO awcms_erasure_notifier;
GRANT SELECT (id, tenant_id, profile_id, identifier_type, normalized_value,
              masked_value, is_primary, verification_status, created_at, deleted_at)
  ON awcms_profile_identifiers TO awcms_erasure_notifier;
GRANT SELECT (id, status, tenant_name, default_locale)
  ON awcms_tenants TO awcms_erasure_notifier;
GRANT SELECT (tenant_id, contact_email, contact_phone)
  ON awcms_site_profile TO awcms_erasure_notifier;
-- The conditions of the erasure, the same as for `awcms_profile_anonymizer`.
GRANT SELECT (tenant_id, profile_id)
  ON awcms_identities TO awcms_erasure_notifier;
GRANT SELECT (tenant_id, profile_id, deleted_at)
  ON awcms_procurement_suppliers TO awcms_erasure_notifier;
GRANT SELECT (tenant_id, profile_id, deleted_at)
  ON awcms_hr_employments TO awcms_erasure_notifier;
GRANT SELECT (tenant_id, profile_id)
  ON awcms_whatsapp_messages TO awcms_erasure_notifier;
GRANT SELECT (tenant_id, profile_id)
  ON awcms_profile_entity_links TO awcms_erasure_notifier;
GRANT SELECT (tenant_id, descriptor_key, status)
  ON awcms_data_lifecycle_legal_holds TO awcms_erasure_notifier;
-- The insert guard of `sql/410` runs as the inserting role.
GRANT SELECT (category)
  ON awcms_email_worker_categories TO awcms_erasure_notifier;

GRANT SELECT (tenant_id, profile_id, episode_started_at, before_outcome,
              before_recorded_at, before_message_id, after_outcome,
              after_recorded_at, after_message_id),
      INSERT (tenant_id, profile_id, episode_started_at, before_outcome,
              before_recorded_at, before_message_id),
      UPDATE (before_outcome, before_recorded_at, before_message_id, after_outcome,
              after_recorded_at, after_message_id)
  ON awcms_data_lifecycle_erasure_notices TO awcms_erasure_notifier;
GRANT INSERT (id, tenant_id, category, template_key, to_address, to_address_hash,
              to_address_masked, subject, variables, purpose, locale),
      SELECT (id, tenant_id, category, status, next_attempt_at, to_address),
      UPDATE (status, next_attempt_at, to_address, to_address_masked, variables)
  ON awcms_email_messages TO awcms_erasure_notifier;

-- 3. The floors.
DROP POLICY IF EXISTS awcms_profiles_erasure_notifier_floor ON awcms_profiles;
CREATE POLICY awcms_profiles_erasure_notifier_floor
  ON awcms_profiles AS RESTRICTIVE FOR SELECT TO awcms_erasure_notifier
  USING (
    -- Erased already: no personal data is left in it, and its mail can be cleared.
    (display_name = '[erased]' AND legal_name = '[erased]')
    OR (
      deleted_at IS NOT NULL AND deleted_at <= now() - interval '83 days'
      AND NOT EXISTS (
        SELECT 1 FROM awcms_identities ri
        WHERE ri.tenant_id = awcms_profiles.tenant_id AND ri.profile_id = awcms_profiles.id
      )
      AND NOT EXISTS (
        SELECT 1 FROM awcms_procurement_suppliers rs
        WHERE rs.tenant_id = awcms_profiles.tenant_id AND rs.profile_id = awcms_profiles.id
          AND rs.deleted_at IS NULL
      )
      AND NOT EXISTS (
        SELECT 1 FROM awcms_hr_employments re
        WHERE re.tenant_id = awcms_profiles.tenant_id AND re.profile_id = awcms_profiles.id
          AND re.deleted_at IS NULL
      )
      AND NOT EXISTS (
        SELECT 1 FROM awcms_whatsapp_messages rm
        WHERE rm.tenant_id = awcms_profiles.tenant_id AND rm.profile_id = awcms_profiles.id
      )
      AND NOT EXISTS (
        SELECT 1 FROM awcms_profile_entity_links rl
        WHERE rl.tenant_id = awcms_profiles.tenant_id AND rl.profile_id = awcms_profiles.id
      )
      AND NOT EXISTS (
        SELECT 1 FROM awcms_data_lifecycle_legal_holds h
        WHERE h.tenant_id = awcms_profiles.tenant_id AND h.status = 'active'
          AND (h.descriptor_key IS NULL OR h.descriptor_key LIKE 'profile\_identity.%')
      )
    )
  );

-- An address that can receive mail, of a profile the floor above shows.
DROP POLICY IF EXISTS awcms_profile_identifiers_erasure_notifier_floor
  ON awcms_profile_identifiers;
CREATE POLICY awcms_profile_identifiers_erasure_notifier_floor
  ON awcms_profile_identifiers AS RESTRICTIVE FOR SELECT TO awcms_erasure_notifier
  USING (
    identifier_type = 'email'
    AND deleted_at IS NULL
    AND char_length(normalized_value) <= 254
    AND normalized_value ~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$'
    AND EXISTS (
      SELECT 1 FROM awcms_profiles p
      WHERE p.tenant_id = awcms_profile_identifiers.tenant_id
        AND p.id = awcms_profile_identifiers.profile_id
    )
  );

DROP POLICY IF EXISTS awcms_email_messages_erasure_notifier_floor
  ON awcms_email_messages;
CREATE POLICY awcms_email_messages_erasure_notifier_floor
  ON awcms_email_messages AS RESTRICTIVE FOR INSERT TO awcms_erasure_notifier
  WITH CHECK (
    category IN ('system.erasure_notice_before', 'system.erasure_notice_after')
    AND template_key = category
    AND purpose = 'security'
    AND status = 'queued'
    AND sender_account_id IS NULL
  );

-- What happens to the two mails after the erasure: one that still waits is cancelled, and
-- one that has its final state is cleared. Only mail of a person who is erased, and never
-- a mail that a dispatcher holds under a live lease (`next_attempt_at` of a `sending` row).
-- A legal hold on the mail table keeps the text, not the plan to send it. The trigger below
-- keeps the two steps apart, because a policy cannot compare the old row with the new one.
DROP POLICY IF EXISTS awcms_email_messages_erasure_notifier_read_floor
  ON awcms_email_messages;
CREATE POLICY awcms_email_messages_erasure_notifier_read_floor
  ON awcms_email_messages AS RESTRICTIVE FOR SELECT TO awcms_erasure_notifier
  USING (
    category IN ('system.erasure_notice_before', 'system.erasure_notice_after')
    AND EXISTS (
      SELECT 1
      FROM awcms_data_lifecycle_erasure_notices n
      JOIN awcms_profiles p ON p.tenant_id = n.tenant_id AND p.id = n.profile_id
      WHERE n.tenant_id = awcms_email_messages.tenant_id
        AND awcms_email_messages.id IN (n.before_message_id, n.after_message_id)
        AND p.display_name = '[erased]' AND p.legal_name = '[erased]'
    )
  );

DROP POLICY IF EXISTS awcms_email_messages_erasure_notifier_clear_floor
  ON awcms_email_messages;
CREATE POLICY awcms_email_messages_erasure_notifier_clear_floor
  ON awcms_email_messages AS RESTRICTIVE FOR UPDATE TO awcms_erasure_notifier
  USING (
    category IN ('system.erasure_notice_before', 'system.erasure_notice_after')
    AND EXISTS (
      SELECT 1
      FROM awcms_data_lifecycle_erasure_notices n
      JOIN awcms_profiles p ON p.tenant_id = n.tenant_id AND p.id = n.profile_id
      WHERE n.tenant_id = awcms_email_messages.tenant_id
        AND awcms_email_messages.id IN (n.before_message_id, n.after_message_id)
        AND p.display_name = '[erased]' AND p.legal_name = '[erased]'
    )
    AND CASE
      WHEN status IN ('queued', 'retry_wait') THEN true
      WHEN status = 'sending' THEN next_attempt_at IS NULL OR next_attempt_at <= now()
      ELSE NOT EXISTS (
        SELECT 1 FROM awcms_data_lifecycle_legal_holds h
        WHERE h.tenant_id = awcms_email_messages.tenant_id AND h.status = 'active'
          AND (h.descriptor_key IS NULL OR h.descriptor_key = 'email.messages')
      )
    END
  )
  WITH CHECK (
    status = 'cancelled'
    OR (status IN ('sent', 'failed', 'suppressed')
        AND to_address = '[erased]' AND to_address_masked = '[erased]'
        AND variables = '{}'::jsonb)
  );

-- 4. The two categories. The session is the worker's, so the guard of `sql/410`
-- needs them on its list. That list alone would let the worker write such a mail
-- itself, with any text, so the trigger below keeps them for the functions.
INSERT INTO awcms_email_worker_categories (category) VALUES
  ('system.erasure_notice_before'),
  ('system.erasure_notice_after')
ON CONFLICT (category) DO NOTHING;

CREATE OR REPLACE FUNCTION awcms_email_guard_erasure_notice()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_reserved constant text[] :=
    ARRAY['system.erasure_notice_before', 'system.erasure_notice_after'];
BEGIN
  IF NEW.category = ANY (v_reserved) OR NEW.template_key = ANY (v_reserved)
     OR (TG_OP = 'UPDATE' AND (OLD.category = ANY (v_reserved)
                               OR OLD.template_key = ANY (v_reserved))) THEN
    -- The owner of the functions does two things to a mail: it cancels one that still
    -- waits and leaves its text, or it removes the text and leaves the status.
    IF TG_OP = 'UPDATE' AND current_user = 'awcms_erasure_notifier'
       AND NOT (
         (NEW.status = 'cancelled'
          AND OLD.status IN ('queued', 'retry_wait', 'sending')
          AND NEW.to_address IS NOT DISTINCT FROM OLD.to_address
          AND NEW.to_address_masked IS NOT DISTINCT FROM OLD.to_address_masked
          AND NEW.variables IS NOT DISTINCT FROM OLD.variables)
         OR
         (NEW.status = OLD.status
          AND NEW.to_address = '[erased]'
          AND NEW.to_address_masked = '[erased]'
          AND NEW.variables = '{}'::jsonb)
       ) THEN
      RAISE EXCEPTION 'awcms_email: EMAIL_ERASURE_NOTICE_CANCEL_OR_CLEAR'
        USING ERRCODE = '42501';
    END IF;

    -- The dispatcher writes the status columns only, and those stay free.
    IF TG_OP = 'UPDATE'
       AND NEW.category IS NOT DISTINCT FROM OLD.category
       AND NEW.template_key IS NOT DISTINCT FROM OLD.template_key
       AND NEW.to_address IS NOT DISTINCT FROM OLD.to_address
       AND NEW.to_address_hash IS NOT DISTINCT FROM OLD.to_address_hash
       AND NEW.subject IS NOT DISTINCT FROM OLD.subject
       AND NEW.variables IS NOT DISTINCT FROM OLD.variables
       AND NEW.purpose IS NOT DISTINCT FROM OLD.purpose
       AND NEW.locale IS NOT DISTINCT FROM OLD.locale THEN
      RETURN NEW;
    END IF;

    IF current_user <> 'awcms_erasure_notifier'
       AND NOT EXISTS (
         SELECT 1 FROM pg_roles r WHERE r.rolname = current_user AND r.rolsuper
       ) THEN
      RAISE EXCEPTION 'awcms_email: EMAIL_ERASURE_NOTICE_RESERVED'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS awcms_email_messages_erasure_notice_guard
  ON awcms_email_messages;
CREATE TRIGGER awcms_email_messages_erasure_notice_guard
  BEFORE INSERT OR UPDATE ON awcms_email_messages
  FOR EACH ROW EXECUTE FUNCTION awcms_email_guard_erasure_notice();

-- 5. Who has to be told.
CREATE OR REPLACE FUNCTION awcms_profile_erasure_notice_candidates(
  p_tenant_id uuid,
  p_phase text,
  p_limit integer
)
RETURNS TABLE (profile_id uuid, identifier_id uuid, address text, told boolean,
               person boolean)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_context text := nullif(current_setting('app.current_tenant_id', true), '');
BEGIN
  IF v_context IS NULL OR v_context::uuid IS DISTINCT FROM p_tenant_id THEN
    RAISE EXCEPTION 'erasure notices are read only for the transaction tenant'
      USING ERRCODE = '42501';
  END IF;

  IF p_phase IS NULL OR p_phase NOT IN ('before', 'after') THEN
    RAISE EXCEPTION 'unknown phase' USING ERRCODE = '22023';
  END IF;

  RETURN QUERY
  SELECT p.id, a.id, a.normalized_value, coalesce(n.before_outcome = 'queued', false),
         p.profile_type = 'person'
  FROM awcms_profiles p
  LEFT JOIN awcms_data_lifecycle_erasure_notices n
    ON n.tenant_id = p.tenant_id AND n.profile_id = p.id
   AND n.episode_started_at = p.deleted_at
  LEFT JOIN LATERAL (
    SELECT i.id, i.normalized_value
    FROM awcms_profile_identifiers i
    WHERE i.tenant_id = p.tenant_id AND i.profile_id = p.id
    ORDER BY i.is_primary DESC, (i.verification_status = 'verified') DESC,
             i.created_at DESC, i.id
    LIMIT 1
  ) a ON true
  WHERE p.tenant_id = p_tenant_id
    AND (p.display_name IS DISTINCT FROM '[erased]'
         OR p.legal_name IS DISTINCT FROM '[erased]')
    AND CASE p_phase
      -- Somebody who could not be told is asked again, once per daily run.
      WHEN 'before' THEN
        n.before_outcome IS NULL
        OR (n.before_outcome <> 'queued'
            AND n.before_recorded_at <= now() - interval '12 hours')
      -- Everybody whose 90 days are over, without those still in their 72 hours.
      ELSE
        p.deleted_at <= now() - interval '90 days'
        AND (n.before_outcome IS DISTINCT FROM 'queued'
             OR n.before_recorded_at <= now() - interval '72 hours')
    END
  ORDER BY p.deleted_at, p.id
  LIMIT least(greatest(coalesce(p_limit, 1), 1), 1000);
END;
$function$;

COMMENT ON FUNCTION awcms_profile_erasure_notice_candidates(uuid, text, integer) IS
  'Issue #2405. The profiles whose automatic erasure is at most 7 days away (before) or due now (after), oldest first, with the one address to use, whether the notice before was queued, and whether it is a person. READ ONLY, for the transaction tenant alone. SECURITY DEFINER owned by awcms_erasure_notifier; EXECUTE for awcms_worker.';

-- 6. The one writer.
CREATE OR REPLACE FUNCTION awcms_record_profile_erasure_notice(
  p_tenant_id uuid,
  p_profile_id uuid,
  p_phase text,
  p_outcome text,
  p_identifier_id uuid,
  p_address_hash text
)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_context text := nullif(current_setting('app.current_tenant_id', true), '');
  v_outcome text := p_outcome;
  v_type text;
  v_deleted_at timestamptz;
  v_status text;
  v_organization text;
  v_locale text;
  v_contact text;
  v_address text;
  v_masked text;
  v_message_id uuid;
  v_stored_id uuid;
  v_date timestamp;
  v_date_text text;
  v_months text[] := ARRAY['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni',
                           'Juli', 'Agustus', 'September', 'Oktober', 'November',
                           'Desember'];
BEGIN
  IF v_context IS NULL OR v_context::uuid IS DISTINCT FROM p_tenant_id THEN
    RAISE EXCEPTION 'erasure notices are written only for the transaction tenant'
      USING ERRCODE = '42501';
  END IF;

  IF p_phase IS NULL OR p_phase NOT IN ('before', 'after')
     OR p_outcome IS NULL
     OR p_outcome NOT IN ('queued', 'no_address', 'suppressed', 'email_off',
                          'not_a_person') THEN
    RAISE EXCEPTION 'unknown phase or outcome' USING ERRCODE = '22023';
  END IF;

  IF p_outcome = 'queued'
     AND coalesce(p_address_hash, '') !~ '^[a-z0-9]{1,8}:[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'a queued notice needs the keyed hash of its address'
      USING ERRCODE = '22023';
  END IF;

  -- NULL means "nothing written": the profile is no longer due, or what the caller
  -- saw has changed. The next pass asks again.
  SELECT p.profile_type, p.deleted_at INTO v_type, v_deleted_at
  FROM awcms_profiles p
  WHERE p.tenant_id = p_tenant_id AND p.id = p_profile_id
    AND (p.display_name IS DISTINCT FROM '[erased]'
         OR p.legal_name IS DISTINCT FROM '[erased]');

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT t.status, btrim(regexp_replace(t.tenant_name, '\s+', ' ', 'g')),
         CASE WHEN lower(t.default_locale) ~ '^id([-_]|$)' THEN 'id' ELSE 'en' END
    INTO v_status, v_organization, v_locale
  FROM awcms_tenants t WHERE t.id = p_tenant_id;

  -- What the database can see itself wins over what the caller says.
  IF v_type IS DISTINCT FROM 'person' THEN
    v_outcome := 'not_a_person';
  ELSIF p_outcome = 'not_a_person' THEN
    RETURN NULL;
  ELSIF v_status IS DISTINCT FROM 'active' THEN
    v_outcome := 'tenant_inactive';
  ELSIF p_outcome = 'no_address' THEN
    IF EXISTS (
      SELECT 1 FROM awcms_profile_identifiers i
      WHERE i.tenant_id = p_tenant_id AND i.profile_id = p_profile_id
    ) THEN
      RETURN NULL;
    END IF;
  ELSIF p_outcome = 'queued' THEN
    SELECT i.normalized_value, i.masked_value INTO v_address, v_masked
    FROM awcms_profile_identifiers i
    WHERE i.tenant_id = p_tenant_id AND i.profile_id = p_profile_id
      AND i.id = p_identifier_id;

    IF NOT FOUND THEN
      RETURN NULL;
    END IF;

    v_message_id := gen_random_uuid();
  END IF;

  IF p_phase = 'before' THEN
    -- A queued notice is final: it is not sent twice and its 72 hours do not restart.
    INSERT INTO awcms_data_lifecycle_erasure_notices AS n
      (tenant_id, profile_id, episode_started_at, before_outcome,
       before_recorded_at, before_message_id)
    VALUES (p_tenant_id, p_profile_id, v_deleted_at, v_outcome, now(), v_message_id)
    ON CONFLICT (tenant_id, profile_id, episode_started_at) DO UPDATE
      SET before_outcome = excluded.before_outcome,
          before_recorded_at = excluded.before_recorded_at,
          before_message_id = excluded.before_message_id
      WHERE n.before_outcome <> 'queued'
    RETURNING n.before_message_id INTO v_stored_id;
  ELSE
    -- The same rule as the floor of `sql/1191`: told 72 hours ago or more, or asked
    -- in this transaction and found that the person cannot be told. The profile is not
    -- erased, so a notice after of an earlier transaction did not bring its erasure: it
    -- is recorded again, and a mail that was queued then is not queued twice.
    UPDATE awcms_data_lifecycle_erasure_notices n
    SET after_outcome = CASE WHEN n.after_outcome = 'queued' THEN 'queued' ELSE v_outcome END,
        after_recorded_at = now(),
        after_message_id = CASE WHEN n.after_outcome = 'queued' THEN n.after_message_id
                                ELSE v_message_id END
    WHERE n.tenant_id = p_tenant_id AND n.profile_id = p_profile_id
      AND n.episode_started_at = v_deleted_at
      AND (n.after_recorded_at IS NULL OR n.after_recorded_at < now())
      AND v_deleted_at <= now() - interval '90 days'
      AND (
        (n.before_outcome = 'queued'
         AND n.before_recorded_at <= now() - interval '72 hours')
        OR (n.before_outcome <> 'queued' AND n.before_recorded_at = now())
      )
    RETURNING n.after_outcome, n.after_message_id INTO v_outcome, v_stored_id;
  END IF;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  -- The mail of an earlier transaction stands, and this call queued none.
  IF v_stored_id IS DISTINCT FROM v_message_id THEN
    RETURN 'already_queued';
  END IF;

  IF v_message_id IS NULL THEN
    RETURN v_outcome;
  END IF;

  SELECT concat_ws(', ', v_organization, nullif(btrim(s.contact_email), ''),
                   nullif(btrim(s.contact_phone), ''))
    INTO v_contact
  FROM awcms_site_profile s WHERE s.tenant_id = p_tenant_id;

  v_date := (CASE p_phase
    WHEN 'before' THEN greatest(v_deleted_at + interval '90 days',
                                now() + interval '72 hours')
    ELSE now()
  END) AT TIME ZONE 'UTC';
  v_date_text := CASE v_locale
    WHEN 'id' THEN to_char(v_date, 'FMDD ')
      || v_months[extract(month FROM v_date)::integer] || to_char(v_date, ' YYYY')
    ELSE to_char(v_date, 'FMDD FMMonth YYYY')
  END;

  -- The body is rendered when the mail is sent (`email-erasure-notice.ts`). The
  -- subject is the same as the template's; a test compares the two.
  INSERT INTO awcms_email_messages
    (id, tenant_id, category, template_key, to_address, to_address_hash,
     to_address_masked, subject, variables, purpose, locale)
  VALUES (
    v_message_id, p_tenant_id, 'system.erasure_notice_' || p_phase,
    'system.erasure_notice_' || p_phase, v_address, p_address_hash, v_masked,
    v_organization || CASE v_locale || ' ' || p_phase
      WHEN 'en before' THEN ': we will erase your data'
      WHEN 'en after' THEN ': we erased your data'
      WHEN 'id before' THEN ': data Anda akan kami hapus'
      ELSE ': data Anda sudah kami hapus'
    END,
    jsonb_build_object(
      'organizationName', v_organization,
      'contact', coalesce(v_contact, v_organization),
      'reference', left(p_profile_id::text, 8),
      'date', v_date_text
    ),
    'security', v_locale
  );

  RETURN v_outcome;
END;
$function$;

COMMENT ON FUNCTION awcms_record_profile_erasure_notice(uuid, uuid, text, text, uuid, text) IS
  'Issue #2405. Records how the notice before or after the erasure of one profile ended and, for "queued", puts the mail in the queue in the same call. Returns the outcome that was stored, "already_queued" when the mail of an earlier call stands, or NULL when nothing was written. Times, dates and the address come from the database; a queued notice before is final. EXECUTE restricted to awcms_worker.';

-- 7. The address leaves the mail queue with the person.
CREATE OR REPLACE FUNCTION awcms_clear_erasure_notice_mail(
  p_tenant_id uuid,
  p_limit integer
)
RETURNS TABLE (cancelled integer, cleared integer)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_context text := nullif(current_setting('app.current_tenant_id', true), '');
  v_limit integer := least(greatest(coalesce(p_limit, 1), 1), 1000);
BEGIN
  IF v_context IS NULL OR v_context::uuid IS DISTINCT FROM p_tenant_id THEN
    RAISE EXCEPTION 'erasure notices are cleared only for the transaction tenant'
      USING ERRCODE = '42501';
  END IF;

  -- "We will erase your data" must not leave after the erasure, and "we erased your data"
  -- not without end. The latest erasure first: in the transaction that erases, its own
  -- mails come before a backlog. The conditions are repeated on the row that is written,
  -- so a dispatcher that takes it at this moment keeps it.
  WITH waiting AS (
    SELECT m.id
    FROM awcms_data_lifecycle_erasure_notices n
    JOIN awcms_profiles p
      ON p.tenant_id = n.tenant_id AND p.id = n.profile_id
     AND p.display_name = '[erased]' AND p.legal_name = '[erased]'
    JOIN awcms_email_messages m
      ON m.tenant_id = n.tenant_id AND m.id IN (n.before_message_id, n.after_message_id)
     AND (m.status IN ('queued', 'retry_wait')
          OR (m.status = 'sending'
              AND (m.next_attempt_at IS NULL OR m.next_attempt_at <= now())))
    WHERE n.tenant_id = p_tenant_id
      AND (m.id = n.before_message_id
           OR n.after_recorded_at <= now() - interval '7 days')
    ORDER BY n.after_recorded_at DESC NULLS LAST, m.id
    LIMIT v_limit
  )
  UPDATE awcms_email_messages t
  SET status = 'cancelled', next_attempt_at = NULL
  FROM waiting
  WHERE t.tenant_id = p_tenant_id AND t.id = waiting.id
    AND (t.status IN ('queued', 'retry_wait')
         OR (t.status = 'sending'
             AND (t.next_attempt_at IS NULL OR t.next_attempt_at <= now())));

  GET DIAGNOSTICS cancelled = ROW_COUNT;

  WITH done AS (
    SELECT m.id
    FROM awcms_data_lifecycle_erasure_notices n
    JOIN awcms_profiles p
      ON p.tenant_id = n.tenant_id AND p.id = n.profile_id
     AND p.display_name = '[erased]' AND p.legal_name = '[erased]'
    JOIN awcms_email_messages m
      ON m.tenant_id = n.tenant_id AND m.id IN (n.before_message_id, n.after_message_id)
     AND m.status IN ('sent', 'failed', 'cancelled', 'suppressed')
     AND m.to_address <> '[erased]'
    WHERE n.tenant_id = p_tenant_id
    LIMIT v_limit
  )
  UPDATE awcms_email_messages t
  SET to_address = '[erased]', to_address_masked = '[erased]', variables = '{}'::jsonb
  FROM done
  WHERE t.tenant_id = p_tenant_id AND t.id = done.id;

  GET DIAGNOSTICS cleared = ROW_COUNT;

  RETURN NEXT;
END;
$function$;

COMMENT ON FUNCTION awcms_clear_erasure_notice_mail(uuid, integer) IS
  'Issue #2405. For people who are erased: cancels a notice before that still waits, and any notice that still waits 7 days after the erasure, unless a dispatcher holds it under a live lease; then overwrites the address and the variables of every notice mail with its final state, unless a legal hold reaches the mail table. The keyed hash of the address and the notice record stay. Returns how many mails it cancelled and cleared. EXECUTE restricted to awcms_worker.';

REVOKE ALL ON FUNCTION awcms_clear_erasure_notice_mail(uuid, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION awcms_clear_erasure_notice_mail(uuid, integer) TO awcms_worker;
ALTER FUNCTION awcms_clear_erasure_notice_mail(uuid, integer)
  OWNER TO awcms_erasure_notifier;

REVOKE ALL ON FUNCTION awcms_profile_erasure_notice_candidates(uuid, text, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION awcms_record_profile_erasure_notice(uuid, uuid, text, text, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION awcms_profile_erasure_notice_candidates(uuid, text, integer)
  TO awcms_worker;
GRANT EXECUTE ON FUNCTION awcms_record_profile_erasure_notice(uuid, uuid, text, text, uuid, text)
  TO awcms_worker;

ALTER FUNCTION awcms_profile_erasure_notice_candidates(uuid, text, integer)
  OWNER TO awcms_erasure_notifier;
ALTER FUNCTION awcms_record_profile_erasure_notice(uuid, uuid, text, text, uuid, text)
  OWNER TO awcms_erasure_notifier;
