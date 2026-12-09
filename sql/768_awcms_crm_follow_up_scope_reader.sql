-- crm_follow_up -- the dispatcher's `scope_lost` re-check (Issue #1877, ADR-0183
-- section 2 and Owner decision 6): a staff notice is never handed to the e-mail
-- outbox for a recipient who no longer covers the business scope of the task's
-- pipeline. Forward-only; `sql/750` already widened the `settle_reason` CHECK
-- with `scope_lost`, so this migration adds no CHECK.
--
-- ## Why a definer function, and not table GRANTs to `awcms_worker`
--
-- `crm-follow-up:dispatch` runs as `awcms_worker`. The question "does this
-- person still cover this pipeline's scope" reads three things the worker holds
-- nothing on: the pipeline catalogue (`awcms_crm_pipelines`, where the scope
-- lives), the office tree (`awcms_offices`, for the ancestors of the scope) and
-- the person's business-scope assignments (the worker may SELECT the
-- assignments since sql/027 but must not be handed a wider reading). So the
-- worker reads exactly ONE boolean through one narrow function, the `sql/285`
-- pattern and its four safeguards (`sql/048` / `sql/119` / `sql/124`):
--
--   1. the function is owned by a dedicated NOLOGIN, memberless role
--      (`awcms_crm_follow_up_scope_reader`) that holds only the column-scoped
--      SELECTs the body uses and nothing else, no payroll or any other relation
--      (`payroll:catalog-boundary:check` refuses a SECURITY DEFINER function
--      owned by a role that can reach one);
--   2. it adds NO policy: the owner is subject to FORCE RLS on every table it
--      reads, and the function ALSO refuses a tenant argument that differs from
--      the session's `app.current_tenant_id` (SQLSTATE 42501);
--   3. it takes ids and an instant, never a status or a text value a caller
--      could cause to be written, and it WRITES NOTHING (STABLE, a boolean out);
--   4. EXECUTE is revoked from PUBLIC and granted to `awcms_worker` alone.
--
-- ## What the function answers
--
-- It mirrors, in SQL, the reading the omnichannel inbox makes of its assignees
-- (`assigneeEligibility`, ADR-0160 section 3) and ADR-0181's definitions, because
-- a dispatcher has no session and so cannot call the chokepoint:
--
--   * a person with NO active, non-tenant assignment that has not ENDED is
--     treated as tenant-wide: covered (nothing is suppressed for them);
--   * otherwise (CONFINED: any such assignment, including one that has not
--     STARTED yet, fail-closed) the person covers the pipeline only if the
--     pipeline has a scope of type `office`, that office is LIVE (not
--     soft-deleted, active) whose chain of live ancestors and whose subtree
--     have no cycle, are at most 64 deep and hold at most 5000 offices together
--     (the hierarchy adapter's own refusals), and the person holds an active,
--     STARTED, not-ended
--     assignment on that office or on one of its ancestors (holding an office
--     covers the offices under it; `ancestor` coverage never goes the other way);
--   * a TENANT-WIDE pipeline (no scope), a scope of another type (the one
--     hierarchy this base resolves is the office tree), an unknown pipeline
--     (`NULL`: the lead is gone) and an unresolvable office all answer NOT
--     covered for a confined person: a confined person is never mailed about a
--     task they could not open.
--
-- What it does NOT evaluate, and says so: the person's ABAC `deny` policies and
-- their scoped GRANTS (a scope held by a grant rather than an assignment); both
-- need their session. The chokepoint still applies them on every request the
-- person makes, so the worst case of this reading is a notice suppressed for a
-- person who can still open the task, never a task shown to the wrong person.
-- `tests/integration/crm-follow-up-scope-lost.integration.test.ts` compares this
-- function with the real hierarchy adapter on office trees, so the two cannot
-- drift unseen.
--
-- Applied migrations are immutable; this file is new. The role is created only
-- if absent, the function is CREATE OR REPLACE, the GRANTs are repeatable.

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = 'awcms_crm_follow_up_scope_reader'
  ) THEN
    CREATE ROLE awcms_crm_follow_up_scope_reader
      NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
END
$$;

GRANT USAGE ON SCHEMA public TO awcms_crm_follow_up_scope_reader;
GRANT SELECT (tenant_id, id, scope_type, scope_id)
  ON awcms_crm_pipelines TO awcms_crm_follow_up_scope_reader;
GRANT SELECT (tenant_id, id, parent_office_id, status, deleted_at)
  ON awcms_offices TO awcms_crm_follow_up_scope_reader;
GRANT SELECT (tenant_id, tenant_user_id, scope_type, scope_id, status,
              effective_from, effective_to)
  ON awcms_business_scope_assignments TO awcms_crm_follow_up_scope_reader;

CREATE OR REPLACE FUNCTION awcms_crm_follow_up_recipient_covers_pipeline(
  p_tenant_id uuid,
  p_pipeline_id uuid,
  p_tenant_user_id uuid,
  p_now timestamptz
)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_context text := nullif(current_setting('app.current_tenant_id', true), '');
  v_scope_type text;
  v_scope_id uuid;
  v_confined boolean;
  v_refused boolean;
  v_covered boolean;
  v_ancestors integer;
  v_descendants integer;
  v_down_refused boolean;
BEGIN
  IF p_tenant_id IS NULL
     OR p_tenant_user_id IS NULL
     OR p_now IS NULL
     OR v_context IS NULL
     OR p_tenant_id IS DISTINCT FROM v_context::uuid THEN
    RAISE EXCEPTION
      'awcms_crm_follow_up_recipient_covers_pipeline: the tenant argument must match the session tenant context'
      USING ERRCODE = '42501';
  END IF;

  -- CONFINED: any active, non-tenant assignment that has not ENDED, including
  -- one that has not STARTED yet (every reader of this answer reads "confined"
  -- as "show less", so the uncertain side is confined).
  SELECT EXISTS (
    SELECT 1 FROM awcms_business_scope_assignments a
     WHERE a.tenant_id = p_tenant_id
       AND a.tenant_user_id = p_tenant_user_id
       AND a.status = 'active'
       AND a.scope_type <> 'tenant'
       AND (a.effective_to IS NULL OR a.effective_to > p_now)
  ) INTO v_confined;

  IF NOT v_confined THEN
    RETURN true;
  END IF;

  IF p_pipeline_id IS NULL THEN
    RETURN false;
  END IF;

  SELECT p.scope_type, p.scope_id
    INTO v_scope_type, v_scope_id
    FROM awcms_crm_pipelines p
   WHERE p.tenant_id = p_tenant_id
     AND p.id = p_pipeline_id;

  -- No row, a tenant-wide pipeline, or a scope of a type nothing here resolves.
  IF NOT FOUND
     OR v_scope_type IS DISTINCT FROM 'office'
     OR v_scope_id IS NULL THEN
    RETURN false;
  END IF;

  -- The chain: the office itself (it must be live) and its LIVE ancestors, each
  -- step joining only live same-tenant rows, a path array to see a cycle, and a
  -- depth cap that REFUSES rather than truncates (the hierarchy adapter's own
  -- rules, `office-scope-hierarchy-port-adapter.ts`).
  WITH RECURSIVE chain AS (
    SELECT o.id, o.parent_office_id, 0 AS depth, ARRAY[o.id] AS path,
           false AS cycle
      FROM awcms_offices o
     WHERE o.tenant_id = p_tenant_id
       AND o.id = v_scope_id
       AND o.deleted_at IS NULL
       AND o.status = 'active'
    UNION ALL
    SELECT parent.id, parent.parent_office_id, chain.depth + 1,
           chain.path || parent.id, parent.id = ANY (chain.path)
      FROM chain
      JOIN awcms_offices parent
        ON parent.id = chain.parent_office_id
       AND parent.tenant_id = p_tenant_id
       AND parent.deleted_at IS NULL
       AND parent.status = 'active'
     WHERE chain.cycle = false
       AND chain.depth <= 64
  )
  SELECT
    COALESCE(bool_or(chain.cycle OR chain.depth > 64), false),
    count(*) FILTER (WHERE chain.depth > 0),
    COALESCE(bool_or(EXISTS (
      SELECT 1 FROM awcms_business_scope_assignments a
       WHERE a.tenant_id = p_tenant_id
         AND a.tenant_user_id = p_tenant_user_id
         AND a.status = 'active'
         AND a.scope_type = 'office'
         AND a.scope_id = chain.id
         AND a.effective_from <= p_now
         AND (a.effective_to IS NULL OR a.effective_to > p_now)
    )), false)
    INTO v_refused, v_ancestors, v_covered
    FROM chain;

  IF v_refused OR NOT v_covered THEN
    RETURN false;
  END IF;

  -- The adapter resolves a scope only when its SUBTREE is as well-formed as its
  -- chain: no cycle, no deeper than the cap, and (ancestors + descendants) within
  -- the result cap of 5000, so a covered answer is never computed from part of a
  -- graph the adapter would have refused. The walk is stopped as soon as the cap
  -- is exceeded.
  WITH RECURSIVE subtree AS (
    SELECT o.id, 0 AS depth, ARRAY[o.id] AS path, false AS cycle
      FROM awcms_offices o
     WHERE o.tenant_id = p_tenant_id
       AND o.id = v_scope_id
       AND o.deleted_at IS NULL
       AND o.status = 'active'
    UNION ALL
    SELECT child.id, subtree.depth + 1, subtree.path || child.id,
           child.id = ANY (subtree.path)
      FROM subtree
      JOIN awcms_offices child
        ON child.parent_office_id = subtree.id
       AND child.tenant_id = p_tenant_id
       AND child.deleted_at IS NULL
       AND child.status = 'active'
     WHERE subtree.cycle = false
       AND subtree.depth <= 64
  )
  SELECT COALESCE(bool_or(d.cycle OR d.depth > 64), false), count(*)
    INTO v_down_refused, v_descendants
    FROM (SELECT s.cycle, s.depth FROM subtree s WHERE s.depth > 0 LIMIT 5001) d;

  RETURN NOT v_down_refused AND (v_ancestors + v_descendants) <= 5000;
END;
$function$;

REVOKE ALL ON FUNCTION awcms_crm_follow_up_recipient_covers_pipeline(uuid, uuid, uuid, timestamptz)
  FROM PUBLIC;

-- Reassign so SECURITY DEFINER really runs as that role (needs SUPERUSER at
-- migration time, an invariant this repository already demands).
ALTER FUNCTION awcms_crm_follow_up_recipient_covers_pipeline(uuid, uuid, uuid, timestamptz)
  OWNER TO awcms_crm_follow_up_scope_reader;

GRANT EXECUTE
  ON FUNCTION awcms_crm_follow_up_recipient_covers_pipeline(uuid, uuid, uuid, timestamptz)
  TO awcms_worker;

COMMENT ON FUNCTION awcms_crm_follow_up_recipient_covers_pipeline(uuid, uuid, uuid, timestamptz) IS
  'Issue #1877 / ADR-0183 section 2 -- does this recipient still cover the business scope of the task''s pipeline? A person with no active non-tenant assignment is tenant-wide (covered); a confined person covers only a pipeline whose office scope is live and which they hold, or an ancestor of, through an active STARTED assignment; a tenant-wide pipeline, an unknown pipeline and any other scope type answer false. Reads one boolean out of the pipeline catalogue, the office tree and the assignments; writes nothing. Narrow SECURITY DEFINER, owner awcms_crm_follow_up_scope_reader; tenant argument must equal the session context; EXECUTE restricted to awcms_worker. Does not evaluate ABAC deny or scoped grants (needs a session).';
