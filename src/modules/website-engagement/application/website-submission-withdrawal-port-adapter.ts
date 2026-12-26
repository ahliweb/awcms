/**
 * `WebsiteSubmissionWithdrawalPort` (Issue #2340, ADR-0155 addendum of 26
 * December 2026): one submission withdrawn and erased without a person.
 *
 * It has its own statements and does not share `withdrawSubmission`'s, because it
 * also runs as `awcms_worker`, which may read six columns of a submission and may
 * not write `withdrawn_by` at all (`sql/1025`). What the two DO share is the
 * payload builder and the event constants, so a consumer sees one event.
 *
 * `src/lib/retention/website-submission-withdrawal.ts` passes the module list and
 * the legal-hold guard; neither is imported here (ADR-0011).
 */
import type { ModuleDescriptor } from "../../_shared/module-contract";
import type { LegalHoldGuardPort } from "../../_shared/ports/legal-hold-guard-port";
import {
  SYSTEM_WITHDRAWAL_REASONS,
  type WebsiteSubmissionWithdrawalPort
} from "../../_shared/ports/website-submission-port";
import { appendDomainEvent } from "../../domain-event-runtime/application/append-domain-event";
import { recordAuditEvent } from "../../logging/application/audit-log";
import { buildSubmissionWithdrawnPayload } from "../domain/engagement-events";
import {
  SUBMISSIONS_LIFECYCLE_KEY,
  WEBSITE_ENGAGEMENT_EVENT_VERSION,
  WEBSITE_ENGAGEMENT_MODULE_KEY,
  WEBSITE_ENGAGEMENT_SUBMISSION_AGGREGATE_TYPE,
  WEBSITE_ENGAGEMENT_SUBMISSION_WITHDRAWN_EVENT_TYPE,
  type SubmissionPrivacyClass,
  type SubmissionStatus
} from "../domain/website-engagement-constants";
import {
  UUID_PATTERN,
  isDeclaredCaller,
  requireTenantScope
} from "./submission-port-caller";

async function statusOf(
  tx: Bun.SQL,
  tenantId: string,
  submissionId: string
): Promise<SubmissionStatus | null> {
  const rows = (await tx`
    SELECT status FROM awcms_engagement_submissions
    WHERE tenant_id = ${tenantId} AND id = ${submissionId}
  `) as { status: SubmissionStatus }[];

  return rows[0]?.status ?? null;
}

function settled(status: SubmissionStatus | null) {
  if (status === null) return { outcome: "not_found" } as const;
  if (status === "withdrawn") return { outcome: "already_withdrawn" } as const;

  // The UPDATE changed no row and the row is live: something in the database
  // stopped it. "Already withdrawn" would be false, and the contact is still there.
  throw new Error(
    "website_submission: the submission is still received after its withdrawal."
  );
}

export function createWebsiteSubmissionWithdrawalPort(deps: {
  modules: readonly ModuleDescriptor[];
  legalHoldGuard: LegalHoldGuardPort;
}): WebsiteSubmissionWithdrawalPort {
  return {
    async withdrawBySystem(tx, input) {
      const { reason, requestingModule } = input;
      const correlationId = input.correlationId ?? null;
      const tenantId = await requireTenantScope(tx, input.tenantId);

      if (!SYSTEM_WITHDRAWAL_REASONS.includes(reason)) {
        return { outcome: "refused", reason: "REASON_NOT_ALLOWED" };
      }

      if (!isDeclaredCaller(deps.modules, requestingModule)) {
        return { outcome: "refused", reason: "CALLER_NOT_DECLARED" };
      }

      // Checked here: PostgreSQL would raise and abort the caller's transaction.
      if (!UUID_PATTERN.test(input.submissionId)) {
        return { outcome: "not_found" };
      }

      const submissionId = input.submissionId.toLowerCase();
      const status = await statusOf(tx, tenantId, submissionId);

      if (status !== "received") return settled(status);

      // Takes the tenant's shared retention lock, so no hold can be committed
      // between this answer and the end of the transaction (Issue #1938).
      if (
        await deps.legalHoldGuard.isDescriptorHeld(
          tx,
          tenantId,
          SUBMISSIONS_LIFECYCLE_KEY
        )
      ) {
        return { outcome: "held" };
      }

      // `WHERE status = 'received'` is the decision between two at once.
      // `now()` and nothing else: the worker policy of `sql/1025` requires it.
      const erased = (await tx`
        UPDATE awcms_engagement_submissions
        SET status = 'withdrawn', withdrawn_at = now(),
            withdrawal_reason = ${reason},
            contact_encrypted = NULL, email_hash = NULL, phone_hash = NULL,
            email_masked = NULL, phone_masked = NULL
        WHERE tenant_id = ${tenantId} AND id = ${submissionId}
          AND status = 'received'
        RETURNING source_id, privacy_class, now() AS at
      `) as {
        source_id: string;
        privacy_class: SubmissionPrivacyClass;
        at: Date;
      }[];
      const row = erased[0];

      // Lost to another withdrawal, or to the retention purge.
      if (!row) return settled(await statusOf(tx, tenantId, submissionId));

      const sources = (await tx`
        SELECT code FROM awcms_engagement_sources
        WHERE tenant_id = ${tenantId} AND id = ${row.source_id}
      `) as { code: string }[];

      await appendDomainEvent(tx, tenantId, {
        eventType: WEBSITE_ENGAGEMENT_SUBMISSION_WITHDRAWN_EVENT_TYPE,
        eventVersion: WEBSITE_ENGAGEMENT_EVENT_VERSION,
        aggregateType: WEBSITE_ENGAGEMENT_SUBMISSION_AGGREGATE_TYPE,
        aggregateId: submissionId,
        producerModule: WEBSITE_ENGAGEMENT_MODULE_KEY,
        correlationId,
        payload: buildSubmissionWithdrawnPayload({
          submissionId,
          sourceId: row.source_id,
          // A foreign key guarantees the source.
          sourceCode: sources[0]!.code,
          reason,
          withdrawnAt: row.at,
          privacyClass: row.privacy_class
        }),
        occurredAt: row.at
      });
      await recordAuditEvent(tx, {
        tenantId,
        moduleKey: WEBSITE_ENGAGEMENT_MODULE_KEY,
        action: "website_engagement.submission.withdraw",
        resourceType: "website_engagement_submission",
        resourceId: submissionId,
        severity: "warning",
        message: "Website submission withdrawn by the system.",
        attributes: { reason, requestingModule, bySystem: true },
        correlationId: correlationId ?? undefined
      });

      return { outcome: "withdrawn" };
    }
  };
}
