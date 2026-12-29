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
  erasureTargets,
  erasureWrites,
  type SubjectPlan
} from "../../../../../../modules/data-lifecycle/domain/subject-data-plan";
import { collectSubjectDataDescriptors } from "../../../../../../modules/data-lifecycle/domain/subject-data-registry";
import {
  findSubjectErasureBlock,
  findSubjectErasureHold,
  SubjectErasureHeldError,
  type SubjectErasureHold,
  loadColumnTypes,
  loadUniqueColumns,
  runSubjectErasure,
  type SubjectErasureResult
} from "../../../../../../modules/data-lifecycle/application/subject-data-executor";
import {
  claimPendingErasure,
  readPendingErasureForDecision,
  recordErasureOutcome,
  resolveSubject,
  type SubjectResolution
} from "../../../../../../modules/data-lifecycle/application/subject-request-service";
import { descriptorsForScope } from "../../../../../../modules/data-lifecycle/domain/subject-request-scope";
import { authorizeInTransaction } from "../../../../../../modules/identity-access/application/access-guard";
import {
  listLiveCredentialsCreatedBy,
  type CreatedCredentialsReport
} from "../../../../../../modules/identity-access/application/machine-credential-directory";
import { readOutboundHold } from "../../../../../../lib/database/outbound-hold";
import {
  clearAccountErasureNoticeMail,
  recordAccountErasureNoticeAfter
} from "../../../../../../modules/data-lifecycle/application/account-erasure-notices";
import { createErasureNoticeMailAdapter } from "../../../../../../modules/email/application/erasure-notice-mail-adapter";
import { isEmailRecipientRingAvailable } from "../../../../../../modules/email/domain/email-recipient-hash";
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
 * ## The person is told first (Issue #2405)
 *
 * While the processing of the person is restricted, or asked to be (Issue #2463), a
 * retention proposal is not due: `409 SUBJECT_NOT_DUE`, and it stays pending.
 *
 * A retention proposal is an automatic erasure: its approval waits until 72 hours after
 * the holder of the account was told by e-mail (`409 ERASURE_NOTICE_PENDING`), and queues
 * the notice after, in this transaction. `sql/1193` refuses the claim without it. A
 * person's own request needs no notice. After either erasure, a notice before that still
 * waits in the mail queue is cancelled, and a mail that was sent loses the address.
 *
 * While the outbound hold of a restore is active (Issue #2437), a retention proposal
 * cannot be approved (`409 OUTBOUND_HOLD_ACTIVE`): a notice that reads "queued" in the
 * backup may never have left, until `outbound:release` removes those records.
 *
 * ## What the erasure leaves live is REPORTED (Issue #1845, F-4)
 *
 * Erasing a person revokes the machine credentials issued TO them, not the ones
 * they CREATED for another service account: those belong to that account, and
 * revoking them would stop a job nobody asked to stop (owner decision of
 * 2026-12-09). They are therefore listed in the approval's response
 * (`credentialsCreatedBySubject`: id, name, status, created and expiry instants,
 * never a secret; the name and instants only for a caller who ALSO holds
 * `identity_access.machine_credentials.read`, otherwise ids and the count) and
 * their ids in the audit row, so an administrator revokes them by hand. The
 * stored replay body keeps ids only. The same credentials appear, as actor-stamped metadata, in the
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
  handler: async ({
    tx,
    auth,
    prepared,
    params,
    tenantId,
    tokenHash,
    locals
  }) => {
    const requestId = params.id;

    if (!requestId) {
      return fail(400, "VALIDATION_ERROR", "Request id is required.");
    }

    /**
     * The 409 of a legal hold, with its audit row. The row always says which
     * holds; the caller is told only if it may read the hold register.
     */
    const refuseHeld = async (
      subjectTenantUserId: string,
      block: string | null,
      hold: SubjectErasureHold | null
    ): Promise<Response> => {
      const heldBy = {
        descriptorKeys: hold?.descriptorKeys ?? [],
        tenantWide: hold?.tenantWide ?? false
      };

      // The deadline of a request can pass during a hold: this shows that
      // somebody tried. It commits with the refusal.
      await recordAuditEvent(tx, {
        tenantId,
        actorTenantUserId: auth.context.tenantUserId,
        moduleKey: "data_lifecycle",
        action: "subject_erasure.blocked",
        resourceType: "subject_request",
        resourceId: requestId,
        severity: "warning",
        message:
          "Erasure not executed: data of this person is under a legal hold",
        attributes: {
          subjectTenantUserId,
          blockedBy: block ?? "LEGAL_HOLD",
          ...heldBy
        },
        correlationId: locals.correlationId ?? undefined
      });

      const readHolds = await authorizeInTransaction(
        tx,
        tenantId,
        tokenHash,
        new Date(),
        {
          moduleKey: "data_lifecycle",
          activityCode: "legal_hold",
          action: "read"
        }
      );

      return fail(
        409,
        "ERASURE_BLOCKED",
        "Data of this person is under a legal hold. Nothing was erased and the request stays pending; approve it again after the hold is released.",
        {},
        readHolds.allowed ? heldBy : undefined
      );
    };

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
    let plan: SubjectPlan | null = null;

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
      const resolution: SubjectResolution = await resolveSubject(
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
      // no longer due is refused, never executed. Rejecting it is not always
      // right: the sweep does not propose an account again in the same
      // deactivation episode, so a request held up by a legal hold stays pending.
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
          "The account is no longer due for retention anonymization. It was reactivated, is the last administrator, is under a legal hold, has an open restriction of processing, was already erased through another request, or has not been inactive for 90 days. If a legal hold or a restriction is the cause, leave this request pending and approve it after the hold or the restriction has ended. Otherwise, reject it."
        );
      }

      // `scope` decides which descriptors reach the executor: the whole plan for
      // a person's own request, only the "Identitas & akun" class for a
      // retention proposal (Issue #1834). The claim below re-reads it, and a
      // different answer rolls everything back.
      plan = buildSubjectPlan(
        descriptorsForScope(
          collectSubjectDataDescriptors(listModules()),
          pending.scope
        ),
        resolution.subject
      );

      // A legal hold on data this person has wins, on every table the erasure
      // writes and in a module's own eraser (Issue #2341). The whole request
      // waits: a half erasure would remove what finds the rest.
      const hold = await findSubjectErasureHold(tx, tenantId, plan);
      const block = await findSubjectErasureBlock(tx, plan);

      if (hold !== null || block !== null) {
        return refuseHeld(pending.subjectTenantUserId, block, hold);
      }
    }

    const sweepApproval =
      pending?.origin === "retention_sweep" && prepared.decision === "approve";
    const emailEnabled = process.env.EMAIL_ENABLED?.trim() === "true";

    // A restored database (Issue #2437): see the header. Nothing was written yet.
    if (
      sweepApproval &&
      (await readOutboundHold(tx as Bun.TransactionSQL)).held
    ) {
      return fail(
        409,
        "OUTBOUND_HOLD_ACTIVE",
        "Outbound messages of a restored database are held, so the holder of the account may not have been told. Nothing was erased and the request stays pending; approve it after the hold is released."
      );
    }

    // Asked first, like every admin route that queues mail: without the ring there is no
    // hash for the notice after.
    if (sweepApproval && emailEnabled && !isEmailRecipientRingAvailable()) {
      return fail(
        503,
        "KEY_RING_UNAVAILABLE",
        "Recipient hash keys are not configured on this deployment."
      );
    }

    // A hold found by the erasure itself takes the claim and every write back.
    await tx.unsafe("SAVEPOINT subject_erasure");

    let noticeAfter: string | null = null;

    // Before the claim: the database completes a proposal only with this record, and the
    // address is gone after the erasure.
    if (pending && sweepApproval) {
      const notice = await recordAccountErasureNoticeAfter(
        tx,
        tenantId,
        pending.subjectTenantUserId,
        { mail: createErasureNoticeMailAdapter(emailEnabled) }
      );

      if (!notice.recorded) {
        return fail(
          409,
          "ERASURE_NOTICE_PENDING",
          "The holder of the account has to be told by e-mail at least 72 hours before the erasure. Nothing was erased and the request stays pending.",
          {},
          { approvableFrom: notice.approvableFrom?.toISOString() ?? null }
        );
      }

      noticeAfter = notice.outcome;
    }

    const claim = await claimPendingErasure(
      tx,
      tenantId,
      requestId,
      auth.context.tenantUserId,
      { approved: prepared.decision === "approve", reason: prepared.reason }
    );

    if (!claim.claimed) {
      // Decided by somebody else meanwhile: the notice after is taken back.
      await tx.unsafe("ROLLBACK TO SAVEPOINT subject_erasure");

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
    let namesVisible = false;
    let rowsAffected = 0;
    let tablesUnanswered = 0;

    if (prepared.decision === "approve") {
      if (!plan || claim.request.scope !== pending?.scope) {
        // Not reachable: the pre-read above refused an unresolvable subject, and
        // the claim only matches a request the pre-read saw pending, whose scope
        // it re-reads. If either assumption ever breaks, fail closed by throwing,
        // which (unlike returning a Response) rolls the claim back: a scope the
        // due-check did not see must never reach the executor.
        throw new Error(
          "Erasure approved without a resolved subject; refusing to execute."
        );
      }

      const targets = erasureTargets(plan);
      const tables = targets.map((entry) => entry.tableName);
      const columnTypes = await loadColumnTypes(tx, tables);
      // Sequential, not `Promise.all`: both run on the SAME transaction
      // connection, and one Postgres connection serves one query at a time.
      const uniqueColumns = await loadUniqueColumns(tx, tables);
      let result: SubjectErasureResult;

      try {
        result = await runSubjectErasure(
          tx,
          tenantId,
          plan,
          columnTypes,
          uniqueColumns,
          { revokedByTenantUserId: auth.context.tenantUserId }
        );
      } catch (error) {
        if (!(error instanceof SubjectErasureHeldError)) throw error;

        await tx.unsafe("ROLLBACK TO SAVEPOINT subject_erasure");

        return refuseHeld(claim.request.subjectTenantUserId, null, error.hold);
      }

      // `findSubjectErasureHold` took the retention lock.
      await clearAccountErasureNoticeMail(
        tx,
        tenantId,
        claim.request.subjectTenantUserId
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

      // The NAMES of those credentials are the machine-credential directory's
      // data, and approving an erasure is not the right to read that directory
      // (audit LOW-4 of #1914). The caller sees names only when it ALSO holds
      // `identity_access.machine_credentials.read`, decided here, in the same
      // transaction, by the same chokepoint as every other decision (a deny is
      // logged like any other). Otherwise: ids and the count, which is all
      // the approver needs to know that something is left to revoke.
      if (createdCredentials.credentials.length > 0) {
        const readDirectory = await authorizeInTransaction(
          tx,
          tenantId,
          tokenHash,
          new Date(),
          {
            moduleKey: "identity_access",
            activityCode: "machine_credentials",
            action: "read"
          }
        );

        namesVisible = readDirectory.allowed;
      }

      await recordErasureOutcome(tx, tenantId, requestId, {
        tablesAnswered: erasureWrites(plan).length,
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
        // How the notice after the erasure ended (Issue #2405); null when none is due.
        noticeAfter,
        reason: prepared.reason,
        rowsAffected,
        // Which tables were written and how many rows each (no value of any
        // row): the evidence of WHAT the approval touched, kept in the audit
        // trail: the idempotency record below keeps a (reduced) copy of the
        // response, but the audit row is what a reviewer reads later.
        erasedTables: erasedTables.map((table) => ({
          tableName: table.tableName,
          rowsAffected: table.rowsAffected
        })),
        // Carried into the audit row, not just the response: a column the
        // engine could not write is the one thing a compliance reviewer would
        // most want to find later.
        skippedColumns,
        // Which credentials the subject created are still live after the
        // erasure (ids only: the audit trail never carries a name chosen by a
        // person). The attribute names avoid
        // the words the shared redaction masks (`credential`, `token`, ...), or
        // the ids would print as [REDACTED].
        stillLiveCreatedIds: createdCredentials.credentials.map(
          (credential) => credential.id
        ),
        stillLiveCreatedTruncated: createdCredentials.truncated
      },
      correlationId: locals.correlationId ?? undefined
    });

    // What the CALLER may see of the credentials (audit LOW-4 of #1914): names
    // and instants only with the directory's own read permission, else ids.
    const reportBody = (withNames: boolean) => ({
      request: { ...claim.request, rowsAffected, tablesUnanswered },
      erasedTables,
      skippedColumns,
      credentialsCreatedBySubject: createdCredentials.credentials.map(
        (credential) =>
          withNames ? credential : ({ id: credential.id } as const)
      ),
      credentialsCreatedBySubjectCount: createdCredentials.credentials.length,
      credentialsCreatedBySubjectTruncated: createdCredentials.truncated,
      credentialsCreatedBySubjectDetail: withNames
    });
    const successResponse = ok(reportBody(namesVisible));
    // The idempotency record is STORED and replayed, so it never holds the
    // names: a replay by the same person after they lost the read permission
    // must not return what they could no longer read. A replay carries ids and
    // the count (`...Detail: false`).
    const successBody = await ok(reportBody(false)).json();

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
