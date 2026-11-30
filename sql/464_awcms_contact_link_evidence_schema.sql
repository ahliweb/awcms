-- contact_link_evidence -- the shared evidence that a platform contact was
-- linked to a CRM person (Issue #1500, owner decision K19.9; ADR-0148 section 6
-- and invariant I7, ADR-0152 section 6).
--
-- A platform-scoped contact (a chat id, a page-scoped user id, a phone number
-- on one channel account) is NEVER joined to a CRM person without a recorded,
-- deterministic reason. This table is that record, owned by `crm_leads`, written
-- by one audited path, so every channel links through the same door and no link
-- exists without evidence.
--
-- ## The CLOSED method list
--
--   first_party_form              the customer typed the identifier on a
--                                 first-party form
--   reply_to_addressed_message    the customer replied to a message addressed to
--                                 a number they gave
--
-- Those two, and only those, are the deterministic methods ADR-0148 section 6
-- names. The CHECK below is the database's refusal of a third; the service
-- refuses it earlier, and `tests/contact-link-evidence-contract.test.ts` pins
-- the list so that adding a value fails a test until ADR-0148 section 6 is
-- amended. Probabilistic, fuzzy, cross-platform or enrichment-based matching is
-- not admitted, and a username, a display name, a forward or a follow is never
-- evidence.
--
-- ## What a row holds, and what it never holds
--
-- Only opaque references: the channel account (the SAME opaque reference
-- `awcms_crm_lead_source_touches` keeps, deliberately not a foreign key so the
-- lead module works with `channel_accounts` off, ADR-0153 L12), the contact's
-- OPAQUE platform reference (an adapter hands over its own contact row id,
-- never a raw provider id, a phone number or an e-mail), and the OPAQUE
-- provenance reference (the form submission or the outbound message the
-- customer answered). No free text, no message content, no name.
--
-- ## Lifecycle: revoke, never delete
--
-- A link is revoked in place (soft): `revoked_at`, `revoked_by` and a CLOSED
-- reason code. Nothing deletes a row (no DELETE grant, and the guard trigger
-- below also binds the table owner). The guard allows exactly two changes after
-- insert: stamping the revocation ONCE, and the erasure of `contact_ref` when
-- the CRM person is anonymised (the row survives as evidence that a link
-- existed and how, but no longer names the contact: `contact_ref IS NULL` if and
-- only if `erased_at IS NOT NULL`, and erasure always revokes first).
--
-- ## One LIVE link per contact
--
-- A contact is linked to at most one person at a time per channel account
-- (partial unique index over live rows). Re-pointing a contact is a revoke
-- followed by a new link, which keeps both facts.

CREATE TABLE IF NOT EXISTS awcms_contact_link_evidence (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES awcms_tenants (id),
  -- The CRM person: a lead of this tenant.
  lead_id uuid NOT NULL,
  -- Opaque reference to a channel_accounts account (#1140). Not a foreign key.
  channel_account_id uuid NOT NULL,
  -- The adapter's OPAQUE platform contact reference. NULL only after erasure.
  contact_ref text,
  method text NOT NULL,
  -- Opaque reference to what proves the method (the form submission, the
  -- message the customer replied to).
  provenance_ref text NOT NULL,
  -- When the customer did the thing that proves the link.
  occurred_at timestamptz NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  recorded_by uuid NOT NULL,
  revoked_at timestamptz,
  revoked_by uuid,
  revoke_reason text,
  erased_at timestamptz,
  CONSTRAINT awcms_contact_link_evidence_tenant_id_key UNIQUE (tenant_id, id),
  CONSTRAINT awcms_contact_link_evidence_lead_fk
    FOREIGN KEY (tenant_id, lead_id)
    REFERENCES awcms_crm_leads (tenant_id, id),
  CONSTRAINT awcms_contact_link_evidence_recorded_by_fk
    FOREIGN KEY (tenant_id, recorded_by)
    REFERENCES awcms_tenant_users (tenant_id, id),
  CONSTRAINT awcms_contact_link_evidence_revoked_by_fk
    FOREIGN KEY (tenant_id, revoked_by)
    REFERENCES awcms_tenant_users (tenant_id, id),
  CONSTRAINT awcms_contact_link_evidence_method_check
    CHECK (method IN ('first_party_form', 'reply_to_addressed_message')),
  CONSTRAINT awcms_contact_link_evidence_contact_ref_check
    CHECK (contact_ref IS NULL OR contact_ref ~ '^[A-Za-z0-9._:-]{1,128}$'),
  CONSTRAINT awcms_contact_link_evidence_provenance_ref_check
    CHECK (provenance_ref ~ '^[A-Za-z0-9._:-]{1,128}$'),
  CONSTRAINT awcms_contact_link_evidence_erasure_check
    CHECK ((contact_ref IS NULL) = (erased_at IS NOT NULL)),
  CONSTRAINT awcms_contact_link_evidence_erased_revoked_check
    CHECK (erased_at IS NULL OR revoked_at IS NOT NULL),
  CONSTRAINT awcms_contact_link_evidence_revocation_check
    CHECK (
      (revoked_at IS NULL) = (revoked_by IS NULL)
      AND (revoked_at IS NULL) = (revoke_reason IS NULL)
    ),
  CONSTRAINT awcms_contact_link_evidence_revoke_reason_check
    CHECK (
      revoke_reason IS NULL
      OR revoke_reason IN (
        'wrong_person', 'customer_request', 'no_longer_valid', 'lead_anonymized'
      )
    ),
  -- The clock of the proof cannot be in the future (five minutes of skew).
  CONSTRAINT awcms_contact_link_evidence_occurred_check
    CHECK (occurred_at <= recorded_at + interval '5 minutes')
);

-- A contact is linked to at most one person at a time per channel account.
CREATE UNIQUE INDEX IF NOT EXISTS awcms_contact_link_evidence_live_contact_key
  ON awcms_contact_link_evidence (tenant_id, channel_account_id, contact_ref)
  WHERE revoked_at IS NULL;

-- The admin list (newest first) and its keyset cursor.
CREATE INDEX IF NOT EXISTS awcms_contact_link_evidence_list_idx
  ON awcms_contact_link_evidence (tenant_id, recorded_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS awcms_contact_link_evidence_lead_idx
  ON awcms_contact_link_evidence (tenant_id, lead_id, recorded_at DESC);

CREATE INDEX IF NOT EXISTS awcms_contact_link_evidence_recorded_by_idx
  ON awcms_contact_link_evidence (tenant_id, recorded_by);

CREATE INDEX IF NOT EXISTS awcms_contact_link_evidence_revoked_by_idx
  ON awcms_contact_link_evidence (tenant_id, revoked_by)
  WHERE revoked_by IS NOT NULL;

-- ---------------------------------------------------------------------------
-- RLS FORCE, standard tenant isolation. The runtime may add rows and stamp a
-- revocation; it never deletes (and the worker reads three metadata columns).
-- ---------------------------------------------------------------------------
ALTER TABLE awcms_contact_link_evidence ENABLE ROW LEVEL SECURITY;
ALTER TABLE awcms_contact_link_evidence FORCE ROW LEVEL SECURITY;

CREATE POLICY awcms_contact_link_evidence_tenant_isolation
  ON awcms_contact_link_evidence
  USING (tenant_id = current_setting('app.current_tenant_id')::uuid)
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id')::uuid);

REVOKE DELETE, TRUNCATE ON awcms_contact_link_evidence FROM awcms_app;
REVOKE ALL ON awcms_contact_link_evidence FROM awcms_worker;
-- The data_lifecycle dry-run snapshot counts rows by (tenant, cursor) for the
-- retained descriptor. Column-only: the worker can read no contact reference,
-- no provenance, no lead, and it holds no write of any kind.
GRANT SELECT (tenant_id, recorded_at) ON awcms_contact_link_evidence TO awcms_worker;

-- ---------------------------------------------------------------------------
-- Integrity guard. A trigger, unlike the REVOKEs above, also binds the table
-- owner (DELETE, UPDATE and, short of a superuser, TRUNCATE). Allowed after insert: stamp the revocation ONCE, and null
-- `contact_ref` (stamping `erased_at`) on a revoked row. Nothing else changes,
-- and nothing is ever deleted.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION awcms_contact_link_evidence_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $function$
BEGIN
  -- A superuser TRUNCATE is an operator act (the integration harness resets
  -- every table this way, and sql/169 removed its own trigger for that reason);
  -- every other role, owner included, is refused.
  IF TG_OP = 'TRUNCATE'
     AND EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = current_user AND rolsuper) THEN
    RETURN NULL;
  END IF;

  IF TG_OP IN ('DELETE', 'TRUNCATE') THEN
    RAISE EXCEPTION 'contact link evidence is never deleted; revoke it instead'
      USING ERRCODE = '23514';
  END IF;

  IF (NEW.id, NEW.tenant_id, NEW.lead_id, NEW.channel_account_id, NEW.method,
      NEW.provenance_ref, NEW.occurred_at, NEW.recorded_at, NEW.recorded_by)
     IS DISTINCT FROM
     (OLD.id, OLD.tenant_id, OLD.lead_id, OLD.channel_account_id, OLD.method,
      OLD.provenance_ref, OLD.occurred_at, OLD.recorded_at, OLD.recorded_by) THEN
    RAISE EXCEPTION 'contact link evidence keeps what was recorded; only a revocation and the erasure of the contact reference may change'
      USING ERRCODE = '23514';
  END IF;

  -- The revocation is stamped ONCE.
  IF OLD.revoked_at IS NOT NULL
     AND (NEW.revoked_at, NEW.revoked_by, NEW.revoke_reason)
         IS DISTINCT FROM (OLD.revoked_at, OLD.revoked_by, OLD.revoke_reason) THEN
    RAISE EXCEPTION 'a revocation is stamped once and never changed'
      USING ERRCODE = '23514';
  END IF;

  -- The contact reference may only be erased (to NULL), never rewritten, and
  -- once erased it stays erased.
  IF NEW.contact_ref IS DISTINCT FROM OLD.contact_ref
     AND (NEW.contact_ref IS NOT NULL OR OLD.contact_ref IS NULL) THEN
    RAISE EXCEPTION 'the contact reference may only be erased, never rewritten'
      USING ERRCODE = '23514';
  END IF;

  IF OLD.erased_at IS NOT NULL AND NEW.erased_at IS DISTINCT FROM OLD.erased_at THEN
    RAISE EXCEPTION 'an erasure is stamped once and never changed'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$function$;

CREATE TRIGGER awcms_contact_link_evidence_guard
  BEFORE UPDATE OR DELETE ON awcms_contact_link_evidence
  FOR EACH ROW EXECUTE FUNCTION awcms_contact_link_evidence_guard();

-- TRUNCATE is a statement, not a row event: a separate statement-level trigger.
-- The REVOKE above stops the runtime role; this one also stops a non-superuser
-- owner (a superuser TRUNCATE stays possible: it is an operator act).
CREATE TRIGGER awcms_contact_link_evidence_no_truncate
  BEFORE TRUNCATE ON awcms_contact_link_evidence
  FOR EACH STATEMENT EXECUTE FUNCTION awcms_contact_link_evidence_guard();

COMMENT ON TABLE awcms_contact_link_evidence IS
  'Issue #1500 / ADR-0148 section 6 -- evidence that a platform contact was linked to a CRM person (a lead): a method from the CLOSED deterministic list, opaque contact and provenance references, who and when, and a soft revocation. No free text, no message content. Never deleted by the runtime; the contact reference is erased when the person is anonymised.';
