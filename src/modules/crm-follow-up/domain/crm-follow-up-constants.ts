/**
 * Closed vocabularies and fixed names for `crm_follow_up` (Issue #1165,
 * ADR-0159). Every list here is closed ON PURPOSE and is also a CHECK
 * constraint in `sql/369`, so the database refuses what the validator should
 * already have.
 *
 * There is deliberately NO product vocabulary here (ADR-0153 L2): rule codes,
 * names and task titles are tenant data.
 *
 * Pure module: no database, no I/O.
 */

export const CRM_FOLLOW_UP_MODULE_KEY = "crm_follow_up";

export const RULES_ACTIVITY_CODE = "rules";
export const TASKS_ACTIVITY_CODE = "tasks";
export const STOP_SIGNALS_ACTIVITY_CODE = "stop_signals";

/**
 * The route guards (`sql/370`, `sql/1024`). Written out literally: the enforcement gate
 * reads these object literals.
 */
export const CRM_FOLLOW_UP_GUARDS = {
  readRules: {
    moduleKey: CRM_FOLLOW_UP_MODULE_KEY,
    activityCode: RULES_ACTIVITY_CODE,
    action: "read" as const
  },
  configureRules: {
    moduleKey: CRM_FOLLOW_UP_MODULE_KEY,
    activityCode: RULES_ACTIVITY_CODE,
    action: "configure" as const
  },
  readTasks: {
    moduleKey: CRM_FOLLOW_UP_MODULE_KEY,
    activityCode: TASKS_ACTIVITY_CODE,
    action: "read" as const
  },
  /** Making a task by hand (`sql/1024`); `updateTasks` only closes one. */
  createTasks: {
    moduleKey: CRM_FOLLOW_UP_MODULE_KEY,
    activityCode: TASKS_ACTIVITY_CODE,
    action: "create" as const
  },
  updateTasks: {
    moduleKey: CRM_FOLLOW_UP_MODULE_KEY,
    activityCode: TASKS_ACTIVITY_CODE,
    action: "update" as const
  },
  createStopSignals: {
    moduleKey: CRM_FOLLOW_UP_MODULE_KEY,
    activityCode: STOP_SIGNALS_ACTIVITY_CODE,
    action: "create" as const
  }
} as const;

/**
 * Who made a task (`sql/1023`, Issue #2337): a rule, from a lead event, or a
 * member of staff. A reply stops the first and not the second.
 */
export const TASK_SOURCES = ["rule", "staff"] as const;
export type TaskSource = (typeof TASK_SOURCES)[number];

/** Why a staff task is refused for a lead (`details.reason` of the 409). */
export const STAFF_TASK_REFUSALS = [
  "lead_closed",
  "consent_withdrawn",
  "stopped"
] as const;
export type StaffTaskRefusal = (typeof STAFF_TASK_REFUSALS)[number];

/** What starts a RULE's task (ADR-0159 section 3). */
export const TRIGGER_KINDS = [
  "lead_created",
  "stage_entered",
  "lead_assigned"
] as const;
export type TriggerKind = (typeof TRIGGER_KINDS)[number];

/** ADR-0153's closed stage categories, used as a filter only. */
export const STAGE_CATEGORIES = [
  "new",
  "working",
  "qualified",
  "converted",
  "lost",
  "disqualified"
] as const;
export type StageCategory = (typeof STAGE_CATEGORIES)[number];

export const ASSIGNEE_MODES = ["lead_owner", "fixed_user"] as const;
export type AssigneeMode = (typeof ASSIGNEE_MODES)[number];

export const TASK_STATUSES = [
  "open",
  "escalated",
  "completed",
  "cancelled"
] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];
export const LIVE_TASK_STATUSES: readonly TaskStatus[] = ["open", "escalated"];

/** A completed task records one of these and no free text. */
export const TASK_OUTCOMES = [
  "reached",
  "no_answer",
  "rescheduled",
  "not_interested",
  "other"
] as const;
export type TaskOutcome = (typeof TASK_OUTCOMES)[number];

/** Stop kinds (ADR-0159 section 5). */
export const STOP_KINDS = [
  "converted",
  "lost",
  "merged",
  "reply_received",
  "consent_withdrawn",
  "sender_blocked",
  "manual"
] as const;
export type StopKind = (typeof STOP_KINDS)[number];

/**
 * Where a stop signal came from (sql/369, widened by sql/970): a `crm_leads`
 * lead event, a staff member, or an INBOUND event of a linked contact
 * (ADR-0187). Only `inbound_event` carries an event sequence.
 */
export const STOP_SOURCES = ["lead_event", "staff", "inbound_event"] as const;
export type StopSource = (typeof STOP_SOURCES)[number];

/**
 * The kinds the contact-stop port records (ADR-0187 section 1). Slice S1 admitted
 * `reply_received` only; slice S3 adds the consent kinds, together with the
 * widening of the database CHECK (sql/971): `consent_withdrawn` (an `opt_out`,
 * owner decision 2: of ANY purpose) and `sender_blocked` (an `opt_out` whose
 * method is a block or a provider refusal).
 */
export const CONTACT_STOP_KINDS = [
  "reply_received",
  "consent_withdrawn",
  "sender_blocked"
] as const;
export type ContactStopKind = (typeof CONTACT_STOP_KINDS)[number];

/** The kinds staff may record by hand; the other three come from lead events only. */
export const STAFF_STOP_KINDS = [
  "reply_received",
  "consent_withdrawn",
  "sender_blocked",
  "manual"
] as const;
export type StaffStopKind = (typeof STAFF_STOP_KINDS)[number];

export type CancelReason = "manual_cancel" | `stop_${StopKind}`;

export const NOTIFICATION_KINDS = ["assigned", "due", "escalated"] as const;
export type NotificationKind = (typeof NOTIFICATION_KINDS)[number];

/** The e-mail category per notification kind (`sql/371`, `email-template-categories.ts`). */
export const NOTIFICATION_TEMPLATE_KEYS: Readonly<
  Record<NotificationKind, string>
> = {
  assigned: "crm.follow_up_assigned",
  due: "crm.follow_up_due",
  escalated: "crm.follow_up_escalated"
};

/** Bounds. */
export const MAX_DUE_AFTER_MINUTES = 43200;
export const MAX_ESCALATE_AFTER_MINUTES = 43200;
export const MAX_OPEN_PER_LEAD = 5;
/** Live staff tasks one lead may hold: a person adds them one at a time. */
export const MAX_LIVE_STAFF_TASKS_PER_LEAD = 10;
/** How far ahead a member of staff may date a task. */
export const MAX_STAFF_TASK_DAYS_AHEAD = 366;
export const MAX_HOLIDAYS = 366;
export const MAX_TITLE_LENGTH = 120;
export const MAX_NAME_LENGTH = 120;
export const MAX_RULES_LISTED = 200;
export const CRM_FOLLOW_UP_BODY_LIMIT_BYTES = 16 * 1024;

/** The lead events this module consumes (published by `crm_leads`). */
export const LEAD_CREATED_EVENT = "awcms.crm_leads.lead.created";
export const LEAD_STAGE_CHANGED_EVENT = "awcms.crm_leads.lead.stage_changed";
export const LEAD_ASSIGNED_EVENT = "awcms.crm_leads.lead.assigned";
export const LEAD_MERGED_EVENT = "awcms.crm_leads.lead.merged";
export const LEAD_CONVERTED_EVENT = "awcms.crm_leads.lead.converted";
export const LEAD_LOST_EVENT = "awcms.crm_leads.lead.lost";

export const CONSUMED_LEAD_EVENT_TYPES = [
  LEAD_CREATED_EVENT,
  LEAD_STAGE_CHANGED_EVENT,
  LEAD_ASSIGNED_EVENT,
  LEAD_MERGED_EVENT,
  LEAD_CONVERTED_EVENT,
  LEAD_LOST_EVENT
] as const;

/**
 * The derived event the omnichannel inbox emits when a verified inbound is
 * applied (ADR-0187 section 2), and the consumer it feeds. A string, not an
 * import: this module depends on the CONTRACT (AsyncAPI), never on the
 * inbox's code (a System module, ADR-0013).
 */
export const CONTACT_REPLIED_EVENT =
  "awcms.omnichannel_inbox.conversation.contact_replied";
export const CONTACT_REPLIED_PRODUCER_MODULE = "omnichannel_inbox";

/**
 * The inbound envelopes a `contact_replied` event may point at through its
 * `sourceEventId`: the only two the inbox projects as an inbound. The consumer
 * refuses a pointer at anything else, so a forged event cannot borrow the
 * ordering of an unrelated event.
 */
export const CONTACT_REPLY_SOURCE_EVENT_TYPES = [
  "awcms.telegram_engagement.interaction.received",
  "awcms.website_engagement.submission.received"
] as const;

/**
 * The consent envelope the sweep reads back from the event log (ADR-0187 slice
 * S3). Strings, not imports: this module depends on the CONTRACT (AsyncAPI),
 * never on `telegram_engagement`'s code.
 *
 * It is READ BACK, not subscribed to: `awcms.telegram_engagement.consent.changed`
 * can be appended by `awcms_telegram_engagement_dispatch` (a block, a provider
 * 403), a role that holds no delivery INSERT on purpose (sql/374), so a consumer
 * of that type would make the producer fail with "permission denied" and a
 * blocked bot's consent would never be recorded
 * (`tests/domain-event-delivery-forbidden-subscriptions.test.ts`).
 */
export const CONSENT_CHANGED_EVENT =
  "awcms.telegram_engagement.consent.changed";
export const CONSENT_CHANGED_PRODUCER_MODULE = "telegram_engagement";
export const CONSENT_CHANGED_AGGREGATE_TYPE = "telegram_engagement_contact";
/** The consent methods that mean the sender was BLOCKED (kind `sender_blocked`); every other `opt_out` is `consent_withdrawn`. */
export const SENDER_BLOCKED_METHODS = [
  "bot_blocked",
  "provider_forbidden"
] as const;
/** Events handled per tenant per pass; the batch loop repeats the pass while it makes progress. */
export const CONSENT_SWEEP_BATCH = 50;

/** The deployment switch (ADR-0159 section 1: off by default). */
export function isCrmFollowUpEnabled(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return env.CRM_FOLLOW_UP_ENABLED === "true";
}

/**
 * Whether the dispatcher re-checks that a notice's recipient still covers the
 * task's business scope (Issue #1877, ADR-0183 section 2, Owner decision 6).
 *
 * It is the SAME switch that governs the confinement of leads and follow-up,
 * `CRM_LEADS_SCOPE_ENFORCED` (ADR-0183 Owner decision 3: no second rollback
 * switch), read here as the one-line rule `crm_leads` states
 * (`isCrmLeadsScopeEnforced`): default ON, only the exact string `false` turns
 * it off. This module may not import `crm_leads` (ADR-0183 section 1), so the
 * rule is restated, and `tests/crm-follow-up-scope-lost-contract.test.ts` pins
 * that the two agree. OFF is fail-open by nature and reported by
 * `security:readiness`.
 */
export function isCrmFollowUpScopeRecheckEnabled(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return env.CRM_LEADS_SCOPE_ENFORCED !== "false";
}
