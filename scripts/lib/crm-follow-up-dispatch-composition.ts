/**
 * The composition root of `crm-follow-up:dispatch` (Issue #1485, ADR-0187 slice
 * S3): what the job hands to `runCrmFollowUpDispatch`, in ONE place so a test can
 * run the very same wiring the scheduled job uses (audit of #1904, MEDIUM-1: the
 * consent sweep needs the `crm_leads` port, and a wiring that forgot it would
 * have run every pass without the sweep).
 *
 * - the e-mail adapter of the `workflow_notification` port (an INSERT into the
 *   outbox; no provider call);
 * - the `crm_leads` port adapter (ids only, read-only) the sweep walks the
 *   active contact links with.
 */
import type { ConsentSweepDeps } from "../../src/modules/crm-follow-up/application/consent-withdrawal-sweep";
import { createCrmLeadPortAdapter } from "../../src/modules/crm-leads/application/crm-lead-port-adapter";
import { createEmailWorkflowNotificationAdapter } from "../../src/modules/email/application/workflow-notification-port-adapter";
import type { WorkflowNotificationPort } from "../../src/modules/_shared/ports/workflow-notification-port";

export type CrmFollowUpDispatchComposition = {
  port: WorkflowNotificationPort;
  contactStop: ConsentSweepDeps;
};

export function createCrmFollowUpDispatchComposition(): CrmFollowUpDispatchComposition {
  return {
    port: createEmailWorkflowNotificationAdapter(),
    contactStop: { leadPort: createCrmLeadPortAdapter() }
  };
}
