-- `inventory` stored reconciliation verdicts and the narrow SECURITY DEFINER
-- functions of the scheduled job `inventory:balances:reconcile` (Issue #2098,
-- ADR-0126; research note docs/research/inventory-reconcile-cost-2026-12-16.md).
--
-- ## What this is, and what it is not
--
-- `GET /api/v1/inventory/balances/reconciliation` proves
-- `balances.on_hand == SUM(movements.quantity_delta)` by reading the ledger, so
-- its cost grows with the age of the tenant and, run as ONE statement over a
-- whole tenant, it is the first thing to hit the 15 s statement timeout at
-- millions of ledger rows. The owner decision of 16 December 2026 (#2098) is
-- (1) scope the reconciliation per stock location, which bounds each statement
-- by the size of one location (the planner can run it as an index-only
-- `GroupAggregate` on `awcms_inventory_movements_item_idx`, sql/169),
-- and (2) run that proof as a scheduled, SLICED job that stores the verdict.
-- This migration is part (2).
--
-- It does NOT touch the ledger. `awcms_inventory_movements` stays append-only
-- (trigger + REVOKE, sql/169): no column, no index, no trigger and no grant on
-- it changes here. A per-key sequence column or a checkpoint-plus-delta scheme
-- is explicitly out of scope and needs its own ADR.
--
-- ## The verdict table
--
-- ONE row per (tenant, location): the LATEST verdict, overwritten by the next
-- run. It is derived data (a proof the job computed, not a fact anyone asserts)
-- and it is stored with its own clock, `checked_at`, because a stored proof is
-- "as of the last run", never "now" -- every reader shows the age and a location
-- the job has never verified has NO row and is reported as never verified, not
-- as consistent. The ceiling is the number of stock locations a tenant names.
--
-- Written ONLY by the two functions below. `awcms_app` is revoked INSERT,
-- UPDATE, DELETE and TRUNCATE (it keeps SELECT: the read endpoint is the
-- request path), and `awcms_worker` holds NO privilege on the table at all:
-- it can only EXECUTE the functions.
--
-- ## Why functions, and not table GRANTs to `awcms_worker`
--
-- The job has to read every movement and every balance of a tenant. Those
-- tables are deliberately NOT readable by `awcms_worker` (the payroll boundary,
-- #978/#1014, restated by sql/303: a cron job must not be able to read stock),
-- so a plain `GRANT SELECT` would widen the worker. The privilege goes to two
-- functions whose statements are fixed, with the same four safeguards as
-- sql/048 / sql/119 / sql/124 / sql/200 / sql/285:
--
--   1. a dedicated NOLOGIN, memberless owner role (`awcms_inventory_reconciler`)
--      that holds only COLUMN-scoped SELECT on exactly the columns the
--      statements below read, and INSERT/UPDATE on the verdict table;
--   2. NO policy is added: the owner is NOBYPASSRLS and subject to each table's
--      tenant-isolation policy, and every function ALSO refuses a tenant
--      argument that differs from the session's `app.current_tenant_id`. That
--      check guards against a CALLER BUG (a job passing the wrong tenant). It is
--      NOT a tenant boundary: the worker sets `app.current_tenant_id` itself, so
--      a compromised worker can name any tenant. What bounds it is what the
--      functions can do (point 3), exactly as in sql/200;
--   3. a TIGHT boundary: the functions take a tenant id, a location id, a
--      boolean and (for the picker) a bounded skip list, never a value that is
--      written. Every figure the verdict row holds is COMPUTED from the ledger
--      inside the function, so a compromised worker cannot forge a verdict, it
--      can only cause a real one to be (re)computed. And the proof function
--      RETURNS only scalar counts, a flag and clocks: no item reference, no
--      quantity, no drift example. The examples live in the verdict row, which
--      the worker cannot read and the API shows only under `balances.reconcile`.
--      So even `p_record = false` (the dry run) gives the worker nothing of the
--      ledger beyond counts;
--   4. EXECUTE revoked from PUBLIC and granted to `awcms_worker` alone.
--
-- ## What the two functions are
--
-- * `awcms_inventory_reconcile_pick_location(tenant, skip[])` -- read only.
--   Returns the id of the location whose verdict is oldest (a location that has
--   never been verified first, then the one verified longest ago), excluding
--   the ids the caller has already attempted in this run. That ordering is the
--   job's cursor: it needs no state of its own, an interrupted run resumes where
--   the staleness says, and a location that keeps failing cannot starve the
--   rest (the caller adds it to the skip list).
-- * `awcms_inventory_reconcile_location(tenant, location, record)` -- proves ONE
--   location: the same comparison `findDrift` makes in TypeScript (balance vs
--   `SUM(quantity_delta)` and `movement_count` vs `count(*)`, including a key
--   with movements but no balance row), a distinct-key count, and the
--   negative-under-forbid count. The drift comparison reads balances and
--   movements in ONE statement, so it sees one snapshot and a poster that
--   commits its balance update and its movement atomically can never show up as
--   false drift. `record = false` computes and returns counts without storing
--   (`--dry-run`). A newer stored verdict is never overwritten by an older one:
--   the verdict is stamped with the function's START time and the upsert is
--   guarded by `checked_at <=`, so two overlapping runs cannot leave the older
--   result in place; `r_recorded` says whether this call's result was stored.
--
-- Idempotent: the role is created only if absent, the table is `IF NOT EXISTS`,
-- the functions are `CREATE OR REPLACE`, and every GRANT is repeatable.

BEGIN;

-- 1. The verdict table ---------------------------------------------------------
CREATE TABLE IF NOT EXISTS awcms_inventory_reconciliation_verdicts (
  tenant_id uuid NOT NULL REFERENCES awcms_tenants (id),
  location_id uuid NOT NULL,
  -- Keys (location, item) that have ledger rows or a balance row.
  checked_keys integer NOT NULL,
  -- Keys whose balance disagrees with the ledger, capped at the same 500 the
  -- API caps at; `drift_truncated` says more existed.
  drift_count integer NOT NULL,
  drift_truncated boolean NOT NULL,
  -- `consistent` cannot disagree with its own input and no code path has to
  -- remember to refresh it.
  consistent boolean GENERATED ALWAYS AS (drift_count = 0) STORED,
  -- At most 25 examples, each {itemType, itemRef, ledgerOnHand, balanceOnHand,
  -- ledgerMovementCount, balanceMovementCount}. Opaque consumer references and
  -- decimals only; nothing that can name a person.
  drift_keys jsonb NOT NULL DEFAULT '[]'::jsonb,
  -- Balances that are negative although their policy forbids it. Reported next
  -- to drift, never as drift (ledger and balance can agree and still describe a
  -- state the policy rules out).
  negative_under_forbid integer NOT NULL,
  duration_ms integer NOT NULL,
  -- The database clock at the moment the verdict was determined; what every
  -- reader turns into an age.
  checked_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT awcms_inventory_reconciliation_verdicts_pkey
    PRIMARY KEY (tenant_id, location_id),
  CONSTRAINT awcms_inventory_reconciliation_verdicts_location_fkey
    FOREIGN KEY (tenant_id, location_id)
    REFERENCES awcms_inventory_locations (tenant_id, id),
  CONSTRAINT awcms_inventory_reconciliation_verdicts_counts_check
    CHECK (checked_keys >= 0 AND drift_count BETWEEN 0 AND 500
           AND negative_under_forbid >= 0 AND duration_ms >= 0),
  CONSTRAINT awcms_inventory_reconciliation_verdicts_truncated_check
    CHECK (NOT drift_truncated OR drift_count = 500),
  CONSTRAINT awcms_inventory_reconciliation_verdicts_keys_check
    CHECK (jsonb_typeof(drift_keys) = 'array'
           AND jsonb_array_length(drift_keys) <= 25)
);

ALTER TABLE awcms_inventory_reconciliation_verdicts ENABLE ROW LEVEL SECURITY;
ALTER TABLE awcms_inventory_reconciliation_verdicts FORCE ROW LEVEL SECURITY;

CREATE POLICY awcms_inventory_reconciliation_verdicts_tenant_isolation
  ON awcms_inventory_reconciliation_verdicts
  USING (tenant_id = current_setting('app.current_tenant_id')::uuid)
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id')::uuid);

-- The request role reads (the verdict endpoint) and writes nothing. sql/019's
-- default privileges gave it all four verbs; this takes the three writes back.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE
  ON awcms_inventory_reconciliation_verdicts FROM awcms_app;

COMMENT ON TABLE awcms_inventory_reconciliation_verdicts IS
  'Issue #2098 / ADR-0126 — the LATEST stored result of the sliced inventory:balances:reconcile job, one row per (tenant, location). Derived and overwritten by the next run; checked_at is the age of the proof, and a location with no row has never been verified. Written only by awcms_inventory_reconcile_location (SECURITY DEFINER, owner awcms_inventory_reconciler); awcms_app can only SELECT, awcms_worker holds no table privilege.';

-- 2. The owner role ------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = 'awcms_inventory_reconciler'
  ) THEN
    CREATE ROLE awcms_inventory_reconciler
      NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
END
$$;

ALTER ROLE awcms_inventory_reconciler
  NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB;

GRANT USAGE ON SCHEMA public TO awcms_inventory_reconciler;

-- Exactly the columns the two functions read, and no more: not a unit, not a
-- threshold, not a movement type, not an actor, not a note.
GRANT SELECT (tenant_id, location_id, item_type, item_ref, quantity_delta)
  ON awcms_inventory_movements TO awcms_inventory_reconciler;
GRANT SELECT (tenant_id, location_id, item_type, item_ref, on_hand, movement_count)
  ON awcms_inventory_balances TO awcms_inventory_reconciler;
GRANT SELECT (tenant_id, id, negative_stock_policy)
  ON awcms_inventory_locations TO awcms_inventory_reconciler;
GRANT SELECT (tenant_id, default_negative_stock_policy)
  ON awcms_inventory_settings TO awcms_inventory_reconciler;
-- The verdict table too is column-scoped: INSERT/UPDATE the computed figures,
-- never the key of an existing row (and never the generated `consistent`).
-- SELECT covers every written column because `ON CONFLICT DO UPDATE ... SET x =
-- EXCLUDED.x` requires SELECT on each column whose excluded value is read; it is
-- the role's OWN table and the role is reachable only through the two functions.
GRANT SELECT (tenant_id, location_id, checked_keys, drift_count, drift_truncated,
              drift_keys, negative_under_forbid, duration_ms, checked_at)
  ON awcms_inventory_reconciliation_verdicts TO awcms_inventory_reconciler;
GRANT INSERT (tenant_id, location_id, checked_keys, drift_count, drift_truncated,
              drift_keys, negative_under_forbid, duration_ms, checked_at)
  ON awcms_inventory_reconciliation_verdicts TO awcms_inventory_reconciler;
GRANT UPDATE (checked_keys, drift_count, drift_truncated, drift_keys,
              negative_under_forbid, duration_ms, checked_at)
  ON awcms_inventory_reconciliation_verdicts TO awcms_inventory_reconciler;

-- 3. Pick the next location to verify ------------------------------------------
CREATE OR REPLACE FUNCTION awcms_inventory_reconcile_pick_location(
  p_tenant_id uuid,
  p_skip_location_ids uuid[]
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_context text := nullif(current_setting('app.current_tenant_id', true), '');
  v_location uuid;
BEGIN
  -- Only the tenant the calling session is scoped to. RLS would return nothing
  -- for any other, but a silent null reads as "nothing left to do": refuse loudly.
  IF p_tenant_id IS NULL
     OR v_context IS NULL
     OR p_tenant_id IS DISTINCT FROM v_context::uuid THEN
    RAISE EXCEPTION
      'awcms_inventory_reconcile_pick_location: the tenant argument must match the session tenant context'
      USING ERRCODE = '42501';
  END IF;

  -- The skip list is the run's own attempted ids; a bound keeps the argument
  -- from being a way to ship an arbitrary array into the function.
  IF coalesce(cardinality(p_skip_location_ids), 0) > 5000 THEN
    RAISE EXCEPTION
      'awcms_inventory_reconcile_pick_location: the skip list is limited to 5000 ids'
      USING ERRCODE = '22023';
  END IF;

  SELECT l.id INTO v_location
  FROM awcms_inventory_locations l
  LEFT JOIN awcms_inventory_reconciliation_verdicts v
    ON v.tenant_id = l.tenant_id AND v.location_id = l.id
  WHERE l.tenant_id = p_tenant_id
    AND (p_skip_location_ids IS NULL OR NOT (l.id = ANY (p_skip_location_ids)))
  ORDER BY v.checked_at ASC NULLS FIRST, l.id
  LIMIT 1;

  RETURN v_location;
END;
$function$;

COMMENT ON FUNCTION awcms_inventory_reconcile_pick_location(uuid, uuid[]) IS
  'Issue #2098 / ADR-0126. Read-only: the id of the session tenant''s stock location whose stored reconciliation verdict is oldest (never-verified first, then least recently verified), excluding the ids already attempted in this run; NULL when none is left. This ordering is the cursor of inventory:balances:reconcile. Narrow SECURITY DEFINER, owner awcms_inventory_reconciler; the tenant argument must equal the session context; the skip list is bounded; EXECUTE restricted to awcms_worker.';

REVOKE ALL ON FUNCTION awcms_inventory_reconcile_pick_location(uuid, uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION awcms_inventory_reconcile_pick_location(uuid, uuid[])
  TO awcms_worker;

-- 4. Prove one location --------------------------------------------------------
CREATE OR REPLACE FUNCTION awcms_inventory_reconcile_location(
  p_tenant_id uuid,
  p_location_id uuid,
  p_record boolean
)
RETURNS TABLE (
  r_location_id uuid,
  r_checked_keys integer,
  r_drift_count integer,
  r_drift_truncated boolean,
  r_negative_under_forbid integer,
  r_duration_ms integer,
  r_checked_at timestamptz,
  r_recorded boolean
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_context text := nullif(current_setting('app.current_tenant_id', true), '');
  v_started timestamptz := clock_timestamp();
  v_drift integer;
  v_drift_keys jsonb;
  v_keys integer;
  v_negative integer;
  v_duration integer;
  v_checked timestamptz;
  v_recorded boolean := false;
BEGIN
  IF p_tenant_id IS NULL
     OR v_context IS NULL
     OR p_tenant_id IS DISTINCT FROM v_context::uuid THEN
    RAISE EXCEPTION
      'awcms_inventory_reconcile_location: the tenant argument must match the session tenant context'
      USING ERRCODE = '42501';
  END IF;

  IF p_location_id IS NULL OR p_record IS NULL THEN
    RAISE EXCEPTION
      'awcms_inventory_reconcile_location: the location and the record flag are required'
      USING ERRCODE = '22023';
  END IF;

  PERFORM 1 FROM awcms_inventory_locations l
  WHERE l.tenant_id = p_tenant_id AND l.id = p_location_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION
      'awcms_inventory_reconcile_location: no such stock location for this tenant'
      USING ERRCODE = 'P0002';
  END IF;

  -- Drift: one statement, so balances and movements are read in ONE snapshot.
  -- `location_id` is pinned by equality (never `$1 IS NULL OR ...`), which is
  -- what lets the planner use `awcms_inventory_movements_item_idx` as an
  -- index-only GroupAggregate in key order instead of a seq scan plus a
  -- spilling sort. LIMIT 501 bounds the OUTPUT; the work is the location's rows.
  WITH ledger AS (
    SELECT m.item_type, m.item_ref,
           SUM(m.quantity_delta) AS on_hand, count(*) AS movement_count
    FROM awcms_inventory_movements m
    WHERE m.tenant_id = p_tenant_id AND m.location_id = p_location_id
    GROUP BY m.item_type, m.item_ref
  ), stored AS (
    SELECT b.item_type, b.item_ref, b.on_hand, b.movement_count
    FROM awcms_inventory_balances b
    WHERE b.tenant_id = p_tenant_id AND b.location_id = p_location_id
  ), drift AS (
    SELECT COALESCE(l.item_type, s.item_type) AS item_type,
           COALESCE(l.item_ref, s.item_ref) AS item_ref,
           COALESCE(l.on_hand, 0) AS ledger_on_hand,
           COALESCE(l.movement_count, 0) AS ledger_movement_count,
           s.on_hand AS balance_on_hand,
           s.movement_count AS balance_movement_count
    FROM ledger l
    FULL OUTER JOIN stored s
      ON s.item_type = l.item_type AND s.item_ref = l.item_ref
    WHERE s.item_ref IS NULL
       OR COALESCE(l.on_hand, 0) <> s.on_hand
       OR COALESCE(l.movement_count, 0) <> s.movement_count
    ORDER BY 1, 2
    LIMIT 501
  ), numbered AS (
    SELECT d.*, row_number() OVER (ORDER BY d.item_type, d.item_ref) AS n
    FROM drift d
  )
  SELECT count(*)::integer,
         COALESCE(
           jsonb_agg(
             jsonb_build_object(
               'itemType', n.item_type,
               'itemRef', n.item_ref,
               'ledgerOnHand', n.ledger_on_hand::text,
               'ledgerMovementCount', n.ledger_movement_count,
               'balanceOnHand', n.balance_on_hand::text,
               'balanceMovementCount', n.balance_movement_count
             ) ORDER BY n.n
           ) FILTER (WHERE n.n <= 25),
           '[]'::jsonb
         )
  INTO v_drift, v_drift_keys
  FROM numbered n;

  SELECT count(*)::integer INTO v_keys
  FROM (
    SELECT m.item_type, m.item_ref FROM awcms_inventory_movements m
    WHERE m.tenant_id = p_tenant_id AND m.location_id = p_location_id
    UNION
    SELECT b.item_type, b.item_ref FROM awcms_inventory_balances b
    WHERE b.tenant_id = p_tenant_id AND b.location_id = p_location_id
  ) k;

  SELECT count(*)::integer INTO v_negative
  FROM awcms_inventory_balances b
  JOIN awcms_inventory_locations l
    ON l.tenant_id = b.tenant_id AND l.id = b.location_id
  WHERE b.tenant_id = p_tenant_id AND b.location_id = p_location_id
    AND b.on_hand < 0
    AND COALESCE(
          l.negative_stock_policy,
          (SELECT s.default_negative_stock_policy
             FROM awcms_inventory_settings s WHERE s.tenant_id = b.tenant_id),
          'forbid'
        ) = 'forbid';

  v_duration := greatest(
    0,
    round(extract(epoch FROM clock_timestamp() - v_started) * 1000)
  )::integer;

  IF p_record THEN
    INSERT INTO awcms_inventory_reconciliation_verdicts AS v
      (tenant_id, location_id, checked_keys, drift_count, drift_truncated,
       drift_keys, negative_under_forbid, duration_ms, checked_at)
    VALUES
      (p_tenant_id, p_location_id, v_keys, least(v_drift, 500), v_drift > 500,
       v_drift_keys, v_negative, v_duration, v_started)
    ON CONFLICT (tenant_id, location_id) DO UPDATE
    SET checked_keys = EXCLUDED.checked_keys,
        drift_count = EXCLUDED.drift_count,
        drift_truncated = EXCLUDED.drift_truncated,
        drift_keys = EXCLUDED.drift_keys,
        negative_under_forbid = EXCLUDED.negative_under_forbid,
        duration_ms = EXCLUDED.duration_ms,
        checked_at = EXCLUDED.checked_at
    -- Never replace a newer verdict with an older one (two overlapping runs, a
    -- retried call): the proof that STARTED later wins. A skipped update
    -- returns no row.
    WHERE v.checked_at <= EXCLUDED.checked_at
    RETURNING v.checked_at INTO v_checked;

    v_recorded := FOUND;

    IF NOT v_recorded THEN
      SELECT v.checked_at INTO v_checked
      FROM awcms_inventory_reconciliation_verdicts v
      WHERE v.tenant_id = p_tenant_id AND v.location_id = p_location_id;
    END IF;
  ELSE
    v_checked := v_started;
  END IF;

  r_location_id := p_location_id;
  r_checked_keys := v_keys;
  r_drift_count := least(v_drift, 500);
  r_drift_truncated := v_drift > 500;
  r_negative_under_forbid := v_negative;
  r_duration_ms := v_duration;
  r_checked_at := v_checked;
  r_recorded := v_recorded;
  RETURN NEXT;
END;
$function$;

COMMENT ON FUNCTION awcms_inventory_reconcile_location(uuid, uuid, boolean) IS
  'Issue #2098 / ADR-0126. Proves ONE stock location of the session tenant: every key whose stored balance or movement_count disagrees with SUM(quantity_delta)/count(*) of its movements (including a key with movements and no balance row), the distinct key count and the balances negative although the policy forbids it; with p_record it overwrites the location''s row in awcms_inventory_reconciliation_verdicts. Every stored figure is computed here from the ledger, nothing the caller supplies is written, and it RETURNS only scalar counts, a flag and clocks (never an item reference or a quantity: the examples stay in the stored row). A verdict never replaces a newer one (stamped with the call''s start time, upsert guarded by checked_at <=; r_recorded says whether it was stored). Narrow SECURITY DEFINER, owner awcms_inventory_reconciler (column-scoped SELECT only on the ledger); the tenant argument must equal the session context; EXECUTE restricted to awcms_worker.';

REVOKE ALL ON FUNCTION awcms_inventory_reconcile_location(uuid, uuid, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION awcms_inventory_reconcile_location(uuid, uuid, boolean)
  TO awcms_worker;

-- Reassign so SECURITY DEFINER really runs as the narrow role. Requires
-- SUPERUSER at migration time -- an invariant this repo already demands.
ALTER FUNCTION awcms_inventory_reconcile_pick_location(uuid, uuid[])
  OWNER TO awcms_inventory_reconciler;
ALTER FUNCTION awcms_inventory_reconcile_location(uuid, uuid, boolean)
  OWNER TO awcms_inventory_reconciler;

COMMIT;
