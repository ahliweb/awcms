/**
 * Enrollment challenge issuance/revocation, Issue ahliweb/omes#198. Guarded
 * by `omes_control.enrollments.manage`. The RAW challenge is returned to the
 * caller exactly once (the response of `issueEnrollmentChallenge`'s route) —
 * only its sha256 hash is ever persisted (sql/158).
 */
import {
  DEFAULT_ENROLLMENT_SIGNATURE_SCHEME,
  type WorkerSignatureScheme
} from "../domain/worker-identity";
import {
  issueEnrollmentChallenge as mintChallenge,
  type EnrollmentChallenge
} from "../domain/server-registration";

export type IssueChallengeOutcome =
  | {
      outcome: "issued";
      workerId: string;
      rawChallenge: string;
      expiresAt: string;
      signatureScheme: WorkerSignatureScheme;
    }
  | { outcome: "server_not_found" }
  | {
      outcome: "server_not_eligible";
      status: string;
      /**
       * Why. Internal only: the route answers every reason with ONE identical
       * 409 body, so a caller cannot tell "has a worker" from "decommissioned"
       * (and the reason is not echoed anywhere).
       */
      reason: "status" | "enrolled_worker";
    };

/**
 * A server is eligible for a NEW challenge only while `offline`
 * (freshly registered, never enrolled) — an `online`/`degraded`/
 * `maintenance` server already has a live worker, and re-issuing a
 * challenge for one would let an operator silently mint a second worker
 * identity for the same host. A `decommissioned` server is never eligible.
 *
 * Status alone is not enough (audit #1765 L-3, #1771): a server whose worker
 * has enrolled but not yet sent a heartbeat is still `offline`, and would pass
 * the status test. So a server with ANY `enrolled` enrollment row is refused
 * too (fail-closed; no design reason for a second concurrent worker identity
 * was written down). The operator's path to re-enroll is to revoke the live
 * enrollment first (a `revoked` row does not block), which is an explicit,
 * audited step. `pending`/`expired` rows never block: they are superseded below.
 */
const ELIGIBLE_STATUSES = new Set(["offline"]);

export async function issueEnrollmentChallengeForServer(
  tx: Bun.SQL,
  tenantId: string,
  serverRowId: string,
  now: Date,
  /**
   * The request-signature scheme the redeeming worker will be pinned to
   * (ADR-0177 option C, `sql/500`). Chosen HERE, on the operator side, and
   * immutable afterwards; the worker's enroll request never supplies it. The
   * default is `omes-worker-sig-v2` (#1664); an operator may name another one
   * through the issuance route (`validateEnrollmentChallengeRequest`), which
   * audits the choice. The scheme is ALWAYS written explicitly: the `sql/500`
   * column default stays `omes-worker-legacy` on purpose (it is the meaning of
   * every row that predates the column), so a path that omitted the column
   * would get the weakest scheme, not the default.
   */
  signatureScheme: WorkerSignatureScheme = DEFAULT_ENROLLMENT_SIGNATURE_SCHEME
): Promise<IssueChallengeOutcome> {
  const serverRows = (await tx`
    SELECT server_id, status FROM awcms_omes_servers
    WHERE tenant_id = ${tenantId} AND id = ${serverRowId}
  `) as { server_id: string; status: string }[];
  const server = serverRows[0];

  if (!server) {
    return { outcome: "server_not_found" };
  }

  if (!ELIGIBLE_STATUSES.has(server.status)) {
    return {
      outcome: "server_not_eligible",
      status: server.status,
      reason: "status"
    };
  }

  const enrolled = (await tx`
    SELECT 1 FROM awcms_omes_enrollments
    WHERE tenant_id = ${tenantId} AND server_id = ${server.server_id} AND status = 'enrolled'
    LIMIT 1
  `) as unknown[];

  if (enrolled.length > 0) {
    return {
      outcome: "server_not_eligible",
      status: server.status,
      reason: "enrolled_worker"
    };
  }

  // Supersede every still-live PENDING challenge for this server before
  // minting a new one — without this, re-issuing (e.g. because an operator
  // lost the first raw value, or a worker never showed up) leaves several
  // valid, unexpired challenges outstanding for the same server under
  // DIFFERENT worker_ids, any one of which a worker could still present.
  // `awcms_omes_enrollments` has no uniqueness constraint on
  // `(tenant_id, server_id)` for `pending` rows (only `(tenant_id,
  // worker_id)` is unique, and worker_id is freshly minted per issuance),
  // so this is the only thing that keeps "one live challenge per server"
  // true. `enrolled`/`revoked` rows are untouched — only `pending` is ever
  // superseded here.
  await tx`
    UPDATE awcms_omes_enrollments
    SET status = 'expired', updated_at = now()
    WHERE tenant_id = ${tenantId} AND server_id = ${server.server_id} AND status = 'pending'
  `;

  const challenge: EnrollmentChallenge = mintChallenge(now);

  await tx`
    INSERT INTO awcms_omes_enrollments
      (tenant_id, server_id, worker_id, status, enrollment_challenge_hash, challenge_expires_at, signature_scheme)
    VALUES (
      ${tenantId}, ${server.server_id}, ${challenge.workerId}, 'pending',
      ${challenge.challengeHash}, ${challenge.expiresAt}, ${signatureScheme}
    )
  `;

  return {
    outcome: "issued",
    workerId: challenge.workerId,
    rawChallenge: challenge.rawChallenge,
    expiresAt: challenge.expiresAt.toISOString(),
    signatureScheme
  };
}

export type RevokeEnrollmentOutcome =
  | { outcome: "revoked" }
  | { outcome: "not_found" }
  | { outcome: "already_revoked" };

export async function revokeEnrollment(
  tx: Bun.SQL,
  tenantId: string,
  serverRowId: string,
  workerId: string,
  now: Date
): Promise<RevokeEnrollmentOutcome> {
  const serverRows = (await tx`
    SELECT server_id FROM awcms_omes_servers
    WHERE tenant_id = ${tenantId} AND id = ${serverRowId}
  `) as { server_id: string }[];
  const server = serverRows[0];

  if (!server) {
    return { outcome: "not_found" };
  }

  const existingRows = (await tx`
    SELECT status FROM awcms_omes_enrollments
    WHERE tenant_id = ${tenantId} AND server_id = ${server.server_id} AND worker_id = ${workerId}
  `) as { status: string }[];
  const existing = existingRows[0];

  if (!existing) {
    return { outcome: "not_found" };
  }

  if (existing.status === "revoked") {
    return { outcome: "already_revoked" };
  }

  await tx`
    UPDATE awcms_omes_enrollments
    SET status = 'revoked', revoked_at = ${now}, updated_at = now()
    WHERE tenant_id = ${tenantId} AND server_id = ${server.server_id} AND worker_id = ${workerId}
  `;

  return { outcome: "revoked" };
}
