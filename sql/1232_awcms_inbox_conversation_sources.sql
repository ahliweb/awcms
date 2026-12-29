-- omnichannel_inbox -- conversation sources another module owns (Issue #2322,
-- ADR-0206). Slice 1: the shape of a conversation row only. Forward-only;
-- `sql/382` and `sql/384` are applied and are NOT edited.
--
-- ## What changes
--
--   1. `source_kind` accepts any source key, not only 'telegram' and
--      'website'. The DATABASE checks the SHAPE; which keys are REGISTERED is
--      code (`ModuleDescriptor.inboxConversationSources`), because a module
--      must be able to add one without a migration that edits this table
--      (ADR-0164). The expression is `INBOX_SOURCE_KEY_PATTERN`
--      (`_shared/inbox-source-contract.ts`).
--   2. `contact_ref`: the contact, apart from the conversation (`source_ref`),
--      so one contact can hold several conversations. Required for a neutral
--      source, NULL for the two built-in channels, whose `source_ref` stays
--      what it was. No existing row changes.
--   3. `contact_ref` is part of the conversation's immutable identity.
--
-- ## What does NOT change
--
-- No grant. `awcms_worker`, which will run the projector, cannot read or write
-- `contact_ref` yet, and nothing projects a neutral source yet. The state
-- provenance trigger of `sql/384` knows the built-in channels only, so the
-- customer state of a neutral row cannot change: it stays 'active' until the
-- projector arrives with its own provenance rule.

ALTER TABLE awcms_inbox_conversations
  ADD COLUMN IF NOT EXISTS contact_ref uuid;

ALTER TABLE awcms_inbox_conversations
  DROP CONSTRAINT IF EXISTS awcms_inbox_conversations_source_kind_check;
ALTER TABLE awcms_inbox_conversations
  ADD CONSTRAINT awcms_inbox_conversations_source_kind_check
  CHECK (source_kind ~ '^[a-z][a-z0-9_]{2,39}$');

-- A Telegram conversation belongs to exactly one bot account and a website
-- submission to none; a neutral source may name the account it arrived on.
ALTER TABLE awcms_inbox_conversations
  DROP CONSTRAINT IF EXISTS awcms_inbox_conversations_account_shape_check;
ALTER TABLE awcms_inbox_conversations
  ADD CONSTRAINT awcms_inbox_conversations_account_shape_check CHECK (
    (source_kind = 'telegram' AND channel_account_id IS NOT NULL)
    OR (source_kind = 'website' AND channel_account_id IS NULL)
    OR source_kind NOT IN ('telegram', 'website')
  );

ALTER TABLE awcms_inbox_conversations
  DROP CONSTRAINT IF EXISTS awcms_inbox_conversations_contact_shape_check;
ALTER TABLE awcms_inbox_conversations
  ADD CONSTRAINT awcms_inbox_conversations_contact_shape_check CHECK (
    (source_kind IN ('telegram', 'website')) = (contact_ref IS NULL)
  );

-- A consent change or an erasure names the contact, not the conversation.
CREATE INDEX IF NOT EXISTS awcms_inbox_conversations_contact_idx
  ON awcms_inbox_conversations (tenant_id, source_kind, contact_ref)
  WHERE contact_ref IS NOT NULL;

COMMENT ON COLUMN awcms_inbox_conversations.contact_ref IS
  'Issue #2322 / ADR-0206 -- the opaque contact of a neutral source, a UUID its module mints at random; NULL for telegram and website. Never a number, a name or a provider id.';

-- The guard of sql/384, with `contact_ref` added to the identity.
CREATE OR REPLACE FUNCTION awcms_inbox_conversations_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $function$
BEGIN
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.source_kind IS DISTINCT FROM OLD.source_kind
     OR NEW.source_ref IS DISTINCT FROM OLD.source_ref
     OR NEW.contact_ref IS DISTINCT FROM OLD.contact_ref
     OR NEW.channel_account_id IS DISTINCT FROM OLD.channel_account_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'an inbox conversation identity is immutable'
      USING ERRCODE = '23514';
  END IF;

  IF OLD.customer_state = 'withdrawn'
     AND NEW.customer_state IS DISTINCT FROM 'withdrawn' THEN
    RAISE EXCEPTION 'a withdrawn inbox conversation is terminal'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.customer_state_sequence < OLD.customer_state_sequence THEN
    RAISE EXCEPTION 'an inbox customer state cannot move back in event order'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$function$;
