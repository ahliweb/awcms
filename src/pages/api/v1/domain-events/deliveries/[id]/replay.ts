import type { APIRoute } from "astro";

import {
  fail,
  jsonResponse,
  ok
} from "../../../../../../modules/_shared/api-response";
import { checkRouteRateLimit } from "../../../../../../modules/_shared/route-rate-limit";
import { getDatabaseClient } from "../../../../../../lib/database/client";
import { withTenant } from "../../../../../../lib/database/tenant-context";
import { resolveAuthInputs } from "../../../../../../modules/identity-access/application/access-guard";
import { authorizeOutboxReader } from "../../../../../../modules/domain-event-runtime/application/confined-caller-guard";
import { hashSessionToken } from "../../../../../../lib/auth/session-token";
import {
  computeRequestHash,
  findIdempotencyRecord,
  saveIdempotencyRecord,
  userIdempotencyActor
} from "../../../../../../modules/_shared/idempotency";
import { readJsonBody } from "../../../../../../lib/security/request-body-limit";
import {
  DeliveryNotDeadLetteredError,
  ReplaySchemaIncompatibleError,
  UnknownReplayConsumerError,
  replayDomainEventDelivery
} from "../../../../../../modules/domain-event-runtime/application/delivery-replay";
import { MAX_REASON_LENGTH } from "../../../../../../modules/domain-event-runtime/domain/reason-bounds";

const REPLAY_GUARD = {
  moduleKey: "domain_event_runtime",
  activityCode: "deliveries",
  action: "replay" as const
};

const IDEMPOTENCY_SCOPE = "domain_event_runtime_delivery_replay";

type ReplayRequestBody = { reason?: unknown };

/**
 * `POST /api/v1/domain-events/deliveries/{id}/replay` — permission-gated
 * (`deliveries.replay`), reason-required, idempotent (`Idempotency-Key`),
 * and audited (`recordAuditEvent`, inside `replayDomainEventDelivery`).
 * Only valid from a `dead_letter` delivery; refuses (409) if the registered
 * consumer no longer supports the delivery's `event_version` — "cannot
 * replay an incompatible schema silently".
 */
export const POST: APIRoute = async ({
  request,
  params,
  cookies,
  locals,
  clientAddress,
  routePattern
}) => {
  const { tenantId, token } = resolveAuthInputs(request, cookies);
  const id = params.id;

  if (!tenantId) {
    return fail(400, "TENANT_REQUIRED", "Tenant header is required.");
  }

  if (!id) {
    return fail(400, "VALIDATION_ERROR", "Delivery id is required.");
  }

  if (!token) {
    return fail(401, "AUTH_REQUIRED", "Authentication required.");
  }

  const idempotencyKey = request.headers.get("idempotency-key");

  const bodyRead = await readJsonBody<ReplayRequestBody>(request);

  // The body-size ceiling is a PROTOCOL limit, not a product answer, so it
  // stays ahead of everything — refusing it tells the caller nothing they did
  // not already send.
  if (bodyRead.tooLarge) {
    return fail(413, "PAYLOAD_TOO_LARGE", "Request body is too large.");
  }

  const reason =
    typeof bodyRead.value?.reason === "string"
      ? bodyRead.value.reason.trim()
      : "";

  const requestHash = computeRequestHash({ id, action: "replay", reason });
  const sql = getDatabaseClient();
  const tokenHash = hashSessionToken(token);
  const now = new Date();
  const correlationId = locals.correlationId;

  return withTenant(sql, tenantId, async (tx) => {
    // ADR-0183 section 5 (Issue #1820 L6): the outbox is a tenant-wide operator
    // surface. The permission decision and the refusal of a confined caller are
    // one step, made before anything the caller named (an id, a filter, a
    // cursor, a limit, a body) is parsed or looked at.
    const gate = await authorizeOutboxReader(
      tx,
      tenantId,
      tokenHash,
      now,
      REPLAY_GUARD
    );

    if (!gate.ok) {
      return gate.response;
    }

    const auth = gate.auth;

    // ADR-0193 step 4: after ALLOW (a refused caller never charges) and before
    // the idempotency lookup (a replay is still a request).
    const limited = await checkRouteRateLimit({
      request,
      routePattern,
      clientAddress,
      tenantId,
      auth,
      tx
    });

    if (limited) return limited;

    // Allowed — so the caller is entitled to hear what is actually wrong, and
    // the decision log now carries the row saying they were here.
    if (!idempotencyKey) {
      return fail(
        400,
        "IDEMPOTENCY_REQUIRED",
        "Idempotency-Key header is required."
      );
    }

    if (reason.length === 0 || reason.length > MAX_REASON_LENGTH) {
      return fail(
        400,
        "VALIDATION_ERROR",
        `reason is required and must be 1-${MAX_REASON_LENGTH} characters.`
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

    let replayed;

    try {
      replayed = await replayDomainEventDelivery(
        tx,
        tenantId,
        auth.context.tenantUserId,
        id,
        reason,
        correlationId
      );
    } catch (error) {
      // tx-swallow-ok: Raised by application code on a healthy transaction (a
      // read-only precondition check; no database error is caught beneath
      // it).
      if (error instanceof DeliveryNotDeadLetteredError) {
        return fail(409, "INVALID_STATUS_TRANSITION", error.message);
      }

      if (
        error instanceof ReplaySchemaIncompatibleError ||
        error instanceof UnknownReplayConsumerError
      ) {
        return fail(409, "DOMAIN_EVENT_SCHEMA_INCOMPATIBLE", error.message);
      }

      throw error;
    }

    if (!replayed) {
      return fail(
        404,
        "RESOURCE_NOT_FOUND",
        "Domain event delivery not found."
      );
    }

    const successResponse = ok({ delivery: replayed });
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
  });
};
