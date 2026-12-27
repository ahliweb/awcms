-- hr_workforce -- every stored location-evidence switch is turned off once
-- (Issue #2402; owner decision of 27 December 2026).
--
-- Location evidence was blocked in code (#2401). With #2402 the block is lifted.
-- A tenant whose switch was already stored as on would then start recording
-- again at the upgrade, although nobody decided it. So each stored switch goes
-- off, and an authorized person turns it on again when the tenant wants it.
--
-- Kept: the DPIA reference and date, the notice, the accuracy ceiling and the
-- work sites. `updated_by` becomes NULL, because no person made this change. That
-- also tells an operator which tenants were switched off (the query is in the
-- changeset and in `docs/awcms/hr-payroll.md`). A migration writes no audit row.
-- The NOTICE gives the count only; `bun run db:migrate` does not print notices.
--
-- FORCE is lifted for the one statement, in this transaction, as in sql/236: the
-- migration owner is bound by row security and has no tenant here.

ALTER TABLE awcms_hr_geolocation_settings NO FORCE ROW LEVEL SECURITY;

DO $$
DECLARE
  v_count integer;
BEGIN
  UPDATE awcms_hr_geolocation_settings
     SET enabled = false, updated_at = now(), updated_by = NULL
   WHERE enabled;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RAISE NOTICE 'sql/1161: location evidence was switched off in % tenant(s)', v_count;
END
$$;

ALTER TABLE awcms_hr_geolocation_settings FORCE ROW LEVEL SECURITY;

-- Replaces the comment of sql/306, which said that no migration sets the switch.
COMMENT ON TABLE awcms_hr_geolocation_settings IS
  'Issue #970 / ADR-0138 — the per-tenant geolocation evidence switch. enabled is FALSE for every tenant until an authorized person turns it on; no migration, seed or environment variable turns it on, and sql/1161 (#2402) turned every stored switch off once. Enabling needs a DPIA reference + date, a published notice and a live geofence.';
