-- Composite tenant-scoped foreign keys, phase 5: the domain-events group
-- (Issue #1640, step 2 of 3; needs sql/706, validated by sql/708).
--
-- Four keys inside ONE module (domain_event_runtime). Each gains a twin
-- `(tenant_id, col) -> parent (tenant_id, id)` so the database, not only the
-- application, refuses a row that names another tenant's parent.
--
--   child.col -> parent                                                  on delete
--   awcms_domain_event_deliveries.event_id -> awcms_domain_events        no action
--   awcms_domain_event_deliveries.replay_of_delivery_id
--                                  -> awcms_domain_event_deliveries      no action
--   awcms_domain_event_replays.original_delivery_id
--                                  -> awcms_domain_event_deliveries      no action
--   awcms_domain_event_replays.replay_delivery_id
--                                  -> awcms_domain_event_deliveries      no action
--
-- The ON DELETE / ON UPDATE action of each existing single-column key was read
-- from the migrated catalog (`pg_get_constraintdef`, sql/009 declares them with
-- no action clause): all four are NO ACTION, so the twins are NO ACTION too.
-- `replay_of_delivery_id` is nullable, but its old key does NOT set null, so the
-- twin does not either (no `SET NULL (col)`); a NULL reference column is not
-- checked (MATCH SIMPLE), so "not a replay" keeps its meaning. `tenant_id` is
-- NOT NULL on every table here and is never nulled.
--
-- Not in this phase: the identity group (needs the production-copy rehearsal),
-- the workflow group, the access keys and the two keys of the retired legacy
-- table awcms_access_assignments (see sql/704).
-- The single-column keys are NOT dropped here: they stay for one release as the
-- fallback (Issue #1640 plan); dropping them is a follow-up migration after
-- this one has shipped.
--
-- ## Retention and purge keep working
--
-- The only code that deletes from these tables is the delivery retention purge
-- (`purgeSettledDeliveries`, ADR-0072, run by the `awcms_worker` role). It
-- deletes settled delivery rows that NO replay row and NO replay-child delivery
-- names, which is exactly the set the NO ACTION keys let go, so its order and
-- its privileges are unchanged. Events and replays are never deleted
-- (awcms_app has no DELETE/UPDATE on events, sql/409; the worker has no DELETE
-- on events or replays). Foreign-key checks run as the table owner, so no role
-- needs a new privilege for the composite keys.
--
-- ## Supporting indexes
--
-- No new index is added: every child column already has an index that leads with
-- the column or with `(tenant_id, column)`
-- (`awcms_domain_event_deliveries_event_id_idx`, the partial
-- `awcms_domain_event_deliveries_replay_of_idx` whose `IS NOT NULL` predicate
-- every `col = $1` lookup implies, `awcms_domain_event_replays_original_idx`
-- and `awcms_domain_event_replays_replay_idx`;
-- `tests/integration/tenant-scoped-composite-fk-phase5.integration.test.ts` pins
-- it). That is the lookup PostgreSQL runs when a parent row is deleted or
-- re-keyed, so a second index per key would only add write cost.
--
-- ## Locks
--
-- Every key is added NOT VALID, so there is no table scan: each takes SHARE ROW
-- EXCLUSIVE on the child and the parent for a catalog change only, and from this
-- point new and updated child rows are checked. SHARE ROW EXCLUSIVE conflicts
-- with ROW EXCLUSIVE, so it waits behind every in-flight writer of the table and
-- makes new writers queue behind it: for awcms_domain_events (the outbox every
-- module appends to) and awcms_domain_event_deliveries (the dispatcher) that is
-- felt at once if a long transaction is open. The locks are held until the end
-- of this file's transaction (the runner wraps the file), bounded by the
-- runner's `lock_timeout` (5s); a timeout rolls the whole file back and the file
-- is safe to rerun in a quieter moment. Tables locked: awcms_domain_event_deliveries,
-- awcms_domain_events, awcms_domain_event_replays. The expensive part, checking
-- existing rows, is deliberately left to sql/708 so that its lighter lock is not
-- stacked on these.
--
-- ## Rollback
--
-- Forward-only by repo rule. To undo this step by hand, drop the four
-- constraints named below (the single-column keys are still in place, so
-- nothing is left unprotected against a missing parent). Do this BEFORE
-- dropping a sql/706 parent key.
ALTER TABLE awcms_domain_event_deliveries
  ADD CONSTRAINT awcms_domain_event_deliveries_event_tenant_fk
  FOREIGN KEY (tenant_id, event_id)
  REFERENCES awcms_domain_events (tenant_id, id)
  NOT VALID;

ALTER TABLE awcms_domain_event_deliveries
  ADD CONSTRAINT awcms_domain_event_deliveries_replay_of_tenant_fk
  FOREIGN KEY (tenant_id, replay_of_delivery_id)
  REFERENCES awcms_domain_event_deliveries (tenant_id, id)
  NOT VALID;

ALTER TABLE awcms_domain_event_replays
  ADD CONSTRAINT awcms_domain_event_replays_original_tenant_fk
  FOREIGN KEY (tenant_id, original_delivery_id)
  REFERENCES awcms_domain_event_deliveries (tenant_id, id)
  NOT VALID;

ALTER TABLE awcms_domain_event_replays
  ADD CONSTRAINT awcms_domain_event_replays_replay_tenant_fk
  FOREIGN KEY (tenant_id, replay_delivery_id)
  REFERENCES awcms_domain_event_deliveries (tenant_id, id)
  NOT VALID;
