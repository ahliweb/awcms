-- #1919 (hardening found by the independent audit of PR #1917, LOW-2). The
-- document INSERT guard of sql/174 refused a document born in any status but
-- `draft` and looked at nothing else, so `approval_instance_id` could carry ANY
-- uuid on a new draft (there is no foreign key to the workflow engine, by design:
-- the instance is validated at the one transition that binds it, sql/300). A
-- runtime session could therefore pin an arbitrary workflow instance of its
-- tenant to a draft it never submits: a row that "names" the instance, so every
-- reader that asks "is this instance still referenced?" (a purge, ADR-0185)
-- keeps it forever (a retention denial of service, fail-closed but permanent),
-- and a draft INSERT that has not committed yet pins nothing at all.
--
-- A draft is now born UNBOUND: `approval_instance_id IS NULL` and
-- `approval_status = 'not_required'` (the column default; any other status
-- already needs an instance through the CHECK of sql/174, so it is refused for
-- the same reason). The instance is bound only by the `draft -> submitted`
-- transition, which sql/300 validates (same tenant, `procurement_document`, THIS
-- document, requested by the submitter, status agreeing with `approval_status`).
-- The application never inserts a draft with either column (it relies on the
-- defaults), so no code path changes; the UPDATE guard already refuses to move
-- either column on `draft -> draft`.
--
-- Rows already carrying a stray instance are NOT rewritten here: the UPDATE
-- guard (rightly) forbids it, and the only way such a row ever leaves `draft` is
-- a submit that must re-bind an instance that passes the sql/300 checks.
--
-- Only the function is replaced; the trigger (sql/174) keeps pointing at it. The
-- `search_path` pin of sql/296 is kept (CREATE OR REPLACE would drop it
-- otherwise).

CREATE OR REPLACE FUNCTION awcms_procurement_guard_document_insert()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF NEW.status <> 'draft' THEN
    RAISE EXCEPTION
      'awcms_procurement: a document is created as draft, not %', NEW.status
      USING ERRCODE = '55000';
  END IF;

  IF NEW.approval_instance_id IS NOT NULL
     OR NEW.approval_status <> 'not_required' THEN
    RAISE EXCEPTION
      'awcms_procurement: PROCUREMENT_APPROVAL_BAD_WORKFLOW: a draft is created without an approval binding; the workflow instance is bound at submit'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;
