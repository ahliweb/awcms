-- Validate the phase-5 composite tenant-scoped foreign keys of the domain-events
-- group (Issue #1640, step 3 of 3; keys added NOT VALID by sql/707).
--
-- A key added NOT VALID already checks every new and updated child row; this
-- step checks the rows that existed before it. It is a separate file on purpose:
-- the runner holds a file's locks to the end of its transaction, and VALIDATE
-- takes only SHARE UPDATE EXCLUSIVE on the child and ROW SHARE on the parent.
-- Neither blocks reads or writes, so on a live table the slow scan does not stop
-- traffic, as it would if it ran inside sql/707's stronger locks.
--
-- ## If a validation fails
--
-- The statement names the constraint and the failing row. The key stays NOT
-- VALID (still enforcing new writes) and this file rolls back; nothing else is
-- changed. A failure means some child row names a parent of ANOTHER tenant:
-- exactly the corruption the key exists to forbid. Find the rows as the table
-- owner (RLS hides them from the application role): select the child rows whose
-- reference column is not null and for which no parent row has the same id AND
-- the same tenant_id. Decide per row (repair, null the reference where the
-- column is nullable, or remove), then rerun `bun run db:migrate`. Do not drop
-- the key to get past it. The two replay keys and the delivery keys are written
-- only by `appendDomainEvent` and `replayDomainEventDelivery`, which copy the tenant of the
-- row they derive from, so a failure here would be hand-edited or restored data.
--
-- ## Large tables
--
-- Every table here can be large: events (the whole outbox, never purged),
-- deliveries (one row per event per consumer, settled rows purged after the
-- retention window) and replays (small, operator-initiated). A
-- `statement_timeout` (15 min, runner default) on the events or deliveries scan
-- is not a data problem: run the failing VALIDATE by hand without the limit,
-- then rerun the migration (the statement is a no-op on an already validated
-- key). Each VALIDATE is its own statement, so keys that already passed stay
-- validated if a later one is retried by hand.
--
-- ## Rollback
--
-- Forward-only by repo rule. VALIDATE has no inverse and needs none: dropping
-- the key (see sql/707) is the rollback of the whole phase.
ALTER TABLE awcms_domain_event_deliveries
  VALIDATE CONSTRAINT awcms_domain_event_deliveries_event_tenant_fk;

ALTER TABLE awcms_domain_event_deliveries
  VALIDATE CONSTRAINT awcms_domain_event_deliveries_replay_of_tenant_fk;

ALTER TABLE awcms_domain_event_replays
  VALIDATE CONSTRAINT awcms_domain_event_replays_original_tenant_fk;

ALTER TABLE awcms_domain_event_replays
  VALIDATE CONSTRAINT awcms_domain_event_replays_replay_tenant_fk;
