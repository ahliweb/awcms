-- crm_leads -- the inbound_message intake: the tenant's intake RULE for a
-- Telegram channel account (O8) and the one narrow writer that turns a
-- `telegram_engagement.interaction.received` event into a lead (Issue #1674,
-- ADR-0153 section 4; owner decisions of 9 and 16 December 2026). Forward-only.
-- It extends `sql/720` (the website half) and runs after it on a fresh database;
-- it replaces nothing that `sql/1000` replaces (that file replaces only the
-- `enabled_at` trigger function, which already treats every rule kind alike).
--
-- ## The decision (owner, 16 December 2026)
--
--   * The source today is the customer Telegram bot only.
--   * One lead PER CONTACT, keyed `(inbound_message, channel account, contact
--     reference)`, made from the FIRST QUALIFYING `message` after the rule was
--     enabled: a message that is skipped (received before activation, from a
--     contact that is not eligible at that moment, ...) does not use up the
--     contact's chance, and once a lead exists every later message is a no-op.
--     `/start` alone and a membership update never create a lead.
--   * A rule applies per channel account, is OFF by default and states a legal
--     basis. Activation goes through the same MFA-gated, `enabled_at`-restarting
--     path as a website rule (the route and the trigger of `sql/1000`).
--   * The lead is created with NO contact detail and NO link. Linking it to the
--     Telegram contact stays a staff action through `contact_link_evidence`.
--   * A contact that is blocked, has sent `/stop` or has been erased creates no
--     lead; neither does a contact with ANY opt-out in the consent ledger (owner
--     decision of 16 December 2026, any purpose). Each skip is final for that
--     event (it is delivered and not replayed).
--   * The contact reference stays in the touch as the intake key; the lead
--     history (API and screen) returns it masked.
--
-- ## Why a second definer function, and its OWN owner role
--
-- The event dispatcher runs every consumer as `awcms_worker`, which holds NO
-- privilege on any `crm_leads` table. This migration does not change that: the
-- worker gets EXECUTE on ONE more function and nothing else. The function is
-- owned by its OWN NOLOGIN, memberless, NOBYPASSRLS role,
-- `awcms_crm_lead_inbound_intaker` (owner decision of 16 December 2026), never
-- by the website writer's role `awcms_crm_lead_intaker` (`sql/720`): that role
-- ends this migration with exactly the privileges and floors it had before it, so
-- a defect or an edit in one writer cannot reach the other kind's source tables.
-- The new role holds column-scoped READS of the receipt ledger and the contacts
-- (which the website role never holds), and RESTRICTIVE floors that admit only
-- `inbound_message`; the website role's floors keep admitting only
-- `website_form`.
--
-- What the function decides, and the caller cannot:
--   * the tenant is the transaction's tenant (`app.current_tenant_id`); an
--     argument naming another is an error, never an empty answer;
--   * the MESSAGE exists: the receipt ledger holds a `published` `message`
--     receipt for that tenant, account, update and contact, so an event the
--     dispatcher was handed that no receipt backs creates nothing;
--   * the contact is `started` (not stopped, blocked or erased) and has NO
--     opt-out: the consent ledger is read with the same semantics as the port
--     `awcms_telegram_engagement_contact_opted_out` of `sql/972` (the latest row
--     per purpose decides; ANY purpose whose latest action is `opt_out` blocks).
--     That function is created by a LATER migration than this one, so the grant to
--     call it cannot be written here on a fresh database; the same read is made
--     inline instead, through a column-scoped SELECT on the ledger, and the
--     integration tests pin that the two agree;
--   * the RULE: an ENABLED rule for that channel account that names `message`
--     and states a legal basis other than `not_stated`; the pipeline and the
--     legal basis come from the RULE row, never from an argument;
--   * the message was RECEIVED AFTER the rule was enabled (`enabled_at`, stamped
--     by the database): enabling a rule does not turn an old backlog into leads;
--   * the instant is READ from the receipt row, never taken from an argument;
--   * the tenant switch of the module is on and the pipeline is active;
--   * idempotency: the intake key under the same advisory lock the application
--     uses, backed by the unique index (`ON CONFLICT`).
-- What it writes: one lead (no name, no owner, no creator), its FIRST source
-- touch (the channel account as the channel reference, the contact reference as
-- the event key) and its `created` transition. The `lead.created` event and the
-- audit row are written by the consumer in the same transaction. The deferred
-- consistency guard of a lead (`sql/721`) runs as its own definer role whoever
-- commits, so the dispatcher's COMMIT is unaffected by which role wrote the row.

-- 1. The rule table accepts the second source kind. A website rule names the
-- submission kinds `lead` / `contact`; an inbound rule names `message` only (the
-- owner's decision: only a message creates a lead). One CHECK ties the two.
ALTER TABLE awcms_crm_lead_intake_rules
  DROP CONSTRAINT IF EXISTS awcms_crm_lead_intake_rules_kind_check;
ALTER TABLE awcms_crm_lead_intake_rules
  ADD CONSTRAINT awcms_crm_lead_intake_rules_kind_check
    CHECK (source_kind IN ('website_form', 'inbound_message'));

ALTER TABLE awcms_crm_lead_intake_rules
  DROP CONSTRAINT IF EXISTS awcms_crm_lead_intake_rules_kinds_check;
ALTER TABLE awcms_crm_lead_intake_rules
  ADD CONSTRAINT awcms_crm_lead_intake_rules_kinds_check
    CHECK (
      cardinality(kinds) BETWEEN 1 AND 2
      AND kinds <@ ARRAY['lead', 'contact', 'message']::text[]
    );

ALTER TABLE awcms_crm_lead_intake_rules
  DROP CONSTRAINT IF EXISTS awcms_crm_lead_intake_rules_kinds_by_source_check;
ALTER TABLE awcms_crm_lead_intake_rules
  ADD CONSTRAINT awcms_crm_lead_intake_rules_kinds_by_source_check
    CHECK (
      (source_kind = 'website_form' AND kinds <@ ARRAY['lead', 'contact']::text[])
      OR (source_kind = 'inbound_message' AND kinds = ARRAY['message']::text[])
    );

COMMENT ON COLUMN awcms_crm_lead_intake_rules.source_ref IS
  'Issue #1674: the opaque reference of the source, never a foreign key (the lead module works with the source module off, ADR-0153 L12): the website_engagement source id for website_form, the channel_accounts account id of the Telegram bot for inbound_message.';

-- 2. The owner role. NOLOGIN, no members, no bypass.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = 'awcms_crm_lead_inbound_intaker'
  ) THEN
    CREATE ROLE awcms_crm_lead_inbound_intaker
      NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
END
$$;

GRANT USAGE ON SCHEMA public TO awcms_crm_lead_inbound_intaker;

-- READ: what the function and the floors look at. The two Telegram tables are
-- read by THIS role only: exactly the columns the decision needs (no hash, no
-- ciphertext, no label, no body).
GRANT SELECT (tenant_id, source_kind, source_ref, pipeline_id, kinds,
              legal_basis, enabled, enabled_at)
  ON awcms_crm_lead_intake_rules TO awcms_crm_lead_inbound_intaker;
GRANT SELECT (tenant_id, id, status, current_revision_number)
  ON awcms_crm_pipelines TO awcms_crm_lead_inbound_intaker;
GRANT SELECT (tenant_id, id, pipeline_id, revision_number, initial_stage_key)
  ON awcms_crm_pipeline_revisions TO awcms_crm_lead_inbound_intaker;
GRANT SELECT (tenant_id, revision_id, stage_key, category)
  ON awcms_crm_pipeline_stages TO awcms_crm_lead_inbound_intaker;
GRANT SELECT (tenant_id, enabled)
  ON awcms_crm_leads_settings TO awcms_crm_lead_inbound_intaker;
GRANT SELECT (tenant_id, account_id, update_id, update_kind, outcome,
              contact_id, received_at)
  ON awcms_telegram_engagement_inbound TO awcms_crm_lead_inbound_intaker;
GRANT SELECT (tenant_id, id, account_id, state)
  ON awcms_telegram_engagement_contacts TO awcms_crm_lead_inbound_intaker;
GRANT SELECT (tenant_id, contact_id, purpose, action, evidence_seq)
  ON awcms_telegram_engagement_consents TO awcms_crm_lead_inbound_intaker;
GRANT SELECT (id, tenant_id, lead_id, source_kind, channel_account_id,
              external_event_id, touch_number, recorded_by, campaign_ref,
              legal_basis)
  ON awcms_crm_lead_source_touches TO awcms_crm_lead_inbound_intaker;
-- The columns the INSERT floor of a lead looks at (the floor on SELECT below
-- makes every lead row invisible to this role).
GRANT SELECT (tenant_id, id, pipeline_id, display_name,
              owner_tenant_user_id, status, merged_into_lead_id,
              external_customer_ref, created_by, updated_by)
  ON awcms_crm_leads TO awcms_crm_lead_inbound_intaker;
GRANT SELECT (tenant_id, lead_id, sequence, kind, from_stage_key,
              from_category, reason, actor_tenant_user_id, idempotency_key,
              corrects_transition_id)
  ON awcms_crm_lead_transitions TO awcms_crm_lead_inbound_intaker;

-- WRITE: exactly the columns the function names, INSERT only. A message carries
-- no attribution, so the touch has no utm, landing path or referrer column.
GRANT INSERT (id, tenant_id, pipeline_id, revision_id, stage_key, stage_category)
  ON awcms_crm_leads TO awcms_crm_lead_inbound_intaker;
GRANT INSERT (tenant_id, lead_id, touch_number, source_kind, channel_account_id,
              external_event_id, legal_basis, occurred_at)
  ON awcms_crm_lead_source_touches TO awcms_crm_lead_inbound_intaker;
GRANT INSERT (tenant_id, lead_id, sequence, kind, pipeline_id, revision_id,
              to_stage_key, to_category, occurred_at)
  ON awcms_crm_lead_transitions TO awcms_crm_lead_inbound_intaker;

-- 3. The floors of the new role. RESTRICTIVE: they only ever narrow what the
-- tenant-isolation policy allows.
--   * a lead is invisible to this role (it never reads one);
--   * a lead it inserts has no name, no owner, no creator, is open and belongs
--     to a pipeline some ENABLED inbound_message rule of the tenant points to;
--   * a touch it inserts is the first touch, of kind inbound_message, filed
--     under a channel account that has an enabled inbound_message rule stating
--     exactly that legal basis;
--   * a transition it inserts is the `created` one, with nothing else set.
-- The floors of the website role (`sql/720`) are NOT touched: they keep
-- admitting only `website_form`.

DROP POLICY IF EXISTS awcms_crm_leads_inbound_intaker_floor_select ON awcms_crm_leads;
CREATE POLICY awcms_crm_leads_inbound_intaker_floor_select
  ON awcms_crm_leads AS RESTRICTIVE FOR SELECT TO awcms_crm_lead_inbound_intaker
  USING (false);

DROP POLICY IF EXISTS awcms_crm_leads_inbound_intaker_floor_insert ON awcms_crm_leads;
CREATE POLICY awcms_crm_leads_inbound_intaker_floor_insert
  ON awcms_crm_leads AS RESTRICTIVE FOR INSERT TO awcms_crm_lead_inbound_intaker
  WITH CHECK (
    display_name IS NULL
    AND owner_tenant_user_id IS NULL
    AND status = 'open'
    AND merged_into_lead_id IS NULL
    AND external_customer_ref IS NULL
    AND created_by IS NULL
    AND updated_by IS NULL
    AND EXISTS (
      SELECT 1 FROM awcms_crm_lead_intake_rules r
      WHERE r.tenant_id = awcms_crm_leads.tenant_id
        AND r.pipeline_id = awcms_crm_leads.pipeline_id
        AND r.source_kind = 'inbound_message'
        AND r.enabled
        AND r.legal_basis <> 'not_stated'
    )
  );

DROP POLICY IF EXISTS awcms_crm_lead_source_touches_inbound_intaker_floor_select
  ON awcms_crm_lead_source_touches;
CREATE POLICY awcms_crm_lead_source_touches_inbound_intaker_floor_select
  ON awcms_crm_lead_source_touches AS RESTRICTIVE FOR SELECT
  TO awcms_crm_lead_inbound_intaker
  USING (source_kind = 'inbound_message');

DROP POLICY IF EXISTS awcms_crm_lead_source_touches_inbound_intaker_floor_insert
  ON awcms_crm_lead_source_touches;
CREATE POLICY awcms_crm_lead_source_touches_inbound_intaker_floor_insert
  ON awcms_crm_lead_source_touches AS RESTRICTIVE FOR INSERT
  TO awcms_crm_lead_inbound_intaker
  WITH CHECK (
    source_kind = 'inbound_message'
    AND touch_number = 1
    AND campaign_ref IS NULL
    AND recorded_by IS NULL
    AND EXISTS (
      SELECT 1 FROM awcms_crm_lead_intake_rules r
      WHERE r.tenant_id = awcms_crm_lead_source_touches.tenant_id
        AND r.source_kind = 'inbound_message'
        AND r.source_ref = awcms_crm_lead_source_touches.channel_account_id
        AND r.enabled
        AND r.legal_basis = awcms_crm_lead_source_touches.legal_basis
        AND r.legal_basis <> 'not_stated'
    )
  );

DROP POLICY IF EXISTS awcms_crm_lead_transitions_inbound_intaker_floor_select
  ON awcms_crm_lead_transitions;
CREATE POLICY awcms_crm_lead_transitions_inbound_intaker_floor_select
  ON awcms_crm_lead_transitions AS RESTRICTIVE FOR SELECT
  TO awcms_crm_lead_inbound_intaker
  USING (false);

DROP POLICY IF EXISTS awcms_crm_lead_transitions_inbound_intaker_floor_insert
  ON awcms_crm_lead_transitions;
CREATE POLICY awcms_crm_lead_transitions_inbound_intaker_floor_insert
  ON awcms_crm_lead_transitions AS RESTRICTIVE FOR INSERT
  TO awcms_crm_lead_inbound_intaker
  WITH CHECK (
    kind = 'created'
    AND sequence = 1
    AND from_stage_key IS NULL
    AND from_category IS NULL
    AND reason IS NULL
    AND actor_tenant_user_id IS NULL
    AND idempotency_key IS NULL
    AND corrects_transition_id IS NULL
  );

-- 4. The function.
CREATE OR REPLACE FUNCTION awcms_crm_lead_inbound_intake(
  p_tenant_id uuid,
  p_account_id uuid,
  p_contact_ref uuid,
  p_update_id bigint
)
RETURNS TABLE (
  o_outcome text,
  o_lead_id uuid,
  o_touch_id uuid,
  o_pipeline_id uuid,
  o_revision_id uuid,
  o_stage_key text,
  o_stage_category text,
  o_legal_basis text,
  o_occurred_at timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_pipeline_id uuid;
  v_basis text;
  v_status text;
  v_revision_id uuid;
  v_stage_key text;
  v_stage_category text;
  v_lead_id uuid;
  v_touch_id uuid;
  v_received_at timestamptz;
  v_enabled_at timestamptz;
  v_contact_state text;
  v_opted_out boolean;
  v_inserted integer;
BEGIN
  IF p_tenant_id IS NULL OR p_account_id IS NULL OR p_contact_ref IS NULL
     OR p_update_id IS NULL OR p_update_id < 0
     OR p_tenant_id IS DISTINCT FROM NULLIF(current_setting('app.current_tenant_id', true), '')::uuid THEN
    RAISE EXCEPTION 'awcms_crm_lead_inbound_intake: the tenant is not the transaction tenant'
      USING ERRCODE = '42501';
  END IF;

  SELECT i.received_at INTO v_received_at
  FROM awcms_telegram_engagement_inbound i
  WHERE i.tenant_id = p_tenant_id AND i.account_id = p_account_id
    AND i.update_id = p_update_id AND i.update_kind = 'message'
    AND i.outcome = 'published' AND i.contact_id = p_contact_ref;

  IF NOT FOUND THEN
    RETURN QUERY SELECT 'message_not_found'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::timestamptz;
    RETURN;
  END IF;

  SELECT c.state INTO v_contact_state
  FROM awcms_telegram_engagement_contacts c
  WHERE c.tenant_id = p_tenant_id AND c.id = p_contact_ref
    AND c.account_id = p_account_id;

  IF v_contact_state IS DISTINCT FROM 'started' THEN
    RETURN QUERY SELECT 'contact_unavailable'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::timestamptz;
    RETURN;
  END IF;

  SELECT COALESCE(bool_or(latest.action = 'opt_out'), false)
    INTO v_opted_out
  FROM (
    SELECT DISTINCT ON (c.purpose) c.action
    FROM awcms_telegram_engagement_consents c
    WHERE c.tenant_id = p_tenant_id AND c.contact_id = p_contact_ref
    ORDER BY c.purpose, c.evidence_seq DESC
  ) latest;

  IF v_opted_out THEN
    RETURN QUERY SELECT 'opted_out'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::timestamptz;
    RETURN;
  END IF;

  IF NOT COALESCE((SELECT st.enabled FROM awcms_crm_leads_settings st WHERE st.tenant_id = p_tenant_id), false) THEN
    RETURN QUERY SELECT 'tenant_disabled'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::timestamptz;
    RETURN;
  END IF;

  SELECT r.pipeline_id, r.legal_basis, r.enabled_at INTO v_pipeline_id, v_basis, v_enabled_at
  FROM awcms_crm_lead_intake_rules r
  WHERE r.tenant_id = p_tenant_id AND r.source_kind = 'inbound_message'
    AND r.source_ref = p_account_id AND r.enabled
    AND r.legal_basis <> 'not_stated' AND 'message' = ANY (r.kinds);

  IF NOT FOUND THEN
    RETURN QUERY SELECT 'no_rule'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::timestamptz;
    RETURN;
  END IF;

  IF v_enabled_at IS NULL OR v_received_at < v_enabled_at THEN
    RETURN QUERY SELECT 'before_activation'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::timestamptz;
    RETURN;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(
    'crm_leads:intake:' || p_tenant_id::text || ':inbound_message:' || p_account_id::text || ':' || p_contact_ref::text, 0));

  SELECT t.lead_id INTO v_lead_id
  FROM awcms_crm_lead_source_touches t
  WHERE t.tenant_id = p_tenant_id AND t.source_kind = 'inbound_message'
    AND t.channel_account_id = p_account_id
    AND t.external_event_id = p_contact_ref::text;

  IF FOUND THEN
    RETURN QUERY SELECT 'duplicate'::text, v_lead_id, NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::timestamptz;
    RETURN;
  END IF;

  SELECT p.status INTO v_status
  FROM awcms_crm_pipelines p
  WHERE p.tenant_id = p_tenant_id AND p.id = v_pipeline_id;

  IF v_status IS DISTINCT FROM 'active' THEN
    RETURN QUERY SELECT 'pipeline_unavailable'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::timestamptz;
    RETURN;
  END IF;

  SELECT rev.id, rev.initial_stage_key, stg.category
    INTO v_revision_id, v_stage_key, v_stage_category
  FROM awcms_crm_pipelines p
  JOIN awcms_crm_pipeline_revisions rev
    ON rev.tenant_id = p.tenant_id AND rev.pipeline_id = p.id
   AND rev.revision_number = p.current_revision_number
  JOIN awcms_crm_pipeline_stages stg
    ON stg.tenant_id = rev.tenant_id AND stg.revision_id = rev.id
   AND stg.stage_key = rev.initial_stage_key
  WHERE p.tenant_id = p_tenant_id AND p.id = v_pipeline_id;

  IF v_revision_id IS NULL OR v_stage_category = 'converted' THEN
    RETURN QUERY SELECT 'pipeline_unavailable'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::timestamptz;
    RETURN;
  END IF;

  v_lead_id := gen_random_uuid();

  INSERT INTO awcms_crm_leads
    (id, tenant_id, pipeline_id, revision_id, stage_key, stage_category)
  VALUES
    (v_lead_id, p_tenant_id, v_pipeline_id, v_revision_id, v_stage_key, v_stage_category);

  INSERT INTO awcms_crm_lead_source_touches
    (tenant_id, lead_id, touch_number, source_kind, channel_account_id,
     external_event_id, legal_basis, occurred_at)
  VALUES
    (p_tenant_id, v_lead_id, 1, 'inbound_message', p_account_id,
     p_contact_ref::text, v_basis, v_received_at)
  ON CONFLICT (tenant_id, source_kind,
               COALESCE(channel_account_id, '00000000-0000-0000-0000-000000000000'::uuid),
               external_event_id)
    WHERE external_event_id IS NOT NULL
  DO NOTHING;

  GET DIAGNOSTICS v_inserted = ROW_COUNT;

  IF v_inserted <> 1 THEN
    RAISE EXCEPTION 'awcms_crm_lead_inbound_intake: the intake key was taken concurrently'
      USING ERRCODE = '40001';
  END IF;

  INSERT INTO awcms_crm_lead_transitions
    (tenant_id, lead_id, sequence, kind, pipeline_id, revision_id,
     to_stage_key, to_category, occurred_at)
  VALUES
    (p_tenant_id, v_lead_id, 1, 'created', v_pipeline_id, v_revision_id,
     v_stage_key, v_stage_category, v_received_at);

  SELECT t.id INTO v_touch_id
  FROM awcms_crm_lead_source_touches t
  WHERE t.tenant_id = p_tenant_id AND t.lead_id = v_lead_id AND t.touch_number = 1;

  RETURN QUERY SELECT 'created'::text, v_lead_id, v_touch_id, v_pipeline_id,
    v_revision_id, v_stage_key, v_stage_category, v_basis, v_received_at;
END;
$function$;

REVOKE ALL ON FUNCTION awcms_crm_lead_inbound_intake(
  uuid, uuid, uuid, bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION awcms_crm_lead_inbound_intake(
  uuid, uuid, uuid, bigint) TO awcms_worker;

-- Reassign so SECURITY DEFINER really runs as that role (a superuser at
-- migration time would otherwise own it).
ALTER FUNCTION awcms_crm_lead_inbound_intake(
  uuid, uuid, uuid, bigint)
  OWNER TO awcms_crm_lead_inbound_intaker;

COMMENT ON FUNCTION awcms_crm_lead_inbound_intake(
  uuid, uuid, uuid, bigint) IS
  'Issue #1674 / ADR-0153 section 4. The ONLY way the event dispatcher creates a lead from an inbound message: for the transaction tenant, from a published message receipt of a STARTED contact of that Telegram channel account with no opt-out in the consent ledger, under an ENABLED rule that names message and states a legal basis; pipeline and legal basis come from the rule. One lead per contact: idempotent on (inbound_message, account, contact). SECURITY DEFINER owned by awcms_crm_lead_inbound_intaker (its own NOLOGIN role); EXECUTE for awcms_worker only.';
