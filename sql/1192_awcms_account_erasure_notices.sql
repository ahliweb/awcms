-- data_lifecycle -- the notice before and after the erasure of an account 90 days after
-- it was deactivated (Issue #2405, ADR-0184). Forward-only.
--
-- ## Why
--
-- `sql/1190` tells people whose profile has no account. The accounts have another path:
-- a job proposes the erasure after 90 days (`sql/881`), and a person approves it. Nobody
-- told the holder of the account. This file adds:
--
--   * the account to `awcms_data_lifecycle_erasure_notices`: a row is about one profile
--     or about one account, never both;
--   * `awcms_retention_anonymization_due`: the rule "this account is due" of `sql/881`,
--     moved here with the number of days as an argument. One rule answers who is told
--     (7 days early) and who is erased (`awcms_retention_anonymization_eligible`);
--   * `awcms_account_erasure_notice_candidates` and
--     `awcms_record_account_erasure_notice_before`, for the daily job (`awcms_worker`);
--   * `awcms_account_erasure_notice_address` and
--     `awcms_record_account_erasure_notice_after`, for the approval (`awcms_app`);
--   * `awcms_clear_account_erasure_notice_mail`, for both: cancels a mail to an erased
--     account that still waits, and removes the address from the others.
--
-- `sql/1193` then lets an approval pass only for somebody who was told, or who could not
-- be told.
--
-- The limits of `sql/1190` are the same here: `suppressed` and `email_off` are the word of
-- the caller, everything else the database sees itself, and queued is not delivered.
--
-- ## Who can do what
--
-- The functions belong to the NOLOGIN, memberless role `awcms_account_erasure_notifier`.
-- Its floors show it only accounts that have been inactive for 83 days, with their logins
-- and e-mail addresses. It can queue mail of the two account categories only, and of such
-- mail to an erased account it can cancel what still waits and overwrite the rest with
-- '[erased]'. Nobody else can queue or rewrite it.

-- 1. The account in the table of `sql/1190`. No foreign key: the row is the proof that the
-- person was told and outlives the account.
ALTER TABLE awcms_data_lifecycle_erasure_notices
  ALTER COLUMN profile_id DROP NOT NULL,
  ADD COLUMN IF NOT EXISTS tenant_user_id uuid;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'awcms_data_lifecycle_erasure_notices'::regclass
      AND conname = 'awcms_data_lifecycle_erasure_notices_subject_check'
  ) THEN
    ALTER TABLE awcms_data_lifecycle_erasure_notices
      ADD CONSTRAINT awcms_data_lifecycle_erasure_notices_subject_check
      CHECK (num_nonnulls(profile_id, tenant_user_id) = 1),
      ADD CONSTRAINT awcms_data_lifecycle_erasure_notices_account_episode_key
      UNIQUE (tenant_id, tenant_user_id, episode_started_at);
  END IF;
END
$$;

COMMENT ON COLUMN awcms_data_lifecycle_erasure_notices.tenant_user_id IS
  'Issue #2405. The account the notice is about, or NULL when it is about a profile without an account. episode_started_at is then the time of its deactivation. Personal data: exported to the person, kept after the erasure as proof.';

-- 2. "Due", still defined once.
CREATE OR REPLACE FUNCTION awcms_retention_anonymization_due(
  p_tenant_id uuid,
  p_tenant_user_id uuid,
  p_unhandled_only boolean,
  p_lead_days integer
)
RETURNS TABLE (tenant_user_id uuid, deactivated_at timestamptz)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_context text := nullif(current_setting('app.current_tenant_id', true), '');
BEGIN
  -- Only the transaction's own tenant: a wrong argument is an error, not an empty
  -- answer that reads as "nothing is due".
  IF v_context IS NULL OR v_context::uuid IS DISTINCT FROM p_tenant_id THEN
    RAISE EXCEPTION 'retention candidates are read only for the transaction tenant'
      USING ERRCODE = '42501';
  END IF;

  IF p_lead_days IS NULL OR p_lead_days NOT BETWEEN 0 AND 7 THEN
    RAISE EXCEPTION 'the lead is 0 to 7 days' USING ERRCODE = '22023';
  END IF;

  RETURN QUERY
  WITH grants AS (
    SELECT ap.tenant_user_id AS holder, ap.role_id
    FROM awcms_access_policies ap
    WHERE ap.tenant_id = p_tenant_id
      AND ap.subject_type = 'tenant_user'
      AND ap.status = 'active'
      AND ap.effective_from <= now()
      AND (ap.effective_to IS NULL OR ap.effective_to > now())
    UNION ALL
    SELECT m.tenant_user_id AS holder, ap.role_id
    FROM awcms_access_policies ap
    JOIN awcms_user_groups gr
      ON gr.id = ap.user_group_id AND gr.tenant_id = ap.tenant_id
     AND gr.deleted_at IS NULL
    JOIN awcms_user_group_members m
      ON m.user_group_id = gr.id AND m.tenant_id = gr.tenant_id
    WHERE ap.tenant_id = p_tenant_id
      AND ap.subject_type = 'user_group'
      AND ap.status = 'active'
      AND ap.effective_from <= now()
      AND (ap.effective_to IS NULL OR ap.effective_to > now())
  ),
  administrators AS (
    SELECT DISTINCT g.holder
    FROM grants g
    JOIN awcms_roles r ON r.id = g.role_id AND r.tenant_id = p_tenant_id
    WHERE r.is_system = true AND r.deleted_at IS NULL
  )
  SELECT tu.id, tu.deactivated_at
  FROM awcms_tenant_users tu
  WHERE tu.tenant_id = p_tenant_id
    AND tu.status = 'inactive'
    AND tu.deactivated_at <= now() - make_interval(days => 90 - p_lead_days)
    AND (p_tenant_user_id IS NULL OR tu.id = p_tenant_user_id)
    -- Not the last administrator (setTenantUserStatus applies the same rule).
    AND NOT (
      EXISTS (SELECT 1 FROM administrators a WHERE a.holder = tu.id)
      AND NOT EXISTS (
        SELECT 1
        FROM administrators a
        JOIN awcms_tenant_users other
          ON other.id = a.holder AND other.tenant_id = p_tenant_id
        WHERE a.holder <> tu.id AND other.status = 'active'
      )
    )
    -- No active legal hold that reaches the class (holds are per descriptor, not
    -- per person, so the whole class waits).
    AND NOT EXISTS (
      SELECT 1
      FROM awcms_data_lifecycle_legal_holds h
      WHERE h.tenant_id = p_tenant_id
        AND h.status = 'active'
        AND (
          h.descriptor_key IS NULL
          OR h.descriptor_key LIKE 'identity\_access.%'
          OR h.descriptor_key LIKE 'profile\_identity.%'
        )
    )
    -- A person erased once is not erased again.
    AND NOT EXISTS (
      SELECT 1
      FROM awcms_subject_requests sr
      WHERE sr.tenant_id = p_tenant_id
        AND sr.subject_tenant_user_id = tu.id
        AND sr.request_type = 'erasure'
        AND sr.status = 'completed'
    )
    AND (
      NOT p_unhandled_only
      OR NOT EXISTS (
        SELECT 1
        FROM awcms_subject_requests sr
        WHERE sr.tenant_id = p_tenant_id
          AND sr.subject_tenant_user_id = tu.id
          AND sr.request_type = 'erasure'
          AND (
            sr.status = 'pending_approval'
            OR (sr.origin = 'retention_sweep'
                AND sr.requested_at >= tu.deactivated_at)
          )
      )
    );
END;
$function$;

COMMENT ON FUNCTION awcms_retention_anonymization_due(uuid, uuid, boolean, integer) IS
  'Issue #2405. The rule of sql/881 "this account is due for the 90-day anonymisation", p_lead_days (0 to 7) early. READ ONLY, for the transaction tenant alone, unordered and without a limit: the callers page. SECURITY DEFINER owned by awcms_retention_proposer; EXECUTE for the owners of the functions that call it, and for nobody else.';

-- The name, the arguments and the callers stay; the rule is the function above.
CREATE OR REPLACE FUNCTION awcms_retention_anonymization_eligible(
  p_tenant_id uuid,
  p_tenant_user_id uuid,
  p_unhandled_only boolean,
  p_limit integer
)
RETURNS TABLE (tenant_user_id uuid, deactivated_at timestamptz)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
BEGIN
  RETURN QUERY
  SELECT d.tenant_user_id, d.deactivated_at
  FROM awcms_retention_anonymization_due(
         p_tenant_id, p_tenant_user_id, p_unhandled_only, 0
       ) d
  ORDER BY d.deactivated_at, d.tenant_user_id
  LIMIT least(greatest(coalesce(p_limit, 1), 1), 1000);
END;
$function$;

-- 3. The owner role and its columns.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = 'awcms_account_erasure_notifier'
  ) THEN
    CREATE ROLE awcms_account_erasure_notifier
      NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
END
$$;

GRANT USAGE ON SCHEMA public TO awcms_account_erasure_notifier;

GRANT SELECT (id, tenant_id, identity_id, status, deactivated_at)
  ON awcms_tenant_users TO awcms_account_erasure_notifier;
GRANT SELECT (id, tenant_id, profile_id, login_identifier, principal_id)
  ON awcms_identities TO awcms_account_erasure_notifier;
GRANT SELECT (id, tenant_id, profile_id, identifier_type, normalized_value,
              is_primary, verification_status, created_at, deleted_at)
  ON awcms_profile_identifiers TO awcms_account_erasure_notifier;
GRANT SELECT (principal_id, locale)
  ON awcms_principal_preferences TO awcms_account_erasure_notifier;
GRANT SELECT (id, status, tenant_name, default_locale)
  ON awcms_tenants TO awcms_account_erasure_notifier;
GRANT SELECT (tenant_id, contact_email, contact_phone)
  ON awcms_site_profile TO awcms_account_erasure_notifier;
GRANT SELECT (tenant_id, subject_tenant_user_id, request_type, status, origin,
              requested_at)
  ON awcms_subject_requests TO awcms_account_erasure_notifier;
GRANT SELECT (tenant_id, descriptor_key, status)
  ON awcms_data_lifecycle_legal_holds TO awcms_account_erasure_notifier;
-- The insert guard of `sql/410` runs as the inserting role.
GRANT SELECT (category)
  ON awcms_email_worker_categories TO awcms_account_erasure_notifier;

GRANT SELECT (tenant_id, tenant_user_id, episode_started_at, before_outcome,
              before_recorded_at, before_message_id, after_outcome,
              after_recorded_at, after_message_id),
      INSERT (tenant_id, tenant_user_id, episode_started_at, before_outcome,
              before_recorded_at, before_message_id),
      UPDATE (before_outcome, before_recorded_at, before_message_id, after_outcome,
              after_recorded_at, after_message_id)
  ON awcms_data_lifecycle_erasure_notices TO awcms_account_erasure_notifier;
GRANT INSERT (id, tenant_id, category, template_key, to_address, to_address_hash,
              to_address_masked, subject, variables, purpose, locale),
      SELECT (id, tenant_id, category, status, next_attempt_at, to_address),
      UPDATE (status, next_attempt_at, to_address, to_address_masked, variables)
  ON awcms_email_messages TO awcms_account_erasure_notifier;

-- 4. The floors.
DROP POLICY IF EXISTS awcms_tenant_users_account_erasure_notifier_floor
  ON awcms_tenant_users;
CREATE POLICY awcms_tenant_users_account_erasure_notifier_floor
  ON awcms_tenant_users AS RESTRICTIVE FOR SELECT TO awcms_account_erasure_notifier
  USING (status = 'inactive' AND deactivated_at <= now() - interval '83 days');

DROP POLICY IF EXISTS awcms_identities_account_erasure_notifier_floor
  ON awcms_identities;
CREATE POLICY awcms_identities_account_erasure_notifier_floor
  ON awcms_identities AS RESTRICTIVE FOR SELECT TO awcms_account_erasure_notifier
  USING (
    EXISTS (
      SELECT 1 FROM awcms_tenant_users tu
      WHERE tu.tenant_id = awcms_identities.tenant_id
        AND tu.identity_id = awcms_identities.id
    )
  );

-- An address that can receive mail, of an account the floor above shows.
DROP POLICY IF EXISTS awcms_profile_identifiers_account_erasure_notifier_floor
  ON awcms_profile_identifiers;
CREATE POLICY awcms_profile_identifiers_account_erasure_notifier_floor
  ON awcms_profile_identifiers AS RESTRICTIVE FOR SELECT
  TO awcms_account_erasure_notifier
  USING (
    identifier_type = 'email'
    AND deleted_at IS NULL
    AND char_length(normalized_value) <= 254
    AND normalized_value ~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$'
    AND EXISTS (
      SELECT 1 FROM awcms_identities i
      WHERE i.tenant_id = awcms_profile_identifiers.tenant_id
        AND i.profile_id = awcms_profile_identifiers.profile_id
    )
  );

DROP POLICY IF EXISTS awcms_email_messages_account_erasure_notifier_floor
  ON awcms_email_messages;
CREATE POLICY awcms_email_messages_account_erasure_notifier_floor
  ON awcms_email_messages AS RESTRICTIVE FOR INSERT TO awcms_account_erasure_notifier
  WITH CHECK (
    category IN ('system.account_erasure_notice_before',
                 'system.account_erasure_notice_after')
    AND template_key = category
    AND purpose = 'security'
    AND status = 'queued'
    AND sender_account_id IS NULL
  );

-- After the erasure: the rules of `sql/1190`. Erased is an account with a completed
-- erasure, through a proposal or through a request of the person.
DROP POLICY IF EXISTS awcms_email_messages_account_erasure_notifier_read_floor
  ON awcms_email_messages;
CREATE POLICY awcms_email_messages_account_erasure_notifier_read_floor
  ON awcms_email_messages AS RESTRICTIVE FOR SELECT TO awcms_account_erasure_notifier
  USING (
    category IN ('system.account_erasure_notice_before',
                 'system.account_erasure_notice_after')
    AND EXISTS (
      SELECT 1
      FROM awcms_data_lifecycle_erasure_notices n
      JOIN awcms_subject_requests sr
        ON sr.tenant_id = n.tenant_id AND sr.subject_tenant_user_id = n.tenant_user_id
      WHERE n.tenant_id = awcms_email_messages.tenant_id
        AND awcms_email_messages.id IN (n.before_message_id, n.after_message_id)
        AND sr.request_type = 'erasure' AND sr.status = 'completed'
    )
  );

DROP POLICY IF EXISTS awcms_email_messages_account_erasure_notifier_clear_floor
  ON awcms_email_messages;
CREATE POLICY awcms_email_messages_account_erasure_notifier_clear_floor
  ON awcms_email_messages AS RESTRICTIVE FOR UPDATE TO awcms_account_erasure_notifier
  USING (
    category IN ('system.account_erasure_notice_before',
                 'system.account_erasure_notice_after')
    AND EXISTS (
      SELECT 1
      FROM awcms_data_lifecycle_erasure_notices n
      JOIN awcms_subject_requests sr
        ON sr.tenant_id = n.tenant_id AND sr.subject_tenant_user_id = n.tenant_user_id
      WHERE n.tenant_id = awcms_email_messages.tenant_id
        AND awcms_email_messages.id IN (n.before_message_id, n.after_message_id)
        AND sr.request_type = 'erasure' AND sr.status = 'completed'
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

-- 5. The two categories. Only the notice before is queued in a session of the worker.
INSERT INTO awcms_email_worker_categories (category) VALUES
  ('system.account_erasure_notice_before')
ON CONFLICT (category) DO NOTHING;

-- The guard of `sql/1190`, now for four categories: each belongs to one role.
CREATE OR REPLACE FUNCTION awcms_email_guard_erasure_notice()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_profile constant text[] :=
    ARRAY['system.erasure_notice_before', 'system.erasure_notice_after'];
  v_account constant text[] :=
    ARRAY['system.account_erasure_notice_before', 'system.account_erasure_notice_after'];
  v_keys text[] := ARRAY[NEW.category, NEW.template_key];
BEGIN
  IF TG_OP = 'UPDATE' THEN
    v_keys := v_keys || ARRAY[OLD.category, OLD.template_key];
  END IF;

  IF v_keys && (v_profile || v_account) THEN
    -- An owner of the functions does two things to a mail: it cancels one that still
    -- waits and leaves its text, or it removes the text and leaves the status.
    IF TG_OP = 'UPDATE'
       AND current_user IN ('awcms_erasure_notifier', 'awcms_account_erasure_notifier')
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

    IF NOT (current_user = 'awcms_erasure_notifier' AND v_keys <@ v_profile)
       AND NOT (current_user = 'awcms_account_erasure_notifier' AND v_keys <@ v_account)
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

-- 6. The address of an account that is due within 7 days.
CREATE OR REPLACE FUNCTION awcms_account_erasure_notice_address(
  p_tenant_id uuid,
  p_tenant_user_id uuid
)
RETURNS text
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_context text := nullif(current_setting('app.current_tenant_id', true), '');
  v_login text;
  v_profile_id uuid;
BEGIN
  IF v_context IS NULL OR v_context::uuid IS DISTINCT FROM p_tenant_id THEN
    RAISE EXCEPTION 'erasure notices are read only for the transaction tenant'
      USING ERRCODE = '42501';
  END IF;

  SELECT lower(btrim(i.login_identifier)), i.profile_id INTO v_login, v_profile_id
  FROM awcms_tenant_users tu
  JOIN awcms_identities i ON i.tenant_id = tu.tenant_id AND i.id = tu.identity_id
  WHERE tu.tenant_id = p_tenant_id AND tu.id = p_tenant_user_id;

  IF char_length(v_login) <= 254
     AND v_login ~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$' THEN
    RETURN v_login;
  END IF;

  -- The login is no e-mail address: the best one of the profile, or NULL.
  RETURN (
    SELECT i.normalized_value
    FROM awcms_profile_identifiers i
    WHERE i.tenant_id = p_tenant_id AND i.profile_id = v_profile_id
    ORDER BY i.is_primary DESC, (i.verification_status = 'verified') DESC,
             i.created_at DESC, i.id
    LIMIT 1
  );
END;
$function$;

COMMENT ON FUNCTION awcms_account_erasure_notice_address(uuid, uuid) IS
  'Issue #2405. The address for the notice about the erasure of an account that has been inactive for 83 days or more: the login when it is an e-mail address, else the best e-mail address of the profile, else NULL. READ ONLY, for the transaction tenant alone. EXECUTE for awcms_app (the approval).';

-- 7. Who has to be told.
CREATE OR REPLACE FUNCTION awcms_account_erasure_notice_candidates(
  p_tenant_id uuid,
  p_limit integer
)
RETURNS TABLE (tenant_user_id uuid, address text)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
BEGIN
  -- The rule function refuses another tenant than that of the transaction.
  RETURN QUERY
  WITH page AS (
    SELECT d.tenant_user_id AS id, d.deactivated_at AS since
    FROM awcms_retention_anonymization_due(p_tenant_id, NULL, false, 7) d
    LEFT JOIN awcms_data_lifecycle_erasure_notices n
      ON n.tenant_id = p_tenant_id AND n.tenant_user_id = d.tenant_user_id
     AND n.episode_started_at = d.deactivated_at
    -- Somebody who could not be told is asked again, once per daily run.
    WHERE (n.before_outcome IS NULL
           OR (n.before_outcome <> 'queued'
               AND n.before_recorded_at <= now() - interval '12 hours'))
      -- A rejected proposal is not made again before the next deactivation.
      AND NOT EXISTS (
        SELECT 1 FROM awcms_subject_requests sr
        WHERE sr.tenant_id = p_tenant_id
          AND sr.subject_tenant_user_id = d.tenant_user_id
          AND sr.origin = 'retention_sweep' AND sr.status = 'rejected'
          AND sr.requested_at >= d.deactivated_at
      )
    ORDER BY d.deactivated_at, d.tenant_user_id
    LIMIT least(greatest(coalesce(p_limit, 1), 1), 1000)
  )
  SELECT page.id, awcms_account_erasure_notice_address(p_tenant_id, page.id)
  FROM page
  ORDER BY page.since, page.id;
END;
$function$;

COMMENT ON FUNCTION awcms_account_erasure_notice_candidates(uuid, integer) IS
  'Issue #2405. The accounts whose 90 days end within 7 days or are over, that were not told yet, oldest first, with the address to use. READ ONLY, for the transaction tenant alone. SECURITY DEFINER owned by awcms_account_erasure_notifier; EXECUTE for awcms_worker.';

-- 8. The mail. Called by the two functions below and by nobody else.
CREATE OR REPLACE FUNCTION awcms_queue_account_erasure_notice(
  p_tenant_id uuid,
  p_tenant_user_id uuid,
  p_phase text,
  p_message_id uuid,
  p_address text,
  p_address_hash text,
  p_date timestamptz
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_organization text;
  v_locale text;
  v_contact text;
  v_at integer := strpos(p_address, '@');
  v_date timestamp := p_date AT TIME ZONE 'UTC';
  v_date_text text;
  v_months text[] := ARRAY['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni',
                           'Juli', 'Agustus', 'September', 'Oktober', 'November',
                           'Desember'];
BEGIN
  -- The language the person chose, else that of the organization.
  SELECT btrim(regexp_replace(t.tenant_name, '\s+', ' ', 'g')),
         coalesce(
           (SELECT pp.locale
            FROM awcms_tenant_users tu
            JOIN awcms_identities i
              ON i.tenant_id = tu.tenant_id AND i.id = tu.identity_id
            JOIN awcms_principal_preferences pp ON pp.principal_id = i.principal_id
            WHERE tu.tenant_id = p_tenant_id AND tu.id = p_tenant_user_id),
           CASE WHEN lower(t.default_locale) ~ '^id([-_]|$)' THEN 'id' ELSE 'en' END
         )
    INTO v_organization, v_locale
  FROM awcms_tenants t WHERE t.id = p_tenant_id;

  SELECT concat_ws(', ', v_organization, nullif(btrim(s.contact_email), ''),
                   nullif(btrim(s.contact_phone), ''))
    INTO v_contact
  FROM awcms_site_profile s WHERE s.tenant_id = p_tenant_id;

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
    p_message_id, p_tenant_id, 'system.account_erasure_notice_' || p_phase,
    'system.account_erasure_notice_' || p_phase, p_address, p_address_hash,
    -- As `maskIdentifierValue` does for an address.
    left(p_address, 1) || repeat('*', greatest(v_at - 2, 1)) || substr(p_address, v_at),
    v_organization || CASE v_locale || ' ' || p_phase
      WHEN 'en before' THEN ': we will erase your account data'
      WHEN 'en after' THEN ': we erased your account data'
      WHEN 'id before' THEN ': data akun Anda akan kami hapus'
      ELSE ': data akun Anda sudah kami hapus'
    END,
    jsonb_build_object(
      'organizationName', v_organization,
      'contact', coalesce(v_contact, v_organization),
      'reference', left(p_tenant_user_id::text, 8),
      'date', v_date_text
    ),
    'security', v_locale
  );
END;
$function$;

COMMENT ON FUNCTION awcms_queue_account_erasure_notice(uuid, uuid, text, uuid, text, text, timestamptz) IS
  'Issue #2405. Writes one notice about the erasure of an account into the mail queue. Internal: no role but the owner of its two callers has EXECUTE.';

-- What the two writers have in common: the argument checks and what the database can see
-- itself. Returns the outcome to store, or NULL when what the caller saw is not true.
CREATE OR REPLACE FUNCTION awcms_check_account_erasure_notice(
  p_tenant_id uuid,
  p_tenant_user_id uuid,
  p_outcome text,
  p_address text,
  p_address_hash text
)
RETURNS text
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_address text;
BEGIN
  IF p_outcome IS NULL
     OR p_outcome NOT IN ('queued', 'no_address', 'suppressed', 'email_off') THEN
    RAISE EXCEPTION 'unknown outcome' USING ERRCODE = '22023';
  END IF;

  IF p_outcome = 'queued'
     AND coalesce(p_address_hash, '') !~ '^[a-z0-9]{1,8}:[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'a queued notice needs the keyed hash of its address'
      USING ERRCODE = '22023';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM awcms_tenants t WHERE t.id = p_tenant_id AND t.status = 'active'
  ) THEN
    RETURN 'tenant_inactive';
  END IF;

  v_address := awcms_account_erasure_notice_address(p_tenant_id, p_tenant_user_id);

  IF (p_outcome = 'no_address' AND v_address IS NOT NULL)
     OR (p_outcome = 'queued' AND v_address IS DISTINCT FROM p_address) THEN
    RETURN NULL;
  END IF;

  RETURN p_outcome;
END;
$function$;

COMMENT ON FUNCTION awcms_check_account_erasure_notice(uuid, uuid, text, text, text) IS
  'Issue #2405. Checks what a caller claims about the notice to one account against what the database sees. Internal: no role but the owner of its two callers has EXECUTE.';

-- 9. The notice before, written by the daily job.
CREATE OR REPLACE FUNCTION awcms_record_account_erasure_notice_before(
  p_tenant_id uuid,
  p_tenant_user_id uuid,
  p_outcome text,
  p_address text,
  p_address_hash text
)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_since timestamptz;
  v_outcome text;
  v_message_id uuid;
BEGIN
  -- Refuses another tenant than that of the transaction.
  SELECT d.deactivated_at INTO v_since
  FROM awcms_retention_anonymization_due(p_tenant_id, p_tenant_user_id, false, 7) d;

  v_outcome := awcms_check_account_erasure_notice(
    p_tenant_id, p_tenant_user_id, p_outcome, p_address, p_address_hash);

  IF v_since IS NULL OR p_tenant_user_id IS NULL OR v_outcome IS NULL THEN
    RETURN NULL;
  END IF;

  v_message_id := CASE WHEN v_outcome = 'queued' THEN gen_random_uuid() END;

  -- A queued notice is final: it is not sent twice and its 72 hours do not restart.
  INSERT INTO awcms_data_lifecycle_erasure_notices AS n
    (tenant_id, tenant_user_id, episode_started_at, before_outcome,
     before_recorded_at, before_message_id)
  VALUES (p_tenant_id, p_tenant_user_id, v_since, v_outcome, now(), v_message_id)
  ON CONFLICT (tenant_id, tenant_user_id, episode_started_at) DO UPDATE
    SET before_outcome = excluded.before_outcome,
        before_recorded_at = excluded.before_recorded_at,
        before_message_id = excluded.before_message_id
    WHERE n.before_outcome <> 'queued';

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  IF v_message_id IS NOT NULL THEN
    PERFORM awcms_queue_account_erasure_notice(
      p_tenant_id, p_tenant_user_id, 'before', v_message_id, p_address, p_address_hash,
      greatest(v_since + interval '90 days', now() + interval '72 hours'));
  END IF;

  RETURN v_outcome;
END;
$function$;

COMMENT ON FUNCTION awcms_record_account_erasure_notice_before(uuid, uuid, text, text, text) IS
  'Issue #2405. Records how the notice before the erasure of one account ended and, for "queued", puts the mail in the queue in the same call. Returns the outcome that was stored, or NULL when nothing was. A queued notice is final. EXECUTE restricted to awcms_worker.';

-- 10. The notice after, written by the approval, before it erases.
CREATE OR REPLACE FUNCTION awcms_record_account_erasure_notice_after(
  p_tenant_id uuid,
  p_tenant_user_id uuid,
  p_outcome text,
  p_address text,
  p_address_hash text
)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_since timestamptz;
  v_outcome text;
  v_message_id uuid;
  v_stored_id uuid;
BEGIN
  -- Refuses another tenant than that of the transaction.
  SELECT d.deactivated_at INTO v_since
  FROM awcms_retention_anonymization_due(p_tenant_id, p_tenant_user_id, false, 0) d;

  v_outcome := awcms_check_account_erasure_notice(
    p_tenant_id, p_tenant_user_id, p_outcome, p_address, p_address_hash);

  IF v_since IS NULL OR p_tenant_user_id IS NULL OR v_outcome IS NULL THEN
    RETURN NULL;
  END IF;

  v_message_id := CASE WHEN v_outcome = 'queued' THEN gen_random_uuid() END;

  -- The rule of `sql/1193`: told 72 hours ago or more, or not told and still not
  -- reachable. The account is not erased, so a notice after of an earlier transaction did
  -- not bring its erasure: it is recorded again, and its mail is not queued twice.
  UPDATE awcms_data_lifecycle_erasure_notices n
  SET after_outcome = CASE WHEN n.after_outcome = 'queued' THEN 'queued' ELSE v_outcome END,
      after_recorded_at = now(),
      after_message_id = CASE WHEN n.after_outcome = 'queued' THEN n.after_message_id
                              ELSE v_message_id END
  WHERE n.tenant_id = p_tenant_id AND n.tenant_user_id = p_tenant_user_id
    AND n.episode_started_at = v_since
    AND (n.after_recorded_at IS NULL OR n.after_recorded_at < now())
    AND CASE WHEN n.before_outcome = 'queued'
             THEN n.before_recorded_at <= now() - interval '72 hours'
             ELSE v_outcome <> 'queued' END
  RETURNING n.after_outcome, n.after_message_id INTO v_outcome, v_stored_id;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  -- The mail of an earlier transaction stands, and this call queued none.
  IF v_stored_id IS DISTINCT FROM v_message_id THEN
    RETURN 'already_queued';
  END IF;

  IF v_message_id IS NOT NULL THEN
    PERFORM awcms_queue_account_erasure_notice(
      p_tenant_id, p_tenant_user_id, 'after', v_message_id, p_address, p_address_hash,
      now());
  END IF;

  RETURN v_outcome;
END;
$function$;

COMMENT ON FUNCTION awcms_record_account_erasure_notice_after(uuid, uuid, text, text, text) IS
  'Issue #2405. Records how the notice after the erasure of one account ended and, for "queued", puts the mail in the queue, in the transaction of the approval. Returns the outcome that was stored, "already_queued" when the mail of an earlier call stands, or NULL when the person has to be told first. EXECUTE restricted to awcms_app.';

-- 11. After the erasure: `awcms_clear_erasure_notice_mail` of `sql/1190` for accounts.
-- The approval calls it for its own account, the daily job for all (NULL).
CREATE OR REPLACE FUNCTION awcms_clear_account_erasure_notice_mail(
  p_tenant_id uuid,
  p_tenant_user_id uuid,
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

  -- The rules of `awcms_clear_erasure_notice_mail` in `sql/1190`. The conditions are
  -- repeated on the row that is written, so a dispatcher that takes it at this moment
  -- keeps it.
  WITH waiting AS (
    SELECT m.id
    FROM awcms_data_lifecycle_erasure_notices n
    JOIN awcms_email_messages m
      ON m.tenant_id = n.tenant_id AND m.id IN (n.before_message_id, n.after_message_id)
     AND (m.status IN ('queued', 'retry_wait')
          OR (m.status = 'sending'
              AND (m.next_attempt_at IS NULL OR m.next_attempt_at <= now())))
    WHERE n.tenant_id = p_tenant_id
      AND (p_tenant_user_id IS NULL OR n.tenant_user_id = p_tenant_user_id)
      AND EXISTS (
        SELECT 1 FROM awcms_subject_requests sr
        WHERE sr.tenant_id = n.tenant_id
          AND sr.subject_tenant_user_id = n.tenant_user_id
          AND sr.request_type = 'erasure' AND sr.status = 'completed'
      )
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
    JOIN awcms_email_messages m
      ON m.tenant_id = n.tenant_id AND m.id IN (n.before_message_id, n.after_message_id)
     AND m.status IN ('sent', 'failed', 'cancelled', 'suppressed')
     AND m.to_address <> '[erased]'
    WHERE n.tenant_id = p_tenant_id
      AND (p_tenant_user_id IS NULL OR n.tenant_user_id = p_tenant_user_id)
      AND EXISTS (
        SELECT 1 FROM awcms_subject_requests sr
        WHERE sr.tenant_id = n.tenant_id
          AND sr.subject_tenant_user_id = n.tenant_user_id
          AND sr.request_type = 'erasure' AND sr.status = 'completed'
      )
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

COMMENT ON FUNCTION awcms_clear_account_erasure_notice_mail(uuid, uuid, integer) IS
  'Issue #2405. For accounts that are erased, or for one of them: cancels a notice before that still waits, and any notice that still waits 7 days after the erasure, unless a dispatcher holds it under a live lease; then overwrites the address and the variables of every notice mail with its final state, unless a legal hold reaches the mail table. The keyed hash of the address and the notice record stay. Returns how many mails it cancelled and cleared. EXECUTE for awcms_worker (the daily job) and awcms_app (the approval).';

-- 12. Who may call what.
REVOKE ALL ON FUNCTION awcms_retention_anonymization_due(uuid, uuid, boolean, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION awcms_account_erasure_notice_address(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION awcms_account_erasure_notice_candidates(uuid, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION awcms_queue_account_erasure_notice(uuid, uuid, text, uuid, text, text, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION awcms_check_account_erasure_notice(uuid, uuid, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION awcms_record_account_erasure_notice_before(uuid, uuid, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION awcms_record_account_erasure_notice_after(uuid, uuid, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION awcms_clear_account_erasure_notice_mail(uuid, uuid, integer) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION awcms_retention_anonymization_due(uuid, uuid, boolean, integer)
  TO awcms_account_erasure_notifier;
GRANT EXECUTE ON FUNCTION awcms_account_erasure_notice_address(uuid, uuid) TO awcms_app;
GRANT EXECUTE ON FUNCTION awcms_account_erasure_notice_candidates(uuid, integer)
  TO awcms_worker;
GRANT EXECUTE ON FUNCTION awcms_record_account_erasure_notice_before(uuid, uuid, text, text, text)
  TO awcms_worker;
GRANT EXECUTE ON FUNCTION awcms_record_account_erasure_notice_after(uuid, uuid, text, text, text)
  TO awcms_app;
GRANT EXECUTE ON FUNCTION awcms_clear_account_erasure_notice_mail(uuid, uuid, integer)
  TO awcms_worker, awcms_app;

ALTER FUNCTION awcms_retention_anonymization_due(uuid, uuid, boolean, integer)
  OWNER TO awcms_retention_proposer;
ALTER FUNCTION awcms_retention_anonymization_eligible(uuid, uuid, boolean, integer)
  OWNER TO awcms_retention_proposer;
ALTER FUNCTION awcms_account_erasure_notice_address(uuid, uuid)
  OWNER TO awcms_account_erasure_notifier;
ALTER FUNCTION awcms_account_erasure_notice_candidates(uuid, integer)
  OWNER TO awcms_account_erasure_notifier;
ALTER FUNCTION awcms_queue_account_erasure_notice(uuid, uuid, text, uuid, text, text, timestamptz)
  OWNER TO awcms_account_erasure_notifier;
ALTER FUNCTION awcms_check_account_erasure_notice(uuid, uuid, text, text, text)
  OWNER TO awcms_account_erasure_notifier;
ALTER FUNCTION awcms_record_account_erasure_notice_before(uuid, uuid, text, text, text)
  OWNER TO awcms_account_erasure_notifier;
ALTER FUNCTION awcms_record_account_erasure_notice_after(uuid, uuid, text, text, text)
  OWNER TO awcms_account_erasure_notifier;
ALTER FUNCTION awcms_clear_account_erasure_notice_mail(uuid, uuid, integer)
  OWNER TO awcms_account_erasure_notifier;
