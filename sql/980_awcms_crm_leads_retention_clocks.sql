-- crm_leads -- the retention windows and the constraints the retention sweep
-- (sql/981) needs (Issue #1682, ADR-0153 O4; owner decisions of 6 and 8
-- December 2026). Forward-only; `sql/342`, `sql/464` and `sql/790` are applied
-- and are NOT edited.
--
-- ## The windows
--
-- The platform's limits are the owner's decision and are NOT configurable:
--
--   - an unconverted lead whose STAGE has not changed for 12 months;
--   - a `lost` or `disqualified` lead 6 months after it entered that stage;
--   - the free text of a CONVERTED lead 90 days after it converted.
--
-- A tenant may SHORTEN a window and may never lengthen it: the columns below
-- are CHECK-capped at the platform limit and floored at a minimum so a typo is
-- not an erasure of the whole funnel. A tenant with no settings row, and a row
-- never changed, runs on the platform limit. The sweep ALSO caps whatever it
-- reads at the platform limit (`LEAST(.., 12)` in sql/981), so a dropped CHECK
-- cannot lengthen a window either.
--
-- ## The clock is the lead's own `stage_entered_at`
--
-- It is written only by the lifecycle code when the lead changes stage
-- (create, move, conversion, conversion reversal that moves back, stage
-- migration), and the database default stamps it at creation. The sweep role
-- cannot write it (no UPDATE grant), which is what the floor rests on
-- (sql/981). A touch that does not change the stage (a note, an assignment, an
-- edit) does not reset it, by the owner's definition. `converted`: the move
-- into a converted stage IS the conversion, so the same column is the
-- conversion clock (a lead's category is `converted` if and only if it has a
-- live conversion, sql/344).

ALTER TABLE awcms_crm_leads_settings
  ADD COLUMN IF NOT EXISTS retention_unconverted_months integer NOT NULL DEFAULT 12,
  ADD COLUMN IF NOT EXISTS retention_closed_months integer NOT NULL DEFAULT 6,
  ADD COLUMN IF NOT EXISTS retention_converted_text_days integer NOT NULL DEFAULT 90;

ALTER TABLE awcms_crm_leads_settings
  ADD CONSTRAINT awcms_crm_leads_settings_retention_unconverted_check
    CHECK (retention_unconverted_months BETWEEN 1 AND 12),
  ADD CONSTRAINT awcms_crm_leads_settings_retention_closed_check
    CHECK (retention_closed_months BETWEEN 1 AND 6),
  ADD CONSTRAINT awcms_crm_leads_settings_retention_converted_text_check
    CHECK (retention_converted_text_days BETWEEN 7 AND 90);

COMMENT ON COLUMN awcms_crm_leads_settings.retention_unconverted_months IS
  'Issue #1682. Months without a stage change after which an unconverted lead is anonymised. A tenant may SHORTEN the platform limit (12) and never lengthen it (CHECK 1..12).';
COMMENT ON COLUMN awcms_crm_leads_settings.retention_closed_months IS
  'Issue #1682. Months after a lead entered lost/disqualified after which it is anonymised. Platform limit 6, CHECK 1..6.';
COMMENT ON COLUMN awcms_crm_leads_settings.retention_converted_text_days IS
  'Issue #1682. Days after conversion after which the free text of a converted lead (reasons, notes, merge notes) is erased. Platform limit 90, CHECK 7..90.';

-- The sweep revokes a contact link and erases its contact reference with no
-- person to stamp (`revoked_by`): the stamp is required for a human revocation
-- and may be NULL only for the erasure code `lead_anonymized` ON A ROW WHOSE
-- CONTACT REFERENCE IS ERASED, the code and the state the erasure writes. The sweep anonymises the lead, so it writes the same
-- code (and the OpenAPI enum of the reason does not change).
ALTER TABLE awcms_contact_link_evidence
  DROP CONSTRAINT awcms_contact_link_evidence_revocation_check;
ALTER TABLE awcms_contact_link_evidence
  ADD CONSTRAINT awcms_contact_link_evidence_revocation_check
    CHECK (
      (revoked_at IS NULL) = (revoke_reason IS NULL)
      AND (
        (revoked_at IS NULL) = (revoked_by IS NULL)
        OR (
          revoked_by IS NULL
          AND revoke_reason = 'lead_anonymized'
          AND erased_at IS NOT NULL
          AND contact_ref IS NULL
        )
      )
    );

-- A converted lead's notes are erased by the sweep while the lead is NOT
-- anonymised, so the reason `lead_anonymized` would be untrue: a new closed
-- code says what happened. The note guard (sql/790) already allows the change
-- (live -> erased, body NULL) for any reason the CHECK admits.
ALTER TABLE awcms_crm_lead_notes
  DROP CONSTRAINT awcms_crm_lead_notes_erase_reason_check;
ALTER TABLE awcms_crm_lead_notes
  ADD CONSTRAINT awcms_crm_lead_notes_erase_reason_check
    CHECK (
      (erased_at IS NULL AND erase_reason IS NULL AND erased_by IS NULL)
      OR (
        erased_at IS NOT NULL
        AND erase_reason IN ('deleted', 'lead_anonymized', 'retention_sweep')
      )
    );

-- The sweep orders a tenant's open leads by the clock: oldest first, and the
-- range is the only thing it reads before the per-class age test.
CREATE INDEX IF NOT EXISTS awcms_crm_leads_retention_idx
  ON awcms_crm_leads (tenant_id, stage_entered_at, id)
  WHERE status = 'open';
