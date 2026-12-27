/**
 * `POST /api/v1/tenants/{id}/end-service` — Issue #1698, ADR-0201 section 3.
 *
 * Ends a tenant's service: it is refused from its next request, and the date is
 * recorded from which its own row's retention period counts. Only this explicit
 * platform action records that date; a suspension does not.
 *
 * Platform-scoped like suspend and restore, and guarded on its own action:
 * stopping a customer for an unpaid invoice and declaring the relationship over
 * are two decisions.
 *
 * Nothing is anonymized or deleted here. The operator exports, places legal
 * holds and finishes open pay runs BEFORE this
 * (docs/awcms/tenant-end-of-service-runbook.md): afterwards nobody inside the
 * tenant can sign in to do it.
 */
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
import {
  bodyTooLargeResponse,
  readJsonBody
} from "../../../../../lib/security/request-body-limit";
import { resolvePlatformTenantIdIgnoringStatus } from "../../../../../lib/tenant/platform-tenant";
import { endTenantService } from "../../../../../modules/tenant-admin/application/tenant-lifecycle";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const IDEMPOTENCY_SCOPE = "tenant_admin_end_service";
const MAX_REASON_LENGTH = 500;

type Prepared = {
  idempotencyKey: string;
  reason: string;
  requestHash: string;
};

export const POST = defineTenantRoute<Prepared>({
  rateLimit: { class: "sensitive_write" },
  workClass: "interactive",
  prepare: async ({ request, params }) => {
    const idempotencyKey = request.headers.get("idempotency-key");

    if (!idempotencyKey) {
      return fail(
        400,
        "IDEMPOTENCY_REQUIRED",
        "Idempotency-Key header is required."
      );
    }

    const bodyRead = await readJsonBody<{ reason?: unknown }>(request);

    if (bodyRead.tooLarge) return bodyTooLargeResponse(bodyRead.limitBytes);

    if (bodyRead.malformed) {
      return fail(400, "VALIDATION_ERROR", "Request body must be valid JSON.");
    }

    const body = (bodyRead.value ?? {}) as Record<string, unknown>;
    const reason = typeof body.reason === "string" ? body.reason.trim() : "";

    if (
      Object.keys(body).some((key) => key !== "reason") ||
      reason.length === 0 ||
      reason.length > MAX_REASON_LENGTH
    ) {
      return fail(
        400,
        "VALIDATION_ERROR",
        `The body is one field, reason, of 1 to ${MAX_REASON_LENGTH} characters.`
      );
    }

    return {
      idempotencyKey,
      reason,
      // The target is part of the request: one key must not serve two tenants.
      requestHash: computeRequestHash({ tenantId: params.id, reason })
    };
  },
  authorize: {
    moduleKey: "tenant_admin",
    activityCode: "tenant_lifecycle",
    action: "retire"
  },
  handler: async ({ tx, auth, prepared, params, tenantId, locals }) => {
    const targetTenantId = params.id;

    if (!targetTenantId || !UUID_PATTERN.test(targetTenantId)) {
      return fail(400, "VALIDATION_ERROR", "Tenant id must be a UUID.");
    }

    const actorKey = userIdempotencyActor(auth.context.tenantUserId);
    const existing = await findIdempotencyRecord(
      tx,
      tenantId,
      IDEMPOTENCY_SCOPE,
      prepared.idempotencyKey,
      actorKey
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

    const result = await endTenantService(
      tx,
      targetTenantId,
      prepared.reason,
      {
        tenantUserId: auth.context.tenantUserId,
        tenantId,
        correlationId: locals.correlationId as string | undefined
      },
      await resolvePlatformTenantIdIgnoringStatus(tx)
    );

    if (result.outcome === "not_found") {
      return fail(404, "NOT_FOUND", "Tenant not found.");
    }

    if (result.outcome === "platform_blocked") {
      return fail(
        409,
        "PLATFORM_TENANT_PROTECTED",
        "The platform tenant's service cannot be ended."
      );
    }

    const response = ok({
      tenantId: targetTenantId,
      status: "inactive",
      serviceEndedAt: result.serviceEndedAt.toISOString(),
      changed: result.outcome === "changed"
    });

    await saveIdempotencyRecord(
      tx,
      tenantId,
      IDEMPOTENCY_SCOPE,
      prepared.idempotencyKey,
      actorKey,
      prepared.requestHash,
      200,
      await response.clone().json()
    );

    return response;
  }
});
