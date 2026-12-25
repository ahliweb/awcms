-- crm_follow_up -- an opt-out in ANY registered consent ledger holds a cadence
-- (Issue #2325, ADR-0187 addendum of 26 December 2026). Forward-only;
-- `sql/972` is applied and is NOT edited.
--
-- ## What was wrong
--
-- The hold asked one ledger: `awcms_crm_follow_up_contact_opted_out` named
-- Telegram's function in its body (`sql/972`). A module that owns another
-- consent ledger could cancel the running tasks once, through
-- `CrmFollowUpStopPort`, but the next lead event created a task again for a
-- person who had asked to stop. The only way to change that was to re-issue an
-- upstream function in a downstream migration, which ADR-0164 forbids.
--
-- ## A domain is the list of ledgers
--
-- This is an unusual use of a domain, on purpose. The domain
-- `awcms_crm_follow_up_contactable` is "a linked contact that no consent ledger
-- has an opt-out for". Each ledger is ONE named CHECK constraint on it, and the
-- hold asks them all by casting a contact to it: PostgreSQL evaluates every
-- constraint, and a contact that violates one is opted out. A module adds ITS
-- constraint in ITS migration, named after its module key, and edits no upstream
-- file and no upstream function:
--
--   ALTER DOMAIN awcms_crm_follow_up_contactable
--     ADD CONSTRAINT <module_key> CHECK (
--       <function>((VALUE).tenant_id, (VALUE).account_id, (VALUE).contact_ref)
--       IS FALSE);
--
-- A table of function names would be the ordinary shape. It needs EXECUTE with
-- a name read from a row, which no function outside the payroll family may do
-- (`payroll:sql-boundary:check`, `payroll:catalog-boundary:check`: a relation
-- reached through a string cannot be held to the payroll boundary). A constraint
-- is a parsed expression with recorded dependencies, which the catalogue check
-- reads, and PostgreSQL itself refuses a constraint on a function that does not
-- exist and refuses to drop a function a constraint names.
--
-- ## The contract of a ledger function
--
--   <function>(p_tenant_id uuid, p_account_id uuid, p_contact_ref text)
--     RETURNS boolean
--
-- the one Telegram's has had since `sql/972`. `true`: this contact has an
-- opt-out in force. `false`: it has none, or the contact is not one of this
-- ledger's (every ledger is asked about every linked contact). Never NULL. It
-- is STABLE and SECURITY DEFINER, pins a `search_path` that ends in `pg_temp`,
-- belongs to an owner that is neither a superuser nor BYPASSRLS, and is
-- executable by `awcms_app` and `awcms_worker` and not by PUBLIC.
-- `security:readiness` checks all of that and the exact shape of every
-- constraint, and asks every ledger once about a contact that cannot exist. The
-- function compares its tenant argument with the session tenant itself;
-- no catalogue check can prove that, so it is reviewed.
--
-- Only the owner of the domain (the role that runs the migrations) can add or
-- drop a constraint. The constraints run with the rights of whoever casts, so a
-- ledger can never make a caller run something it could not already run.
--
-- ## What happens when a ledger does not answer
--
--   * NULL breaks the contract and HOLDS the cadence: `IS FALSE` is not true.
--   * An error inside a ledger is an error of the caller. No task is created and
--     no notice is sent; the lead event is retried and can be replayed. That
--     includes a check violation the ledger itself raises: the handler below
--     reads WHICH type was violated and re-raises everything but this domain.
--   * NO constraint at all would answer "not opted out" for everyone. This file
--     adds one, so that state means damage: it raises
--     `CRM_FOLLOW_UP_CONSENT_LEDGER_UNUSABLE`.
--
-- A lead without a linked contact asks no ledger and is not affected.
--
-- ## What does not change
--
-- The function `awcms_crm_follow_up_contact_opted_out(tenant, lead)` keeps its
-- name, its signature and its rule (an actively linked contact, evidence
-- neither revoked nor erased), so its callers (the creation guard, the dispatch
-- re-check, the stop predicate and the insert guard) are untouched. With
-- Telegram's constraint alone it gives the answers it gave before.
--
-- ## Rollback
--
-- A forward migration that restores the `sql/972` body of
-- `awcms_crm_follow_up_contact_opted_out`; the domain can stay unused. It ships
-- in ONE release with the removal of `checkConsentLedgers` from
-- `security:readiness`: that check requires the hold to go through the domain,
-- so it is critical after a rollback that leaves it in place.

CREATE TYPE awcms_crm_follow_up_linked_contact AS (
  tenant_id uuid,
  account_id uuid,
  contact_ref text
);

CREATE DOMAIN awcms_crm_follow_up_contactable
  AS awcms_crm_follow_up_linked_contact;

ALTER DOMAIN awcms_crm_follow_up_contactable
  ADD CONSTRAINT telegram_engagement CHECK (
    awcms_telegram_engagement_contact_opted_out(
      (VALUE).tenant_id, (VALUE).account_id, (VALUE).contact_ref) IS FALSE);

-- Does ANY registered ledger say this contact has an opt-out in force?
CREATE OR REPLACE FUNCTION awcms_crm_follow_up_any_ledger_opted_out(
  p_tenant_id uuid,
  p_account_id uuid,
  p_contact_ref text
)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_schema text;
  v_type text;
  v_constraint text;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
     WHERE con.contypid = 'public.awcms_crm_follow_up_contactable'::regtype
       AND con.contype = 'c'
  ) THEN
    RAISE EXCEPTION
      'awcms_crm_follow_up: CRM_FOLLOW_UP_CONSENT_LEDGER_UNUSABLE (no ledger is registered)'
      USING ERRCODE = '55000';
  END IF;

  PERFORM ROW(p_tenant_id, p_account_id, p_contact_ref)
    ::public.awcms_crm_follow_up_linked_contact
    ::public.awcms_crm_follow_up_contactable;

  RETURN false;
EXCEPTION WHEN check_violation THEN
  GET STACKED DIAGNOSTICS
    v_schema = SCHEMA_NAME,
    v_type = PG_DATATYPE_NAME,
    v_constraint = CONSTRAINT_NAME;

  IF v_schema = 'public'
     AND v_type = 'awcms_crm_follow_up_contactable'
     AND EXISTS (
       SELECT 1 FROM pg_constraint con
        WHERE con.contypid = 'public.awcms_crm_follow_up_contactable'::regtype
          AND con.contype = 'c'
          AND con.conname = v_constraint
     ) THEN
    RETURN true;
  END IF;

  RAISE;
END;
$function$;

REVOKE ALL ON FUNCTION awcms_crm_follow_up_any_ledger_opted_out(uuid, uuid, text)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION awcms_crm_follow_up_any_ledger_opted_out(uuid, uuid, text)
  TO awcms_app, awcms_worker;

-- The `sql/972` body with ONE change: the last condition asks every registered
-- ledger, where it named Telegram's.
CREATE OR REPLACE FUNCTION awcms_crm_follow_up_contact_opted_out(
  p_tenant_id uuid,
  p_lead_id uuid
)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = public, pg_temp
AS $function$
  SELECT EXISTS (
    SELECT 1
      FROM awcms_contact_link_evidence ev
     WHERE ev.tenant_id = p_tenant_id
       AND ev.lead_id = p_lead_id
       AND ev.revoked_at IS NULL
       AND ev.erased_at IS NULL
       AND ev.contact_ref IS NOT NULL
       AND awcms_crm_follow_up_any_ledger_opted_out(
             p_tenant_id, ev.channel_account_id, ev.contact_ref)
  )
$function$;

COMMENT ON DOMAIN awcms_crm_follow_up_contactable IS
  'Issue #2325 / ADR-0187 -- a linked contact that no consent ledger has an opt-out for. One CHECK constraint per ledger, named after the module that owns it and added by that module''s own migration. Never the type of a column.';

COMMENT ON FUNCTION awcms_crm_follow_up_contact_opted_out(uuid, uuid) IS
  'Issue #1485 / #2325 / ADR-0187 -- does ANY actively linked contact of the lead have an opt-out in force in ANY registered consent ledger? Fails when a ledger fails. Called by the creation guard, the dispatch re-check, the stop predicate and the task insert guard.';
