import { defineModule } from "../_shared/module-contract";

/**
 * Lifecycle descriptor keys. Exported so
 * `application/push-queue-purge.ts` names the same strings the registry does,
 * rather than repeating three literals that could drift apart silently — a
 * legal hold checked against a key nobody registered would return "not held"
 * forever, and read exactly like "no hold in place".
 */
export const PUSH_SUBSCRIPTIONS_LIFECYCLE_KEY = "push_delivery.subscriptions";
export const PUSH_MESSAGES_LIFECYCLE_KEY = "push_delivery.messages";
export const PUSH_ATTEMPTS_LIFECYCLE_KEY = "push_delivery.delivery_attempts";

export const pushDeliveryModule = defineModule({
  key: "push_delivery",
  name: "Push Delivery",
  version: "0.1.0",
  /**
   * `active` as of Issue #466, and the promotion is what
   * `tests/admin-media-page-contract.test.ts` measures: every ACTIVE module
   * must declare an admin screen, with ZERO exceptions (ADR-0021 criterion 1).
   *
   * It shipped `experimental` for three PRs while it had a queue, two workers
   * and real adapters but no operator surface — an honest status rather than a
   * carve-out, because that test's own comment records what the last carve-out
   * cost: the excuse went stale and would have let a module LOSE its screen
   * unnoticed. `/admin/push-notifications` is what closes it.
   */
  status: "active",
  description:
    "Transactional outbox for device push notifications (epic #463, ADR-0074): a `PushProvider` port, the FCM HTTP v1 and Web Push/VAPID adapters, a safe `log` adapter, the tenant-scoped schema/RLS (`sql/093`), a claim/send/finalize dispatcher (`bun run push:dispatch`) with lease-based claiming, backoff, a circuit breaker and a per-attempt ledger, and the HTTP surface plus `/admin/push-notifications` console. It is a SECOND outbox on purpose — `domain-event-runtime` calls its consumers INSIDE the claim transaction by design, and ADR-0006 forbids the external HTTP call a push provider needs from inside a transaction. Generic infrastructure, analogous to `email`: it delivers a notification somebody else decided to send, and owns no notion of what is worth notifying about. Managing one's OWN device is self-service (no permission — the subject is the caller); the three permissions cover what touches other people's rows or makes the deployment emit traffic. Ships INERT — without PUSH_ENABLED=true the dispatcher claims nothing.",
  dependencies: ["tenant_admin", "logging"],
  api: {
    openApiPath: "openapi/modules/push-delivery.openapi.yaml",
    basePath: "/api/v1/push",
    routes: ["/api/v1/push"]
  },
  /**
   * Four permissions (three, plus the progress read of Issue #1597), and the absence of three more is the deliberate part.
   *
   * Registering, listing and retiring one's OWN device is self-service
   * (`defineSelfServiceTenantRoute`, ADR-0049 §7): the subject is the caller,
   * the routes accept no `tenantUserId`, and a permission wall in front of
   * "turn on notifications for this browser" is a wall in front of the feature.
   * `sql/094` records the same reasoning where the catalog is seeded.
   *
   * What IS here acts on somebody else's data or on the deployment: reading
   * every device in the tenant, stopping a message somebody else queued, and
   * making the system emit real network traffic.
   */
  permissions: [
    {
      activityCode: "diagnostics",
      action: "read",
      description:
        "Read this tenant's push queue state, recent delivery attempts, and every registered device (endpoints masked)"
    },
    {
      activityCode: "diagnostics",
      action: "check",
      description:
        "Send a test push notification to your own registered devices to verify delivery end to end"
    },
    {
      // Issue #1597, ADR-0178: the realtime topic `push.delivery.progress`
      // (REST snapshot + SSE stream), seeded by `sql/495`. Separate from
      // `diagnostics.read` so live progress can be granted without the device
      // list: it carries counts and message ids with their status, nothing else.
      activityCode: "progress",
      action: "read",
      description:
        "Watch the tenant's push delivery progress live (counts per status and message ids with their status; never a device, an endpoint, a recipient, a title or body, or a provider response)"
    },
    {
      activityCode: "messages",
      action: "cancel",
      description:
        "Cancel a push notification that is still waiting in the queue (refused once it is being sent)"
    }
  ],
  /**
   * One entry, gated on the diagnostics read.
   *
   * NOT gated on the self-service half of the screen — that half needs no
   * permission at all, and a sidebar entry visible to every user in the tenant
   * would advertise a console most of them cannot open. The device panel is
   * still reachable by anyone who lands on the page; what the entry advertises
   * is the queue.
   *
   * `order: 80` puts it after `domain-events` (78) in the operations group:
   * both are outboxes, and this is the newer, narrower one.
   */
  navigation: [
    {
      labelKey: "admin.layout.nav_push_notifications",
      path: "/admin/push-notifications",
      order: 80,
      requiredPermission: "push_delivery.diagnostics.read"
    }
  ],
  environment: {
    rules: [
      { name: "PUSH_SEND_MAX_RETRIES", type: "int", min: 0 },
      { name: "PUSH_SEND_TIMEOUT_MS", type: "int", min: 1 }
    ],
    // Secrets narrowed to the jobs that read them (Issue #1120); moved from the
    // central JOB_SCOPED table by Issue #1466.
    jobScoped: [
      {
        name: "PUSH_VAPID_PRIVATE_KEY",
        reason:
          "signs Web Push requests; a leaked key lets anyone push to every subscribed browser as this application",
        jobs: [
          {
            target: "push:dispatch",
            reason: "the only job that sends Web Push (signs each VAPID JWT)"
          }
        ]
      },
      {
        name: "PUSH_AUTH_SECRET_ENCRYPTION_KEYS",
        reason:
          "the ring that encrypts the RFC 8291 auth secret at rest; whoever holds it can decrypt every stored subscription secret",
        jobs: [
          {
            target: "push:dispatch",
            reason: "decrypts the auth secret to encrypt each payload"
          },
          {
            target: "push:auth-secret:backfill",
            reason:
              "operator run: encrypts legacy plaintext auth secrets (#1089)"
          },
          {
            target: "push:auth-secret:rekey",
            reason: "operator run: re-encrypts under the new first key (#1098)"
          }
        ]
      },
      {
        name: "PUSH_FCM_CREDENTIALS_BASE64",
        reason:
          "a Firebase service-account key; it authorises sending to every registered mobile device",
        jobs: [
          {
            target: "push:dispatch",
            reason: "mints the FCM access token for native-device deliveries"
          }
        ]
      }
    ]
  },
  jobs: [
    {
      command: "bun run push:auth-secret:backfill",
      schedule: {
        mode: "manual",
        because:
          "A one-time data migration (Issue #1089) run during the rollout that encrypts the RFC 8291 auth secret at rest, after PUSH_AUTH_SECRET_ENCRYPTION_KEYS is set and the release is deployed. Re-running is harmless (idempotent) but pointless once `security:readiness` reports zero plaintext rows, so a timer would be dead weight."
      },
      purpose:
        "Encrypt every legacy plaintext `awcms_push_subscriptions.auth_secret` under the key ring and NULL the plaintext, in bounded keyset batches. Idempotent and resumable; refuses to run (exit 1) without the key ring.",
      recommendedSchedule:
        "once per deployment, right after the release that adds auth_secret_ciphertext; verify with `bun run security:readiness`",
      environmentNotes:
        "Pure PostgreSQL operation as `awcms_worker` (UPDATE on exactly auth_secret and auth_secret_ciphertext, sql/314) - no network egress. Needs PUSH_AUTH_SECRET_ENCRYPTION_KEYS. Safe in offline/LAN deployments.",
      safeInOfflineLan: true
    },
    {
      command: "bun run push:auth-secret:rekey",
      schedule: {
        mode: "manual",
        because:
          "A key-rotation action (Issue #1098): run by an operator after adding a new first key to PUSH_AUTH_SECRET_ENCRYPTION_KEYS, until `security:readiness` reports no row under a non-active key id, and only then is the old key removed. A timer would re-scan an unchanged table forever."
      },
      purpose:
        "Re-encrypt every `awcms_push_subscriptions.auth_secret_ciphertext` whose key id is not the ring's active (first) key onto it, in bounded keyset batches. Idempotent and resumable; refuses to run (exit 1) without the key ring; exits 3 when rows cannot be decrypted under the ring.",
      recommendedSchedule:
        "on demand, after each key rotation; verify with `bun run security:readiness`",
      environmentNotes:
        "Pure PostgreSQL operation as `awcms_worker` (UPDATE on auth_secret_ciphertext, sql/314) - no network egress. The ring must still contain the old key. Safe in offline/LAN deployments.",
      safeInOfflineLan: true
    },
    {
      command: "bun run push:dispatch",
      schedule: {
        mode: "cron",
        expression: "*/2 * * * *",
        backlog: "bounded"
      },
      purpose:
        "Drain the due push delivery queue (claim-lease, retry/backoff, circuit breaker, dead-subscription disabling) for every active tenant.",
      recommendedSchedule: "Every 1-2 minutes via cron/systemd timer.",
      environmentNotes:
        'No-op when PUSH_ENABLED is not "true" — safe to schedule regardless of deployment profile. On an offline/LAN deployment it stays a no-op forever, since no push service is reachable.',
      safeInOfflineLan: true
    },
    {
      command: "bun run push:queue:purge",
      schedule: {
        mode: "cron",
        expression: "40 3 * * *",
        backlog: "bounded"
      },
      purpose:
        "Delete terminal push queue rows, spent delivery attempts, and long-disabled subscriptions past their retention windows (legal-hold gated, bounded batches).",
      recommendedSchedule: "Daily, off-peak.",
      environmentNotes:
        "Runs regardless of PUSH_ENABLED: a deployment that turned push OFF still has rows from when it was on, and those are exactly the ones nothing else will ever clean up.",
      safeInOfflineLan: true
    }
  ],
  /**
   * All three tables carry a descriptor from the day they are created —
   * `TABLES_PREDATING_THE_RULE` is closed to new tables and `BOUNDED_BY_DESIGN`
   * is empty, so there was never an option to defer this. Issue #468 records
   * that the six EXISTING outbox tables in this repo do not have one; this
   * module is not allowed to join them.
   *
   * All three are `delegated`, not `generic`, and the reason is in
   * `application/push-queue-purge.ts`'s header: a purge by age alone, pointed
   * at a queue, would silently drop undelivered work and look like housekeeping
   * while doing it.
   */
  /**
   * ADR-0094 wave 2 (Issue #557) — a push subscription is a DEVICE belonging to
   * a person, and the endpoint is a durable identifier for it.
   */
  subjectData: [
    {
      key: "push_delivery.push_subscriptions",
      tableName: "awcms_push_subscriptions",
      ownerModuleKey: "push_delivery",
      subjectColumns: [
        { column: "tenant_user_id", references: "tenant_user", kind: "subject" }
      ],
      exportable: true,
      // `endpoint` is a per-device URL at the push service and `auth_secret`
      // encrypts to it — a live pair after erasure is a channel that can still
      // reach the person's phone.
      erasure: "hard_delete",
      rationale:
        "Which devices this person registered for notifications, with the browser summary captured at registration. Exported as the masked endpoint so they can recognise a device they no longer use; deleted on erasure because a surviving subscription is a working line to them.",
      redactedColumns: [
        "endpoint",
        "endpoint_hash",
        "auth_secret",
        "auth_secret_ciphertext"
      ]
    },
    {
      key: "push_delivery.push_messages",
      tableName: "awcms_push_messages",
      ownerModuleKey: "push_delivery",
      // NOT the recipient. `subscription_id` points at the device row above and
      // `created_by` is the sender — so a message is reachable for the SENDER
      // and, for the recipient, only through the subscription that owns it.
      // Stated rather than papered over: a descriptor claiming a recipient
      // column here would name one that does not exist.
      subjectColumns: [
        { column: "created_by", references: "tenant_user", kind: "actor" }
      ],
      exportable: true,
      erasure: "severed_with_subject_row",
      rationale:
        "Notifications this person SENT. `created_by` is an `actor` column, so since contract 4.23.0 they are exported as metadata only (id and instants), NOT title and body, which are addressed to the recipient. Reached as their action; a notification they RECEIVED is reached through the subscription row above, which erasure removes along with the message's only link to them."
    },
    {
      key: "push_delivery.push_delivery_attempts",
      tableName: "awcms_push_delivery_attempts",
      ownerModuleKey: "push_delivery",
      subjectColumns: [],
      unreachableBySubject: true,
      exportable: false,
      erasure: "retain_under_obligation",
      rationale:
        "Per-attempt provider outcomes hanging off a message row. No column names a person — the link is the message, which the descriptor above answers for — and the provider response is operational telemetry the module keeps for its own retention window.",
      redactedColumns: ["provider_response_snippet"]
    }
  ],
  dataLifecycle: [
    {
      key: PUSH_MESSAGES_LIFECYCLE_KEY,
      tableName: "awcms_push_messages",
      ownerModuleKey: "push_delivery",
      scope: "tenant",
      // `updated_at`, not `created_at`: it is the moment the row stopped
      // moving. A message that retried for a day would otherwise be measured
      // from before its last attempt.
      cursorColumn: "updated_at",
      retentionClass: "operational_queue",
      retentionMinDays: 7,
      retentionMaxDays: 365,
      defaultRetentionDays: 30,
      partition: {
        eligible: false,
        rationale:
          "Bounded by delivery throughput and drained continuously, so the live set is small and the historical tail is deleted rather than kept. Partitioning pays off for tables that retain a long history, which this one specifically does not."
      },
      archive: {
        archivable: false,
        rationale:
          "A delivered notification is a copy of information that already exists in the record it points at. Archiving the queue would preserve a second copy of admin-facing text with no independent evidential value, while extending how long its click target and recipient linkage are retained."
      },
      deletion: {
        mode: "hard_delete",
        rationale:
          "Nothing to anonymize: the row's only identifying link is a subscription FK, and the subscription itself is governed by its own descriptor. Only terminal rows (`sent`/`failed`/`cancelled`) are eligible — non-terminal rows are pending work, not history."
      },
      legalHold: {
        applicable: true,
        precedence: "overrides_retention"
      },
      requiredIndexes: [
        {
          columns: ["tenant_id", "status", "updated_at"],
          purpose:
            "awcms_push_messages_retention_idx (sql/093) — the purge's own path (WHERE tenant_id = ? AND status IN (terminal) AND updated_at < ?), added by this table's migration specifically for it rather than reused from the dispatch index, whose status values are the opposite set."
        }
      ],
      batchLimit: 5000,
      backupRestoreNotes:
        "Included in ordinary full-database backup/restore; no standalone archive artifact exists. Restoring an old backup revives queue rows that were terminal at backup time — they stay terminal, because status is stored, not recomputed. A row restored in `sending` is re-claimed by the next pass once its lease is past, which is the same path a worker crash takes.",
      executionMode: "delegated",
      existingAdopter: {
        jobCommand: "bun run push:queue:purge",
        purgeFunctionRef:
          "src/modules/push-delivery/application/push-queue-purge.ts#purgePushQueue",
        description:
          "Deletes terminal (`sent`/`failed`/`cancelled`) messages older than the cutoff in bounded batches, skipping any that still have attempt rows so the foreign key holds. Skips the whole step when a legal hold covers push_delivery.messages."
      }
    },
    {
      key: PUSH_ATTEMPTS_LIFECYCLE_KEY,
      tableName: "awcms_push_delivery_attempts",
      ownerModuleKey: "push_delivery",
      scope: "tenant",
      cursorColumn: "created_at",
      retentionClass: "operational_queue",
      retentionMinDays: 7,
      retentionMaxDays: 365,
      defaultRetentionDays: 30,
      partition: {
        eligible: false,
        rationale:
          "Highest row count of the three — one row per ATTEMPT, so a message that exhausts its retries writes several — but the same continuously-drained profile as the queue it describes. The answer to its volume is a short retention window, which it has, not partitioning."
      },
      archive: {
        archivable: false,
        rationale:
          "A truncated provider reply is a debugging aid with a half-life of days. It is deliberately never allowed to contain the payload or the endpoint, so there is nothing in it worth preserving once the incident it belongs to is closed."
      },
      deletion: {
        mode: "hard_delete",
        rationale:
          "Append-only diagnostic rows with no status to transition to and no identifying column to anonymize — the endpoint never appears here, only a message FK."
      },
      legalHold: {
        applicable: true,
        precedence: "overrides_retention"
      },
      requiredIndexes: [
        {
          columns: ["tenant_id", "created_at"],
          purpose:
            "awcms_push_delivery_attempts_created_idx (sql/093) — the purge's cursor path (WHERE tenant_id = ? AND created_at < ? ORDER BY created_at ASC)."
        }
      ],
      batchLimit: 5000,
      backupRestoreNotes:
        "Included in ordinary full-database backup/restore; no standalone archive artifact exists. The unique (message_id, attempt_no) constraint means a restore cannot produce duplicate attempt records for a message that is re-dispatched afterwards.",
      executionMode: "delegated",
      existingAdopter: {
        jobCommand: "bun run push:queue:purge",
        purgeFunctionRef:
          "src/modules/push-delivery/application/push-queue-purge.ts#purgePushQueue",
        description:
          "Deletes attempt rows older than the cutoff in bounded batches, before the messages step so the foreign key ordering holds. Skips the whole step when a legal hold covers push_delivery.delivery_attempts."
      }
    },
    {
      key: PUSH_SUBSCRIPTIONS_LIFECYCLE_KEY,
      tableName: "awcms_push_subscriptions",
      ownerModuleKey: "push_delivery",
      scope: "tenant",
      cursorColumn: "updated_at",
      retentionClass: "operational_queue",
      retentionMinDays: 30,
      retentionMaxDays: 1095,
      // Longer than the queue's 30 days on purpose: a disabled subscription is
      // the evidence that answers "why did this user stop getting
      // notifications", and that question is asked weeks later.
      defaultRetentionDays: 180,
      partition: {
        eligible: false,
        rationale:
          "Bounded by (users × devices), not by traffic — the only table of the three whose size does not grow with how much is sent. Partitioning a table of this cardinality would add operational surface for no benefit."
      },
      archive: {
        archivable: false,
        rationale:
          "The row's substance IS a credential-grade endpoint. Archiving it would copy a push credential into a second, longer-lived artifact — the opposite of what retention is for here."
      },
      deletion: {
        mode: "hard_delete",
        rationale:
          "Only `disabled` rows are eligible, and only once no message references them. An `active` subscription has no age at which it stops being valid: a browser unopened for a year still receives its notification the moment it is opened."
      },
      legalHold: {
        applicable: true,
        precedence: "overrides_retention"
      },
      requiredIndexes: [
        {
          columns: ["tenant_id", "status", "updated_at"],
          purpose:
            "awcms_push_subscriptions_status_updated_idx (sql/093) — the purge's path (WHERE tenant_id = ? AND status = 'disabled' AND updated_at < ?)."
        }
      ],
      batchLimit: 5000,
      backupRestoreNotes:
        "Included in ordinary full-database backup/restore. Restoring an old backup can revive a subscription that was disabled or moved after the backup was taken; after a restore run `erasures:replay` before push is sent again; it ends the subscriptions on the erasure list (sql/2200). For a list from before sql/2200, a subscription the push service reported gone is disabled again at the next delivery attempt, but one its owner revoked is not.",
      executionMode: "delegated",
      existingAdopter: {
        jobCommand: "bun run push:queue:purge",
        purgeFunctionRef:
          "src/modules/push-delivery/application/push-queue-purge.ts#purgePushQueue",
        description:
          "Deletes `disabled` subscriptions older than the cutoff in bounded batches, last of the three steps and only for rows no message still references. Skips the whole step when a legal hold covers push_delivery.subscriptions."
      }
    }
  ]
});
