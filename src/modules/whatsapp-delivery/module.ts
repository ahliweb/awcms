import type { HighVolumeTableDescriptor } from "../_shared/module-contract";
import { defineModule } from "../_shared/module-contract";
import {
  WHATSAPP_CONSENT_GRANTED_EVENT_TYPE,
  WHATSAPP_CONSENT_WITHDRAWN_EVENT_TYPE,
  WHATSAPP_DISPATCH_FAILED_EVENT_TYPE,
  WHATSAPP_MESSAGE_EXPIRED_EVENT_TYPE,
  WHATSAPP_MESSAGE_FAILED_EVENT_TYPE,
  WHATSAPP_MESSAGE_PROVIDER_STATUS_CHANGED_EVENT_TYPE,
  WHATSAPP_MESSAGE_QUEUED_EVENT_TYPE,
  WHATSAPP_MESSAGE_SENT_EVENT_TYPE,
  WHATSAPP_MODULE_KEY
} from "./domain/whatsapp-events";
import {
  WHATSAPP_ATTEMPTS_LIFECYCLE_KEY,
  WHATSAPP_CONSENTS_LIFECYCLE_KEY,
  WHATSAPP_MEDIA_REQUESTS_LIFECYCLE_KEY,
  WHATSAPP_MESSAGES_LIFECYCLE_KEY,
  WHATSAPP_SERVICE_WINDOWS_LIFECYCLE_KEY,
  WHATSAPP_SUPPRESSIONS_LIFECYCLE_KEY,
  WHATSAPP_WEBHOOK_RECEIPTS_LIFECYCLE_KEY
} from "./domain/whatsapp-lifecycle-keys";

export {
  WHATSAPP_ATTEMPTS_LIFECYCLE_KEY,
  WHATSAPP_CONSENTS_LIFECYCLE_KEY,
  WHATSAPP_MESSAGES_LIFECYCLE_KEY,
  WHATSAPP_SUPPRESSIONS_LIFECYCLE_KEY
};

/**
 * Consents and suppressions are privacy decisions, never purged by age: deleting
 * a suppression would quietly resume sending to someone who asked to stop. They
 * answer the retention question on the record rather than by silence.
 */
function retainedDecision(input: {
  key: string;
  tableName: string;
  why: string;
  indexPurpose: string;
}): HighVolumeTableDescriptor {
  return {
    key: input.key,
    tableName: input.tableName,
    ownerModuleKey: WHATSAPP_MODULE_KEY,
    scope: "tenant",
    cursorColumn: "created_at",
    retentionClass: "system_event",
    retentionMinDays: 2555,
    retentionMaxDays: 3650,
    defaultRetentionDays: 3650,
    partition: {
      eligible: false,
      rationale:
        "Bounded by the number of distinct recipients a tenant has dealt with, not by traffic — it does not grow with how much is sent."
    },
    archive: { archivable: false, rationale: input.why },
    deletion: {
      mode: "hard_delete",
      rationale:
        "Not performed by any job. A consent or suppression is a decision the recipient made or that was made about them; removal is an explicit, audited operator action (suppression DELETE) or a data-subject erasure that clears the hash, never an age-based sweep."
    },
    legalHold: { applicable: true, precedence: "overrides_retention" },
    requiredIndexes: [
      {
        columns: ["tenant_id", "recipient_hash"],
        purpose: input.indexPurpose
      }
    ],
    batchLimit: 5000,
    backupRestoreNotes:
      "Included in ordinary full-database backup/restore. Restoring an old backup can revive a consent that was withdrawn afterwards; the dispatch-time re-check reads the restored row, so after a restore re-apply withdrawals recorded in the audit log before re-enabling WHATSAPP_ENABLED.",
    executionMode: "delegated",
    existingAdopter: {
      purgeFunctionRef:
        "none — retained for the life of the tenant; see ADR-0133 section 4",
      description:
        "There is deliberately no purge mechanism; this descriptor exists so the table answers the retention question on the record rather than by silence."
    }
  };
}

export const whatsappDeliveryModule = defineModule({
  key: WHATSAPP_MODULE_KEY,
  name: "WhatsApp Delivery",
  version: "0.1.0",
  /**
   * `active`: the operator screen (`/admin/whatsapp`) lands with its
   * `navigation` entry in this same change, which is ADR-0021 criterion 1 and
   * what `tests/admin-media-page-contract.test.ts` measures. The capability
   * itself ships INERT — `WHATSAPP_ENABLED` is off by default and the dispatcher
   * claims nothing without it.
   */
  status: "active",
  description:
    "Generic WhatsApp delivery capability (Issue #963, ADR-0133 phase 1) for any module that must send a WhatsApp message — booking reminders, hr_payroll notices, a downstream commerce adapter. A WhatsApp-specific `WhatsappDeliveryPort` (`_shared/ports/whatsapp-delivery-port.ts`, deliberately NOT a multi-channel facade) whose `enqueue` is one INSERT in the CALLER's transaction; a tenant-scoped queue and per-attempt ledger (`sql/178`); a claim/send/finalise dispatcher (`bun run whatsapp:dispatch`) with lease-based claiming, backoff, a circuit breaker and no network I/O inside a transaction; provider adapters for Meta Cloud API and Fonnte plus a safe `log` adapter for the DEPLOYMENT sender (`sender_account_id` NULL), chosen from the environment (never from a request); sender-aware routing (Issue #1141, ADR-0148 section 4) on the SAME queue: an immutable nullable `sender_account_id` snapshotted at enqueue from the explicit sender, the thread's sender (reply affinity) or the prospective per-business-scope default policy, the adapter and credential resolved from the tenant's own `channel_accounts` record in the dispatcher (never a request-supplied token, phone number id or device id), per-sender lanes with fair claiming, breaker, hourly and daily caps and diagnostics, and a sender that cannot send refused at enqueue and failed terminally at dispatch, never rerouted to another sender, number or provider (port version 1.1.0, additive); a template registry keyed by module-prefixed `templateKey` with ONE purpose per template and a variable allow-list that drops unlisted variables; purpose classes (transactional, security, marketing) with an independent consent store (marketing needs an explicit recorded opt-in, checked at enqueue AND again at dispatch, and never inferred from segment membership), a suppression list that provider hard failures feed, security-class expiry (`expired`, never sent late) and secrets cleared from the row at a terminal state; the phone number is E.164-normalised, stored raw in exactly one column and masked or hashed everywhere else, including logs, audit rows and domain events. It is a channel queue table, the repo's third after email and push — ADR-0133 section 3: what is refused is a SECOND WHATSAPP queue, one per consuming domain, so booking, hr and commerce all enqueue through this module's single queue. Operator surface: /admin/whatsapp. Ships INERT — without WHATSAPP_ENABLED=true enqueue returns `refused: DISABLED` and the dispatcher claims nothing.",
  dependencies: [
    "tenant_admin",
    "profile_identity",
    "logging",
    "domain_event_runtime"
  ],
  type: "system",
  capabilities: {
    provides: ["whatsapp_delivery"],
    // Issue #1141, ADR-0148 section 4: a message may name a tenant-owned sender
    // (a `channel_accounts` row). Optional: with no sender named and no policy
    // configured nothing here is consulted and the deployment sender is used
    // exactly as before. The adapter is loaded lazily by
    // `infrastructure/channel-account-port-loader.ts` (the sender-resolution
    // adapter, which holds no secret); the credential adapter is composed only
    // by `scripts/whatsapp-dispatch.ts`. A soft edge, NOT a `dependencies`
    // entry: switching `channel_accounts` off must not strand a tenant's queue.
    consumes: [
      {
        capability: "channel_account",
        providedBy: "channel_accounts",
        optional: true
      }
    ]
  },
  api: {
    openApiPath: "openapi/modules/whatsapp-delivery.openapi.yaml",
    basePath: "/api/v1/whatsapp"
  },
  events: {
    asyncApiPath: "asyncapi/awcms-domain-events.asyncapi.yaml",
    publishes: [
      WHATSAPP_MESSAGE_QUEUED_EVENT_TYPE,
      WHATSAPP_MESSAGE_SENT_EVENT_TYPE,
      WHATSAPP_MESSAGE_FAILED_EVENT_TYPE,
      WHATSAPP_MESSAGE_EXPIRED_EVENT_TYPE,
      WHATSAPP_CONSENT_GRANTED_EVENT_TYPE,
      WHATSAPP_CONSENT_WITHDRAWN_EVENT_TYPE,
      WHATSAPP_DISPATCH_FAILED_EVENT_TYPE,
      WHATSAPP_MESSAGE_PROVIDER_STATUS_CHANGED_EVENT_TYPE
    ],
    subscribes: []
  },
  /**
   * Ten permissions, every one enforced by an endpoint added in the same
   * change and seeded by `sql/179`. Queueing a message is deliberately NOT a
   * permission here: it is a capability-port call authorised by the CONSUMER's
   * own permission for its own business action.
   */
  permissions: [
    {
      activityCode: "messages",
      action: "read",
      description:
        "Read this tenant's WhatsApp queue state and recent delivery attempts (recipients masked)"
    },
    {
      activityCode: "messages",
      action: "cancel",
      description:
        "Cancel a WhatsApp message that is still waiting in the queue (refused once it is being sent)"
    },
    {
      activityCode: "suppressions",
      action: "read",
      description: "Read the WhatsApp suppression list (recipients masked)"
    },
    {
      activityCode: "suppressions",
      action: "create",
      description: "Suppress a number so no WhatsApp message is sent to it"
    },
    {
      activityCode: "suppressions",
      action: "delete",
      description:
        "Remove a WhatsApp suppression entry, resuming delivery to that number"
    },
    {
      activityCode: "consents",
      action: "read",
      description:
        "Read recorded WhatsApp marketing consents (recipients masked)"
    },
    {
      activityCode: "consents",
      action: "create",
      description:
        "Record a recipient's explicit WhatsApp marketing opt-in with its source"
    },
    {
      activityCode: "consents",
      action: "restore",
      description:
        "Reinstate a WhatsApp marketing opt-in over a recipient's recorded opt-out, citing evidence (high-risk: it reverses an opt-out)"
    },
    {
      activityCode: "consents",
      action: "withdraw",
      description:
        "Record a recipient's WhatsApp marketing opt-out; queued marketing messages to them are cancelled"
    },
    {
      activityCode: "templates",
      action: "read",
      description:
        "Read the registered WhatsApp templates (key, purpose, allowed variables)"
    },
    {
      activityCode: "senders",
      action: "read",
      description:
        "Read this tenant's WhatsApp senders with queue, quota and availability diagnostics, and the default-sender policy (never a credential or a number)"
    },
    {
      activityCode: "sender_policy",
      action: "configure",
      description:
        "Set or clear the default WhatsApp sender of a business scope; affects later messages only (high-risk, audited at warning)"
    },
    {
      // Issue #1171, ADR-0154: the realtime progress topic
      // `whatsapp.sender.progress` (REST snapshot + SSE stream), seeded by
      // `sql/360`. Separate from `senders.read` so live progress can be granted
      // without the sender diagnostics, and revoked on its own mid-stream.
      activityCode: "progress",
      action: "read",
      description:
        "Watch one WhatsApp sender's delivery progress live (counts per status and message ids with their status; never a number, a body or a provider response)"
    },
    {
      activityCode: "meta_templates",
      action: "read",
      description:
        "Read the Meta template approvals per WABA and each WABA's restriction and messaging-limit signals"
    },
    {
      activityCode: "meta_templates",
      action: "configure",
      description:
        "Record a Meta template approval status on a WABA (approved needs evidence; high-risk, audited at warning)"
    },
    {
      activityCode: "meta_signals",
      action: "configure",
      description:
        "Clear a recorded WABA restriction once it was verified lifted at Meta (high-risk, audited at warning)"
    }
  ],
  navigation: [
    {
      labelKey: "admin.layout.nav_whatsapp",
      path: "/admin/whatsapp",
      order: 81,
      requiredPermission: "whatsapp_delivery.messages.read"
    }
  ],
  jobs: [
    {
      command: "bun run whatsapp:dispatch",
      schedule: {
        mode: "cron",
        expression: "1-59/2 * * * *",
        backlog: "bounded"
      },
      purpose:
        "Drain the due WhatsApp queue (claim-lease, expiry and consent re-check, retry/backoff, circuit breaker, hard-failure suppression) for every active tenant.",
      recommendedSchedule: "Every 1-2 minutes via cron/systemd timer.",
      environmentNotes:
        'No-op when WHATSAPP_ENABLED is not "true" — safe to schedule regardless of deployment profile. On an offline/LAN deployment it stays a no-op, since no provider is reachable.',
      safeInOfflineLan: true
    },
    {
      command: "bun run whatsapp:media:fetch",
      schedule: {
        mode: "cron",
        expression: "*/2 * * * *",
        backlog: "bounded"
      },
      purpose:
        "Fetch from Meta the files people sent that a module of the app asked for (requestInboundMedia, Issue #2359), check each one, and hand it to that module. One file at a time, for every active tenant. Keeps no file.",
      recommendedSchedule: "Every 2 minutes via cron/systemd timer.",
      environmentNotes:
        'No-op unless WHATSAPP_ENABLED and WHATSAPP_MEDIA_FETCH_ENABLED are both "true". Needs CHANNEL_SECRETS_ENCRYPTION_KEYS, as whatsapp:dispatch does, and outbound access to lookaside.fbsbx.com besides graph.facebook.com.',
      safeInOfflineLan: true
    },
    {
      command: "bun run whatsapp:queue:purge",
      schedule: {
        mode: "cron",
        expression: "55 3 * * *",
        backlog: "bounded"
      },
      purpose:
        "Expire non-terminal WhatsApp messages past their expiry (clearing a secret-bearing body) for every tenant, then delete TERMINAL queue rows and spent delivery attempts past their retention windows (legal-hold gated, bounded batches). Never deletes a waiting message, a consent or a suppression.",
      recommendedSchedule: "Daily, off-peak.",
      environmentNotes:
        "Runs regardless of WHATSAPP_ENABLED: a deployment that turned WhatsApp OFF still has rows from when it was on, and nothing else will ever clean them up.",
      safeInOfflineLan: true
    },
    {
      command: "bun run whatsapp:meta:preflight",
      schedule: {
        mode: "manual",
        because:
          "A read-only operator check (Issue #1298 L5) run once, before the tenant-owned Meta path is enabled on a deployment that already holds Meta numbers, and again after fixing what it names. Scheduling it would only repeat a report nobody is waiting for; the dispatcher already fails a bad row terminally by itself."
      },
      purpose:
        "List, per tenant, the connected Meta numbers with no live WABA parent and the queued rows that would fail terminally at their next dispatch (no sendable template approval of the right category on the number's WABA, or free text outside the 24-hour window), OTP rows counted apart. Applies the dispatcher's own rule. Writes nothing, calls no provider, prints ids and counts only.",
      recommendedSchedule:
        "Once by an operator before enabling the Meta path, and after each fix. See docs/awcms/whatsapp-meta-enable-runbook.md.",
      environmentNotes:
        "Needs WORKER_DATABASE_URL (three SELECTs per tenant as awcms_worker). Exit code 1 when anything would fail.",
      safeInOfflineLan: true
    }
  ],
  /**
   * ADR-0094. A message is addressed to a number, so the person is reached
   * through the optional `profile_id` (a profile-addressed message) and the
   * sender stamp; the number columns are cleared on erasure because they are a
   * copy no severance reaches.
   */
  subjectData: [
    {
      key: "whatsapp_delivery.whatsapp_messages",
      tableName: "awcms_whatsapp_messages",
      ownerModuleKey: WHATSAPP_MODULE_KEY,
      subjectColumns: [
        { column: "profile_id", references: "profile", kind: "subject" },
        { column: "created_by", references: "tenant_user", kind: "actor" }
      ],
      exportable: true,
      erasure: "anonymize",
      rationale:
        "WhatsApp messages addressed to this person's profile (and, as actions the export reports but an erasure does not touch, those they queued for other people), with the recipient number, rendered body and merge variables. A message to a bare number, with no profile, is erased when the number is one of theirs; one addressed to another profile is not. One to a business-scoped user id names no profile and is erased by the module that knows the id (Issue #2347). The number, hash, body and variables are cleared on erasure because they are a copy no severance reaches, and a message still waiting is cancelled (Issue #2341).",
      redactedColumns: [
        "recipient",
        "recipient_hash",
        "variables",
        "body",
        "idempotency_key",
        "attachment_reference",
        "attachment_sha256"
      ],
      anonymizedColumns: [
        "recipient",
        "recipient_hash",
        "recipient_masked",
        "variables",
        "body",
        "attachment_reference",
        "attachment_sha256",
        "attachment_name"
      ],
      eraser: {
        alsoWrites: [
          "whatsapp_delivery.whatsapp_consents",
          "whatsapp_delivery.whatsapp_delivery_attempts",
          "whatsapp_delivery.whatsapp_media_requests",
          "whatsapp_delivery.whatsapp_service_windows",
          "whatsapp_delivery.whatsapp_suppressions"
        ],
        blockedBy: async (tx, subject, legalHoldGuard) => {
          const { whatsappErasureBlockedBy } =
            await import("./application/whatsapp-recipient-erasure");

          return whatsappErasureBlockedBy(tx, subject, legalHoldGuard);
        },
        erase: async (tx, subject) => {
          const { eraseWhatsappSubject } =
            await import("./application/whatsapp-recipient-erasure");

          return eraseWhatsappSubject(tx, subject);
        }
      }
    },
    {
      key: "whatsapp_delivery.whatsapp_consents",
      tableName: "awcms_whatsapp_consents",
      ownerModuleKey: WHATSAPP_MODULE_KEY,
      // Both columns are ACTOR stamps (Issue #1834, contract 4.22.0): the
      // operator who recorded the opt-in or opt-out. The row is the RECIPIENT's
      // consent, keyed by a hash of their number. Erasing the operator must not
      // clear that hash: a consent or an opt-out that no longer matches its
      // number is a consent the sender can no longer honour or prove. The
      // stamps sever when the identity row is anonymised.
      subjectColumns: [
        { column: "created_by", references: "tenant_user", kind: "actor" },
        { column: "withdrawn_by", references: "tenant_user", kind: "actor" }
      ],
      exportable: true,
      erasure: "severed_with_subject_row",
      rationale:
        "Recorded WhatsApp marketing opt-ins and opt-outs, and who recorded them. Keyed by a hash of the number, so it is reached by the operator's stamp; it is NOT erased with the operator, because the hash and masked number are the recipient's consent record and the operator's stamp severs when the identity is anonymised. When the RECIPIENT is erased, the masked number goes; a withdrawn consent keeps its keyed hash, because it refuses the next message, and a granted one is unlinked (Issue #2341).",
      redactedColumns: ["recipient_hash"]
    },
    {
      key: "whatsapp_delivery.whatsapp_suppressions",
      tableName: "awcms_whatsapp_suppressions",
      ownerModuleKey: WHATSAPP_MODULE_KEY,
      // `created_by` is an ACTOR stamp (Issue #1834): the operator who recorded
      // the suppression. The row is the recipient's opt-out; clearing its hash
      // would let the next campaign reach a number that asked to stop.
      subjectColumns: [
        { column: "created_by", references: "tenant_user", kind: "actor" }
      ],
      exportable: true,
      erasure: "severed_with_subject_row",
      rationale:
        "Numbers that stopped receiving WhatsApp, why, and who suppressed them. A suppression is itself a privacy decision, so the record survives erasure of the operator who recorded it, with the actor stamp severed; clearing it would let a campaign reach a number that opted out. When the RECIPIENT is erased, the masked number goes and the keyed hash stays, for the same reason (Issue #2341).",
      redactedColumns: ["recipient_hash"]
    },
    {
      key: "whatsapp_delivery.whatsapp_sender_policies",
      tableName: "awcms_whatsapp_sender_policies",
      ownerModuleKey: WHATSAPP_MODULE_KEY,
      subjectColumns: [{ column: "changed_by", references: "tenant_user" }],
      exportable: false,
      erasure: "severed_with_subject_row",
      rationale:
        "The default WhatsApp sender per business scope, with its configuration version. The row describes which of the tenant's own accounts speaks for a scope, not a person; its only person-shaped column is the stamp of the administrator who last changed it, which resolves to nobody once that identity is anonymised."
    },
    {
      key: "whatsapp_delivery.whatsapp_meta_templates",
      tableName: "awcms_whatsapp_meta_templates",
      ownerModuleKey: WHATSAPP_MODULE_KEY,
      subjectColumns: [{ column: "updated_by", references: "tenant_user" }],
      exportable: false,
      erasure: "severed_with_subject_row",
      rationale:
        "Issue #1143. Which Meta template is approved on which of the tenant's WABAs. The row describes the business's own template, not a person; its only person-shaped column is the stamp of the operator who last recorded it, which resolves to nobody once that identity is anonymised."
    },
    {
      key: "whatsapp_delivery.whatsapp_meta_template_identities",
      tableName: "awcms_whatsapp_meta_template_identities",
      ownerModuleKey: WHATSAPP_MODULE_KEY,
      subjectColumns: [{ column: "updated_by", references: "tenant_user" }],
      exportable: false,
      erasure: "severed_with_subject_row",
      rationale:
        "Issue #2254. The name one of the business's templates has at Meta, per WhatsApp Business Account. The row describes a template, not a person; its only person-shaped column is the stamp of the operator who last set it, which resolves to nobody once that identity is anonymised."
    },
    {
      key: "whatsapp_delivery.whatsapp_meta_sender_signals",
      tableName: "awcms_whatsapp_meta_sender_signals",
      ownerModuleKey: WHATSAPP_MODULE_KEY,
      subjectColumns: [{ column: "cleared_by", references: "tenant_user" }],
      exportable: false,
      erasure: "severed_with_subject_row",
      rationale:
        "Issue #1143. Meta's restriction and messaging-limit tier for one of the tenant's WABAs, in fixed codes. Its only person-shaped column is the stamp of the operator who cleared a restriction."
    },
    {
      key: "whatsapp_delivery.whatsapp_service_windows",
      tableName: "awcms_whatsapp_service_windows",
      ownerModuleKey: WHATSAPP_MODULE_KEY,
      subjectColumns: [],
      unreachableBySubject: true,
      exportable: false,
      erasure: "retain_under_obligation",
      rationale:
        "Issue #1143. The last time somebody wrote to one of the tenant's Meta senders, under a keyed hash of their number or, when Meta gives no number, of its business-scoped user id (Issue #2323); neither of the two and no content is stored. No column joins it to a profile; an erasure reaches it through the person's number, closes it and unlinks it (Issue #2341). One kept under a user id is reached only by the module that knows the id (`eraseRecipient`, Issue #2347); otherwise it is deleted two days after the 24-hour window closed by the module's own purge.",
      redactedColumns: ["recipient_hash"]
    },
    {
      key: "whatsapp_delivery.whatsapp_webhook_receipts",
      tableName: "awcms_whatsapp_webhook_receipts",
      ownerModuleKey: WHATSAPP_MODULE_KEY,
      subjectColumns: [],
      unreachableBySubject: true,
      exportable: false,
      erasure: "retain_under_obligation",
      rationale:
        "Issue #1143. The SHA-256 of each verified webhook body per subscription, kept eight days to drop replays and provider retries. No column names a person and the body is not stored."
    },
    {
      key: "whatsapp_delivery.whatsapp_media_requests",
      tableName: "awcms_whatsapp_media_requests",
      ownerModuleKey: WHATSAPP_MODULE_KEY,
      subjectColumns: [],
      unreachableBySubject: true,
      exportable: false,
      erasure: "retain_under_obligation",
      rationale:
        "Issue #2359. Which file somebody sent was asked for by which module, under a keyed hash of the sender's number or business-scoped user id; no number, id, file, file name or address is stored, and the id and hash of the file are emptied when the request ends. No column joins it to a profile; an erasure reaches it through the person's number, cancels it and unlinks it. One kept under a user id is reached only by the module that knows the id (`eraseRecipient`). It is deleted after eight days by the module's own purge. The file itself belongs to the module that asked for it.",
      redactedColumns: ["sender_hash"]
    },
    {
      key: "whatsapp_delivery.whatsapp_delivery_attempts",
      tableName: "awcms_whatsapp_delivery_attempts",
      ownerModuleKey: WHATSAPP_MODULE_KEY,
      subjectColumns: [],
      unreachableBySubject: true,
      exportable: false,
      erasure: "retain_under_obligation",
      rationale:
        "Per-attempt provider outcomes hanging off a message row. No column names a person: the link is the message, and the provider text is emptied together with it when the person is erased (Issue #2341). Otherwise the reply is scrubbed of numbers before it is stored, as operational telemetry the module keeps for its own retention window.",
      redactedColumns: ["provider_response_snippet", "error_message"]
    }
  ],
  dataLifecycle: [
    {
      key: WHATSAPP_MESSAGES_LIFECYCLE_KEY,
      tableName: "awcms_whatsapp_messages",
      ownerModuleKey: WHATSAPP_MODULE_KEY,
      scope: "tenant",
      cursorColumn: "updated_at",
      retentionClass: "operational_queue",
      retentionMinDays: 7,
      retentionMaxDays: 365,
      defaultRetentionDays: 30,
      partition: {
        eligible: false,
        rationale:
          "Bounded by delivery throughput and drained continuously, so the live set is small and the historical tail is deleted rather than kept."
      },
      archive: {
        archivable: false,
        rationale:
          "A delivered message is a copy of information that already exists in the record it points at (via correlation id). Archiving the queue would preserve a second copy of recipient-facing text and a phone number for longer than the queue needs them."
      },
      deletion: {
        mode: "hard_delete",
        rationale:
          "Only terminal rows (`sent`/`failed`/`cancelled`/`expired`) are eligible — a waiting message, including a reminder scheduled days ahead, is pending work, not history. A secret-bearing row had its body and variables cleared at the terminal state already."
      },
      legalHold: { applicable: true, precedence: "overrides_retention" },
      requiredIndexes: [
        {
          columns: ["tenant_id", "status", "updated_at"],
          purpose:
            "awcms_whatsapp_messages_retention_idx (sql/178) — the purge's own path (WHERE tenant_id = ? AND status IN (terminal) AND updated_at < ?), separate from the dispatch index whose status values are the opposite set."
        }
      ],
      batchLimit: 5000,
      backupRestoreNotes:
        "Included in ordinary full-database backup/restore; no standalone archive artifact exists. Rows restored in `sending` are re-claimed once their lease has passed, the same path a worker crash takes; an already-sent row restored as `queued` can be sent twice, which the recorded provider message id lets reconciliation detect.",
      executionMode: "delegated",
      existingAdopter: {
        jobCommand: "bun run whatsapp:queue:purge",
        purgeFunctionRef:
          "src/modules/whatsapp-delivery/application/whatsapp-queue-purge.ts#purgeWhatsappQueue",
        description:
          "Deletes terminal messages older than the cutoff in bounded batches, skipping any that still have attempt rows so the foreign key holds. Skips the step when a legal hold covers whatsapp_delivery.messages."
      }
    },
    {
      key: WHATSAPP_ATTEMPTS_LIFECYCLE_KEY,
      tableName: "awcms_whatsapp_delivery_attempts",
      ownerModuleKey: WHATSAPP_MODULE_KEY,
      scope: "tenant",
      cursorColumn: "created_at",
      retentionClass: "operational_queue",
      retentionMinDays: 7,
      retentionMaxDays: 365,
      defaultRetentionDays: 30,
      partition: {
        eligible: false,
        rationale:
          "One row per ATTEMPT, so the highest count of the module's tables, but the same continuously-drained profile as the queue it describes; the answer to its volume is a short retention window."
      },
      archive: {
        archivable: false,
        rationale:
          "A scrubbed provider reply is a debugging aid with a half-life of days; it never contains the body or the number."
      },
      deletion: {
        mode: "hard_delete",
        rationale:
          "Append-only diagnostic rows with no status to transition and no identifying column to anonymize."
      },
      legalHold: { applicable: true, precedence: "overrides_retention" },
      requiredIndexes: [
        {
          columns: ["tenant_id", "created_at"],
          purpose:
            "awcms_whatsapp_delivery_attempts_created_idx (sql/178) — the purge's cursor path."
        }
      ],
      batchLimit: 5000,
      backupRestoreNotes:
        "Included in ordinary full-database backup/restore. The unique (message_id, attempt_no) constraint means a restore cannot produce duplicate attempt records for a message that is re-dispatched afterwards.",
      executionMode: "delegated",
      existingAdopter: {
        jobCommand: "bun run whatsapp:queue:purge",
        purgeFunctionRef:
          "src/modules/whatsapp-delivery/application/whatsapp-queue-purge.ts#purgeWhatsappQueue",
        description:
          "Deletes attempt rows older than the cutoff in bounded batches, before the messages step so the foreign key ordering holds. Skips the step when a legal hold covers whatsapp_delivery.delivery_attempts."
      }
    },
    {
      key: WHATSAPP_SERVICE_WINDOWS_LIFECYCLE_KEY,
      tableName: "awcms_whatsapp_service_windows",
      ownerModuleKey: WHATSAPP_MODULE_KEY,
      scope: "tenant",
      cursorColumn: "last_inbound_at",
      retentionClass: "operational_queue",
      retentionMinDays: 2,
      retentionMaxDays: 7,
      defaultRetentionDays: 2,
      partition: {
        eligible: false,
        rationale:
          "One row per (Meta sender, recipient) that wrote in, upserted rather than appended, and dropped two days after the 24-hour window closed: the live set is the conversations of the last two days."
      },
      archive: {
        archivable: false,
        rationale:
          "A closed window decides nothing (Issue #1143); keeping it would keep a hashed record of who wrote to which number for no purpose."
      },
      deletion: {
        mode: "hard_delete",
        rationale:
          "A window older than its 24 hours answers 'closed' whether the row exists or not, so deleting it changes no decision."
      },
      legalHold: { applicable: true, precedence: "overrides_retention" },
      requiredIndexes: [
        {
          columns: ["tenant_id", "last_inbound_at"],
          purpose:
            "awcms_whatsapp_service_windows_purge_idx (sql/365) — the purge's cursor path."
        }
      ],
      batchLimit: 5000,
      backupRestoreNotes:
        "Included in ordinary full-database backup/restore. A restored window can only be older than the backup, so it can only be closed or about to close; it never opens a window that was not opened by a verified inbound message.",
      executionMode: "delegated",
      existingAdopter: {
        jobCommand: "bun run whatsapp:queue:purge",
        purgeFunctionRef:
          "src/modules/whatsapp-delivery/application/whatsapp-queue-purge.ts#purgeWhatsappQueue",
        description:
          "Deletes windows whose last inbound message is older than two days, in bounded batches. Skips the step when a legal hold covers whatsapp_delivery.service_windows."
      }
    },
    {
      key: WHATSAPP_WEBHOOK_RECEIPTS_LIFECYCLE_KEY,
      tableName: "awcms_whatsapp_webhook_receipts",
      ownerModuleKey: WHATSAPP_MODULE_KEY,
      scope: "tenant",
      cursorColumn: "received_at",
      retentionClass: "operational_queue",
      retentionMinDays: 8,
      retentionMaxDays: 30,
      defaultRetentionDays: 8,
      partition: {
        eligible: false,
        rationale:
          "One row per verified webhook delivery, which grows with traffic, but only the last eight days are kept: the answer to its volume is the short window."
      },
      archive: {
        archivable: false,
        rationale:
          "A body hash has no meaning once Meta's retry period (up to seven days) has passed; the status rules are forward-only, so an old replay changes nothing anyway."
      },
      deletion: {
        mode: "hard_delete",
        rationale:
          "Append-only dedupe rows holding a hash and a subscription id; no status, no person."
      },
      legalHold: { applicable: true, precedence: "overrides_retention" },
      requiredIndexes: [
        {
          columns: ["tenant_id", "received_at"],
          purpose:
            "awcms_whatsapp_webhook_receipts_received_idx (sql/365) — the purge's cursor path."
        }
      ],
      batchLimit: 5000,
      backupRestoreNotes:
        "Included in ordinary full-database backup/restore. A restore loses receipts newer than the backup, so a webhook Meta retries after the restore is applied again; the forward-only status rank and the GREATEST() window upsert make that re-application a no-op.",
      executionMode: "delegated",
      existingAdopter: {
        jobCommand: "bun run whatsapp:queue:purge",
        purgeFunctionRef:
          "src/modules/whatsapp-delivery/application/whatsapp-queue-purge.ts#purgeWhatsappQueue",
        description:
          "Deletes receipts older than eight days, in bounded batches. Skips the step when a legal hold covers whatsapp_delivery.webhook_receipts."
      }
    },
    {
      key: WHATSAPP_MEDIA_REQUESTS_LIFECYCLE_KEY,
      tableName: "awcms_whatsapp_media_requests",
      ownerModuleKey: WHATSAPP_MODULE_KEY,
      scope: "tenant",
      cursorColumn: "created_at",
      retentionClass: "operational_queue",
      retentionMinDays: 8,
      retentionMaxDays: 30,
      defaultRetentionDays: 8,
      partition: {
        eligible: false,
        rationale:
          "One row per file a module asked for (Issue #2359), at most 1,000 waiting per tenant, and only the last eight days are kept."
      },
      archive: {
        archivable: false,
        rationale:
          "Meta deletes the file after seven days, so an old request can fetch nothing. What was handed over is on record in the module that asked."
      },
      deletion: {
        mode: "hard_delete",
        rationale:
          "Every request older than eight days, whatever its status: one that still waits asks for a file Meta no longer has."
      },
      legalHold: { applicable: true, precedence: "overrides_retention" },
      requiredIndexes: [
        {
          columns: ["tenant_id", "created_at"],
          purpose:
            "awcms_whatsapp_media_requests_created_idx (sql/1070) — the purge's cursor path."
        }
      ],
      batchLimit: 5000,
      backupRestoreNotes:
        "Included in ordinary full-database backup/restore. A request restored as waiting is fetched again and handed over under the same request id, which the receiver has to accept twice.",
      executionMode: "delegated",
      existingAdopter: {
        jobCommand: "bun run whatsapp:queue:purge",
        purgeFunctionRef:
          "src/modules/whatsapp-delivery/application/whatsapp-queue-purge.ts#purgeWhatsappQueue",
        description:
          "Deletes requests older than eight days, in bounded batches. Skips the step when a legal hold covers whatsapp_delivery.media_requests. The hold also refuses the erasure of a recipient. It does not stop the job that ends a request, which empties the id and hash of the file, as with the message queue."
      }
    },
    retainedDecision({
      key: WHATSAPP_CONSENTS_LIFECYCLE_KEY,
      tableName: "awcms_whatsapp_consents",
      why: "A consent record is evidence that a recipient opted in (or out); archiving it away would make 'did we have consent' unanswerable.",
      indexPurpose:
        "awcms_whatsapp_consents_recipient_unique (sql/178) — leading columns of the unique key; nothing scans this table by age."
    }),
    retainedDecision({
      key: WHATSAPP_SUPPRESSIONS_LIFECYCLE_KEY,
      tableName: "awcms_whatsapp_suppressions",
      why: "A suppression is the standing instruction not to message a number; archiving it away would resume sending.",
      indexPurpose:
        "awcms_whatsapp_suppressions_recipient_unique (sql/178) — leading columns of the unique key; nothing scans this table by age."
    })
  ]
});
