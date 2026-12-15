-- Issue #1943 — an enabled website intake rule restarts its activation instant
-- when the values it creates leads under change.
--
-- `awcms_crm_lead_website_intake` (sql/720) turns a submission into a lead only
-- if it was RECEIVED AFTER the rule's `enabled_at`. Until now `enabled_at` moved
-- only on a disabled -> enabled transition, so editing the legal basis, the
-- kinds or the pipeline of a rule that stayed ON left `enabled_at` untouched:
-- submissions received (and still pending in the event backlog) under the OLD
-- values were then processed under the NEW ones, a legal basis the data subject
-- was never shown. The rule is the controller's statement of basis; a changed
-- statement applies to submissions received after it.
--
-- The restart lives in the existing BEFORE trigger, not in the application: the
-- database already owns the stamp (a client value is overwritten), so a writer
-- that forgets, or a second writer, cannot skip it. The kinds compare as sets
-- (order is not a change). The trigger function is replaced in place (the
-- trigger and its binding are unchanged); sql/720 is not edited. No table,
-- policy or grant changes, so RLS FORCE and the role grants of sql/720 stand.

CREATE OR REPLACE FUNCTION awcms_crm_lead_intake_rules_enabled_at_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $function$
BEGIN
  IF NEW.enabled THEN
    IF TG_OP = 'INSERT' OR NOT OLD.enabled THEN
      NEW.enabled_at := now();
    ELSIF NEW.legal_basis IS DISTINCT FROM OLD.legal_basis
       OR NEW.pipeline_id IS DISTINCT FROM OLD.pipeline_id
       OR (SELECT COALESCE(array_agg(k ORDER BY k), ARRAY[]::text[]) FROM unnest(NEW.kinds) AS k)
          IS DISTINCT FROM
          (SELECT COALESCE(array_agg(k ORDER BY k), ARRAY[]::text[]) FROM unnest(OLD.kinds) AS k)
    THEN
      NEW.enabled_at := now();
    ELSE
      NEW.enabled_at := OLD.enabled_at;
    END IF;
  ELSE
    NEW.enabled_at := NULL;
  END IF;

  RETURN NEW;
END;
$function$;
