/**
 * Closed vocabularies and fixed names for `omnichannel_inbox` (Issue #1164,
 * ADR-0160 `Accepted`).
 */
import { INBOX_SOURCE_EVENT_TYPES } from "../../_shared/inbox-source-contract";

export const OMNICHANNEL_INBOX_MODULE_KEY = "omnichannel_inbox";

export const CONVERSATIONS_ACTIVITY_CODE = "conversations";
export const TAGS_ACTIVITY_CODE = "tags";
export const SLA_POLICIES_ACTIVITY_CODE = "sla_policies";
export const PROJECTION_ACTIVITY_CODE = "projection";
export const STATUS_ACTIVITY_CODE = "status";
export const NOTES_ACTIVITY_CODE = "notes";

export const OMNICHANNEL_INBOX_GUARDS = {
  readConversations: {
    moduleKey: OMNICHANNEL_INBOX_MODULE_KEY,
    activityCode: CONVERSATIONS_ACTIVITY_CODE,
    action: "read" as const
  },
  updateConversations: {
    moduleKey: OMNICHANNEL_INBOX_MODULE_KEY,
    activityCode: CONVERSATIONS_ACTIVITY_CODE,
    action: "update" as const
  },
  assignConversations: {
    moduleKey: OMNICHANNEL_INBOX_MODULE_KEY,
    activityCode: CONVERSATIONS_ACTIVITY_CODE,
    action: "assign" as const
  },
  configureTags: {
    moduleKey: OMNICHANNEL_INBOX_MODULE_KEY,
    activityCode: TAGS_ACTIVITY_CODE,
    action: "configure" as const
  },
  readSlaPolicies: {
    moduleKey: OMNICHANNEL_INBOX_MODULE_KEY,
    activityCode: SLA_POLICIES_ACTIVITY_CODE,
    action: "read" as const
  },
  configureSlaPolicies: {
    moduleKey: OMNICHANNEL_INBOX_MODULE_KEY,
    activityCode: SLA_POLICIES_ACTIVITY_CODE,
    action: "configure" as const
  },
  /** Issue #1171, ADR-0154: the realtime `inbox.status.progress` topic. */
  readStatus: {
    moduleKey: OMNICHANNEL_INBOX_MODULE_KEY,
    activityCode: STATUS_ACTIVITY_CODE,
    action: "read" as const
  },
  /** Issue #1668, ADR-0160 K19.13: internal notes with a closed code. */
  readNotes: {
    moduleKey: OMNICHANNEL_INBOX_MODULE_KEY,
    activityCode: NOTES_ACTIVITY_CODE,
    action: "read" as const
  },
  createNotes: {
    moduleKey: OMNICHANNEL_INBOX_MODULE_KEY,
    activityCode: NOTES_ACTIVITY_CODE,
    action: "create" as const
  },
  configureProjection: {
    moduleKey: OMNICHANNEL_INBOX_MODULE_KEY,
    activityCode: PROJECTION_ACTIVITY_CODE,
    action: "configure" as const
  }
} as const;

/**
 * The permission key that makes a person ELIGIBLE to be an assignee (ADR-0160
 * section 3): somebody who can work the conversation.
 */
export const ASSIGNEE_PERMISSION_KEY = `${OMNICHANNEL_INBOX_MODULE_KEY}.${CONVERSATIONS_ACTIVITY_CODE}.update`;

/** The four envelopes of the built-in channels the projector reads. Strings, not imports: the inbox depends on the CONTRACT (AsyncAPI), never on the producing module's code. */
export const TELEGRAM_INTERACTION_RECEIVED_EVENT_TYPE =
  "awcms.telegram_engagement.interaction.received";
export const TELEGRAM_CONSENT_CHANGED_EVENT_TYPE =
  "awcms.telegram_engagement.consent.changed";
export const WEBSITE_SUBMISSION_RECEIVED_EVENT_TYPE =
  "awcms.website_engagement.submission.received";
export const WEBSITE_SUBMISSION_WITHDRAWN_EVENT_TYPE =
  "awcms.website_engagement.submission.withdrawn";

/**
 * The derived event the projection emits when it applies a verified inbound for
 * the first time (ADR-0187 section 2). Declared and registered in slice S1 so its
 * consumer (`crm_follow_up.contact_signals`) validates; EMITTED by the consumer
 * `omnichannel_inbox.projector` since slice S2, never by a rebuild.
 */
export const CONTACT_REPLIED_EVENT_TYPE =
  "awcms.omnichannel_inbox.conversation.contact_replied";
export const CONTACT_REPLIED_EVENT_VERSION = "1.0";
/** The aggregate of the derived event is the CONVERSATION, so one conversation's events keep their order (ADR-0187 section 2). */
export const INBOX_CONVERSATION_AGGREGATE_TYPE =
  "omnichannel_inbox.conversation";

export const PROJECTED_EVENT_TYPES = [
  TELEGRAM_INTERACTION_RECEIVED_EVENT_TYPE,
  TELEGRAM_CONSENT_CHANGED_EVENT_TYPE,
  WEBSITE_SUBMISSION_RECEIVED_EVENT_TYPE,
  WEBSITE_SUBMISSION_WITHDRAWN_EVENT_TYPE,
  // The neutral events of the sources other modules own (ADR-0206).
  ...INBOX_SOURCE_EVENT_TYPES
] as const;

export const PROJECTED_EVENT_VERSIONS = ["1.0"] as const;

/**
 * What the descriptor-declared CONSUMER subscribes to: every projected type
 * EXCEPT `telegram_engagement.consent.changed`. That event is also published by
 * the customer bot dispatcher under its own database role
 * (`awcms_telegram_engagement_dispatch`), which sql/374 deliberately keeps from
 * writing ANY delivery row (the #1271 audit, M1: a delivery INSERT let that role
 * forge another module's delivery). Subscribing would make every `bot_blocked`
 * / `provider_forbidden` consent fail with "permission denied" in the
 * dispatcher. Consent changes reach the projection instead (a) when a
 * conversation is created (the log is read back), (b) through the SLA job's
 * bounded sweep of recent customer-state events, and (c) through a rebuild; all
 * three are idempotent by event sequence. The sweep also covers withdrawals, as
 * a safety net for a delivery that dead-lettered.
 */
export const CONSUMED_EVENT_TYPES = [
  TELEGRAM_INTERACTION_RECEIVED_EVENT_TYPE,
  WEBSITE_SUBMISSION_RECEIVED_EVENT_TYPE,
  WEBSITE_SUBMISSION_WITHDRAWN_EVENT_TYPE,
  ...INBOX_SOURCE_EVENT_TYPES
] as const;

/** The SLA job re-applies pending customer-state events recorded within this window (idempotent). */
export const CUSTOMER_STATE_SWEEP_WINDOW_HOURS = 48;
export const CUSTOMER_STATE_SWEEP_BATCH = 2000;

/** The events that change a customer's state (applied in event-sequence order). */
export const CUSTOMER_STATE_EVENT_TYPES = [
  TELEGRAM_CONSENT_CHANGED_EVENT_TYPE,
  WEBSITE_SUBMISSION_WITHDRAWN_EVENT_TYPE
] as const;

/** The producers' aggregate types (a contact, a submission): what a conversation's opaque reference is the id of. */
export const TELEGRAM_CONTACT_AGGREGATE_TYPE = "telegram_engagement_contact";
export { WEBSITE_SUBMISSION_AGGREGATE_TYPE } from "../../_shared/ports/website-submission-port";

export const PROJECTOR_CONSUMER_NAME =
  "omnichannel_inbox.conversation_projector";

/** The two channels of the inbox itself; other modules declare more (ADR-0206). */
export const SOURCE_KINDS = ["telegram", "website"] as const;
export type SourceKind = (typeof SOURCE_KINDS)[number];

export const CONVERSATION_STATUSES = [
  "open",
  "pending",
  "resolved",
  "closed"
] as const;
export type ConversationStatus = (typeof CONVERSATION_STATUSES)[number];

/** A status that settles everything received so far (nothing is owed after it). */
export const SETTLING_STATUSES: readonly ConversationStatus[] = [
  "resolved",
  "closed"
];

export const CUSTOMER_STATES = ["active", "opted_out", "withdrawn"] as const;
export type CustomerState = (typeof CUSTOMER_STATES)[number];

export const ACTIVITY_KINDS = [
  "assigned",
  "unassigned",
  "assignee_revoked",
  "status_changed",
  "response_recorded",
  "tag_added",
  "tag_removed",
  "sla_breached"
] as const;
export type ActivityKind = (typeof ACTIVITY_KINDS)[number];

export type DueKind = "first" | "next";

export const SLA_STATES = ["none", "on_track", "breached"] as const;
export type SlaState = (typeof SLA_STATES)[number];

/**
 * The internal-note codes (Issue #1668, ADR-0160 K19.13): a FIXED PLATFORM list,
 * never free text and never tenant-authored (owner decision, 2026-12-06).
 * `awcms_inbox_notes_code_check` (sql/600) holds the same list in the database
 * and `tests/integration/omnichannel-inbox-notes.integration.test.ts` pins the
 * two equal. Adding a code is one entry here plus one small migration (see
 * sql/600), in one PR; the label of each code lives in
 * `src/lib/i18n/labels/omnichannel-inbox.ts`.
 */
export const NOTE_CODES = [
  "needs_follow_up",
  "waiting_on_customer",
  "waiting_on_internal_team",
  "escalated_to_supervisor",
  "callback_requested",
  "identity_check_needed",
  "duplicate_conversation",
  "suspected_spam",
  "handed_to_other_team",
  "resolved_outside_inbox"
] as const;
export type NoteCode = (typeof NOTE_CODES)[number];

/** The shape every note code must have (also `awcms_inbox_notes_code_shape_check`). */
export const NOTE_CODE_PATTERN = /^[a-z][a-z0-9_]{2,63}$/;

/** A hard bound on the append-only notes of one conversation (checked under the conversation row lock). */
export const MAX_NOTES_PER_CONVERSATION = 100;

export const MAX_TAGS_PER_CONVERSATION = 20;
export const MAX_LIST_LIMIT = 100;
export const DEFAULT_LIST_LIMIT = 25;
export const MAX_ACTIVITY_ON_DETAIL = 50;

/** One rebuild call replays at most this many events; the caller continues from `nextAfterSequence`. */
export const REBUILD_BATCH_LIMIT = 2000;
/**
 * The rebuild window, in days. Capped at the DEFAULT conversation retention, so
 * a rebuild cannot resurrect a conversation the default purge removed; a tenant
 * that shortened its retention passes a smaller window (documented in the
 * module README as a known limitation).
 */
export const DEFAULT_REBUILD_WINDOW_DAYS = 365;
export const MAX_REBUILD_WINDOW_DAYS = 365;

/** E-mail template key of the SLA breach notice (a tenant without it gets no mail: the port is a silent no-op). */
export const SLA_BREACH_TEMPLATE_KEY = "omnichannel_inbox.sla_breached";
/** Per tenant per SLA run, at most this many conversations are visited per step; the next run continues. */
export const SLA_SWEEP_BATCH = 500;

/**
 * The daily summary of UNASSIGNED SLA breaches (Issue #1164, ADR-0160 K19.12).
 * Recipients are the people who may assign (`conversations.assign` tenant-wide),
 * each told only the count within the scopes THEY cover. A tenant without the
 * template gets nothing, silently (the same opt-in as the assignee notice).
 */
export const SLA_UNASSIGNED_SUMMARY_TEMPLATE_KEY =
  "omnichannel_inbox.sla_unassigned_daily";
export const SUMMARY_RECIPIENT_PERMISSION_KEY = `${OMNICHANNEL_INBOX_MODULE_KEY}.${CONVERSATIONS_ACTIVITY_CODE}.assign`;
/** The summary is produced on the first run at or after this UTC hour (01:00 UTC = 08:00 WIB). */
export const SUMMARY_SEND_HOUR_UTC = 1;
export const SUMMARY_RECIPIENT_BATCH = 200;
export const SUMMARY_SCOPE_GROUP_BATCH = 500;
export const SUMMARY_RETENTION_DAYS = 90;
