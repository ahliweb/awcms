-- crm_follow_up -- stop a staff cadence automatically when the lead's linked
-- contact withdraws consent or blocks the sender (Issue #1485 O2, ADR-0187
-- slice S3, owner decision 2: an `opt_out` of ANY purpose stops a staff
-- cadence). Forward-only; `sql/970` is applied and is NOT edited.
--
-- ## Why this is numbered 971 and not lower
--
-- It re-creates a constraint that `sql/970` creates, so it must run AFTER it on
-- a fresh database (the runner applies files in name order).
--
-- ## What it changes
--
-- ONE thing: the `inbound_event` branch of the source CHECK admits two more
-- kinds, `consent_withdrawn` and `sender_blocked`, beside `reply_received`. The
-- rest of the CHECK (the `lead_event` and `staff` branches, and every
-- requirement of the `inbound_event` branch: a source event, no author, a
-- positive sequence) is carried over unchanged, so a direct SQL write of any
-- OTHER kind (`converted`, `lost`, `merged`, `manual`) under that source still
-- fails, and so does one without a sequence.
--
-- The grants do not change: the writer is the same `awcms_worker` role that
-- writes the reply stop since S1, on the same table, and the CHECK is what
-- bounds the VALUES it may write (a grant says which columns, not which
-- values). No new column, no new index, no new function.
--
-- Applied migrations are immutable; this file is new.

ALTER TABLE awcms_crm_follow_up_stop_signals
  DROP CONSTRAINT IF EXISTS awcms_crm_follow_up_stop_signals_source_check;

ALTER TABLE awcms_crm_follow_up_stop_signals
  ADD CONSTRAINT awcms_crm_follow_up_stop_signals_source_check
    CHECK (
      (source = 'lead_event' AND source_event_id IS NOT NULL
       AND recorded_by IS NULL AND source_event_sequence IS NULL
       AND kind IN ('converted', 'lost', 'merged'))
      OR (source = 'staff' AND source_event_id IS NULL
          AND recorded_by IS NOT NULL AND source_event_sequence IS NULL)
      OR (source = 'inbound_event' AND source_event_id IS NOT NULL
          AND recorded_by IS NULL
          AND source_event_sequence IS NOT NULL AND source_event_sequence > 0
          AND kind IN ('reply_received', 'consent_withdrawn', 'sender_blocked'))
    );
