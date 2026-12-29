/**
 * What `outbound:release` does with the deliveries a restored database still
 * has pending, per domain event consumer (Issue #2437). `skip`: handling an old
 * event could send something out of the deployment again. `keep`: it only
 * changes the database, and dropping it would lose a fact. A new consumer fails
 * `tests/outbound-hold-inventory.test.ts` until it is classified here.
 */
export type ConsumerAtRelease = { atRelease: "skip" | "keep"; reason: string };

const skip = (reason: string): ConsumerAtRelease => ({
  atRelease: "skip",
  reason
});
const keep = (reason: string): ConsumerAtRelease => ({
  atRelease: "keep",
  reason
});

export const CONSUMERS_AT_RELEASE: Readonly<Record<string, ConsumerAtRelease>> =
  {
    "crm_follow_up.contact_signals": keep(
      "records that a follow-up must stop; skipping it could cause a reminder"
    ),
    "crm_follow_up.lead_signals": keep("creates and closes staff tasks"),
    "crm_leads.inbound_message_intake": keep("records a lead"),
    "crm_leads.website_form_intake": keep("records a lead"),
    "domain_event_runtime.activity_rollup_projector": keep("a counter"),
    "hr_workforce.attendance_correction_settler": keep(
      "applies an approved attendance correction, which counts for pay; one repeated outcome e-mail to the requester is accepted"
    ),
    "logging.sample_event_audit_projector": keep("an audit row"),
    "omes_control.workflow_verdict_settler": skip(
      "approves a request that an external worker then picks up and carries out"
    ),
    "omnichannel_inbox.conversation_projector": keep("projects conversations"),
    "reporting.event_activity_projector": keep("a counter")
  };

export const CONSUMERS_SKIPPED_AT_RELEASE: readonly string[] = Object.entries(
  CONSUMERS_AT_RELEASE
)
  .filter(([, entry]) => entry.atRelease === "skip")
  .map(([name]) => name);
