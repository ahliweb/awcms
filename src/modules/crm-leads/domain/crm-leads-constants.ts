/**
 * Closed vocabularies and fixed names for `crm_leads` (Issue #1166, ADR-0153).
 * Every list here is closed ON PURPOSE and is also a CHECK constraint in
 * `sql/342`, so the database refuses what the validator should already have.
 *
 * There is deliberately NO product vocabulary here (ADR-0153 L2, test T-L1):
 * stage names and keys, pipeline codes and milestones are tenant data.
 *
 * Pure module: no database, no I/O.
 */

export const CRM_LEADS_MODULE_KEY = "crm_leads";

export const LEADS_ACTIVITY_CODE = "leads";
export const STAGES_ACTIVITY_CODE = "stages";
export const MERGES_ACTIVITY_CODE = "merges";
export const PIPELINES_ACTIVITY_CODE = "pipelines";
export const CONVERSIONS_ACTIVITY_CODE = "conversions";
export const MANUAL_CONVERSIONS_ACTIVITY_CODE = "manual_conversions";
export const CONTACT_LINKS_ACTIVITY_CODE = "contact_links";
export const PROFILE_LINKS_ACTIVITY_CODE = "profile_links";
export const NOTES_ACTIVITY_CODE = "notes";
export const MILESTONES_ACTIVITY_CODE = "milestones";
export const EXTENSIONS_ACTIVITY_CODE = "extensions";
export const REPORTS_ACTIVITY_CODE = "reports";
export const CONTACT_POINTS_ACTIVITY_CODE = "contact_points";

/**
 * The permission a person must hold, TENANT-WIDE, to be handed a lead as its
 * owner (Issue #1672): the right to work a lead. A read-only person is never
 * offered. A person confined to a business scope is offered a lead only when
 * their started assignment covers the scope of the lead's PIPELINE (ADR-0181);
 * a lead of a tenant-wide pipeline is never offered to a confined person.
 */
export const OWNER_ELIGIBILITY_PERMISSION_KEY = `${CRM_LEADS_MODULE_KEY}.${LEADS_ACTIVITY_CODE}.update`;

/**
 * The route guards. ADR-0153's working permission names map onto the shared,
 * closed `AccessAction` vocabulary through the activity code (`sql/343`).
 * Written out literally: the enforcement gate reads these object literals.
 */
export const CRM_LEADS_GUARDS = {
  readLeads: {
    moduleKey: CRM_LEADS_MODULE_KEY,
    activityCode: LEADS_ACTIVITY_CODE,
    action: "read" as const
  },
  createLeads: {
    moduleKey: CRM_LEADS_MODULE_KEY,
    activityCode: LEADS_ACTIVITY_CODE,
    action: "create" as const
  },
  updateLeads: {
    moduleKey: CRM_LEADS_MODULE_KEY,
    activityCode: LEADS_ACTIVITY_CODE,
    action: "update" as const
  },
  assignLeads: {
    moduleKey: CRM_LEADS_MODULE_KEY,
    activityCode: LEADS_ACTIVITY_CODE,
    action: "assign" as const
  },
  deleteLeads: {
    moduleKey: CRM_LEADS_MODULE_KEY,
    activityCode: LEADS_ACTIVITY_CODE,
    action: "delete" as const
  },
  /**
   * Anonymising erasure (Issue #1868, ADR-0141): irreversible, so it is its own
   * permission, separate from the reversible soft delete, and it requires an
   * ENROLLED MFA factor (`requiresMfaEnrolment` on the descriptor).
   */
  anonymizeLeads: {
    moduleKey: CRM_LEADS_MODULE_KEY,
    activityCode: LEADS_ACTIVITY_CODE,
    action: "anonymize" as const
  },
  restoreLeads: {
    moduleKey: CRM_LEADS_MODULE_KEY,
    activityCode: LEADS_ACTIVITY_CODE,
    action: "restore" as const
  },
  /**
   * The CSV export of the lead list (Issue #1675, ADR-0153 section 4): a bulk
   * copy of masked contact points leaves the system, so it is its own
   * permission, never granted by `leads.read`.
   */
  exportLeads: {
    moduleKey: CRM_LEADS_MODULE_KEY,
    activityCode: LEADS_ACTIVITY_CODE,
    action: "export" as const
  },
  /**
   * The data subject's ACCESS export of one lead (Issue #1684, ADR-0153 section
   * 7): a disclosure of one person's record, so it is its own permission and it
   * requires an ENROLLED MFA factor (`requiresMfaEnrolment` on the descriptor).
   */
  subjectExportLeads: {
    moduleKey: CRM_LEADS_MODULE_KEY,
    activityCode: LEADS_ACTIVITY_CODE,
    action: "subject_export" as const
  },
  /**
   * ONE contact value of ONE lead in clear (Issue #2336). Never on its own: the
   * route also decides `readLeads` for the same lead.
   */
  revealContactPoints: {
    moduleKey: CRM_LEADS_MODULE_KEY,
    activityCode: CONTACT_POINTS_ACTIVITY_CODE,
    action: "reveal" as const
  },
  moveLeads: {
    moduleKey: CRM_LEADS_MODULE_KEY,
    activityCode: STAGES_ACTIVITY_CODE,
    action: "update" as const
  },
  manageMerges: {
    moduleKey: CRM_LEADS_MODULE_KEY,
    activityCode: MERGES_ACTIVITY_CODE,
    action: "manage" as const
  },
  configurePipelines: {
    moduleKey: CRM_LEADS_MODULE_KEY,
    activityCode: PIPELINES_ACTIVITY_CODE,
    action: "configure" as const
  },
  confirmConversions: {
    moduleKey: CRM_LEADS_MODULE_KEY,
    activityCode: CONVERSIONS_ACTIVITY_CODE,
    action: "approve" as const
  },
  manualConversions: {
    moduleKey: CRM_LEADS_MODULE_KEY,
    activityCode: MANUAL_CONVERSIONS_ACTIVITY_CODE,
    action: "create" as const
  },
  readContactLinks: {
    moduleKey: CRM_LEADS_MODULE_KEY,
    activityCode: CONTACT_LINKS_ACTIVITY_CODE,
    action: "read" as const
  },
  createContactLinks: {
    moduleKey: CRM_LEADS_MODULE_KEY,
    activityCode: CONTACT_LINKS_ACTIVITY_CODE,
    action: "create" as const
  },
  revokeContactLinks: {
    moduleKey: CRM_LEADS_MODULE_KEY,
    activityCode: CONTACT_LINKS_ACTIVITY_CODE,
    action: "revoke" as const
  },
  /** The funnel report (Issue #1681, ADR-0194): aggregates only, narrowed by business scope for a confined caller. */
  readReports: {
    moduleKey: CRM_LEADS_MODULE_KEY,
    activityCode: REPORTS_ACTIVITY_CODE,
    action: "read" as const
  },
  readProfileLinks: {
    moduleKey: CRM_LEADS_MODULE_KEY,
    activityCode: PROFILE_LINKS_ACTIVITY_CODE,
    action: "read" as const
  },
  createProfileLinks: {
    moduleKey: CRM_LEADS_MODULE_KEY,
    activityCode: PROFILE_LINKS_ACTIVITY_CODE,
    action: "create" as const
  },
  revokeProfileLinks: {
    moduleKey: CRM_LEADS_MODULE_KEY,
    activityCode: PROFILE_LINKS_ACTIVITY_CODE,
    action: "revoke" as const
  },
  configureMilestones: {
    moduleKey: CRM_LEADS_MODULE_KEY,
    activityCode: MILESTONES_ACTIVITY_CODE,
    action: "configure" as const
  },
  configureExtensions: {
    moduleKey: CRM_LEADS_MODULE_KEY,
    activityCode: EXTENSIONS_ACTIVITY_CODE,
    action: "configure" as const
  },
  readNotes: {
    moduleKey: CRM_LEADS_MODULE_KEY,
    activityCode: NOTES_ACTIVITY_CODE,
    action: "read" as const
  },
  createNotes: {
    moduleKey: CRM_LEADS_MODULE_KEY,
    activityCode: NOTES_ACTIVITY_CODE,
    action: "create" as const
  },
  deleteNotes: {
    moduleKey: CRM_LEADS_MODULE_KEY,
    activityCode: NOTES_ACTIVITY_CODE,
    action: "delete" as const
  }
} as const;

/** The closed platform list (ADR-0153 section 3). Reports use these, never stage names. */
export const STAGE_CATEGORIES = [
  "new",
  "working",
  "qualified",
  "converted",
  "lost",
  "disqualified"
] as const;
export type StageCategory = (typeof STAGE_CATEGORIES)[number];

/** Terminal-looking categories that announce `lead.lost` when entered. */
export const LOST_CATEGORIES: readonly StageCategory[] = [
  "lost",
  "disqualified"
];

/**
 * The closed set of declarative guard predicates an edge may carry (ADR-0153
 * L3). No expression language, no script, no callback.
 *
 *   owner_assigned         the lead has an owner
 *   contact_point_present  the lead has at least one live contact point
 *   reason_required        the move carries a reason
 */
export const TRANSITION_GUARDS = [
  "owner_assigned",
  "contact_point_present",
  "reason_required"
] as const;
export type TransitionGuard = (typeof TRANSITION_GUARDS)[number];

/** Intake paths (ADR-0153 section 4). */
export const SOURCE_KINDS = [
  "website_form",
  "inbound_message",
  "import",
  "manual",
  "api"
] as const;
export type SourceKind = (typeof SOURCE_KINDS)[number];

/**
 * The source kinds the HTTP intake accepts. `website_form` and
 * `inbound_message` arrive ONLY through their event consumers (Issue #1674,
 * ADR-0153 section 4, O8), each under an enabled tenant rule and written by a
 * database function, never through a request: a caller who merely claims either
 * kind is refused, whether or not the consumer is active.
 */
export const HTTP_INTAKE_SOURCE_KINDS = ["manual", "import"] as const;
export type HttpIntakeSourceKind = (typeof HTTP_INTAKE_SOURCE_KINDS)[number];

/**
 * The kind of a MACHINE intake (Issue #1685). A person cannot name it: its source
 * key is namespaced by the recording service account (`channel_account_id` is
 * that account's tenant-user id, set by the route), so a person (or another
 * integration) claiming `api` could squat on an integration's event ids.
 */
export const MACHINE_INTAKE_SOURCE_KIND = "api" as const;
export type IntakeSourceKind =
  HttpIntakeSourceKind | typeof MACHINE_INTAKE_SOURCE_KIND;

/**
 * The website-form intake (Issue #1674, ADR-0153 section 4, ADR-0155). The
 * event is produced by `website_engagement`; `crm_leads` names it as a LITERAL
 * (the module reads another module's event, never its code).
 */
export const WEBSITE_ENGAGEMENT_PRODUCER_MODULE = "website_engagement";
export const WEBSITE_ENGAGEMENT_SUBMISSION_RECEIVED_EVENT_TYPE =
  "awcms.website_engagement.submission.received";

/**
 * The submission kinds a tenant rule may turn into a lead. `interaction` is
 * deliberately absent: it carries no contact detail and no consent, so a lead
 * made from one would have nobody to follow up (ADR-0153 section 4 lets only the
 * rule decide, and no rule may name it).
 */
export const WEBSITE_FORM_LEAD_KINDS = ["lead", "contact"] as const;
export type WebsiteFormLeadKind = (typeof WEBSITE_FORM_LEAD_KINDS)[number];

/**
 * The inbound-message intake (Issue #1674, ADR-0153 section 4, O8; owner decision
 * of 16 December 2026). The only source today is a customer Telegram bot: the
 * event is produced by `telegram_engagement`, which `crm_leads` names as a
 * LITERAL (the module reads another module's event, never its code). One lead
 * per contact; only a `message` creates one (never `/start`, never a membership
 * update).
 */
export const TELEGRAM_ENGAGEMENT_PRODUCER_MODULE = "telegram_engagement";
export const TELEGRAM_INTERACTION_RECEIVED_EVENT_TYPE =
  "awcms.telegram_engagement.interaction.received";

/** What an `inbound_message` rule names: the event kinds that create a lead. */
export const INBOUND_MESSAGE_RULE_KINDS = ["message"] as const;
export type InboundMessageRuleKind =
  (typeof INBOUND_MESSAGE_RULE_KINDS)[number];

/** The source kinds an intake rule may name (a closed list, like the CHECK). */
export const INTAKE_RULE_SOURCE_KINDS = [
  "website_form",
  "inbound_message"
] as const;
export type IntakeRuleSourceKind = (typeof INTAKE_RULE_SOURCE_KINDS)[number];

/** Recorded, never decided (ADR-0153 section 7, O5). Never a consent grant. */
export const LEGAL_BASES = [
  "consent",
  "contract_steps",
  "legitimate_interest",
  "not_stated"
] as const;
export type LegalBasis = (typeof LEGAL_BASES)[number];

export const CONTACT_POINT_KINDS = ["email", "phone", "platform_id"] as const;
export type ContactPointKind = (typeof CONTACT_POINT_KINDS)[number];

export const LEAD_STATUSES = ["open", "merged", "anonymized"] as const;
export type LeadStatus = (typeof LEAD_STATUSES)[number];

export const TRANSITION_KINDS = [
  "created",
  "moved",
  "stage_migrated",
  "converted",
  "conversion_reversed",
  "merged_away",
  "merge_reverted"
] as const;
export type TransitionKind = (typeof TRANSITION_KINDS)[number];

export const CONVERSION_MODES = [
  "authority_confirmed",
  "authority_unconfirmed"
] as const;
export type ConversionMode = (typeof CONVERSION_MODES)[number];

/** Field-encryption purposes (AAD and hash domains). */
export const CONTACT_POINT_AAD_PURPOSE = "crm_leads.contact_point:v1";
/** Per tenant AND per kind (ADR-0153 section 5): an email hash never equals a phone hash. */
export function contactPointHashPurpose(
  kind: ContactPointKind,
  platform: string | null
): string {
  return kind === "platform_id"
    ? `crm_leads.contact_point.platform_id.${platform ?? ""}`
    : `crm_leads.contact_point.${kind}`;
}

/** Bounds (ADR-0153 section 7: closed, bounded standard fields). */
export const MAX_STAGES_PER_REVISION = 50;
export const MAX_TRANSITIONS_PER_REVISION = 400;
export const MAX_CONTACT_POINTS_PER_REQUEST = 10;
export const MAX_REASON_LENGTH = 500;
export const MAX_NOTE_LENGTH = 1000;
/** The tenant's catalogue of milestone types (Issue #1680): authored by a holder of `milestones.configure`, so a ceiling per tenant. */
export const MAX_MILESTONE_TYPES_PER_TENANT = 200;
/** Milestones recorded on one lead (Issue #1680): each a deliberate act, counted under the lead's row lock. */
export const MAX_MILESTONES_PER_LEAD = 100;
export const MILESTONE_TYPE_STATUSES = ["active", "archived"] as const;
export type MilestoneTypeStatus = (typeof MILESTONE_TYPE_STATUSES)[number];
/**
 * Typed extensions (Issue #1679, ADR-0153 section 3, O9). NON-PII only in v1.
 * The types are the ADR's closed list MINUS `text` (owner decision 2026-12-07,
 * audit M2): a free-text value is whatever the staff type, so it cannot be
 * proven non-PII; free text stays in the lead's notes. Adding a text type back
 * is an O9 decision (ADR-0153), not a code change. The bounds are repeated as
 * CHECKs in `sql/810` and `sql/822`.
 */
export const EXTENSION_FIELD_TYPES = [
  "number",
  "date",
  "boolean",
  "enum"
] as const;
export type ExtensionFieldType = (typeof EXTENSION_FIELD_TYPES)[number];
export const EXTENSION_FIELD_STATUSES = ["active", "archived"] as const;
export type ExtensionFieldStatus = (typeof EXTENSION_FIELD_STATUSES)[number];
/** Declarations per tenant: authored by a holder of `extensions.configure`, so a ceiling. */
export const MAX_EXTENSION_FIELDS_PER_TENANT = 50;
export const MAX_EXTENSION_ENUM_VALUES = 20;
/** Values set in one request. */
export const MAX_EXTENSION_VALUES_PER_REQUEST = 50;
/** The earliest day a `date` extension and a milestone's `occurredAt` may name: a year PostgreSQL cannot store would be a 500, and a business fact older than this is a typo. */
export const EARLIEST_BUSINESS_DATE = "1900-01-01";
/** The most a number's magnitude may be (`sql/810` CHECK). */
export const MAX_EXTENSION_NUMBER = 1_000_000_000_000;
/**
 * Words of a field KEY that mark personal data (national or tax identifier,
 * contact detail, birth date, address, pay, bank). A declaration whose key
 * contains one is refused as a PII extension (fail-closed, O9). This is a
 * heuristic that catches the careless declaration; it is NOT a classifier, and
 * the explicit `pii` flag (which must be `false`) remains the declaration.
 */
export const PII_KEY_TOKENS: readonly string[] = [
  "nik",
  "ktp",
  "npwp",
  "nid",
  "ssn",
  "passport",
  "paspor",
  "dob",
  "birth",
  "birthdate",
  "birthday",
  "lahir",
  "email",
  "phone",
  "telepon",
  "whatsapp",
  "address",
  "alamat",
  "salary",
  "gaji",
  "iban",
  "rekening"
];
/** A staff note on a lead (Issue #1677): free text, so bounded; `sql/790` repeats the limit as a CHECK. */
export const MAX_LEAD_NOTE_LENGTH = 2000;
/** Live notes per lead (Issue #1677): the bound of the list, enforced under the lead's row lock. */
export const MAX_LIVE_NOTES_PER_LEAD = 200;
export const MAX_DISPLAY_NAME_LENGTH = 120;
/** The shortest part of a name a person or a client may search for (Issue #2339). */
export const MIN_NAME_SEARCH_LENGTH = 3;
export const CRM_LEADS_BODY_LIMIT_BYTES = 32 * 1024;

/**
 * Machine-credential intake (Issue #1685). The idempotency scope is its OWN
 * string, so a key a person used on `POST /leads` can never collide with, or be
 * replayed by, an integration's key (and the reverse).
 */
export const MACHINE_INTAKE_REQUEST_SCOPE = "crm_leads_lead_machine_intake";

/**
 * The per-credential budget of the machine intake, counted AFTER authentication
 * (an unauthenticated caller never reaches it, so its key space is bounded by
 * the credentials that exist) and BEFORE any database work or idempotent replay:
 * a replay and a refusal spend it like a success, so the budget is no oracle. A
 * constant, not an environment variable: widening it is a reviewed change.
 */
export const MACHINE_INTAKE_RATE_LIMIT = {
  maxAttempts: 120,
  windowMs: 60_000
} as const;
export const MAX_CANDIDATES = 50;

/** Event types (registered in `domain-event-runtime`, declared in AsyncAPI). */
export const CRM_LEADS_EVENT_VERSION = "1.0";
export const CRM_LEAD_AGGREGATE_TYPE = "crm_leads.lead";
export const CRM_LEAD_CREATED_EVENT_TYPE = "awcms.crm_leads.lead.created";
export const CRM_LEAD_STAGE_CHANGED_EVENT_TYPE =
  "awcms.crm_leads.lead.stage_changed";
export const CRM_LEAD_ASSIGNED_EVENT_TYPE = "awcms.crm_leads.lead.assigned";
export const CRM_LEAD_MERGED_EVENT_TYPE = "awcms.crm_leads.lead.merged";
export const CRM_LEAD_MERGE_REVERTED_EVENT_TYPE =
  "awcms.crm_leads.lead.merge_reverted";
export const CRM_LEAD_CONVERTED_EVENT_TYPE = "awcms.crm_leads.lead.converted";
export const CRM_LEAD_CONVERSION_REVERSED_EVENT_TYPE =
  "awcms.crm_leads.lead.conversion_reversed";
export const CRM_LEAD_LOST_EVENT_TYPE = "awcms.crm_leads.lead.lost";
/** Issue #1676: the consent authority changed (or cleared) the lead's opaque consent reference. Never a consent status. */
export const CRM_LEAD_CONSENT_CHANGED_EVENT_TYPE =
  "awcms.crm_leads.lead.consent_changed";

export const CRM_LEADS_EVENT_TYPES = [
  CRM_LEAD_CREATED_EVENT_TYPE,
  CRM_LEAD_STAGE_CHANGED_EVENT_TYPE,
  CRM_LEAD_ASSIGNED_EVENT_TYPE,
  CRM_LEAD_MERGED_EVENT_TYPE,
  CRM_LEAD_MERGE_REVERTED_EVENT_TYPE,
  CRM_LEAD_CONVERTED_EVENT_TYPE,
  CRM_LEAD_CONVERSION_REVERSED_EVENT_TYPE,
  CRM_LEAD_LOST_EVENT_TYPE,
  CRM_LEAD_CONSENT_CHANGED_EVENT_TYPE
] as const;

/**
 * Every event carries a privacy class (ADR-0153 L6). The payload itself holds
 * opaque ids and attribution references only, so it is `pseudonymous`: it
 * identifies a lead to a holder of this module's tables, and nobody else.
 */
export const CRM_LEADS_EVENT_PRIVACY_CLASS = "pseudonymous" as const;

/** The deployment switch (ADR-0153 section 1: off at deployment level by default). */
export function isCrmLeadsEnabled(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return env.CRM_LEADS_ENABLED === "true";
}

/**
 * The resource type the chokepoint sees for a lead (ADR-0181 section 3), so an
 * ABAC policy can tell a lead's scope question from any other module's.
 */
export const CRM_LEAD_RESOURCE_TYPE = "crm_lead";

/**
 * The rollback switch of ADR-0181 (Owner decision 1): `CRM_LEADS_SCOPE_ENFORCED`,
 * default ON. Read BEFORE any query, so OFF costs nothing at all.
 *
 * OFF is FAIL-OPEN BY NATURE: every caller is then treated as tenant-wide, which
 * is exactly today's behaviour before ADR-0181. That is why it exists for ONE
 * release and is then deleted, why `security:readiness` reports it while it is
 * OFF, and why the process warns at start (`warnIfCrmLeadsScopeNotEnforced`).
 * Only the exact string `false` turns it off: a typo keeps the confinement on
 * (and `config:validate` rejects a non-boolean value outright).
 */
export function isCrmLeadsScopeEnforced(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return env.CRM_LEADS_SCOPE_ENFORCED !== "false";
}
