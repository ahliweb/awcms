/**
 * `CrmFollowUpStopPort` adapter (Issue #1485 O2, ADR-0187 sections 1, 3, 5, 6):
 * a CONTACT replied, so the staff cadence of every lead actively linked to it
 * stops. A thin wrapper over the one stop write path, `recordStopSignal`.
 *
 * Runs in the CALLER's tenant transaction (the dispatcher's, as `awcms_worker`,
 * with the tenant context set). It performs no access check: it is system code
 * behind a descriptor-declared consumer, not an HTTP surface.
 *
 * Since slice S3 the kind may also be `consent_withdrawn` or `sender_blocked`
 * (the consent sweep, `consent-withdrawal-sweep.ts`): the same write path, the
 * same ordering rule, the same audit row. The row's `source` is the module key
 * the caller gives (`producerModule`), never a guess from the kind.
 *
 * ## What it guarantees
 *
 * - Contact to lead only through `CrmLeadPort.listLeadIdsLinkedToContact`
 *   (active link evidence). A contact with no link stops nothing and is not an
 *   error. Nothing is guessed.
 * - One stop row per (source event, kind, lead); a replay is a no-op that also
 *   writes no second audit row.
 * - A reply ordered BEFORE the start of the lead's cadence (the message that
 *   created the lead) writes no row and no audit (`ignored`); one after it stops
 *   the lead permanently (task-engine header).
 * - A failure is NEVER swallowed. It is logged (codes only) and re-thrown, so
 *   the dispatcher rolls the delivery back, retries it with backoff and then
 *   dead-letters it (ADR-0187 section 6): a stop that is lost silently is a
 *   follow-up the lead did not want. The retry is safe: every write is
 *   idempotent on `(tenant, source event, kind, lead)`. There is no per-lead
 *   savepoint: a live contact links to at most one lead per channel account
 *   (`awcms_contact_link_evidence_live_contact_key`), so there is nothing for it
 *   to isolate, and a savepoint that swallowed was the defect it was meant to
 *   avoid.
 * - The result carries COUNTS, never a lead id or a contact reference. The
 *   audit row carries the lead id (like the staff stop), the closed kind, the
 *   source event id and counts, and never the contact reference, a body or a
 *   name.
 */
import { log } from "../../../lib/logging/logger";
import type { CrmLeadPort } from "../../_shared/ports/crm-lead-port";
import type {
  CrmFollowUpContactStopRequest,
  CrmFollowUpContactStopResult,
  CrmFollowUpStopPort
} from "../../_shared/ports/crm-follow-up-stop-port";
import { recordAuditEvent } from "../../logging/application/audit-log";
import {
  CONTACT_STOP_KINDS,
  CRM_FOLLOW_UP_MODULE_KEY
} from "../domain/crm-follow-up-constants";
import { isUuid } from "../domain/crm-follow-up-validation";
import { recordStopSignal } from "./task-engine";

const CONTACT_REF_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const SEQUENCE_PATTERN = /^[1-9][0-9]{0,18}$/;

const MODULE_KEY_PATTERN = /^[a-z][a-z0-9_]{0,62}$/;

/**
 * The audit row says which module the stop came from (a code, never a contact
 * value). The caller names itself; this is what a caller that does not is
 * called, so that no stop is credited to a module that did not send it.
 */
export const UNSPECIFIED_STOP_AUDIT_SOURCE = "unspecified";
export const CONTACT_STOP_AUDIT_ACTION = "crm_follow_up.stop_signal.recorded";

export class ContactStopInputError extends Error {
  constructor(field: string) {
    super(`CrmFollowUpStopPort: invalid ${field}`);
    this.name = "ContactStopInputError";
  }
}

function validate(request: CrmFollowUpContactStopRequest): void {
  if (!isUuid(request.channelAccountId)) {
    throw new ContactStopInputError("channelAccountId");
  }
  if (!CONTACT_REF_PATTERN.test(request.contactRef)) {
    throw new ContactStopInputError("contactRef");
  }
  if (!CONTACT_STOP_KINDS.includes(request.kind)) {
    throw new ContactStopInputError("kind");
  }
  if (!isUuid(request.sourceEventId)) {
    throw new ContactStopInputError("sourceEventId");
  }
  if (!SEQUENCE_PATTERN.test(request.sourceSequence)) {
    throw new ContactStopInputError("sourceSequence");
  }
  if (
    !(request.occurredAt instanceof Date) ||
    Number.isNaN(request.occurredAt.getTime())
  ) {
    throw new ContactStopInputError("occurredAt");
  }
  if (
    request.producerModule !== undefined &&
    !MODULE_KEY_PATTERN.test(request.producerModule)
  ) {
    throw new ContactStopInputError("producerModule");
  }
}

export type ContactStopDeps = {
  leadPort: Pick<CrmLeadPort, "listLeadIdsLinkedToContact">;
  correlationId?: string;
};

export async function recordContactStop(
  tx: Bun.SQL,
  tenantId: string,
  request: CrmFollowUpContactStopRequest,
  deps: ContactStopDeps
): Promise<CrmFollowUpContactStopResult> {
  validate(request);

  try {
    const leadIds = [
      ...new Set(
        await deps.leadPort.listLeadIdsLinkedToContact(
          tx,
          tenantId,
          request.channelAccountId.toLowerCase(),
          request.contactRef
        )
      )
    ].sort();
    const result: CrmFollowUpContactStopResult = {
      leads: leadIds.length,
      stopped: 0,
      replayed: 0,
      ignored: 0
    };

    for (const leadId of leadIds) {
      const stop = await recordStopSignal(tx, tenantId, {
        leadId,
        kind: request.kind,
        source: "inbound_event",
        sourceEventId: request.sourceEventId.toLowerCase(),
        sourceEventSequence: request.sourceSequence,
        recordedBy: null,
        occurredAt: request.occurredAt
      });

      if (stop.ignored) {
        result.ignored += 1;
        continue;
      }

      if (stop.replayed) {
        result.replayed += 1;
        continue;
      }

      result.stopped += 1;
      await recordAuditEvent(tx, {
        tenantId,
        moduleKey: CRM_FOLLOW_UP_MODULE_KEY,
        action: CONTACT_STOP_AUDIT_ACTION,
        resourceType: "crm_follow_up_lead",
        resourceId: leadId,
        severity: "warning",
        message:
          request.kind === "reply_received"
            ? "Follow-up stop signal recorded from an inbound reply."
            : "Follow-up stop signal recorded from a withdrawn consent or a blocked sender.",
        attributes: {
          kind: request.kind,
          source: request.producerModule ?? UNSPECIFIED_STOP_AUDIT_SOURCE,
          sourceEventId: request.sourceEventId.toLowerCase(),
          cancelledTasks: stop.cancelledTaskIds.length,
          cancelledNotifications: stop.cancelledNotifications,
          alreadyEnqueuedNotifications: stop.alreadyEnqueuedNotifications
        },
        ...(deps.correlationId ? { correlationId: deps.correlationId } : {})
      });
    }

    return result;
  } catch (error) {
    // Bun.SQL carries the SQLSTATE on `errno`, not `code`.
    const errno = (error as { errno?: unknown } | null)?.errno;

    log("error", "crm_follow_up.contact_stop_failed", {
      tenantId,
      moduleKey: CRM_FOLLOW_UP_MODULE_KEY,
      errorClass:
        error instanceof Error ? error.constructor.name : typeof error,
      ...(typeof errno === "string" ? { errorCode: errno } : {})
    });
    throw error;
  }
}

export function createCrmFollowUpStopPortAdapter(
  deps: ContactStopDeps
): CrmFollowUpStopPort {
  return {
    recordContactStop: (tx, tenantId, request) =>
      recordContactStop(tx, tenantId, request, deps)
  };
}
