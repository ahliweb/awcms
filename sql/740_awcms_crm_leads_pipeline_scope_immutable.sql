-- crm_leads -- a pipeline's business scope is immutable once a lead references
-- it (Issue #1739, ADR-0181 section 1). Forward-only: `sql/342`/`sql/344` are
-- applied and are NOT edited.
--
-- ## Why
--
-- A lead has no scope of its own: ADR-0181 reads its scope from
-- `awcms_crm_pipelines.(scope_type, scope_id)` of its pipeline, and that scope
-- is what confines the lead to a brand or an office. The lead's pipeline id is
-- already immutable (`sql/344`, trigger (6)); the pipeline's scope was not. No
-- code path updates it, but the database did not refuse an UPDATE, so "the lead
-- belongs to scope A" was only as stable as a column nobody guarded. A scope
-- that silently moved would re-home every lead of the pipeline to a scope whose
-- holders were never granted them, and (in the other direction) would lock the
-- previous holders out without any record.
--
-- ## What
--
-- After the first lead references a pipeline, `scope_type` and `scope_id` can no
-- longer change, for EVERY role including the table owner (a trigger, unlike a
-- REVOKE, binds the owner). While no lead references it a pipeline's scope can
-- still be corrected. Moving a pipeline's leads to another scope is a new
-- pipeline and an explicit stage migration, which is audited; it is not an
-- UPDATE of a column.
--
-- ## Why the lock is already held
--
-- A BEFORE UPDATE row trigger runs AFTER PostgreSQL took the row's exclusive
-- tuple lock, and `createLead` takes the same row `FOR SHARE` first. So an
-- UPDATE of the scope waits for an in-flight intake to commit, and the EXISTS
-- below (a fresh statement snapshot in READ COMMITTED) then sees that lead.
-- Nothing here needs an advisory lock.
--
-- ## RLS
--
-- The function runs as the invoker. Both tables carry the same FORCE tenant
-- policy, so a role that can see the pipeline row to update it sees that
-- tenant's leads too; a role that cannot (no tenant context) updates nothing.
CREATE OR REPLACE FUNCTION awcms_crm_pipeline_scope_immutable_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $function$
BEGIN
  IF NEW.scope_type IS NOT DISTINCT FROM OLD.scope_type
     AND NEW.scope_id IS NOT DISTINCT FROM OLD.scope_id THEN
    RETURN NEW;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM awcms_crm_leads
    WHERE tenant_id = OLD.tenant_id
      AND pipeline_id = OLD.id
  ) THEN
    RAISE EXCEPTION 'the business scope of a pipeline that has leads is immutable; publish a new pipeline and migrate the leads instead'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$function$;

CREATE TRIGGER awcms_crm_pipelines_scope_immutable
  BEFORE UPDATE OF scope_type, scope_id ON awcms_crm_pipelines
  FOR EACH ROW EXECUTE FUNCTION awcms_crm_pipeline_scope_immutable_guard();
