import {
  fail,
  jsonResponse,
  ok
} from "../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../modules/_shared/tenant-route";
import {
  computeRequestHash,
  findIdempotencyRecord,
  saveIdempotencyRecord,
  userIdempotencyActor
} from "../../../../../modules/_shared/idempotency";
import { recordAuditEvent } from "../../../../../modules/logging/application/audit-log";
import { findProjectionDescriptor } from "../../../../../modules/reporting/application/projection-directory";
import {
  MAX_EXPORT_INTERVAL_MINUTES,
  MIN_EXPORT_INTERVAL_MINUTES
} from "../../../../../modules/reporting/domain/operator-input-bounds";
import {
  createScheduledExport,
  listScheduledExports
} from "../../../../../modules/reporting/application/scheduled-export-store";
import {
  bodyTooLargeResponse,
  readJsonBody
} from "../../../../../lib/security/request-body-limit";

const IDEMPOTENCY_SCOPE = "reporting_scheduled_export_create";

/** `GET /api/v1/reports/exports` (Issue #753) — list scheduled export configs for the caller's tenant. */
export const GET = defineTenantRoute({
  workClass: "interactive",
  authorize: {
    moduleKey: "reporting",
    activityCode: "exports",
    action: "read"
  },
  handler: async ({ tx, tenantId, url }) => {
    const projectionKey = url.searchParams.get("projectionKey") ?? undefined;
    const scheduledExports = await listScheduledExports(
      tx,
      tenantId,
      projectionKey
    );

    return ok({ scheduledExports });
  }
});

type CreateScheduledExportBody = {
  projectionKey?: unknown;
  format?: unknown;
  scheduleIntervalMinutes?: unknown;
  filter?: unknown;
};

type CreatePrepared = {
  idempotencyKey: string | null;
  malformed: boolean;
  body: CreateScheduledExportBody;
};

/**
 * `POST /api/v1/reports/exports` (Issue #753) — create a scheduled export
 * config. High-risk (`configure`), `Idempotency-Key`-required, audited.
 *
 * ADR-0193 step 4: moved onto `defineTenantRoute`, so the default per-principal
 * write limit applies. Every product answer is still decided AFTER the
 * permission check (the factory holds the `prepare` refusal and the handler
 * decides the rest), exactly as before.
 */
export const POST = defineTenantRoute<CreatePrepared>({
  workClass: "interactive",
  prepare: async ({ request }) => {
    const bodyRead = await readJsonBody<CreateScheduledExportBody>(request);

    if (bodyRead.tooLarge) {
      return bodyTooLargeResponse(bodyRead.limitBytes);
    }

    return {
      idempotencyKey: request.headers.get("idempotency-key"),
      malformed: Boolean(bodyRead.malformed),
      body: (bodyRead.value ?? {}) as CreateScheduledExportBody
    };
  },
  authorize: {
    moduleKey: "reporting",
    activityCode: "exports",
    action: "configure"
  },
  handler: async ({ tx, tenantId, auth, prepared, locals }) => {
    const { idempotencyKey, body } = prepared;
    const correlationId = locals.correlationId;

    const projectionKey =
      typeof body.projectionKey === "string" ? body.projectionKey : "";
    const format =
      body.format === "json" ? "json" : body.format === "csv" ? "csv" : null;
    const scheduleIntervalMinutes =
      typeof body.scheduleIntervalMinutes === "number"
        ? body.scheduleIntervalMinutes
        : NaN;

    const descriptor = findProjectionDescriptor(projectionKey);
    const requestHash = computeRequestHash(body);

    // Allowed — so the caller is entitled to hear what is actually wrong, and
    // the decision log now carries the row saying they were here.
    if (!idempotencyKey) {
      return fail(
        400,
        "IDEMPOTENCY_REQUIRED",
        "Idempotency-Key header is required."
      );
    }

    if (prepared.malformed) {
      return fail(400, "VALIDATION_ERROR", "Request body must be valid JSON.");
    }

    if (!projectionKey) {
      return fail(400, "VALIDATION_ERROR", "projectionKey is required.");
    }

    if (!format) {
      return fail(400, "VALIDATION_ERROR", 'format must be "csv" or "json".');
    }

    if (
      !Number.isInteger(scheduleIntervalMinutes) ||
      scheduleIntervalMinutes < MIN_EXPORT_INTERVAL_MINUTES ||
      scheduleIntervalMinutes > MAX_EXPORT_INTERVAL_MINUTES
    ) {
      return fail(
        400,
        "VALIDATION_ERROR",
        `scheduleIntervalMinutes must be an integer between ${MIN_EXPORT_INTERVAL_MINUTES} and ${MAX_EXPORT_INTERVAL_MINUTES}.`
      );
    }

    if (
      body.filter !== undefined &&
      (typeof body.filter !== "object" ||
        body.filter === null ||
        Array.isArray(body.filter))
    ) {
      return fail(400, "VALIDATION_ERROR", "filter must be an object.");
    }

    const filter = (body.filter ?? {}) as Record<string, unknown>;

    if (Object.keys(filter).length > 0) {
      // `filter` is accepted/persisted/documented in OpenAPI (a deliberately
      // generic, unspecified shape a future issue would define), but
      // `generateProjectionExport` does not yet consult it at all — every
      // export always contains the full metric snapshot regardless of what
      // was submitted here. Rejecting a non-empty filter (rather than
      // silently accepting and ignoring it) avoids a false sense of
      // scoping — reviewer + security-auditor finding, PR #781. Remove this
      // guard, and wire `filter` into `generateProjectionExport`, together
      // in the same follow-up issue that defines the filter schema.
      return fail(
        400,
        "NOT_IMPLEMENTED",
        "filter is not yet applied to generated exports — omit it (or pass an empty object) until this is implemented."
      );
    }

    if (!descriptor || descriptor.scope !== "tenant") {
      return fail(
        404,
        "NOT_FOUND",
        `No registered projection with key "${projectionKey}".`
      );
    }

    const existingIdempotency = await findIdempotencyRecord(
      tx,
      tenantId,
      IDEMPOTENCY_SCOPE,
      idempotencyKey,
      userIdempotencyActor(auth.context.tenantUserId)
    );

    if (existingIdempotency) {
      if (existingIdempotency.requestHash !== requestHash) {
        return fail(
          409,
          "IDEMPOTENCY_CONFLICT",
          "Idempotency-Key was already used with a different request."
        );
      }
      return jsonResponse(existingIdempotency.responseBody, {
        status: existingIdempotency.responseStatus
      });
    }

    const scheduledExport = await createScheduledExport(tx, tenantId, {
      projectionKey,
      format,
      scheduleIntervalMinutes,
      filter,
      createdBy: auth.context.tenantUserId
    });

    await recordAuditEvent(tx, {
      tenantId,
      actorTenantUserId: auth.context.tenantUserId,
      moduleKey: "reporting",
      action: "reporting.export.schedule_created",
      resourceType: "reporting_scheduled_export",
      resourceId: scheduledExport.id,
      severity: "info",
      message: `Scheduled export created for "${projectionKey}" (every ${scheduleIntervalMinutes} minute(s), ${format}).`,
      attributes: { projectionKey, format, scheduleIntervalMinutes },
      correlationId
    });

    const successResponse = ok({ scheduledExport });
    const successBody = await successResponse.clone().json();

    await saveIdempotencyRecord(
      tx,
      tenantId,
      IDEMPOTENCY_SCOPE,
      idempotencyKey,
      userIdempotencyActor(auth.context.tenantUserId),
      requestHash,
      200,
      successBody
    );

    return successResponse;
  }
});
