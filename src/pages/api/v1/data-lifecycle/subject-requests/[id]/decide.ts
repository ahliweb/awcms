import {
  fail,
  jsonResponse,
  ok
} from "../../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../../modules/_shared/tenant-route";
import {
  computeRequestHash,
  findIdempotencyRecord,
  saveIdempotencyRecord,
  userIdempotencyActor
} from "../../../../../../modules/_shared/idempotency";
import { recordAuditEvent } from "../../../../../../modules/logging/application/audit-log";
import { listModules } from "../../../../../../modules";
import {
  buildSubjectPlan,
  erasureTargets
} from "../../../../../../modules/data-lifecycle/domain/subject-data-plan";
import { collectSubjectDataDescriptors } from "../../../../../../modules/data-lifecycle/domain/subject-data-registry";
import {
  loadColumnTypes,
  loadUniqueColumns,
  runSubjectErasure
} from "../../../../../../modules/data-lifecycle/application/subject-data-executor";
import {
  claimPendingErasure,
  readPendingErasureForDecision,
  recordErasureOutcome,
  resolveSubject,
  type SubjectResolution
} from "../../../../../../modules/data-lifecycle/application/subject-request-service";
import { descriptorsForScope } from "../../../../../../modules/data-lifecycle/domain/subject-request-scope";
import {
  listLiveCredentialsCreatedBy,
  type CreatedCredentialsReport
} from "../../../../../../modules/identity-access/application/machine-credential-directory";
import { isStillDueForRetentionAnonymization } from "../../../../../../modules/data-lifecycle/application/retention-anonymization";
import {
  bodyTooLargeResponse,
  readJsonBody
} from "../../../../../../lib/security/request-body-limit";

/**
 * `POST /api/v1/data-lifecycle/subject-requests/{id}/decide` — ADR-0094, Issue
 * #557.
 *
 * The CHECKER half: approve (and thereby execute) or reject a pending erasure.
 *
 * ## The claim and the erasure are ONE transaction
 *
 * `claimPendingErasure` flips `pending_approval` to `completed` in a single
 * conditional UPDATE, and the erasure runs afterwards inside the same
 * transaction. Two simultaneous approvals therefore cannot both execute: the
 * second UPDATE matches no row, so it never reaches the writes. Splitting the
 * claim from the work — read the status, then erase, then update — is the shape
 * that let a login lockout count K parallel attempts as one increment, and here
 * it would run an irreversible erasure twice.
 *
 * ## Rejecting is a first-class outcome
 *
 * A checker who can only approve is a rubber stamp. `decision: "reject"` closes
 * the request with its own reason and writes nothing, and both outcomes are
 * audited `critical` — a refusal to erase is as much a data-protection decision
 * as an erasure.
 *
 * ## What the erasure leaves live is REPORTED (Issue #1845, F-4)
 *
 * Erasing a person revokes the machine credentials issued TO them, not the ones
 * they CREATED for another service account: those belong to that account, and
 * revoking them would stop a job nobody asked to stop (owner decision of
 * 2026-12-09). They are therefore listed in the approval's response
 * (`credentialsCreatedBySubject`: id, name, status, created and expiry instants,
 * never a secret) and their ids in the audit row, so an administrator revokes
 * them by hand. The same credentials appear, as actor-stamped metadata, in the
 * subject-access export.
 */
const IDEMPOTENCY_SCOPE = "data_lifecycle_subject_erasure_decide";

type Prepared = {
  idempotencyKey: string;
  decision: "approve" | "reject";
  reason: string;
  requestHash: string;
};

export const POST = defineTenantRoute<Prepared>({
  workClass: "interactive",
  prepare: async ({ request }) => {
    const idempotencyKey = request.headers.get("idempotency-key");

    if (!idempotencyKey) {
      return fail(
        400,
        "IDEMPOTENCY_REQUIRED",
        "Idempotency-Key header is required."
      );
    }

    const bodyRead = await readJsonBody<{
      decision?: unknown;
      reason?: unknown;
    }>(request);

    if (bodyRead.tooLarge) {
      return bodyTooLargeResponse(bodyRead.limitBytes);
    }

    if (bodyRead.malformed) {
      return fail(400, "VALIDATION_ERROR", "Request body must be valid JSON.");
    }

    const body = (bodyRead.value ?? {}) as {
      decision?: unknown;
      reason?: unknown;
    };

    const decision = body.decision;
    const reason = typeof body.reason === "string" ? body.reason.trim() : "";

    if (decision !== "approve" && decision !== "reject") {
      return fail(
        400,
        "VALIDATION_ERROR",
        'decision must be "approve" or "reject".'
      );
    }
    if (reason.length < 8) {
      return fail(
        400,
        "VALIDATION_ERROR",
        "reason is required and must state the ground for the decision."
      );
    }

    return {
      idempotencyKey,
      decision,
      reason,
      requestHash: computeRequestHash(body)
    };
  },
  authorize: {
    moduleKey: "data_lifecycle",
    activityCode: "subject_erasure",
    action: "approve"
  },
  handler: async ({ tx, auth, prepared, params, tenantId, locals }) => {
    const requestId = params.id;

    if (!requestId) {
      return fail(400, "VALIDATION_ERROR", "Request id is required.");
    }

    const existing = await findIdempotencyRecord(
      tx,
      tenantId,
      IDEMPOTENCY_SCOPE,
      prepared.idempotencyKey,
      userIdempotencyActor(auth.context.tenantUserId)
    );

    if (existing) {
      if (existing.requestHash !== prepared.requestHash) {
        return fail(
          409,
          "IDEMPOTENCY_CONFLICT",
          "Idempotency-Key was already used with a different request."
        );
      }
      return jsonResponse(existing.responseBody, {
        status: existing.responseStatus
      });
    }

    // Everything that can REFUSE an approval is decided here, before the claim
    // writes anything: a refusal returned after the claim would commit the flip
    // (see `readPendingErasureForDecision`).
    const pending = await readPendingErasureForDecision(
      tx,
      tenantId,
      requestId
    );
    let resolution: SubjectResolution | null = null;

    // Issue #1834 (review round 2, F-3): a sweep proposal has no maker, so the
    // "checker is not maker" rule cannot stop the person it is about from
    // deciding it. The ledger's CHECK (`awcms_subject_requests_sweep_decision_check`)
    // forbids that at the database, and without this guard the refusal would
    // surface as a 23514 and a 500 (approve AND reject). Refused here, as the
    // 409 the operator can read, before the claim writes anything.
    if (
      pending &&
      pending.origin === "retention_sweep" &&
      pending.subjectTenantUserId === auth.context.tenantUserId
    ) {
      return fail(
        409,
        "SOD_SUBJECT_IS_CHECKER",
        "A retention proposal about you must be decided by somebody else."
      );
    }

    if (pending && prepared.decision === "approve") {
      resolution = await resolveSubject(
        tx,
        tenantId,
        pending.subjectTenantUserId
      );

      if (!resolution.resolved) {
        return fail(
          404,
          "RESOURCE_NOT_FOUND",
          "The subject of that request no longer exists in this tenant."
        );
      }

      // Issue #1834. A retention proposal can sit for days, and what made the
      // account due can stop being true meanwhile: it can be reactivated, a legal
      // hold can reach the class, it can become the last administrator. Ask the
      // same function the sweep asked, for this account, now. A proposal that is
      // no longer due is refused (the checker rejects it), never executed.
      if (
        pending.scope === "account_class" &&
        !(await isStillDueForRetentionAnonymization(
          tx,
          tenantId,
          pending.subjectTenantUserId
        ))
      ) {
        return fail(
          409,
          "SUBJECT_NOT_DUE",
          "The account is no longer due for retention anonymisation (it was reactivated, is the last administrator, is under a legal hold, or has not been inactive for 90 days). Reject this request."
        );
      }
    }

    const claim = await claimPendingErasure(
      tx,
      tenantId,
      requestId,
      auth.context.tenantUserId,
      { approved: prepared.decision === "approve", reason: prepared.reason }
    );

    if (!claim.claimed) {
      if (claim.reason === "not_found") {
        return fail(
          404,
          "RESOURCE_NOT_FOUND",
          "No such pending erasure request in this tenant."
        );
      }
      if (claim.reason === "checker_is_maker") {
        // ADR-0094 Decision 3. Named explicitly rather than folded into a
        // generic conflict: the operator needs to know a DIFFERENT person must
        // decide, not that they should retry.
        return fail(
          409,
          "SOD_MAKER_IS_CHECKER",
          "An erasure must be approved by somebody other than the person who requested it."
        );
      }
      return fail(
        409,
        "REQUEST_NOT_PENDING",
        "That request has already been decided."
      );
    }

    let erasedTables: {
      key: string;
      tableName: string;
      rowsAffected: number;
    }[] = [];
    let skippedColumns: readonly string[] = [];
    // Issue #1845 (F-4): machine credentials the erased person CREATED for
    // another account. The erasure does not revoke them (they are that
    // account's); the report names them so they are revoked by hand.
    let createdCredentials: CreatedCredentialsReport = {
      credentials: [],
      truncated: false
    };
    let rowsAffected = 0;
    let tablesUnanswered = 0;

    if (prepared.decision === "approve") {
      if (!resolution?.resolved || claim.request.scope !== pending?.scope) {
        // Not reachable: the pre-read above refused an unresolvable subject, and
        // the claim only matches a request the pre-read saw pending, whose scope
        // it re-reads. If either assumption ever breaks, fail closed by throwing,
        // which (unlike returning a Response) rolls the claim back: a scope the
        // due-check did not see must never reach the executor.
        throw new Error(
          "Erasure approved without a resolved subject; refusing to execute."
        );
      }

      // `scope` decides which descriptors reach the executor: the whole plan for
      // a person's own request, only the "Identitas & akun" class for a
      // retention proposal (Issue #1834). It is read from the claimed row, the
      // one the decision was written to.
      const plan = buildSubjectPlan(
        descriptorsForScope(
          collectSubjectDataDescriptors(listModules()),
          claim.request.scope
        ),
        resolution.subject
      );
      const targets = erasureTargets(plan);
      const tables = targets.map((entry) => entry.tableName);
      const columnTypes = await loadColumnTypes(tx, tables);
      // Sequential, not `Promise.all`: both run on the SAME transaction
      // connection, and one Postgres connection serves one query at a time.
      const uniqueColumns = await loadUniqueColumns(tx, tables);
      const result = await runSubjectErasure(
        tx,
        tenantId,
        plan,
        columnTypes,
        uniqueColumns,
        { revokedByTenantUserId: auth.context.tenantUserId }
      );

      erasedTables = result.outcomes.map((outcome) => ({
        key: outcome.key,
        tableName: outcome.tableName,
        rowsAffected: outcome.rowsAffected
      }));
      skippedColumns = result.skippedColumns;
      rowsAffected = result.outcomes.reduce(
        (sum, outcome) => sum + outcome.rowsAffected,
        0
      );
      tablesUnanswered = plan.unansweredEntries.length;
      // After the erasure, in the same transaction: what is still live is what
      // the erasure left behind. Ids, names and instants only.
      createdCredentials = await listLiveCredentialsCreatedBy(
        tx,
        tenantId,
        claim.request.subjectTenantUserId
      );

      await recordErasureOutcome(tx, tenantId, requestId, {
        tablesAnswered: targets.length,
        tablesUnanswered,
        rowsAffected
      });
    }

    await recordAuditEvent(tx, {
      tenantId,
      actorTenantUserId: auth.context.tenantUserId,
      moduleKey: "data_lifecycle",
      action:
        prepared.decision === "approve"
          ? "subject_erasure.approved"
          : "subject_erasure.rejected",
      resourceType: "subject_request",
      resourceId: requestId,
      severity: "critical",
      message:
        prepared.decision === "approve"
          ? `Erasure approved and executed for tenant user ${claim.request.subjectTenantUserId}`
          : `Erasure rejected for tenant user ${claim.request.subjectTenantUserId}`,
      attributes: {
        subjectTenantUserId: claim.request.subjectTenantUserId,
        requestedBy: claim.request.requestedBy,
        // Issue #1834: what KIND of request this was and how much the approval
        // executed. A retention proposal has no maker, so without these the
        // audit row would not say that an erasure of the account class was
        // decided by a person on a sweep's proposal.
        origin: claim.request.origin,
        scope: claim.request.scope,
        reason: prepared.reason,
        rowsAffected,
        // Which tables were written and how many rows each (no value of any
        // row): the evidence of WHAT the approval touched, kept in the audit
        // trail rather than only in a response body that is not stored.
        erasedTables: erasedTables.map((table) => ({
          tableName: table.tableName,
          rowsAffected: table.rowsAffected
        })),
        // Carried into the audit row, not just the response: a column the
        // engine could not write is the one thing a compliance reviewer would
        // most want to find later, and the response body is not kept.
        skippedColumns,
        // Which credentials the subject created are still live after the
        // erasure (ids only: the audit trail never carries a name chosen by a
        // person, and the response body is not kept). The attribute names avoid
        // the words the shared redaction masks (`credential`, `token`, ...), or
        // the ids would print as [REDACTED].
        stillLiveCreatedIds: createdCredentials.credentials.map(
          (credential) => credential.id
        ),
        stillLiveCreatedTruncated: createdCredentials.truncated
      },
      correlationId: locals.correlationId ?? undefined
    });

    const successResponse = ok({
      request: { ...claim.request, rowsAffected, tablesUnanswered },
      erasedTables,
      skippedColumns,
      credentialsCreatedBySubject: createdCredentials.credentials,
      credentialsCreatedBySubjectTruncated: createdCredentials.truncated
    });
    const successBody = await successResponse.clone().json();

    await saveIdempotencyRecord(
      tx,
      tenantId,
      IDEMPOTENCY_SCOPE,
      prepared.idempotencyKey,
      userIdempotencyActor(auth.context.tenantUserId),
      prepared.requestHash,
      200,
      successBody
    );

    return successResponse;
  }
});
