/**
 * Legal-hold gate for MANUAL (operator-triggered) hard deletes (Issue #2107).
 *
 * The scheduled retention sweeps already ask `LegalHoldGuardPort` before they
 * delete (Issue #1938 serializes that check against hold creation). The manual
 * purge endpoints are the other irreversible delete paths, and they used to
 * skip the check: a human holding the `purge` permission could destroy a row
 * the tenant is legally required to preserve.
 *
 * ## The contract a caller must keep
 *
 * 1. Call this INSIDE the tenant transaction that performs the delete, BEFORE
 *    the DELETE statement. `legalHoldGuardPortAdapter.isDescriptorHeld` takes
 *    the tenant's SHARED retention lock for the rest of that transaction and only
 *    then reads the holds, so a hold creator (which takes the EXCLUSIVE form)
 *    cannot commit a hold between the answer and the delete.
 * 2. When this returns a `Response`, return it: nothing was deleted, and the
 *    transaction COMMITS the refusal audit row written here (a returned
 *    `Response` is not a rollback in `withTenant`).
 * 3. Do not save the refusal in the idempotency store. A hold can be released
 *    later, and a retry with the same key must re-evaluate rather than replay a
 *    stale refusal (the same rule `PURGE_NOT_ALLOWED` and 404 already follow).
 *
 * ## What the refusal records
 *
 * One audit row at `warning` severity: the module, the resource type and id, the
 * descriptor key and the acting tenant user id. No title, name, slug, body or
 * object key: the refusal must not copy the content a hold exists to protect
 * into a log. Hold ids are not included either; the hold list is a separate,
 * permission-gated read.
 *
 * ## Why this lives in `src/lib`
 *
 * It consumes the concrete `data_lifecycle` adapter and `logging`'s audit
 * writer. A module's own `application`/`domain` code must not import either
 * (ADR-0011), so the composition layer owns the wiring, exactly as the
 * visitor-analytics purge route does.
 */
import { fail } from "../../modules/_shared/api-response";
import { legalHoldGuardPortAdapter } from "../../modules/data-lifecycle/application/legal-hold-guard-port-adapter";
import { recordAuditEvent } from "../../modules/logging/application/audit-log";
import { log } from "../logging/logger";

/** Stable error code of the refusal; documented in OpenAPI. */
export const LEGAL_HOLD_ACTIVE_CODE = "LEGAL_HOLD_ACTIVE";

export type ManualPurgeLegalHoldTarget = {
  /** The `dataLifecycle` descriptor key the guard is asked about. */
  descriptorKey: string;
  moduleKey: string;
  /** Audit `resourceType` of the row being purged (e.g. `blog_post`). */
  resourceType: string;
  resourceId: string;
  /** Audit action of the refusal (e.g. `blog.post.purge_refused_legal_hold`). */
  auditAction: string;
};

export async function refuseManualPurgeUnderLegalHold(
  tx: Bun.SQL,
  tenantId: string,
  actorTenantUserId: string,
  target: ManualPurgeLegalHoldTarget,
  correlationId?: string
): Promise<Response | null> {
  const held = await legalHoldGuardPortAdapter.isDescriptorHeld(
    tx,
    tenantId,
    target.descriptorKey
  );

  if (!held) {
    return null;
  }

  await recordAuditEvent(tx, {
    tenantId,
    actorTenantUserId,
    moduleKey: target.moduleKey,
    action: target.auditAction,
    resourceType: target.resourceType,
    resourceId: target.resourceId,
    severity: "warning",
    message: "Purge refused: an active legal hold applies.",
    attributes: { descriptorKey: target.descriptorKey },
    correlationId
  });

  log("warning", "retention.manual_purge.refused_legal_hold", {
    correlationId,
    tenantId,
    moduleKey: target.moduleKey,
    resourceType: target.resourceType,
    resourceId: target.resourceId,
    descriptorKey: target.descriptorKey
  });

  return fail(
    409,
    LEGAL_HOLD_ACTIVE_CODE,
    "An active legal hold applies to this data, so it cannot be purged. Release the hold first."
  );
}
