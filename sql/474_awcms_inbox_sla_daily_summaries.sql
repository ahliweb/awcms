-- omnichannel_inbox -- daily summary of unassigned SLA breaches (Issue #1164,
-- ADR-0160 decision K19.12, owner decision of 24 November 2026).
--
-- One row per (tenant, UTC day) records that the day's summary has been
-- produced. It is the idempotency key: the SLA job runs every five minutes, the
-- summary goes out once per tenant per day, and a retry after a failure (the
-- row and the e-mail outbox rows commit in ONE transaction) never double-sends.
--
-- Counts only. No conversation id, no customer reference, no recipient: who was
-- told is answered by the outbox and the audit event, and a count cannot leak
-- a customer. Aged rows are pruned by the SLA job itself (as awcms_app, 90
-- days); awcms_worker gets only the (id, tenant, cursor) SELECT the lifecycle
-- dry-run snapshot of a delegated descriptor reads.

CREATE TABLE IF NOT EXISTS awcms_inbox_sla_summaries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES awcms_tenants (id),
  summary_date date NOT NULL,
  unassigned_breached integer NOT NULL,
  recipients integer NOT NULL,
  queued integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT awcms_inbox_sla_summaries_day_key UNIQUE (tenant_id, summary_date),
  CONSTRAINT awcms_inbox_sla_summaries_counts_check
    CHECK (unassigned_breached >= 0 AND recipients >= 0 AND queued >= 0)
);

CREATE INDEX IF NOT EXISTS awcms_inbox_sla_summaries_created_at_idx
  ON awcms_inbox_sla_summaries (tenant_id, created_at);

COMMENT ON TABLE awcms_inbox_sla_summaries IS
  'Issue #1164 / ADR-0160 K19.12 -- one row per tenant per UTC day that the unassigned-SLA-breach summary was produced (idempotency key) with the counts only. Pruned after 90 days by omnichannel-inbox:sla.';

ALTER TABLE awcms_inbox_sla_summaries ENABLE ROW LEVEL SECURITY;
ALTER TABLE awcms_inbox_sla_summaries FORCE ROW LEVEL SECURITY;

CREATE POLICY awcms_inbox_sla_summaries_tenant_isolation
  ON awcms_inbox_sla_summaries
  USING (tenant_id = current_setting('app.current_tenant_id')::uuid)
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id')::uuid);

-- The runtime reads, inserts and prunes; it never edits a recorded day.
REVOKE UPDATE, TRUNCATE ON awcms_inbox_sla_summaries FROM awcms_app;
REVOKE ALL ON awcms_inbox_sla_summaries FROM awcms_worker;
GRANT SELECT (id, tenant_id, created_at) ON awcms_inbox_sla_summaries TO awcms_worker;
