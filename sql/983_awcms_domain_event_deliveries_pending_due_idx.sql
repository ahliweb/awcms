-- Issue #1971 / #1968: the outbox dispatcher's per-pass reads on
-- `awcms_domain_event_deliveries` stop scaling with the pending backlog.
--
-- `awcms_domain_event_deliveries_dispatch_idx` (sql/009) is keyed
-- (tenant_id, consumer_name, order_key, event_sequence) and answers "the oldest
-- pending delivery of one order key". The dispatcher's two other questions are
-- keyed on the due time instead:
--
--   * `selectHeadOfLineDeliveries`: the due head-of-line rows of one consumer,
--     `ORDER BY next_attempt_at NULLS FIRST, id LIMIT n`, with the head-of-line
--     rule written as a NOT EXISTS over the dispatch index above;
--   * the per-pass probe "does this consumer have a due pending delivery":
--     `ORDER BY next_attempt_at NULLS FIRST LIMIT 1`.
--
-- Both read this index in order and stop after `n` rows, so the cost of a pass
-- no longer grows with the number of pending deliveries. The index is partial on
-- the one status the dispatcher reads, so delivered history never enters it.
CREATE INDEX IF NOT EXISTS awcms_domain_event_deliveries_pending_due_idx
  ON awcms_domain_event_deliveries (tenant_id, consumer_name, next_attempt_at NULLS FIRST, id)
  WHERE status = 'pending';
