-- `hr_payroll`: writing pay rules, and the decision on every finalized run that a
-- back-dated publication affects (Issue #958, PS-07, PS-08; ADR-0201;
-- `docs/awcms/hr-payroll.md` section 7.3). No rate, ceiling, category or
-- regulation is shipped here either.
--
-- ## What the database enforces
--
--   * A version is published by ONE statement: an INSERT into
--     `awcms_hr_payroll_rule_publications`, which names the revision that was read
--     and carries one decision per affected run.
--   * The decisions are EXACTLY the affected runs that are finalized by then: none
--     missing, none too many, none twice. They are compared under the lock that a
--     finalization takes, so a run finalized at the same time is either in the
--     comparison or finalized after the publication.
--   * A decision is `no_correction` or `correct_by_reversal`, with a reason. It is
--     a record: it does not start a reversal. It is never changed or deleted.
--   * The actor of the session is not the author, not the last editor and not a
--     membership that support redeemed (`principal_kind = 'delegated'`, `sql/117`).
--     The guard of the version checks it, below. The application names the actor; a
--     session that sends SQL of its own names whom it likes. An operator who holds an
--     ordinary login of the tenant cannot be told apart: nothing in the schema marks
--     one.
--   * At most 200 rule sets per tenant and 500 versions per set.
--
-- ## What the check of the trigger depth stops, and what it does not
--
-- A version is published, and a decision written, only from inside a trigger. That
-- stops every statement a caller sends to those two tables, also one of their owner. It
-- does not stop a session that sends SQL of its own as the runtime role. Such a session
-- chooses the actor. A trigger on a temporary table also gives it the same depth: it
-- can publish a version without decisions, and write a decision without a publication.
-- No route sends such SQL. Ways to close the second part: see section 7.3.
--
-- ## Why the publication is a table of its own
--
-- The rule tables are outside the payroll family on purpose (`sql/1240`), and a
-- relation outside the family may not read a run or call a family function
-- (`payroll:sql-boundary:check`). So the trigger of the versions cannot look at
-- runs. This table is inside the family, reads the runs, and publishes the version.
-- Who published, and when, is on the version only.
--
-- ## Locks, in this order
--
--   1. The runs that a decision names, in the order of their id, by the foreign key.
--   2. The payroll lock of the tenant, alone (`awcms_hr_payroll_tenant_lock`). A
--      finalization holds it shared.
--   3. The version, then the pay rule lock of the tenant (`sql/1240`).
--
-- A step of a reversal locks the original run before it takes the payroll lock
-- (`sql/1154`). The other way round here would be a deadlock.
--
-- ## Not enforced here
--
-- A run that was calculated or approved before the publication and is finalized
-- after it is not in the list. The change that finalizes runs (Issue #960) has to
-- check that the versions a run used are still in force.

-- 1. The publication of a version ----------------------------------------------
CREATE TABLE IF NOT EXISTS awcms_hr_payroll_rule_publications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES awcms_tenants (id),
  rule_version_id uuid NOT NULL,
  -- The revision of the draft that the publisher read.
  draft_revision integer NOT NULL,
  -- INPUT ONLY: a list of {"run_id", "decision", "reason"}. The trigger writes each
  -- entry to `awcms_hr_payroll_rule_run_decisions` and empties this column, so
  -- one statement carries everything.
  run_decisions jsonb,
  CONSTRAINT awcms_hr_payroll_rule_publications_tenant_id_key UNIQUE (tenant_id, id),
  CONSTRAINT awcms_hr_payroll_rule_publications_version_key
    UNIQUE (tenant_id, rule_version_id),
  CONSTRAINT awcms_hr_payroll_rule_publications_draft_revision_check
    CHECK (draft_revision >= 1),
  CONSTRAINT awcms_hr_payroll_rule_publications_input_check
    CHECK (run_decisions IS NULL),
  CONSTRAINT awcms_hr_payroll_rule_publications_version_fkey
    FOREIGN KEY (tenant_id, rule_version_id)
    REFERENCES awcms_hr_pay_rule_versions (tenant_id, id)
);

-- 2. The decision on each affected run -----------------------------------------
CREATE TABLE IF NOT EXISTS awcms_hr_payroll_rule_run_decisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES awcms_tenants (id),
  rule_version_id uuid NOT NULL,
  run_id uuid NOT NULL,
  correction_decision text NOT NULL,
  -- Why, in the tenant's own words. It must not name a person.
  correction_reason text NOT NULL,
  decided_at timestamptz NOT NULL DEFAULT now(),
  decided_by uuid NOT NULL,
  CONSTRAINT awcms_hr_payroll_rule_run_decisions_tenant_id_key UNIQUE (tenant_id, id),
  CONSTRAINT awcms_hr_payroll_rule_run_decisions_run_key
    UNIQUE (tenant_id, rule_version_id, run_id),
  CONSTRAINT awcms_hr_payroll_rule_run_decisions_decision_check
    CHECK (correction_decision IN ('no_correction', 'correct_by_reversal')),
  CONSTRAINT awcms_hr_payroll_rule_run_decisions_reason_check
    CHECK (char_length(correction_reason) BETWEEN 3 AND 250
           AND correction_reason = btrim(correction_reason)
           AND correction_reason !~ '[[:cntrl:]]'),
  CONSTRAINT awcms_hr_payroll_rule_run_decisions_version_fkey
    FOREIGN KEY (tenant_id, rule_version_id)
    REFERENCES awcms_hr_pay_rule_versions (tenant_id, id),
  CONSTRAINT awcms_hr_payroll_rule_run_decisions_run_fkey
    FOREIGN KEY (tenant_id, run_id)
    REFERENCES awcms_hr_payroll_runs (tenant_id, id),
  CONSTRAINT awcms_hr_payroll_rule_run_decisions_decided_by_fkey
    FOREIGN KEY (tenant_id, decided_by)
    REFERENCES awcms_tenant_users (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS awcms_hr_payroll_rule_run_decisions_run_idx
  ON awcms_hr_payroll_rule_run_decisions (tenant_id, run_id);
CREATE INDEX IF NOT EXISTS awcms_hr_payroll_rule_run_decisions_decided_by_idx
  ON awcms_hr_payroll_rule_run_decisions (tenant_id, decided_by);

-- 3. Row-level security and privileges -----------------------------------------
ALTER TABLE awcms_hr_payroll_rule_publications ENABLE ROW LEVEL SECURITY;
ALTER TABLE awcms_hr_payroll_rule_publications FORCE ROW LEVEL SECURITY;
CREATE POLICY awcms_hr_payroll_rule_publications_tenant_isolation
  ON awcms_hr_payroll_rule_publications
  USING (tenant_id = current_setting('app.current_tenant_id')::uuid)
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id')::uuid);

ALTER TABLE awcms_hr_payroll_rule_run_decisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE awcms_hr_payroll_rule_run_decisions FORCE ROW LEVEL SECURITY;
CREATE POLICY awcms_hr_payroll_rule_run_decisions_tenant_isolation
  ON awcms_hr_payroll_rule_run_decisions
  USING (tenant_id = current_setting('app.current_tenant_id')::uuid)
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id')::uuid);

-- Written once and read. The guard below refuses a decision that does not come
-- from a publication, although the application holds the INSERT it needs for one.
REVOKE UPDATE, DELETE, TRUNCATE ON awcms_hr_payroll_rule_publications FROM awcms_app;
REVOKE UPDATE, DELETE, TRUNCATE ON awcms_hr_payroll_rule_run_decisions FROM awcms_app;
REVOKE ALL ON awcms_hr_payroll_rule_publications FROM awcms_worker;
REVOKE ALL ON awcms_hr_payroll_rule_run_decisions FROM awcms_worker;

-- What the routes need. The columns are held by the guard triggers, as for every
-- table of this module. No UPDATE of a set and no DELETE of anything.
GRANT INSERT ON awcms_hr_pay_rule_sets TO awcms_app;
GRANT INSERT, UPDATE ON awcms_hr_pay_rule_versions TO awcms_app;

-- 4. Functions of the publication ----------------------------------------------
-- The runs that a version of a set with this selection basis affects from `p_from`
-- on: finalized or paid, not reversed, whose period has its last day that counts on or
-- after that date.
--
-- The end of the version is NOT asked. No earlier version comes back when one ends, so
-- a version with an end also leaves every later period without a rule.
--
-- Which day counts last depends on what selects a version:
--   * `work_period`: the last day of the period.
--   * `due_date`: the later of that day and the pay date, because a run of an earlier
--     period can be paid after the start of the version.
--   * `contribution_month`, and anything unknown: the last day of the month of that
--     later day. The version has to hold for the whole month, and which month a run
--     belongs to is not recorded yet (Issue #960), so the latest one it can be counts.
--
-- The test is on the PERIOD and not on whether a line used the rule set. A set that
-- is new, or that a run failed to use, leaves no trace in the lines, and exactly
-- those runs may have been wrong. So the list is wider than the runs whose amounts
-- change, and `no_correction` is the answer for the rest.
--
-- A reversal is left out: its original is already `reversed`, and a reversal is
-- never reversed itself.
CREATE OR REPLACE FUNCTION awcms_hr_payroll_rule_affected_runs(
  p_tenant uuid, p_basis text, p_from date
)
RETURNS TABLE (run_id uuid, period_id uuid, run_status text)
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $awcms_hr_payroll$
BEGIN
  RETURN QUERY
    SELECT r.id, r.period_id, r.status
      FROM awcms_hr_payroll_runs r
      JOIN awcms_hr_payroll_periods p
        ON p.tenant_id = r.tenant_id AND p.id = r.period_id
     WHERE r.tenant_id = p_tenant
       AND r.status IN ('finalized', 'paid')
       AND r.kind <> 'reversal'
       AND p_from <= CASE p_basis
             WHEN 'work_period' THEN p.ends_on
             WHEN 'due_date' THEN GREATEST(p.ends_on, p.pay_date)
             ELSE (date_trunc('month', GREATEST(p.ends_on, p.pay_date)::timestamp)
                   + interval '1 month')::date - 1
           END;
END;
$awcms_hr_payroll$;

CREATE OR REPLACE FUNCTION awcms_hr_payroll_rule_run_decisions_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $awcms_hr_payroll$
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION
      'awcms_hr_payroll_rule_run_decisions: a decision is never changed or deleted (Issue #958)'
      USING ERRCODE = '55000';
  END IF;

  -- Depth 1 is a statement of a caller; the publication writes from its trigger.
  IF pg_trigger_depth() < 2 THEN
    RAISE EXCEPTION
      'awcms_hr_payroll_rule_run_decisions: a decision is written by a publication only (Issue #958)'
      USING ERRCODE = '55000';
  END IF;

  IF NEW.decided_by IS NOT NULL THEN
    RAISE EXCEPTION
      'awcms_hr_payroll_rule_run_decisions: a stamp is written by the database only (Issue #958)'
      USING ERRCODE = '55000';
  END IF;

  -- An id of the caller could already exist. The publication inserts without ON
  -- CONFLICT, so a run that is named twice is an error and not a row left out.
  NEW.id := gen_random_uuid();
  NEW.decided_by := awcms_hr_payroll_actor(NEW.tenant_id);
  NEW.decided_at := clock_timestamp();

  RETURN NEW;
END;
$awcms_hr_payroll$;

CREATE OR REPLACE FUNCTION awcms_hr_payroll_rule_publications_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $awcms_hr_payroll$
DECLARE
  v_version awcms_hr_pay_rule_versions%ROWTYPE;
  v_basis text;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION
      'awcms_hr_payroll_rule_publications: a publication is never changed or deleted (Issue #958)'
      USING ERRCODE = '55000';
  END IF;

  IF NEW.run_decisions IS NULL OR jsonb_typeof(NEW.run_decisions) <> 'array' THEN
    RAISE EXCEPTION
      'awcms_hr_payroll_rule_publications: a publication carries a list of decisions, empty when no run is affected (Issue #958)'
      USING ERRCODE = '23514';
  END IF;

  PERFORM awcms_hr_payroll_actor(NEW.tenant_id);

  -- This trigger publishes the version BEFORE its own row is stored, so the row must
  -- not be left out by ON CONFLICT DO NOTHING. An id of the caller could already exist;
  -- a version that has a publication is refused below, because it is no draft. Every
  -- other key of the row holds this id.
  NEW.id := gen_random_uuid();

  -- First the runs, in one order, by the foreign key: see "Locks" above.
  INSERT INTO awcms_hr_payroll_rule_run_decisions
    (tenant_id, rule_version_id, run_id, correction_decision, correction_reason)
  SELECT NEW.tenant_id, NEW.rule_version_id, d.run_id, d.decision, d.reason
    FROM jsonb_to_recordset(NEW.run_decisions)
      AS d(run_id uuid, decision text, reason text)
   ORDER BY d.run_id;

  -- Alone: a finalization holds it shared, so none is under way from here on, and
  -- the statements below see what the last one committed.
  PERFORM awcms_hr_payroll_tenant_lock(NEW.tenant_id, true);

  SELECT * INTO v_version
    FROM awcms_hr_pay_rule_versions v
   WHERE v.tenant_id = NEW.tenant_id AND v.id = NEW.rule_version_id
     FOR NO KEY UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION
      'awcms_hr_payroll_rule_publications: the pay rule version was not found (Issue #958)'
      USING ERRCODE = '23503';
  END IF;

  IF v_version.status <> 'draft' THEN
    RAISE EXCEPTION
      'awcms_hr_payroll_rule_publications: pay rule version % is already published (Issue #958)', v_version.id
      USING ERRCODE = '55000';
  END IF;

  IF v_version.revision <> NEW.draft_revision THEN
    RAISE EXCEPTION
      'awcms_hr_payroll_rule_publications: pay rule version % was edited after it was read (Issue #958)', v_version.id
      USING ERRCODE = '55000';
  END IF;

  SELECT s.selection_basis INTO STRICT v_basis
    FROM awcms_hr_pay_rule_sets s
   WHERE s.tenant_id = NEW.tenant_id AND s.id = v_version.rule_set_id;

  IF EXISTS (
    SELECT 1
      FROM awcms_hr_payroll_rule_affected_runs(
             NEW.tenant_id, v_basis, v_version.effective_from) a
      FULL JOIN (
        SELECT d.run_id
          FROM awcms_hr_payroll_rule_run_decisions d
         WHERE d.tenant_id = NEW.tenant_id
           AND d.rule_version_id = NEW.rule_version_id
      ) decided ON decided.run_id = a.run_id
     WHERE a.run_id IS NULL OR decided.run_id IS NULL
  ) THEN
    RAISE EXCEPTION
      'awcms_hr_payroll_rule_publications: the decisions are not exactly the runs that version % affects (Issue #958)', v_version.id
      USING ERRCODE = '23514';
  END IF;

  -- The guard of the version refuses its author, its last editor and a support
  -- session, and writes who published it and when.
  UPDATE awcms_hr_pay_rule_versions
     SET status = 'published'
   WHERE tenant_id = NEW.tenant_id AND id = NEW.rule_version_id;

  NEW.run_decisions := NULL;

  RETURN NEW;
END;
$awcms_hr_payroll$;

CREATE TRIGGER awcms_hr_payroll_rule_run_decisions_guard
  BEFORE INSERT OR UPDATE OR DELETE ON awcms_hr_payroll_rule_run_decisions
  FOR EACH ROW EXECUTE FUNCTION awcms_hr_payroll_rule_run_decisions_guard();
CREATE TRIGGER awcms_hr_payroll_rule_run_decisions_no_truncate
  BEFORE TRUNCATE ON awcms_hr_payroll_rule_run_decisions
  FOR EACH STATEMENT EXECUTE FUNCTION awcms_hr_payroll_no_truncate_guard();

CREATE TRIGGER awcms_hr_payroll_rule_publications_guard
  BEFORE INSERT OR UPDATE OR DELETE ON awcms_hr_payroll_rule_publications
  FOR EACH ROW EXECUTE FUNCTION awcms_hr_payroll_rule_publications_guard();
CREATE TRIGGER awcms_hr_payroll_rule_publications_no_truncate
  BEFORE TRUNCATE ON awcms_hr_payroll_rule_publications
  FOR EACH STATEMENT EXECUTE FUNCTION awcms_hr_payroll_no_truncate_guard();

-- 5. The guards of the rule tables ---------------------------------------------
-- `sql/1240` unchanged apart from the limit of sets, the lock it is counted under and
-- the refusal of an older snapshot, which would not see the last set of somebody else.
CREATE OR REPLACE FUNCTION awcms_hr_pay_rule_sets_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $awcms_hr_pay_rule$
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION
      'awcms_hr_pay_rule_sets: a rule set is never changed or deleted (Issue #958)'
      USING ERRCODE = '55000';
  END IF;

  IF NEW.created_by IS NOT NULL THEN
    RAISE EXCEPTION
      'awcms_hr_pay_rule_sets: a stamp is written by the database only (Issue #958)'
      USING ERRCODE = '55000';
  END IF;

  NEW.created_by := awcms_hr_pay_rule_actor(NEW.tenant_id);

  -- One writer at a time, or two could both take the last place.
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION
      'awcms_hr_pay_rule_sets: writes require READ COMMITTED isolation (Issue #958)'
      USING ERRCODE = '25000';
  END IF;
  PERFORM pg_advisory_xact_lock(
    hashtextextended('hr_pay_rules:' || NEW.tenant_id::text, 0));

  IF (SELECT count(*) FROM awcms_hr_pay_rule_sets s
       WHERE s.tenant_id = NEW.tenant_id) >= 200 THEN
    RAISE EXCEPTION
      'awcms_hr_pay_rule_sets: a tenant has at most 200 pay rule sets (Issue #958)'
      USING ERRCODE = '54000';
  END IF;

  NEW.created_at := clock_timestamp();

  RETURN NEW;
END;
$awcms_hr_pay_rule$;

-- `sql/1240` unchanged apart from the limit of versions and two refusals: a
-- publication by a statement of a caller, and one by a support session.
CREATE OR REPLACE FUNCTION awcms_hr_pay_rule_versions_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $awcms_hr_pay_rule$
DECLARE
  v_actor uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION
      'awcms_hr_pay_rule_versions: a rule version is never deleted (Issue #958)'
      USING ERRCODE = '55000';
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'draft'
       OR num_nonnulls(NEW.version, NEW.revision, NEW.created_by,
            NEW.updated_by, NEW.published_at, NEW.published_by) > 0 THEN
      RAISE EXCEPTION
        'awcms_hr_pay_rule_versions: a version is born a draft, and its numbers and stamps are written by the database only (Issue #958)'
        USING ERRCODE = '55000';
    END IF;
  ELSE
    IF OLD.status <> 'draft' THEN
      RAISE EXCEPTION
        'awcms_hr_pay_rule_versions row %: a published version is immutable (Issue #958)', OLD.id
        USING ERRCODE = '55000';
    END IF;

    IF NEW.status = 'published' THEN
      -- Depth 1 is a statement of a caller. The publication record writes from its
      -- trigger, after it checked the decisions on the affected runs. Another trigger
      -- passes here too: see the header of `sql/1381`.
      IF pg_trigger_depth() < 2 THEN
        RAISE EXCEPTION
          'awcms_hr_pay_rule_versions row %: a version is published by its publication record only (Issue #958)', OLD.id
          USING ERRCODE = '55000';
      END IF;

      -- Publishing changes nothing but the state: what was read is what is put
      -- into force.
      IF (to_jsonb(NEW) - 'status') IS DISTINCT FROM (to_jsonb(OLD) - 'status') THEN
        RAISE EXCEPTION
          'awcms_hr_pay_rule_versions row %: publishing changes no other column (Issue #958)', OLD.id
          USING ERRCODE = '55000';
      END IF;
    ELSIF ROW(NEW.id, NEW.tenant_id, NEW.rule_set_id, NEW.version, NEW.revision,
              NEW.created_at, NEW.created_by, NEW.updated_at, NEW.updated_by,
              NEW.published_at, NEW.published_by)
          IS DISTINCT FROM
          ROW(OLD.id, OLD.tenant_id, OLD.rule_set_id, OLD.version, OLD.revision,
              OLD.created_at, OLD.created_by, OLD.updated_at, OLD.updated_by,
              OLD.published_at, OLD.published_by) THEN
      RAISE EXCEPTION
        'awcms_hr_pay_rule_versions row %: an edit of a draft changes its terms only (Issue #958)', OLD.id
        USING ERRCODE = '55000';
    END IF;
  END IF;

  v_actor := awcms_hr_pay_rule_actor(NEW.tenant_id);

  -- One writer at a time per tenant, so a number is taken once and publications
  -- are ordered. Under an older snapshot that would not hold.
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION
      'awcms_hr_pay_rule_versions: writes require READ COMMITTED isolation (Issue #958)'
      USING ERRCODE = '25000';
  END IF;
  PERFORM pg_advisory_xact_lock(
    hashtextextended('hr_pay_rules:' || NEW.tenant_id::text, 0));

  IF TG_OP = 'INSERT' THEN
    NEW.version := 1 + COALESCE(
      (SELECT max(v.version) FROM awcms_hr_pay_rule_versions v
        WHERE v.tenant_id = NEW.tenant_id AND v.rule_set_id = NEW.rule_set_id),
      0
    );

    -- A version is never deleted, so the last number is the count.
    IF NEW.version > 500 THEN
      RAISE EXCEPTION
        'awcms_hr_pay_rule_versions: a rule set has at most 500 versions (Issue #958)'
        USING ERRCODE = '54000';
    END IF;

    NEW.revision := 1;
    NEW.created_by := v_actor;
    NEW.created_at := clock_timestamp();
    NEW.updated_by := v_actor;
    NEW.updated_at := NEW.created_at;
  ELSIF NEW.status = 'published' THEN
    -- Here and not at the publication record, so that every publication is checked.
    IF EXISTS (
      SELECT 1 FROM awcms_tenant_users u
       WHERE u.tenant_id = NEW.tenant_id AND u.id = v_actor
         AND u.principal_kind <> 'user'
    ) THEN
      RAISE EXCEPTION
        'awcms_hr_pay_rule_versions row %: a support session cannot publish a pay rule (Issue #958)', OLD.id
        USING ERRCODE = '55000';
    END IF;

    -- The last editor too: the logins of one person may have been joined when
    -- the draft was edited and be told apart by now.
    IF awcms_hr_pay_rule_same_person(NEW.tenant_id, v_actor, OLD.created_by)
       OR awcms_hr_pay_rule_same_person(NEW.tenant_id, v_actor, OLD.updated_by) THEN
      RAISE EXCEPTION
        'awcms_hr_pay_rule_versions row %: the person who drafted or edited it cannot publish it (Issue #958)', OLD.id
        USING ERRCODE = '55000';
    END IF;

    NEW.published_by := v_actor;
    NEW.published_at := clock_timestamp();
  ELSE
    IF NOT awcms_hr_pay_rule_same_person(NEW.tenant_id, v_actor, OLD.created_by) THEN
      RAISE EXCEPTION
        'awcms_hr_pay_rule_versions row %: only its author edits a draft (Issue #958)', OLD.id
        USING ERRCODE = '55000';
    END IF;

    NEW.revision := OLD.revision + 1;
    NEW.updated_by := v_actor;
    NEW.updated_at := clock_timestamp();
  END IF;

  RETURN NEW;
END;
$awcms_hr_pay_rule$;

COMMENT ON TABLE awcms_hr_payroll_rule_publications IS
  'payroll-boundary: Issue #958 / ADR-0201 — internal. The act that puts a pay rule version into force: which revision was read. Inserting a row publishes the version, which holds who published it and when. No person and no amount. Append-only.';
COMMENT ON TABLE awcms_hr_payroll_rule_run_decisions IS
  'payroll-boundary: Issue #958 / ADR-0201 — internal. What the publisher of a pay rule version decided about each affected run that was finalized by then, with a reason that must not name a person. It records a decision and starts no reversal. No amount. Append-only.';
