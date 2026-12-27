import { defineModule } from "../_shared/module-contract";
import type {
  HighVolumeTableDescriptor,
  LifecycleIndexRequirement,
  SubjectDataDescriptor
} from "../_shared/module-contract";
import {
  CONSUMED_LEAD_EVENT_TYPES,
  CONTACT_REPLIED_EVENT,
  CRM_FOLLOW_UP_MODULE_KEY,
  RULES_ACTIVITY_CODE,
  STOP_SIGNALS_ACTIVITY_CODE,
  TASKS_ACTIVITY_CODE
} from "./domain/crm-follow-up-constants";
import {
  CRM_FOLLOW_UP_DEFAULT_RETENTION_DAYS,
  CRM_FOLLOW_UP_NOTIFICATIONS_LIFECYCLE_KEY,
  CRM_FOLLOW_UP_RETENTION_MAX_DAYS,
  CRM_FOLLOW_UP_RETENTION_MIN_DAYS,
  CRM_FOLLOW_UP_TASKS_LIFECYCLE_KEY,
  CRM_FOLLOW_UP_TASK_ACTIONS_LIFECYCLE_KEY
} from "./domain/crm-follow-up-lifecycle";

/**
 * One retention descriptor of the closed-task record. All three share the
 * window (twelve months, owner decision K19.8), the delegated adopter and the
 * reasons that are not per-table.
 */
function lifecycle(input: {
  key: string;
  tableName: string;
  cursorColumn: string;
  retentionClass: "operational_queue" | "communication_log";
  partitionRationale: string;
  deletionRationale: string;
  index: LifecycleIndexRequirement;
  batchLimit: number;
}): HighVolumeTableDescriptor {
  return {
    key: input.key,
    tableName: input.tableName,
    ownerModuleKey: CRM_FOLLOW_UP_MODULE_KEY,
    scope: "tenant",
    cursorColumn: input.cursorColumn,
    retentionClass: input.retentionClass,
    retentionMinDays: CRM_FOLLOW_UP_RETENTION_MIN_DAYS,
    retentionMaxDays: CRM_FOLLOW_UP_RETENTION_MAX_DAYS,
    defaultRetentionDays: CRM_FOLLOW_UP_DEFAULT_RETENTION_DAYS,
    partition: { eligible: false, rationale: input.partitionRationale },
    archive: {
      archivable: false,
      rationale:
        "A closed task holds ids, instants, a closed outcome and, when a rule made it, the tenant's own title; the free-text title of a staff task was emptied when it closed, or by the daily step once no legal hold kept it (sql/1023). Once past the window an archived copy protects nothing. A legal hold, not an archive, is how a dispute keeps it."
    },
    deletion: { mode: "hard_delete", rationale: input.deletionRationale },
    legalHold: { applicable: true, precedence: "overrides_retention" },
    requiredIndexes: [input.index],
    batchLimit: input.batchLimit,
    backupRestoreNotes:
      "Included in ordinary full-database backup/restore; no standalone archive artifact exists. A restore can bring back tasks past the window: run the retention purge after restoring. A task restored open or escalated is live work again and is never deleted by the purge.",
    executionMode: "delegated",
    existingAdopter: {
      jobCommand: "bun run crm-follow-up:retention:purge",
      purgeFunctionRef:
        "src/modules/crm-follow-up/application/crm-follow-up-retention-purge.ts#purgeCrmFollowUp",
      description:
        "Deletes whole CLOSED tasks (actions, then notifications, then the task) that have been closed, and whose notifications have been settled, for the whole window, in bounded batches, in one transaction per batch. Skips the tenant when a legal hold covers any of crm_follow_up.tasks, .task_actions or .notifications."
    }
  };
}

function stamps(input: {
  key: string;
  tableName: string;
  columns: string[];
  rationale: string;
}): SubjectDataDescriptor {
  return {
    key: `${CRM_FOLLOW_UP_MODULE_KEY}.${input.key}`,
    tableName: input.tableName,
    ownerModuleKey: CRM_FOLLOW_UP_MODULE_KEY,
    subjectColumns: input.columns.map((column) => ({
      column,
      references: "tenant_user" as const
    })),
    exportable: false,
    erasure: "severed_with_subject_row",
    rationale: input.rationale
  };
}

/** Nothing about the prospect is stored in these tables, so there is nothing of theirs to answer. */
const NO_LEAD_DATA =
  "No column holds anything about the prospect: the lead is an opaque id with no foreign key (ADR-0153: no lead copy), and a lead's own data-subject request is answered by crm_leads.";

/**
 * `crm_follow_up` — rule-versioned STAFF follow-up tasks keyed by lead events
 * (Issue #1165, ADR-0159 Accepted 2026-11-11, extending ADR-0153 N5).
 *
 * ## Status
 *
 * `active`: the worklist, task detail and rules screens
 * (`/admin/crm-follow-up`, `/{id}`, `/rules`) land with the `navigation` entry
 * in the same change (ADR-0021 criterion 1). The capability itself ships INERT,
 * off at three levels: the deployment switch `CRM_FOLLOW_UP_ENABLED`, Module
 * Management's per-tenant enable, and the module's own tenant switch (default
 * off); with the deployment switch off the screens say so. Every route is
 * default-deny.
 */
export const crmFollowUpModule = defineModule({
  key: CRM_FOLLOW_UP_MODULE_KEY,
  name: "CRM Follow-up",
  version: "0.1.0",
  status: "active",
  registerAfter: "telegram_engagement",
  description:
    "Rule-versioned follow-up tasks for STAFF, keyed by crm_leads events (Issue #1165, ADR-0159, extending ADR-0153 N5). A tenant defines rules whose revisions are IMMUTABLE once published (database trigger and no UPDATE grant): a CLOSED trigger (lead created, stage entered, lead assigned) with optional pipeline, stage-category and stage-key filters, a due offset and an optional escalation offset in WORKING minutes over the revision's own calendar (IANA zone, working weekdays, daily window, holidays), an assignee mode (the lead's owner or a fixed user), which staff notices to send and a per-lead cap on open tasks. No expression language. A member of staff who holds `tasks.create` can also date a task for one lead by hand, for themselves or a colleague (Issue #2337): a reply neither refuses nor cancels it, every other stop does, and its free-text title is emptied when the task ends or the lead's data is erased. A read-only simulation evaluates a draft revision against a sample trigger and writes nothing. A descriptor-declared consumer creates at most one task per (rule, source event), reassigns lead-owner tasks when the owner changes, and records STOP SIGNALS from conversion, loss and merge; a second consumer stops a lead's cadence when a contact actively linked to it replies (ADR-0187, port `CrmFollowUpStopPort`, ordered by the monotone event sequence; the inbox emits the event), and the dispatch pass first sweeps the event log for an `opt_out` of ANY purpose or a block by a linked contact and stops the cadence the same way (ADR-0187 slice S3), and a cadence does not start while a linked contact has an opt-out in force in any registered consent ledger (Issue #2325); staff record reply, consent-withdrawn, sender-blocked and manual stops. A stop cancels the lead's open tasks and pending notices and WINS every race: creation, stop, reassignment and dispatch serialise on a per-lead advisory lock, and a database trigger refuses a task for a stopped lead (a reply stops the tasks of rules only). Tasks move open -> escalated -> completed/cancelled with optimistic concurrency, a closed outcome and an append-only action history. `crm-follow-up:dispatch` escalates overdue tasks and hands due notices to the existing workflow_notification port (e-mail, three fixed categories whose variables cannot carry anything about the lead) after re-checking the task, the stop signals, that the recipient is still an ACTIVE user, that the recipient still covers the business scope of the task's pipeline (`scope_lost`, ADR-0183, Issue #1877), quiet hours and an hourly per-recipient cap. Nothing is ever sent to the lead; no lead copy is stored; no second workflow engine, no cross-channel facade.",
  dependencies: [
    "tenant_admin",
    "identity_access",
    "logging",
    "module_management",
    // The consumer is declared against domain_event_runtime (ADR-0134).
    "domain_event_runtime",
    // The only source of triggers and of the event-sourced stop signals.
    "crm_leads"
  ],
  // The worker allowance of sql/371 (#1165): `crm-follow-up:dispatch` runs as
  // awcms_worker. sql/371 also pins the recipient and the variable keys of
  // these three categories inside the guard (ADR-0159 section 2).
  workerEmailCategories: [
    {
      category: "crm.follow_up_assigned",
      reason: "a follow-up task was assigned to a staff user (sql/371, #1165)"
    },
    {
      category: "crm.follow_up_due",
      reason:
        "a follow-up task assigned to a staff user is due (sql/371, #1165)"
    },
    {
      category: "crm.follow_up_escalated",
      reason: "a follow-up task was escalated to a staff user (sql/371, #1165)"
    }
  ],
  type: "domain",
  api: {
    openApiPath: "openapi/modules/crm-follow-up.openapi.yaml",
    basePath: "/api/v1/crm-follow-up"
  },
  /**
   * The staff notices go through `email`'s `workflow_notification` adapter,
   * injected by the dispatch job's composition root. Optional and NOT a
   * `dependencies` edge: with `email` off or the tenant's `crm.follow_up_*`
   * templates absent the port is a silent no-op and the tasks still work.
   */
  capabilities: {
    // `CrmFollowUpStopPort` (ADR-0187, Issue #1485 O2): a producer that knows a
    // channel account and an opaque contact, never a lead, tells follow-up that
    // the contact replied. Neutral type in `_shared/ports/`; the adapter is
    // `application/contact-stop.ts`. S1 admits `reply_received` only.
    provides: ["crm_follow_up_stop"],
    consumes: [
      // A staff stop signal is accepted only for a lead that exists in the
      // tenant (audit of PR #1266, LOW-4), read through `CrmLeadPort`.
      { capability: "crm_lead", providedBy: "crm_leads" },
      // The CURRENT consent state of a linked contact (an opt-out in force holds a
      // cadence), read from `telegram_engagement`'s ledger through its SQL
      // function (ADR-0187 slice S3). Optional: a tenant without Telegram
      // contacts has no row there and nothing is held. Another module's consent
      // ledger is registered in the database, not here (Issue #2325, sql/1020).
      {
        capability: "consent_state",
        providedBy: "telegram_engagement",
        optional: true
      },
      {
        capability: "workflow_notification",
        providedBy: "email",
        optional: true
      }
    ]
  },
  domainEventConsumers: [
    {
      name: "crm_follow_up.lead_signals",
      description:
        "crm_follow_up consumer — turns crm_leads events into follow-up work: lead.created, lead.stage_changed and lead.assigned create the tasks matching active rules (at most one per rule and source event) and lead.assigned moves live lead-owner tasks to the new owner; lead.converted, lead.lost and lead.merged record a stop signal that cancels the lead's live tasks and pending notices. Trigger events for a tenant where the module is not active are ignored; stop events are recorded whenever the deployment switch is on, so a stop still wins after the module is switched back on.",
      eventTypes: [...CONSUMED_LEAD_EVENT_TYPES],
      eventVersions: ["1.0"],
      handle: async (tx, event, ctx) => {
        const { handleLeadSignal } =
          await import("./application/lead-event-consumer");

        await handleLeadSignal(tx, ctx.tenantId, event);
      }
    },
    {
      name: "crm_follow_up.contact_signals",
      description:
        "crm_follow_up consumer — awcms.omnichannel_inbox.conversation.contact_replied (ADR-0187, Issue #1485 O2): a verified inbound arrived from a contact. The consumer refuses an event that no omnichannel_inbox produced, resolves the contact to the leads ACTIVELY linked to it through crm_leads' port (contact_link_evidence that is neither revoked nor erased, lead open; no guessing, a contact with no link stops nothing), and records one reply_received stop per lead through the same write path as every stop (it cancels the tasks of rules, not a task a person dated by hand); a failure is never swallowed (the delivery is retried, then dead-lettered). The stop is ordered by the monotone INSERTION-order event_sequence of the SOURCE inbound event and is permanent from the start of the lead's cadence (the earliest of its rule tasks): a message that created the lead is ordered before that start and writes nothing, a reply after it stops every rule task and every later trigger, whichever event is processed first. The payload is bound to its source event. Recorded whenever the deployment switch is on, even while the module or the tenant switch is off. Payload is ids only; never a body, a name or a contact value.",
      eventTypes: [CONTACT_REPLIED_EVENT],
      eventVersions: ["1.0"],
      handle: async (tx, event, ctx) => {
        const { handleContactReplied } =
          await import("./application/contact-reply-consumer");
        const { createCrmLeadPortAdapter } =
          await import("../crm-leads/application/crm-lead-port-adapter");

        await handleContactReplied(tx, ctx.tenantId, event, {
          leadPort: createCrmLeadPortAdapter(),
          correlationId: ctx.correlationId
        });
      }
    }
  ],
  jobs: [
    {
      command: "bun run crm-follow-up:dispatch",
      schedule: {
        mode: "cron",
        expression: "* * * * *",
        backlog: "bounded"
      },
      purpose:
        "First records the stop of every lead whose actively linked contact withdrew consent (an opt_out of any purpose) or blocked the sender, read back from the event log in a bounded, ordered sweep before the rest of the pass (ADR-0187 slice S3). Then escalates open follow-up tasks whose escalation instant has passed (status, action row, an escalation notice for the rule's recipient) and hands due staff notices to the workflow_notification port (e-mail outbox) after re-checking that the task is live, the lead has no stop signal that reaches this task (a reply does not reach one that staff made), the recipient is still the assignee and an ACTIVE user who still covers the business scope of the task's pipeline (otherwise suppressed `scope_lost`, or `permission_missing` when the recipient lacks the key that opens a task, ADR-0183, Issue #1877), the notice is inside the rule's working hours (a staff task has no rule and is reminded at its own time) and the recipient is under the tenant's hourly cap; otherwise the notice is cancelled, suppressed or deferred. Never sends anything to a lead.",
      recommendedSchedule: "Every minute via cron/systemd timer.",
      environmentNotes:
        "Database-only operation, no external network dependency and no credential: the port's enqueue adds one row to the e-mail module's outbox, sent later by `email:dispatch`. Runs as `awcms_worker` under a per-tenant context with the grants of sql/369 (no rule or revision write, no DELETE) and the e-mail category allow-list of sql/371. Inert (visits no tenant) unless CRM_FOLLOW_UP_ENABLED=true; a tenant is visited only when Module Management and its own switch are on. Bounded per-tenant passes (50 items) in the maintenance work class; per-lead advisory lock plus SKIP LOCKED, safe alongside request traffic. `--dry-run` counts the stops owed, the escalations and the notices due now. The sweep reads the event log and the live link evidence on the column grants of sql/970 and writes only stop signals, whose values the CHECK of sql/971 bounds.",
      safeInOfflineLan: true
    },
    {
      command: "bun run crm-follow-up:retention:purge",
      schedule: {
        mode: "cron",
        expression: "45 4 * * *",
        backlog: "bounded"
      },
      purpose:
        "Delete whole CLOSED follow-up tasks (actions, then notifications, then the task) that have been closed for the retention window (default and minimum 365 days, owner decision K19.8), for every tenant (legal-hold gated, bounded batches). Never deletes an open or escalated task, a stop signal, a rule or a revision. Then empties the free-text title of every open staff task whose lead was anonymized or no longer exists, asked of crm_leads through its port, and of every closed one that a legal hold kept until now (Issue #2337, same legal-hold gate).",
      recommendedSchedule: "Daily, off-peak.",
      environmentNotes:
        "Runs regardless of the follow-up switches: a deployment that switched the module off still holds rows from when it was on. Runs as awcms_worker; sql/466 refuses that role (and, by trigger, every role) a DELETE of anything not closed/settled or younger than 365 days. A tenant that fails in either step makes the run exit non-zero; the others still run.",
      safeInOfflineLan: true
    }
  ],
  /**
   * Closed-task retention (Issue #1485, ADR-0159 O4, owner decision K19.8:
   * twelve months). The three tables are ONE record of a task and are purged
   * together by one delegated adopter; a legal hold on any of the three keys
   * stops it. Stop signals, rules and revisions are deliberately NOT here.
   */
  dataLifecycle: [
    lifecycle({
      key: CRM_FOLLOW_UP_TASKS_LIFECYCLE_KEY,
      tableName: "awcms_crm_follow_up_tasks",
      cursorColumn: "terminal_at",
      retentionClass: "operational_queue",
      partitionRationale:
        "At most one task per (rule, source lead event) and at most ten live ones per lead made by staff: bounded by lead events times active rules plus what people add by hand, and the closed tail is deleted rather than kept.",
      deletionRationale:
        "Only a task that is completed or cancelled, and has been for the whole window by the database clock (terminal_at), is eligible, and only after its actions and notifications went in the same transaction. An open or escalated task is live work. sql/466 refuses every role anything younger than 365 days.",
      index: {
        columns: ["tenant_id", "terminal_at"],
        purpose:
          "awcms_crm_follow_up_tasks_retention_idx (sql/466) -- the purge's own path over the closed tasks."
      },
      batchLimit: 200
    }),
    lifecycle({
      key: CRM_FOLLOW_UP_TASK_ACTIONS_LIFECYCLE_KEY,
      tableName: "awcms_crm_follow_up_task_actions",
      cursorColumn: "occurred_at",
      retentionClass: "operational_queue",
      partitionRationale:
        "A task's status changes at most three times plus one row per owner change of its lead: bounded by tasks times reassignments, deleted with its task.",
      deletionRationale:
        "Deleted before its task (foreign key order), only for a task that is itself being purged. sql/466 refuses a delete of an action whose task is not closed past the window.",
      index: {
        columns: ["tenant_id", "task_id"],
        purpose:
          "awcms_crm_follow_up_task_actions_task_idx (sql/369) -- actions are found and deleted by their task."
      },
      batchLimit: 5000
    }),
    lifecycle({
      key: CRM_FOLLOW_UP_NOTIFICATIONS_LIFECYCLE_KEY,
      tableName: "awcms_crm_follow_up_notifications",
      cursorColumn: "terminal_at",
      retentionClass: "communication_log",
      partitionRationale:
        "At most one row per (task, kind, recipient) and three kinds: bounded by tasks times their assignees, deleted with its task.",
      deletionRationale:
        "Deleted before its task, only for a closed task being purged and only once settled for the whole window; a pending or recently settled notification keeps its task whole. Holds ids, a kind, instants and a closed reason, never content.",
      index: {
        columns: ["tenant_id", "terminal_at"],
        purpose:
          "awcms_crm_follow_up_notifications_retention_idx (sql/466) -- (tenant, terminal_at) over settled notifications; they are deleted with their task."
      },
      batchLimit: 5000
    })
  ],
  navigation: [
    {
      labelKey: "admin.layout.nav_crm_follow_up",
      path: "/admin/crm-follow-up",
      order: 86,
      requiredPermission: "crm_follow_up.tasks.read"
    },
    {
      labelKey: "admin.layout.nav_crm_follow_up_rules",
      path: "/admin/crm-follow-up/rules",
      order: 87,
      requiredPermission: "crm_follow_up.rules.read"
    }
  ],
  permissions: [
    {
      activityCode: RULES_ACTIVITY_CODE,
      action: "read",
      description:
        "Read follow-up rules and their immutable revisions, the tenant switch, and simulate a draft revision without writing anything"
    },
    {
      activityCode: RULES_ACTIVITY_CODE,
      action: "configure",
      description:
        "Create a follow-up rule, publish a new immutable revision, archive a rule, and switch the module on or off for the tenant (high-risk, audited at warning)"
    },
    {
      activityCode: TASKS_ACTIVITY_CODE,
      action: "read",
      description:
        "Read the follow-up task queue, a task with its action history and staff notifications, and a lead's stop signals"
    },
    {
      activityCode: TASKS_ACTIVITY_CODE,
      action: "create",
      description:
        "Create a dated follow-up task for a lead, for oneself or a colleague who can work on it (refused for a closed lead, after a withdrawn consent and after a manual stop; audited)"
    },
    {
      activityCode: TASKS_ACTIVITY_CODE,
      action: "update",
      description:
        "Complete a follow-up task with a closed outcome or cancel it (optimistic concurrency, audited)"
    },
    {
      activityCode: STOP_SIGNALS_ACTIVITY_CODE,
      action: "create",
      description:
        "Record a stop signal for a lead (reply received, consent withdrawn, sender blocked, manual): cancels its open tasks and pending notifications and blocks new ones; a reply does so for the tasks of rules only (high-risk, audited at warning)"
    }
  ],
  subjectData: [
    stamps({
      key: "settings",
      tableName: "awcms_crm_follow_up_settings",
      columns: ["updated_by"],
      rationale:
        "The tenant switch and pacing cap. The only person-shaped column is the stamp of the administrator who last changed them."
    }),
    stamps({
      key: "rules",
      tableName: "awcms_crm_follow_up_rules",
      columns: ["created_by", "updated_by"],
      rationale:
        "A tenant's follow-up rule. It describes a process, not a person; its only person-shaped columns are administrator stamps."
    }),
    stamps({
      key: "rule_revisions",
      tableName: "awcms_crm_follow_up_rule_revisions",
      columns: [
        "published_by",
        "escalation_tenant_user_id",
        "fixed_assignee_tenant_user_id"
      ],
      rationale:
        "An immutable revision of a rule. Its person-shaped columns are the publishing administrator and the staff members it names as fixed assignee or escalation recipient."
    }),
    stamps({
      key: "tasks",
      tableName: "awcms_crm_follow_up_tasks",
      columns: ["assignee_tenant_user_id", "closed_by", "created_by"],
      rationale:
        "A follow-up task for a member of staff: the assignee, who closed it and, for a staff task, who made it. The lead is an opaque id with no foreign key (ADR-0153: no lead copy). The title of a staff task is free text that can name the prospect: it is not exported, because this row is found by a member of staff and the words are about somebody else, and it is erased by itself, when the task ends (sql/1023) or, at the next daily run, when the lead is anonymized or gone (Issue #2337). A legal hold on the follow-up records delays both."
    }),
    stamps({
      key: "task_actions",
      tableName: "awcms_crm_follow_up_task_actions",
      columns: ["actor_tenant_user_id", "assignee_tenant_user_id"],
      rationale: `The append-only history of a task: who acted and who it was assigned to, with closed codes only. ${NO_LEAD_DATA}`
    }),
    stamps({
      key: "stop_signals",
      tableName: "awcms_crm_follow_up_stop_signals",
      columns: ["recorded_by"],
      rationale: `An append-only stop fact about a lead (a closed kind and instants). The only tenant-user column is the staff member who recorded it. ${NO_LEAD_DATA}`
    }),
    stamps({
      key: "notifications",
      tableName: "awcms_crm_follow_up_notifications",
      columns: ["recipient_tenant_user_id"],
      rationale: `A staff notice intent: the recipient (a tenant user), a kind, instants and a closed settlement reason. ${NO_LEAD_DATA}`
    })
  ]
});
