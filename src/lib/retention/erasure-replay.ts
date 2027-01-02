/**
 * Repeats the erasures of a list against a restored database (ADR-0202, Issue
 * #2404). A composition root: it calls the erasers of the modules, so none of
 * them depends on another.
 *
 * Every erasure runs as `awcms_app`, one entry per transaction, through the same
 * eraser as the first time, so a legal hold in the restored database wins. A dry
 * run takes the same path and rolls each entry back to a savepoint; the erasers
 * write only to the database. After an erasure committed, the caller's `relist`
 * puts its entry back in the ledger.
 *
 * A final revocation of access (ADR-0208) takes the same path. In the outcomes,
 * `erased` then means revoked. So does a change of a password or second factor
 * (ADR-0209): the old one is taken away. And of an opt-out or a processing
 * restriction (ADR-0210): `erased` then means stopped again. That includes an
 * entry of the e-mail or WhatsApp suppression list, put back under its hash, and
 * a Telegram opt-out or an ended staff chat binding, named by its record id,
 * and a removed push subscription, a stopped CRM follow-up and a revoked
 * Telegram bot endpoint.
 */
import { listModules } from "../../modules";
import { replayRevocation } from "../../modules/identity-access/application/access-revocation-replay";
import { replayCredentialChange } from "../../modules/identity-access/application/credential-change-replay";
import { replayProcessingRestriction } from "../../modules/data-lifecycle/application/processing-restriction-replay";
import {
  replayNewsletterRemoval,
  replayNewsletterStop
} from "../../modules/newsletter/application/subscriber-stop-replay";
import { replayWhatsappConsentWithdrawal } from "../../modules/whatsapp-delivery/application/whatsapp-consent-replay";
import { replayEmailSuppression } from "../../modules/email/application/suppression-directory";
import { replayWhatsappSuppression } from "../../modules/whatsapp-delivery/application/whatsapp-suppression-replay";
import { createCrmLeadPortAdapter } from "../../modules/crm-leads/application/crm-lead-port-adapter";
import { replayFollowUpStop } from "../../modules/crm-follow-up/application/follow-up-stop-replay";
import { replayPushSubscriptionRemoval } from "../../modules/push-delivery/application/subscription-directory";
import { replayBotEndpointRevocation } from "../../modules/telegram-engagement/application/bot-directory";
import { replayTelegramBindingEnd } from "../../modules/telegram-delivery/application/telegram-binding-replay";
import { replayTelegramConsentWithdrawal } from "../../modules/telegram-engagement/application/consent-withdrawal-replay";
import { tenantWideOwners } from "../../modules/identity-access/application/granter-bounds";
import { recordAuditEvent } from "../../modules/logging/application/audit-log";
import { anonymizeLead } from "../../modules/crm-leads/application/lead-directory";
import { eraseLeadNote } from "../../modules/crm-leads/application/lead-notes";
import { legalHoldGuardPortAdapter } from "../../modules/data-lifecycle/application/legal-hold-guard-port-adapter";
import {
  findSubjectErasureBlock,
  findSubjectErasureHold,
  loadColumnTypes,
  loadUniqueColumns,
  runSubjectErasure,
  SubjectErasureHeldError
} from "../../modules/data-lifecycle/application/subject-data-executor";
import {
  claimPendingErasure,
  recordErasureOutcome,
  resolveSubject
} from "../../modules/data-lifecycle/application/subject-request-service";
import {
  buildSubjectPlan,
  erasureTargets,
  erasureWrites
} from "../../modules/data-lifecycle/domain/subject-data-plan";
import { collectSubjectDataDescriptors } from "../../modules/data-lifecycle/domain/subject-data-registry";
import { descriptorsForScope } from "../../modules/data-lifecycle/domain/subject-request-scope";
import { endContact } from "../../modules/telegram-engagement/application/contact-directory";
import { withdrawSubmission } from "../../modules/website-engagement/application/submission-directory";
import { replayWhatsappRecipientErasure } from "../../modules/whatsapp-delivery/application/whatsapp-recipient-erasure";
import { parseRecipientHashKeys } from "../../modules/whatsapp-delivery/domain/whatsapp-recipient";
import { withTenantOrThrow } from "../database/tenant-context";
import {
  ERASURE_KINDS,
  isCredentialChangeKind,
  isRepeatableKind,
  isRevocationKind,
  isStopKind,
  isSuppressionKind,
  type CredentialChangeKind,
  type ErasureEntry,
  type ErasureKind,
  type RevocationKind,
  type StopKind,
  type SuppressionKind
} from "./erasure-list";

export const REPLAY_OUTCOMES = [
  "erased",
  "already",
  "in_backup",
  "unconfirmed",
  "missing",
  "unknown_tenant",
  "held",
  "held_withdrawn",
  "no_actor",
  "actor_not_allowed",
  "manual",
  "would_widen",
  "failed"
] as const;

export type ReplayOutcome = (typeof REPLAY_OUTCOMES)[number];

/** Something is left for a person to do. */
export const OPEN_OUTCOMES: readonly ReplayOutcome[] = [
  "held",
  "held_withdrawn",
  "no_actor",
  "actor_not_allowed",
  "manual",
  "would_widen",
  "unconfirmed",
  "unknown_tenant"
];

export type ReplayOptions = {
  /** `awcms_app`: every erasure runs on it. */
  sql: Bun.SQL;
  /**
   * Writes the ledger entry back after the erasure committed, and answers
   * whether it could. `null` for a dry run.
   */
  relist: ((entry: ErasureEntry) => Promise<boolean>) | null;
  entries: readonly ErasureEntry[];
  /** When the restored backup was taken. */
  backupTakenAt: Date;
  /** Tenant id to the tenant user the operator named for it. */
  actors: ReadonlyMap<string, string>;
  env?: NodeJS.ProcessEnv;
};

export type ReplayReport = {
  counts: Record<ErasureKind, Partial<Record<ReplayOutcome, number>>>;
  /** By list line only: the output carries no id. */
  notes: string[];
  /** Erased, but the ledger entry could not be written back. */
  unlisted: number;
};

type Replay = {
  tx: Bun.TransactionSQL;
  entry: ErasureEntry;
  actor: string;
  correlationId: string;
};

class RequestMismatch extends Error {}

async function replaySubject({
  tx,
  entry,
  actor,
  correlationId
}: Replay): Promise<ReplayOutcome> {
  const tenantId = entry.tenantId;
  const subjectId = entry.subjectTenantUserId!;
  const [request] = (await tx`
    SELECT status, request_type, scope, origin, subject_tenant_user_id
    FROM awcms_subject_requests
    WHERE tenant_id = ${tenantId} AND id = ${entry.id}
    FOR UPDATE
  `) as {
    status: string;
    request_type: string;
    scope: string;
    origin: string;
    subject_tenant_user_id: string;
  }[];

  // The request of the restored database has to be the one the entry names.
  if (
    request &&
    (request.request_type !== "erasure" ||
      request.scope !== entry.scope ||
      request.subject_tenant_user_id !== subjectId ||
      (request.status !== "pending_approval" && request.status !== "completed"))
  ) {
    throw new RequestMismatch();
  }

  const resolution = await resolveSubject(tx, tenantId, subjectId);

  if (!resolution.resolved) return "missing";
  // The actor revokes what the person holds, so it cannot be that person.
  if (actor === subjectId) return "actor_not_allowed";

  if (request?.status === "completed") return "already";

  const plan = buildSubjectPlan(
    descriptorsForScope(
      collectSubjectDataDescriptors(listModules()),
      entry.scope!
    ),
    resolution.subject
  );

  if (
    (await findSubjectErasureHold(tx, tenantId, plan)) !== null ||
    (await findSubjectErasureBlock(tx, plan)) !== null
  ) {
    return "held";
  }

  // A request made before the backup and approved after it is still pending. A retention
  // proposal stays so: `sql/1193` completes it only with the notices of an approval, and
  // the replay sends none. The data goes, and a person approves the proposal again.
  const completesRequest =
    request?.status === "pending_approval" &&
    request.origin !== "retention_sweep";

  if (completesRequest) {
    const claim = await claimPendingErasure(tx, tenantId, entry.id!, actor, {
      approved: true,
      reason: "replay of an erasure approved before the restore"
    });

    if (!claim.claimed) return "actor_not_allowed";
  }

  const tables = erasureTargets(plan).map((target) => target.tableName);
  const result = await runSubjectErasure(
    tx,
    tenantId,
    plan,
    await loadColumnTypes(tx, tables),
    await loadUniqueColumns(tx, tables),
    { revokedByTenantUserId: actor }
  );

  if (completesRequest) {
    await recordErasureOutcome(tx, tenantId, entry.id!, {
      tablesAnswered: erasureWrites(plan).length,
      tablesUnanswered: plan.unansweredEntries.length,
      rowsAffected: result.outcomes.reduce(
        (sum, outcome) => sum + outcome.rowsAffected,
        0
      )
    });
  }

  await auditReplay(tx, entry, actor, correlationId, {
    subjectTenantUserId: subjectId,
    requestRecorded: completesRequest
  });

  return "erased";
}

async function auditReplay(
  tx: Bun.SQL,
  entry: ErasureEntry,
  actor: string,
  correlationId: string,
  attributes: Record<string, unknown> = {}
): Promise<void> {
  await recordAuditEvent(tx, {
    tenantId: entry.tenantId,
    actorTenantUserId: actor,
    moduleKey: "data_lifecycle",
    action: "erasure.replayed",
    resourceType: entry.kind,
    ...(entry.id === null ? {} : { resourceId: entry.id }),
    severity: "critical",
    message: "An erasure was repeated by the replay after a restore.",
    attributes: {
      replay: true,
      firstExecutedAt: entry.executedAt,
      ...attributes
    },
    correlationId
  });
}

async function replayRecord(replay: Replay): Promise<ReplayOutcome> {
  const { tx, entry, actor, correlationId } = replay;
  const tenantId = entry.tenantId;
  const id = entry.id!;

  switch (entry.kind) {
    case "crm_lead": {
      const { outcome } = await anonymizeLead(
        tx,
        tenantId,
        actor,
        id,
        legalHoldGuardPortAdapter
      );

      if (outcome === "not_found") return "missing";
      if (outcome === "already_anonymized") return "already";
      return outcome === "held" ? "held" : "erased";
    }
    case "crm_lead_note": {
      const [note] = (await tx`
        SELECT lead_id FROM awcms_crm_lead_notes
        WHERE tenant_id = ${tenantId} AND id = ${id}
      `) as { lead_id: string }[];

      if (!note) return "missing";

      const { outcome } = await eraseLeadNote(
        tx,
        tenantId,
        actor,
        note.lead_id,
        id,
        legalHoldGuardPortAdapter
      );

      if (outcome === "lead_not_found") return "missing";
      if (outcome === "note_not_found") return "already";
      return outcome;
    }
    case "form_submission": {
      const { outcome } = await withdrawSubmission(
        tx,
        tenantId,
        actor,
        id,
        "controller_decision",
        correlationId,
        legalHoldGuardPortAdapter
      );

      if (outcome === "not_found") return "missing";
      if (outcome === "already_withdrawn") return "already";
      return outcome === "held" ? "held" : "erased";
    }
    case "telegram_contact": {
      const result = await endContact(
        tx,
        tenantId,
        id,
        actor,
        correlationId,
        legalHoldGuardPortAdapter
      );

      if (result.outcome === "not_found") return "missing";
      if (result.outcome === "already_ended") return "already";
      if (result.outcome === "ended") return "erased";

      // Held: the purposes are withdrawn all the same, and that is kept.
      if (result.withdrawn.length > 0 || result.cancelled > 0) {
        await recordAuditEvent(tx, {
          tenantId,
          actorTenantUserId: actor,
          moduleKey: "data_lifecycle",
          action: "erasure.replay_held",
          resourceType: entry.kind,
          resourceId: id,
          severity: "warning",
          message:
            "A legal hold stopped the replay of an erasure. Every purpose of the contact was withdrawn.",
          attributes: {
            replay: true,
            firstExecutedAt: entry.executedAt,
            withdrawnPurposes: result.withdrawn,
            cancelledMessages: result.cancelled
          },
          correlationId
        });
      }
      return "held_withdrawn";
    }
    default:
      throw new Error("not a record kind");
  }
}

async function replayAccess(
  { tx, entry, actor, correlationId }: Replay,
  kind: RevocationKind
): Promise<ReplayOutcome> {
  const outcome = await replayRevocation(
    tx,
    entry.tenantId,
    kind,
    entry.id!,
    actor,
    new Date()
  );

  if (outcome !== "revoked") return outcome;

  await recordAuditEvent(tx, {
    tenantId: entry.tenantId,
    actorTenantUserId: actor,
    moduleKey: "data_lifecycle",
    action: "access.revocation_replayed",
    resourceType: kind,
    resourceId: entry.id!,
    severity: "critical",
    message:
      "A revocation of access was repeated by the replay after a restore.",
    attributes: { replay: true, firstExecutedAt: entry.executedAt },
    correlationId
  });

  return "erased";
}

async function replayCredential(
  { tx, entry, actor, correlationId }: Replay,
  kind: CredentialChangeKind
): Promise<ReplayOutcome> {
  const outcome = await replayCredentialChange(
    tx,
    entry.tenantId,
    kind,
    entry.id!,
    new Date()
  );

  // Either the person came after the backup, or the backup is older than the
  // link of the account to its principal. Only a person can tell which.
  if (outcome === "missing") return "manual";

  await recordAuditEvent(tx, {
    tenantId: entry.tenantId,
    actorTenantUserId: actor,
    moduleKey: "data_lifecycle",
    action: "access.credential_change_replayed",
    resourceType: kind,
    resourceId: entry.id!,
    severity: "critical",
    message:
      "A password or second factor changed after the backup was taken away by the replay after a restore. The person sets it up again.",
    attributes: { replay: true, firstExecutedAt: entry.executedAt },
    correlationId
  });

  return "erased";
}

function replaySuppression(
  tx: Bun.SQL,
  entry: ErasureEntry,
  kind: SuppressionKind,
  actor: string,
  env: NodeJS.ProcessEnv
): Promise<"stopped" | "already" | "manual"> {
  const suppression = {
    id: entry.id!,
    recipientHash: entry.recipientHashes!,
    blocksSecurity: kind.endsWith("_all"),
    suppressedAt: entry.executedAt
  };

  // The e-mail ring is the one the command installed, as for any write there.
  return kind.startsWith("email_")
    ? replayEmailSuppression(tx, entry.tenantId, actor, suppression)
    : replayWhatsappSuppression(tx, entry.tenantId, actor, suppression, env);
}

const TELEGRAM_PURPOSE_OF = {
  telegram_support_consent_withdrawn: "support",
  telegram_transactional_consent_withdrawn: "transactional",
  telegram_marketing_consent_withdrawn: "marketing"
} as const;

async function replayStop(
  { tx, entry, actor, correlationId }: Replay,
  kind: StopKind,
  env: NodeJS.ProcessEnv
): Promise<ReplayOutcome> {
  const { tenantId } = entry;
  const id = entry.id!;
  let outcome:
    "stopped" | "already" | "missing" | "held" | "held_withdrawn" | "manual";

  switch (kind) {
    case "push_subscription_removed":
      outcome = await replayPushSubscriptionRemoval(tx, tenantId, id);
      break;
    case "crm_follow_up_stopped":
    case "crm_follow_up_reply_stopped":
      outcome = await replayFollowUpStop(
        tx,
        tenantId,
        actor,
        id,
        kind === "crm_follow_up_reply_stopped" ? "reply_received" : "manual",
        {
          occurredAt: new Date(entry.executedAt),
          leads: createCrmLeadPortAdapter()
        }
      );
      break;
    case "telegram_bot_endpoint_revoked":
      outcome = await replayBotEndpointRevocation(tx, tenantId, actor, id);
      break;
    case "telegram_binding_ended":
      outcome = await replayTelegramBindingEnd(
        tx,
        tenantId,
        actor,
        id,
        correlationId
      );
      break;
    case "telegram_support_consent_withdrawn":
    case "telegram_transactional_consent_withdrawn":
    case "telegram_marketing_consent_withdrawn":
      outcome = await replayTelegramConsentWithdrawal(
        tx,
        tenantId,
        actor,
        id,
        TELEGRAM_PURPOSE_OF[kind],
        { correlationId, withdrawnAt: new Date(entry.executedAt) }
      );
      break;
    case "email_suppressed_all":
    case "email_suppressed_except_security":
    case "whatsapp_suppressed_all":
    case "whatsapp_suppressed_except_security":
      outcome = await replaySuppression(tx, entry, kind, actor, env);
      break;
    case "newsletter_unsubscribed":
    case "newsletter_suppressed":
      outcome = await replayNewsletterStop(
        tx,
        tenantId,
        kind,
        id,
        entry.executedAt
      );
      break;
    case "newsletter_removed":
      outcome = await replayNewsletterRemoval(
        tx,
        tenantId,
        actor,
        id,
        legalHoldGuardPortAdapter,
        correlationId,
        entry.executedAt
      );
      break;
    case "whatsapp_consent_withdrawn":
      outcome = await replayWhatsappConsentWithdrawal(tx, tenantId, actor, id, {
        correlationId,
        env
      });
      break;
    case "processing_restriction_requested":
    case "processing_restriction_applied":
      outcome = await replayProcessingRestriction(
        tx,
        tenantId,
        { tenantUserId: actor, correlationId },
        kind,
        id,
        new Date(entry.executedAt)
      );
      break;
  }

  if (outcome === "held_withdrawn") {
    await recordAuditEvent(tx, {
      tenantId,
      actorTenantUserId: actor,
      moduleKey: "data_lifecycle",
      action: "erasure.replay_held",
      resourceType: kind,
      resourceId: id,
      severity: "warning",
      message:
        "A legal hold stopped the replay of a removal. The subscriber was unsubscribed.",
      attributes: { replay: true, firstExecutedAt: entry.executedAt },
      correlationId
    });
  }

  if (outcome !== "stopped") return outcome;

  await recordAuditEvent(tx, {
    tenantId,
    actorTenantUserId: actor,
    moduleKey: "data_lifecycle",
    action: "processing.stop_replayed",
    resourceType: kind,
    resourceId: id,
    severity: "critical",
    message:
      "An opt-out or a processing restriction was repeated by the replay after a restore.",
    attributes: { replay: true, firstExecutedAt: entry.executedAt },
    correlationId
  });

  return "erased";
}

/** One entry inside its transaction. */
async function replayEntry(
  replay: Replay,
  env: NodeJS.ProcessEnv
): Promise<ReplayOutcome> {
  const { tx, entry, actor } = replay;

  const [active] = (await tx`
    SELECT 1 AS ok FROM awcms_tenant_users
    WHERE tenant_id = ${entry.tenantId} AND id = ${actor} AND status = 'active'
  `) as { ok: number }[];

  if (!active) return "actor_not_allowed";

  if (entry.kind === "subject_request") return replaySubject(replay);
  if (isRevocationKind(entry.kind)) return replayAccess(replay, entry.kind);
  if (isCredentialChangeKind(entry.kind)) {
    return replayCredential(replay, entry.kind);
  }
  if (isStopKind(entry.kind)) return replayStop(replay, entry.kind, env);

  if (entry.kind === "whatsapp_recipient") {
    const outcome = await replayWhatsappRecipientErasure(
      tx,
      entry.tenantId,
      entry.recipientHashes!,
      legalHoldGuardPortAdapter
    );

    if (outcome === "held") return "held";
    if (outcome === "nothing") return "already";
    await auditReplay(tx, entry, actor, replay.correlationId);
    return "erased";
  }

  const outcome = await replayRecord(replay);

  if (outcome === "erased") {
    await auditReplay(tx, entry, actor, replay.correlationId);
  }

  return outcome;
}

/**
 * The entry is in the ledger of this database, so the erasure is part of it: an
 * entry is written in the erasing transaction.
 */
async function isListed(tx: Bun.SQL, entry: ErasureEntry): Promise<boolean> {
  const [found] = (await tx`
    SELECT 1 AS ok FROM awcms_executed_erasures
    WHERE tenant_id = ${entry.tenantId} AND kind = ${entry.kind}
      AND ((target_id = ${entry.id}::uuid
            AND (NOT ${isRepeatableKind(entry.kind)}::boolean
                 OR executed_at = ${entry.executedAt}::timestamptz))
           OR (${entry.id}::uuid IS NULL
               AND recipient_hashes IS NOT DISTINCT FROM ${entry.recipientHashes}
               AND executed_at = ${entry.executedAt}::timestamptz))
  `) as { ok: number }[];

  return found !== undefined;
}

/** Whether some active user of the tenant holds the owner role tenant-wide. */
async function hasActiveOwner(
  sql: Bun.SQL,
  tenantId: string
): Promise<boolean> {
  return withTenantOrThrow(sql, tenantId, async (tx) => {
    const rows = (await tx`
      SELECT 1 FROM (${tenantWideOwners(tx, tenantId)}) owners
      JOIN awcms_tenant_users tu
        ON tu.tenant_id = ${tenantId} AND tu.id = owners.tenant_user_id
      WHERE tu.status = 'active'
      LIMIT 1
    `) as unknown[];

    return rows.length > 0;
  });
}

/**
 * Carries the outcome out of the savepoint of an entry and rolls it back:
 * nothing of a dry run, or of an entry that stays open, is kept.
 */
class Undo extends Error {
  constructor(readonly outcome: ReplayOutcome) {
    super("rolled back");
  }
}

function failure(entry: ErasureEntry, error: unknown): string {
  if (error instanceof RequestMismatch) {
    return `line ${entry.line}: failed, the request in the restored database does not match the entry`;
  }

  const { refusal, errno: code } = error as {
    refusal?: unknown;
    errno?: unknown;
  };

  if (typeof refusal === "string") {
    return `line ${entry.line}: failed, refused as ${refusal}`;
  }

  return `line ${entry.line}: failed${typeof code === "string" ? ` (SQLSTATE ${code})` : ""}`;
}

export async function replayErasures(
  options: ReplayOptions
): Promise<ReplayReport> {
  const { sql, relist, actors } = options;
  const correlationId = `erasure-replay-${crypto.randomUUID()}`;
  const ring = parseRecipientHashKeys(options.env ?? process.env);
  const keyIds = new Set(ring.ok ? ring.keys.map((key) => key.id) : []);
  const report: ReplayReport = {
    counts: Object.fromEntries(
      ERASURE_KINDS.map((kind) => [kind, {}])
    ) as ReplayReport["counts"],
    notes: [],
    unlisted: 0
  };
  const tenants = new Set(
    ((await sql`SELECT id FROM awcms_tenants`) as { id: string }[]).map(
      (row) => row.id
    )
  );
  const count = (entry: ErasureEntry, outcome: ReplayOutcome) => {
    const of = report.counts[entry.kind];

    of[outcome] = (of[outcome] ?? 0) + 1;
  };

  // Tenant id to the first line that revoked a role grant there.
  const roleRevocations = new Map<string, number>();

  for (const entry of options.entries) {
    const byNumber = entry.kind === "whatsapp_recipient";

    if (!tenants.has(entry.tenantId)) {
      count(entry, "unknown_tenant");
      report.notes.push(
        `line ${entry.line}: the tenant is not in the restored database`
      );
      continue;
    }
    // Rows keyed by a number can also be newer contact with that number, so an
    // erasure dated before the backup is not repeated. The restored ledger has
    // to confirm that the backup holds it.
    if (byNumber && new Date(entry.executedAt) <= options.backupTakenAt) {
      const listed = await withTenantOrThrow(sql, entry.tenantId, (tx) =>
        isListed(tx, entry)
      );

      count(entry, listed ? "in_backup" : "unconfirmed");
      if (!listed) {
        report.notes.push(
          `line ${entry.line}: dated before the backup but not in the restored ledger, check by hand`
        );
      }
      continue;
    }
    if (byNumber && entry.recipientHashes === null) {
      count(entry, "manual");
      report.notes.push(`line ${entry.line}: no hash, repeat by hand`);
      continue;
    }
    if (
      byNumber &&
      entry
        .recipientHashes!.split(",")
        .some((hash) => !keyIds.has(hash.split(":")[0]!))
    ) {
      report.notes.push(
        `line ${entry.line}: a key of this entry is not in WHATSAPP_RECIPIENT_HASH_KEYS; rows written under another key cannot be matched`
      );
    }

    const actor = actors.get(entry.tenantId);
    let outcome: ReplayOutcome;

    try {
      outcome = await withTenantOrThrow(sql, entry.tenantId, async (tx) => {
        if (await isListed(tx, entry)) return "already" as const;
        if (!actor) return "no_actor" as const;

        // Caught inside the transaction: the tenant wrapper would log the
        // tenant id, and the output of the command names no id.
        try {
          return await tx.savepoint(async (sp) => {
            const result = await replayEntry(
              {
                tx: sp as unknown as Bun.TransactionSQL,
                entry,
                actor,
                correlationId
              },
              options.env ?? process.env
            );

            const kept = result === "erased" || result === "held_withdrawn";

            if (relist === null || !kept) throw new Undo(result);

            return result;
          });
        } catch (error) {
          if (error instanceof Undo) return error.outcome;
          if (error instanceof SubjectErasureHeldError) return "held" as const;
          report.notes.push(failure(entry, error));
          return "failed" as const;
        }
      });
    } catch (error) {
      report.notes.push(failure(entry, error));
      count(entry, "failed");
      continue;
    }

    count(entry, outcome);
    if (
      entry.kind === "access_policy_revoked" &&
      (outcome === "erased" || outcome === "already") &&
      !roleRevocations.has(entry.tenantId)
    ) {
      roleRevocations.set(entry.tenantId, entry.line);
    }
    if (outcome === "manual" && isCredentialChangeKind(entry.kind)) {
      report.notes.push(
        `line ${entry.line}: the person is not in the restored database under this id, check by hand (restore drill, section 5, step 7)`
      );
    }
    if (outcome === "manual" && entry.kind === "newsletter_removed") {
      report.notes.push(
        `line ${entry.line}: not removed, the address is suppressed here and EMAIL_RECIPIENT_HASH_KEYS is missing or unusable, set it and run again`
      );
    } else if (outcome === "manual" && isSuppressionKind(entry.kind)) {
      const ring = entry.kind.startsWith("email_")
        ? "the ring EMAIL_RECIPIENT_HASH_KEYS"
        : "the ring WHATSAPP_RECIPIENT_HASH_KEYS";

      report.notes.push(
        `line ${entry.line}: not put back, the key of this entry is not in ${ring}, set it and run again`
      );
    } else if (outcome === "manual" && isStopKind(entry.kind)) {
      report.notes.push(
        `line ${entry.line}: the person has a restriction here that lets some processing go on, or their profile was merged, check by hand (restore drill, section 5, step 7)`
      );
    }
    if (outcome === "would_widen") {
      report.notes.push(
        `line ${entry.line}: not revoked, it is the last scope limit of the person in the restored database, check by hand`
      );
    }

    // Also an erasure found done by the record but absent from the ledger: a
    // later list has to name it.
    if (relist !== null && (outcome === "erased" || outcome === "already")) {
      if (!(await relist(entry))) report.unlisted += 1;
    }
  }

  // Only after an apply: a dry run rolls each revocation back on its own.
  if (relist !== null) {
    for (const [tenantId, line] of roleRevocations) {
      if (!(await hasActiveOwner(sql, tenantId))) {
        report.notes.push(
          `line ${line}: the tenant of this entry has no active user with the owner role, grant it again (restore drill, section 5, step 7)`
        );
      }
    }
  }

  return report;
}

/**
 * When the server of a connection started, in seconds since 1970. Tells two
 * clusters with a database of one name apart. An epoch, not the text of the
 * timestamp: that depends on the time zone of the session.
 */
export async function serverStartEpoch(sql: Bun.SQL): Promise<string> {
  const [row] = (await sql`
    SELECT extract(epoch from pg_postmaster_start_time())::text AS started
  `) as { started: string }[];

  return row!.started;
}
