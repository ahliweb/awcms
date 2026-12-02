-- Issue ahliweb/awcms#1630 (ADR-0177, option C) and #1657 — the worker request
-- signature scheme is pinned PER ENROLLMENT.
--
-- `signature_scheme` names the canonical string + header set the verifier
-- (`verifyWorkerEnvelope`) uses for every request of this worker:
--   * `omes-worker-legacy` — the eight-line form in force before ADR-0177
--     (header `X-Omes-Worker-Signature`).
--   * `omes-worker-sig-v1`  — the producer form `OMES-WORKER-SIG-V1`, with the
--     three compensations of ADR-0177 option A (header `X-OMES-Signature`).
--   * `omes-worker-sig-v2`  — the producer framing plus explicit tenant/server/
--     worker lines (header `X-OMES-Signature`).
--
-- The scheme is NEVER read from a request header or body: it comes from this
-- row, so a request cannot select a weaker scheme (no downgrade). It is set when
-- the challenge is issued (operator side) and is immutable afterwards (trigger
-- below); re-enrolling issues a new row.
--
-- The DEFAULT is the scheme in force today so that every already enrolled worker
-- keeps verifying without re-enrolling. Additive only; 154/156/158/159/304 are
-- left exactly as landed. RLS (ENABLE + FORCE, sql/154) and the column-level
-- `awcms_worker` grants (sql/304: id, tenant_id, created_at only) are unchanged:
-- the new column is NOT readable or writable by `awcms_worker`.

ALTER TABLE awcms_omes_enrollments
  ADD COLUMN IF NOT EXISTS signature_scheme text NOT NULL DEFAULT 'omes-worker-legacy';

ALTER TABLE awcms_omes_enrollments
  ADD CONSTRAINT awcms_omes_enrollments_signature_scheme_check
    CHECK (signature_scheme IN ('omes-worker-legacy', 'omes-worker-sig-v1', 'omes-worker-sig-v2'));

CREATE OR REPLACE FUNCTION awcms_omes_enrollments_scheme_immutable()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.signature_scheme IS DISTINCT FROM OLD.signature_scheme THEN
    RAISE EXCEPTION 'awcms_omes_enrollments.signature_scheme is immutable once the enrollment row exists'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS awcms_omes_enrollments_scheme_immutable ON awcms_omes_enrollments;
CREATE TRIGGER awcms_omes_enrollments_scheme_immutable
  BEFORE UPDATE ON awcms_omes_enrollments
  FOR EACH ROW EXECUTE FUNCTION awcms_omes_enrollments_scheme_immutable();
