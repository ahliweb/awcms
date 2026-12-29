/**
 * A reviewer's declaration that the reason of one attendance correction reveals
 * nobody else, so that the data export of the person it is about may carry it
 * (Issue #2407, ADR-0142 amendment, ADR-0201, sql/1270).
 *
 * The reason itself is never read here: neither the audit row nor any answer
 * carries it. It is immutable (sql/198), so a declaration keeps speaking about
 * the text the reviewer read.
 */
import { recordAuditEvent } from "../../logging/application/audit-log";
import { HR_WORKFORCE_MODULE_KEY } from "../domain/hr-workforce-permissions";
import { CORRECTION_RESOURCE_TYPE } from "../domain/hr-attendance-types";

export type ReasonReleaseState = {
  id: string;
  reasonReleasedAt: string | null;
  reasonReleasedByTenantUserId: string | null;
};

export type ReasonReleaseResult =
  | { outcome: "ok"; employmentId: string; state: ReasonReleaseState }
  | { outcome: "not_found" }
  | { outcome: "self_release" }
  | { outcome: "already_released" }
  | { outcome: "not_released" };

type LockedRow = {
  employment_id: string;
  released: boolean;
  own: boolean;
};

/**
 * Locks the correction and says whether it is the actor's own: the login linked
 * when it was requested, the login linked now, or any login of the same person.
 * The database repeats the rule (sql/1270).
 */
async function lockCorrection(
  tx: Bun.SQL,
  tenantId: string,
  correctionId: string,
  actorTenantUserId: string
): Promise<LockedRow | null> {
  const rows = (await tx`
    SELECT c.employment_id,
           c.reason_released_at IS NOT NULL AS released,
           (c.subject_tenant_user_id IS NOT DISTINCT FROM ${actorTenantUserId}
            OR e.tenant_user_id IS NOT DISTINCT FROM ${actorTenantUserId}
            OR EXISTS (
              SELECT 1
                FROM awcms_tenant_users u
                JOIN awcms_identities i
                  ON i.tenant_id = u.tenant_id AND i.id = u.identity_id
               WHERE u.tenant_id = ${tenantId} AND u.id = ${actorTenantUserId}
                 AND i.profile_id = e.profile_id)) AS own
      FROM awcms_hr_attendance_corrections c
      JOIN awcms_hr_employments e
        ON e.tenant_id = c.tenant_id AND e.id = c.employment_id
     WHERE c.tenant_id = ${tenantId} AND c.id = ${correctionId}
       FOR UPDATE OF c
  `) as LockedRow[];

  return rows[0] ?? null;
}

/**
 * True only for an existing correction about somebody other than the actor: the
 * case in which taking a declaration back needs `corrections.release` (the
 * person it is about closes their own without it).
 */
export async function isSomebodyElsesCorrection(
  tx: Bun.SQL,
  tenantId: string,
  correctionId: string,
  actorTenantUserId: string
): Promise<boolean> {
  const row = await lockCorrection(
    tx,
    tenantId,
    correctionId,
    actorTenantUserId
  );

  return row !== null && !row.own;
}

async function audit(
  tx: Bun.SQL,
  tenantId: string,
  correctionId: string,
  employmentId: string,
  actor: { actorTenantUserId: string; correlationId?: string },
  released: boolean
): Promise<void> {
  await recordAuditEvent(tx, {
    tenantId,
    actorTenantUserId: actor.actorTenantUserId,
    moduleKey: HR_WORKFORCE_MODULE_KEY,
    action: released
      ? "hr_workforce.attendance_correction.reason_released"
      : "hr_workforce.attendance_correction.reason_withheld",
    resourceType: CORRECTION_RESOURCE_TYPE,
    resourceId: correctionId,
    severity: "warning",
    message: released
      ? "The reason of an attendance correction was declared releasable in the person's data export."
      : "The release of the reason of an attendance correction was taken back.",
    attributes: { employmentId },
    correlationId: actor.correlationId
  });
}

export async function releaseCorrectionReason(
  tx: Bun.SQL,
  tenantId: string,
  correctionId: string,
  actor: { actorTenantUserId: string; correlationId?: string },
  now: Date
): Promise<ReasonReleaseResult> {
  const row = await lockCorrection(
    tx,
    tenantId,
    correctionId,
    actor.actorTenantUserId
  );

  if (!row) return { outcome: "not_found" };
  if (row.own) return { outcome: "self_release" };
  if (row.released) return { outcome: "already_released" };

  // Only the two release columns: `updated_at` would wake the status guard.
  await tx`
    UPDATE awcms_hr_attendance_corrections
       SET reason_released_by = ${actor.actorTenantUserId},
           reason_released_at = ${now}
     WHERE tenant_id = ${tenantId} AND id = ${correctionId}
  `;
  await audit(tx, tenantId, correctionId, row.employment_id, actor, true);

  return {
    outcome: "ok",
    employmentId: row.employment_id,
    state: {
      id: correctionId,
      reasonReleasedAt: now.toISOString(),
      reasonReleasedByTenantUserId: actor.actorTenantUserId
    }
  };
}

/**
 * Takes a declaration back, so the next export (and a replay) withholds the
 * reason again. Open to the person it is about too: it only closes.
 */
export async function withholdCorrectionReason(
  tx: Bun.SQL,
  tenantId: string,
  correctionId: string,
  actor: { actorTenantUserId: string; correlationId?: string }
): Promise<ReasonReleaseResult> {
  const row = await lockCorrection(
    tx,
    tenantId,
    correctionId,
    actor.actorTenantUserId
  );

  if (!row) return { outcome: "not_found" };
  if (!row.released) return { outcome: "not_released" };

  await tx`
    UPDATE awcms_hr_attendance_corrections
       SET reason_released_by = NULL,
           reason_released_at = NULL
     WHERE tenant_id = ${tenantId} AND id = ${correctionId}
  `;
  await audit(tx, tenantId, correctionId, row.employment_id, actor, false);

  return {
    outcome: "ok",
    employmentId: row.employment_id,
    state: {
      id: correctionId,
      reasonReleasedAt: null,
      reasonReleasedByTenantUserId: null
    }
  };
}
