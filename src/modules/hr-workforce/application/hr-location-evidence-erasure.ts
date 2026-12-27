/**
 * What a granted erasure request does to a person's location verdicts (Issue
 * #2402, ADR-0138; the `eraser` of `hr_workforce.attendance_location_evidence`).
 *
 * It runs as `awcms_app`, which has no DELETE here. The deletion is a database
 * function (sql/1160) that checks for itself that a request about this account
 * was approved in this transaction and that no legal hold covers the verdicts.
 * The clock-ins themselves are work records and stay.
 */
import type { LegalHoldGuardPort } from "../../_shared/ports/legal-hold-guard-port";
import type {
  SubjectDataEraserResult,
  SubjectDataEraserSubject
} from "../../_shared/subject-data-eraser-contract";

const LOCATION_EVIDENCE_KEY = "hr_workforce.attendance_location_evidence";

async function hasVerdicts(
  tx: Bun.SQL,
  subject: SubjectDataEraserSubject
): Promise<boolean> {
  const rows = (await tx`
    SELECT 1 FROM awcms_hr_attendance_location_evidence v
    JOIN awcms_hr_employments e
      ON e.tenant_id = v.tenant_id AND e.id = v.employment_id
    WHERE e.tenant_id = ${subject.tenantId} AND e.profile_id = ${subject.profileId}
    LIMIT 1
  `) as unknown[];

  return rows.length > 0;
}

/**
 * A clock-in under way holds a key lock on its employment. Waiting for it makes
 * its verdict visible, and a later clock-in waits for this transaction.
 */
async function waitForClockIns(
  tx: Bun.SQL,
  subject: SubjectDataEraserSubject
): Promise<void> {
  await tx`
    SELECT 1 FROM awcms_hr_employments
    WHERE tenant_id = ${subject.tenantId} AND profile_id = ${subject.profileId}
    ORDER BY id FOR UPDATE
  `;
}

/** A hold stops the erasure of a person who has verdicts, and of nobody else. */
export async function locationEvidenceErasureBlockedBy(
  tx: Bun.TransactionSQL,
  subject: SubjectDataEraserSubject,
  legalHoldGuard: LegalHoldGuardPort
): Promise<string | null> {
  const held = await legalHoldGuard.isDescriptorHeld(
    tx,
    subject.tenantId,
    LOCATION_EVIDENCE_KEY
  );

  if (!held) return null;

  // Before the answer: a verdict that arrives later would meet the refusal of
  // the database function, after the request was claimed.
  await waitForClockIns(tx, subject);

  return (await hasVerdicts(tx, subject)) ? "hr_workforce.legal_hold" : null;
}

export async function eraseSubjectLocationEvidence(
  tx: Bun.TransactionSQL,
  subject: SubjectDataEraserSubject
): Promise<SubjectDataEraserResult> {
  await waitForClockIns(tx, subject);

  let erased = 0;

  if (await hasVerdicts(tx, subject)) {
    const rows = (await tx`
      SELECT awcms_hr_erase_subject_location_evidence(
        ${subject.tenantId}, ${subject.tenantUserId}) AS n
    `) as { n: number }[];

    erased = rows[0]!.n;
  }

  return { rowsAffected: { [LOCATION_EVIDENCE_KEY]: erased }, notReached: [] };
}
