import {
  fail,
  jsonResponse,
  ok
} from "../../../../../modules/_shared/api-response";
import { evaluatePayrollAddendumRequirement } from "../../../../../modules/_shared/payroll-dpia-addendum-gate";
import { defineTenantRoute } from "../../../../../modules/_shared/tenant-route";
import {
  computeRequestHash,
  findIdempotencyRecord,
  IdempotencyRaceLostError,
  saveIdempotencyRecord,
  userIdempotencyActor
} from "../../../../../modules/_shared/idempotency";
import { recordAuditEvent } from "../../../../../modules/logging/application/audit-log";
import { recordSensitiveRead } from "../../../../../modules/logging/application/sensitive-read-audit";
import { authorizeInTransaction } from "../../../../../modules/identity-access/application/access-guard";
import { holdsTenantWidePermissionKey } from "../../../../../modules/identity-access/application/auth-context";
import { commissionOfPersonCovered } from "../../../../../modules/hr-commission/application/commission-scope";
import { queryCallerScopeConfined } from "../../../../../modules/identity-access/application/business-scope-confinement";
import type { AccessRequest } from "../../../../../modules/identity-access/domain/access-control";
import {
  isPayrollBoundaryTable,
  stripExportRows,
  storedRowIds,
  type ExportedTable
} from "../../../../../modules/data-lifecycle/domain/subject-export-payroll";
import { officeScopeHierarchyPortAdapter } from "../../../../../modules/tenant-admin/application/office-scope-hierarchy-port-adapter";
import { listModules } from "../../../../../modules";
import { buildSubjectPlan } from "../../../../../modules/data-lifecycle/domain/subject-data-plan";
import { collectSubjectDataDescriptors } from "../../../../../modules/data-lifecycle/domain/subject-data-registry";
import {
  applyColumnReleases,
  loadColumnTypes,
  readSubjectExport,
  readSubjectRowsByIds
} from "../../../../../modules/data-lifecycle/application/subject-data-executor";
import {
  readSubjectRequest,
  recordExportDisclosure,
  resolveSubject
} from "../../../../../modules/data-lifecycle/application/subject-request-service";
import {
  bodyTooLargeResponse,
  readJsonBody
} from "../../../../../lib/security/request-body-limit";

/**
 * `POST /api/v1/data-lifecycle/subject-requests/export` — ADR-0094, Issue #557.
 *
 * Everything this tenant holds about one data subject, assembled from the
 * `subjectData` registry rather than from a hand-written table list.
 *
 * ## Audited as a DISCLOSURE, not as a read
 *
 * ADR-0094 Decision 3: "anyone who can export any subject can exfiltrate the
 * whole user base one request at a time". So the audit row says
 * `subject_data.disclosed` at `critical`, and a durable row lands in
 * `awcms_subject_requests` in the same transaction. A read that left no trace
 * would make that sentence unverifiable.
 *
 * ## Pay is gated twice (Issue #1018)
 *
 * A payroll-boundary table (`awcms_hr_commission_accruals`, since Issue #957
 * `awcms_hr_compensation` and `awcms_hr_payroll_run_lines`, and since Issue #961
 * `awcms_hr_payslips` and `awcms_hr_payslip_notes`) is read only for a caller
 * who ALSO holds that table's own read permission (`PAYROLL_EXPORT_GUARDS`). For the
 * `hr_payroll` tables that permission must be tenant-wide and the caller not
 * confined to a business scope, as on the payroll routes. The commission of a person
 * goes to a caller limited to an office only if every employment of the person is in
 * that office or below it. Otherwise the table is WITHHELD and named in `withheld`,
 * and a read that does happen is recorded through `recordSensitiveRead`. A replay is
 * a read as well and re-checks all of it.
 *
 * ## A replay reads again (Issue #2417)
 *
 * The stored Idempotency-Key record is a receipt without content: no row of any
 * table, only ids. A replay reads those rows from the database, so it shows
 * what is there NOW. A value erased since the first answer does not come back,
 * a deleted row is absent, and a table without row ids is named under
 * `withheld` (a new request reads it). `sql/1170` refuses rows in the store.
 *
 * ## The response states its own coverage
 *
 * `unanswered` carries every table the plan deliberately does NOT reach —
 * global (ADR-0094 Decision 1) or matchable by no column — each with the reason
 * its owning module wrote. A subject-access report that is incomplete and does
 * not say so is worse than none, because it is signed.
 *
 * High-risk mutation in the audit sense even though it only reads: it requires
 * `Idempotency-Key`, so a retry does not produce a second request record. A
 * replay hands out current values, so it is recorded as a `disclosed` event of
 * the SAME request, marked `replay: true`. Of two concurrent first requests one
 * is answered; the other gets a 409 and its retry is a replay.
 */
const IDEMPOTENCY_SCOPE = "data_lifecycle_subject_export";

/**
 * Payroll-boundary tables (Issue #1018, `payroll-data-boundary.ts`) and the
 * SECOND permission each needs on top of `subject_request.export`.
 *
 * `subject_request.export` is a privacy-office authority, and a person's pay is
 * guarded by a narrower one on purpose (small-cohort risk). Holding the first
 * must not quietly hand over what only the second may read. So an exportable
 * payroll table is read only when the caller ALSO passes its own read guard; if
 * not, it is WITHHELD and the response says so (`withheld`), never silently
 * dropped. A payroll table with no entry here is withheld too: a descriptor
 * that turns `exportable` on cannot widen who sees pay by itself (default
 * deny). Written as literal objects: `access:permissions:enforcement:check`
 * recognises a guard by seeing the three fields together.
 */
const PAYROLL_EXPORT_GUARDS: Readonly<Record<string, AccessRequest>> = {
  awcms_hr_commission_accruals: {
    moduleKey: "hr_commission",
    activityCode: "accruals",
    action: "read"
  },
  // Issue #2462: the waiting steps of that commission, behind the same guard.
  awcms_hr_commission_restriction_holds: {
    moduleKey: "hr_commission",
    activityCode: "accruals",
    action: "read"
  },
  // These guards also pass the switch of Issue #1449, so the tables are withheld
  // from everybody while the deployment has no approved DPIA addendum.
  awcms_hr_compensation: {
    moduleKey: "hr_payroll",
    activityCode: "compensation",
    action: "read"
  },
  awcms_hr_payroll_run_lines: {
    moduleKey: "hr_payroll",
    activityCode: "run_lines",
    action: "read"
  },
  // Issue #961: a correction note is read by whoever reads the payslip it is on.
  awcms_hr_payslips: {
    moduleKey: "hr_payroll",
    activityCode: "payslips",
    action: "read"
  },
  awcms_hr_payslip_notes: {
    moduleKey: "hr_payroll",
    activityCode: "payslips",
    action: "read"
  }
};

async function authorizePayrollTable(
  tx: Bun.SQL,
  tenantId: string,
  tenantUserId: string,
  tokenHash: string,
  now: Date,
  tableName: string,
  subjectProfileId: string | null
): Promise<{ allowed: true } | { allowed: false; reason: string }> {
  const guard = PAYROLL_EXPORT_GUARDS[tableName];

  if (!guard) {
    return {
      allowed: false,
      reason:
        "payroll_boundary: no read permission is registered for this table"
    };
  }

  const decision = await authorizeInTransaction(
    tx,
    tenantId,
    tokenHash,
    now,
    guard
  );

  if (decision.allowed) {
    // The rule of every payroll route (Issue #957): no filter by office exists, so a
    // caller confined to one, or holding the permission for one, gets no pay here.
    // Commission follows the office: all of the person's rows, or none of them.
    const confined =
      guard.moduleKey === "hr_payroll"
        ? (await queryCallerScopeConfined(tx, tenantId, tenantUserId, now)) ||
          !(await holdsTenantWidePermissionKey(
            tx,
            tenantId,
            tenantUserId,
            `${guard.moduleKey}.${guard.activityCode}.${guard.action}`
          ))
        : !(await commissionOfPersonCovered(
            { tx, tenantId, tenantUserId, tokenHash, now },
            guard,
            subjectProfileId
          ));

    if (!confined) return { allowed: true };

    // As on those routes: asked again for the whole tenant, only for the row this
    // writes in the decision log.
    await authorizeInTransaction(
      tx,
      tenantId,
      tokenHash,
      now,
      {
        ...guard,
        resourceType: "payroll",
        resourceAttributes: {
          requiredScopeType: "tenant",
          requiredScopeId: tenantId,
          requiredScopeRelations: ["exact", "descendant"]
        }
      },
      { hierarchyPort: officeScopeHierarchyPortAdapter }
    );

    return {
      allowed: false,
      reason: "payroll_boundary: the caller is confined to a business scope"
    };
  }

  if (decision.code === "SUPPORT_SESSION_FORBIDDEN") {
    return {
      allowed: false,
      reason:
        "payroll_boundary: a support session has no access to payroll or commission"
    };
  }

  return {
    allowed: false,
    reason: evaluatePayrollAddendumRequirement(
      guard.moduleKey,
      process.env,
      now
    )
      ? "payroll_boundary: payroll is switched off in this deployment"
      : `payroll_boundary: the caller does not hold ${guard.moduleKey}.${guard.activityCode}.${guard.action}`
  };
}

/**
 * Records the sensitive read for a payroll table that was actually handed out,
 * under the permission that opened it. A table that has a guard above but no
 * record here is an error, not a silent disclosure: it aborts the export.
 */
async function recordPayrollRead(
  tx: Bun.SQL,
  input: {
    tenantId: string;
    actorTenantUserId: string;
    tableName: string | undefined;
    rows: readonly Record<string, unknown>[];
    correlationId: string | undefined;
  }
): Promise<void> {
  const read = {
    tenantId: input.tenantId,
    actorTenantUserId: input.actorTenantUserId,
    itemCount: input.rows.length,
    resourceIds: input.rows.map((row) => String(row.id)),
    correlationId: input.correlationId
  };

  // A person who never waited has no row here: nothing was read.
  if (
    input.tableName === "awcms_hr_commission_restriction_holds" &&
    input.rows.length === 0
  ) {
    return;
  }

  if (
    input.tableName === "awcms_hr_commission_accruals" ||
    input.tableName === "awcms_hr_commission_restriction_holds"
  ) {
    await recordSensitiveRead(tx, {
      permission: "hr_commission.accruals.read",
      ...read
    });
  } else if (input.tableName === "awcms_hr_compensation") {
    await recordSensitiveRead(tx, {
      permission: "hr_payroll.compensation.read",
      ...read
    });
  } else if (input.tableName === "awcms_hr_payroll_run_lines") {
    await recordSensitiveRead(tx, {
      permission: "hr_payroll.run_lines.read",
      ...read
    });
  } else if (
    input.tableName === "awcms_hr_payslips" ||
    input.tableName === "awcms_hr_payslip_notes"
  ) {
    await recordSensitiveRead(tx, {
      permission: "hr_payroll.payslips.read",
      ...read
    });
  } else {
    throw new Error(
      `No sensitive-read record is defined for payroll table ${input.tableName ?? "(unnamed)"}.`
    );
  }
}

/** For the audit row: table, column and number of rows still held back. */
function heldValueCounts(
  tables: readonly { key?: string; withheldValues?: unknown }[]
): { key: string; column: string; rows: number }[] {
  return tables.flatMap((table) =>
    (
      (table.withheldValues as
        { column: string; rows: number }[] | undefined) ?? []
    )
      .filter((held) => held.rows > 0)
      .map((held) => ({ key: table.key ?? "", ...held }))
  );
}

type Prepared = {
  idempotencyKey: string;
  subjectTenantUserId: string;
  reason: string;
  requestHash: string;
};

export const POST = defineTenantRoute<Prepared>({
  rateLimit: { class: "costly_write" },
  // Not `reporting`: this is an operator waiting on a page under a statutory
  // clock, not a scheduled batch, and it reads a bounded set of rows for ONE
  // person.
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
      tenantUserId?: unknown;
      reason?: unknown;
    }>(request);

    if (bodyRead.tooLarge) {
      return bodyTooLargeResponse(bodyRead.limitBytes);
    }

    if (bodyRead.malformed) {
      return fail(400, "VALIDATION_ERROR", "Request body must be valid JSON.");
    }

    const body = (bodyRead.value ?? {}) as {
      tenantUserId?: unknown;
      reason?: unknown;
    };

    const subjectTenantUserId =
      typeof body.tenantUserId === "string" ? body.tenantUserId.trim() : "";
    const reason = typeof body.reason === "string" ? body.reason.trim() : "";

    if (!subjectTenantUserId) {
      return fail(400, "VALIDATION_ERROR", "tenantUserId is required.");
    }
    // Required for the same reason erasure requires one: the audit row is the
    // control, and "exported by X" without "because Y" cannot be reviewed.
    if (reason.length < 8) {
      return fail(
        400,
        "VALIDATION_ERROR",
        "reason is required and must say why the disclosure is being made."
      );
    }

    return {
      idempotencyKey,
      subjectTenantUserId,
      reason,
      requestHash: computeRequestHash(body)
    };
  },
  authorize: {
    moduleKey: "data_lifecycle",
    activityCode: "subject_request",
    action: "export"
  },
  handler: async ({ tx, auth, prepared, tenantId, locals, tokenHash, now }) => {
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
      // The stored body is a receipt (Issues #1018, #2417): the rows are READ
      // here, after the caller's permissions are checked NOW (they may have
      // been revoked since), and a payroll read is recorded again (the same
      // rule the accrual replays follow, #978 re-audit L-A).
      const stored = existing.responseBody as {
        data?: {
          request?: { id?: string };
          subject?: { tenantUserId?: string };
          tables?: ExportedTable[];
          truncatedTables?: string[];
          withheld?: { key: string; reason: string }[];
        };
      } | null;
      const storedTables = stored?.data?.tables;

      if (!stored?.data || !storedTables) {
        return jsonResponse(existing.responseBody, {
          status: existing.responseStatus
        });
      }

      const kept: ExportedTable[] = [];
      const replayWithheld = [...(stored.data.withheld ?? [])];
      const replayTruncated = new Set(stored.data.truncatedTables ?? []);
      const replayResolution = await resolveSubject(
        tx,
        tenantId,
        stored.data.subject?.tenantUserId ?? prepared.subjectTenantUserId
      );
      const replayPlan = replayResolution.resolved
        ? buildSubjectPlan(
            collectSubjectDataDescriptors(listModules()),
            replayResolution.subject
          )
        : null;
      const replayColumnTypes = await loadColumnTypes(
        tx,
        replayPlan?.exportEntries.map((entry) => entry.tableName) ?? []
      );

      for (const table of storedTables) {
        const name = table.tableName ?? "";
        const key = table.key ?? name;
        const isPayroll = isPayrollBoundaryTable(table);
        const verdict = isPayroll
          ? await authorizePayrollTable(
              tx,
              tenantId,
              auth.context.tenantUserId,
              tokenHash,
              now,
              name,
              replayResolution.resolved
                ? replayResolution.subject.profileId
                : null
            )
          : ({ allowed: true } as const);
        const entry = replayPlan?.exportEntries.find(
          (candidate) => candidate.key === key
        );

        if (!verdict.allowed || !entry) {
          replayWithheld.push({
            key,
            reason: verdict.allowed
              ? `${isPayroll ? "payroll_boundary: " : ""}the table is no longer exportable for this subject`
              : verdict.reason
          });
          // A table that is withheld was not cut short: never both lists.
          replayTruncated.delete(key);
          continue;
        }

        const ids = storedRowIds(table);
        // Decided by the table's columns as well as by the record, so a table
        // that was empty at first answers the same as one that was not.
        const hasRowIds = replayColumnTypes
          .get(entry.tableName)
          ?.some((column) => column.column === "id");

        if (!hasRowIds || ids === null) {
          replayWithheld.push({
            key,
            reason: "rows carry no id; make a new request"
          });
          replayTruncated.delete(key);
          continue;
        }

        const replayed = await readSubjectRowsByIds(
          tx,
          tenantId,
          entry,
          replayColumnTypes,
          ids
        );
        // The order of the first answer, which the database does not keep.
        const position = new Map(ids.map((id, index) => [id, index]));
        const inOrder = (rows: readonly Record<string, unknown>[]) =>
          [...rows].sort(
            (left, right) =>
              (position.get(String(left.id)) ?? 0) -
              (position.get(String(right.id)) ?? 0)
          );

        if (isPayroll) {
          await recordPayrollRead(tx, {
            tenantId,
            actorTenantUserId: auth.context.tenantUserId,
            tableName: name,
            rows: [...replayed.rows, ...replayed.actorStampedRows],
            correlationId: locals.correlationId ?? undefined
          });
        }

        const {
          rowIds: _rowIds,
          rowIdsMissing: _noIds,
          rowsStripped: _marker,
          payrollRowIds: _legacyIds,
          payrollRowsStripped: _legacyMarker,
          ...rest
        } = table;
        // Decided again from the rows as they are now: a release taken back
        // since the first answer is honoured.
        const releases = applyColumnReleases(entry, inOrder(replayed.rows));
        kept.push({
          ...rest,
          ...releases,
          actorStampedRows: inOrder(replayed.actorStampedRows)
        });
      }

      const requestId = stored.data.request?.id;
      const withheldKeys = replayWithheld.map((entry) => entry.key);

      // A replay hands out current values, so it is a disclosure of its own.
      await recordAuditEvent(tx, {
        tenantId,
        actorTenantUserId: auth.context.tenantUserId,
        moduleKey: "data_lifecycle",
        action: "subject_data.disclosed",
        resourceType: "subject_request",
        resourceId: requestId,
        severity: "critical",
        message: `Subject-access export replayed for tenant user ${prepared.subjectTenantUserId}`,
        attributes: {
          subjectTenantUserId: prepared.subjectTenantUserId,
          replay: true,
          rowCount: kept.reduce(
            (sum, table) =>
              sum +
              (table.rows?.length ?? 0) +
              (table.actorStampedRows?.length ?? 0),
            0
          ),
          tablesWithheld: withheldKeys,
          valuesWithheld: heldValueCounts(kept)
        },
        correlationId: locals.correlationId ?? undefined
      });

      return jsonResponse(
        {
          ...(existing.responseBody as object),
          data: {
            ...stored.data,
            request: requestId
              ? await readSubjectRequest(tx, tenantId, requestId)
              : null,
            tables: kept,
            truncatedTables: [...replayTruncated],
            withheld: replayWithheld
          }
        },
        { status: existing.responseStatus }
      );
    }

    const resolution = await resolveSubject(
      tx,
      tenantId,
      prepared.subjectTenantUserId
    );

    if (!resolution.resolved) {
      return fail(
        404,
        "RESOURCE_NOT_FOUND",
        "No such tenant user in this tenant."
      );
    }

    const plan = buildSubjectPlan(
      collectSubjectDataDescriptors(listModules()),
      resolution.subject
    );
    // Payroll-boundary tables need their own read permission (see
    // PAYROLL_EXPORT_GUARDS). Decided per table, before anything is read.
    const withheld: { key: string; reason: string }[] = [];
    const readable: (typeof plan.exportEntries)[number][] = [];

    for (const entry of plan.exportEntries) {
      if (!isPayrollBoundaryTable(entry)) {
        readable.push(entry);
        continue;
      }

      const verdict = await authorizePayrollTable(
        tx,
        tenantId,
        auth.context.tenantUserId,
        tokenHash,
        now,
        entry.tableName,
        resolution.subject.profileId
      );

      if (verdict.allowed) {
        readable.push(entry);
      } else {
        withheld.push({ key: entry.key, reason: verdict.reason });
      }
    }

    const exportPlan = { ...plan, exportEntries: readable };
    const columnTypes = await loadColumnTypes(
      tx,
      exportPlan.exportEntries.map((entry) => entry.tableName)
    );
    const tables = await readSubjectExport(
      tx,
      tenantId,
      exportPlan,
      columnTypes
    );
    // The read of a person's earnings is itself an event (PS-18): one audit row
    // per payroll table read, ids and a count and never an amount.
    for (const table of tables) {
      if (isPayrollBoundaryTable(table)) {
        await recordPayrollRead(tx, {
          tenantId,
          actorTenantUserId: auth.context.tenantUserId,
          tableName: table.tableName,
          rows: [...table.rows, ...table.actorStampedRows],
          correlationId: locals.correlationId ?? undefined
        });
      }
    }

    const rowCount = tables.reduce(
      (sum, table) => sum + table.rows.length + table.actorStampedRows.length,
      0
    );
    // Finding C5 — the export is row-capped now, so "incomplete" is a state
    // that can occur and must never be silent. It rides in the response
    // alongside `unanswered` (this file's own coverage statement) and into the
    // audit event, because a disclosure record that says "we gave them
    // everything" when a table was cut short is the record being wrong about
    // the one thing it exists to establish.
    const truncatedTables = tables
      .filter((table) => table.truncated)
      .map((table) => table.key);

    const record = await recordExportDisclosure(tx, tenantId, {
      subjectTenantUserId: prepared.subjectTenantUserId,
      reason: prepared.reason,
      requestedBy: auth.context.tenantUserId,
      tablesAnswered: plan.entries.length,
      tablesUnanswered: plan.unansweredEntries.length,
      rowsAffected: rowCount,
      correlationId: locals.correlationId ?? null
    });

    await recordAuditEvent(tx, {
      tenantId,
      actorTenantUserId: auth.context.tenantUserId,
      moduleKey: "data_lifecycle",
      // Not `subject_data.read`. The verb is what a reviewer scans for, and
      // this row exists so "who disclosed whose data" is answerable.
      action: "subject_data.disclosed",
      resourceType: "subject_request",
      resourceId: record.id,
      severity: "critical",
      message:
        truncatedTables.length > 0
          ? `Subject-access export disclosed for tenant user ${prepared.subjectTenantUserId} — INCOMPLETE, ${truncatedTables.length} table(s) hit the row cap`
          : `Subject-access export disclosed for tenant user ${prepared.subjectTenantUserId}`,
      attributes: {
        subjectTenantUserId: prepared.subjectTenantUserId,
        reason: prepared.reason,
        tablesRead: tables.length,
        rowCount,
        tablesUnanswered: plan.unansweredEntries.length,
        tablesTruncated: truncatedTables,
        tablesWithheld: withheld.map((entry) => entry.key),
        valuesWithheld: heldValueCounts(tables)
      },
      correlationId: locals.correlationId ?? undefined
    });

    const successResponse = ok({
      request: record,
      subject: { tenantUserId: prepared.subjectTenantUserId },
      tables,
      // The report's own coverage statement — see this file's header.
      unanswered: plan.unansweredEntries,
      // The second half of that statement (finding C5): which tables were cut
      // short. Empty means the report is complete, which is a claim worth being
      // able to make explicitly rather than by the absence of a warning.
      truncatedTables,
      // Payroll-boundary tables the caller may not read (Issue #1018). Empty
      // means nothing was held back for lack of permission.
      withheld
    });
    const successBody = (await successResponse.clone().json()) as {
      data: { tables: ExportedTable[] };
    };
    // Issue #2417: the idempotency store lives outside every table it was read
    // from, and an erasure does not reach it, so it keeps ids, never rows, and
    // only the id of the disclosure record (its reason is free text).
    const storedBody = {
      ...successBody,
      data: {
        ...successBody.data,
        request: { id: record.id },
        tables: stripExportRows(successBody.data.tables)
      }
    };

    try {
      await saveIdempotencyRecord(
        tx,
        tenantId,
        IDEMPOTENCY_SCOPE,
        prepared.idempotencyKey,
        userIdempotencyActor(auth.context.tenantUserId),
        prepared.requestHash,
        200,
        storedBody
      );
    } catch (error) {
      if (!(error instanceof IdempotencyRaceLostError) || !error.replay) {
        throw error;
      }
      // The winner's stored body is a receipt, not an answer. Rolled back like
      // any lost race; the retry reads it through the replay above.
      throw new IdempotencyRaceLostError(
        IDEMPOTENCY_SCOPE,
        prepared.idempotencyKey,
        {
          responseStatus: 409,
          responseBody: await fail(
            409,
            "IDEMPOTENCY_CONFLICT",
            "Another request with this Idempotency-Key finished first. Retry to read its answer."
          ).json()
        }
      );
    }

    return successResponse;
  }
});
